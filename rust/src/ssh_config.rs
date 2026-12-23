//! Reads `~/.ssh/config` so the desktop form can prefill a Linux connection from a host the
//! user already has. Only names, addresses and file paths are extracted; no key is opened.
use serde_json::{Value, json};
use std::path::Path;

/// A config with thousands of hosts is not a pick list any more.
const MAX_HOSTS: usize = 200;
const DEFAULT_PORT: u16 = 22;
const HOME_PREFIX: &str = "~/";
/// Windows ssh also accepts `~\.ssh\id_ed25519`; on Unix a backslash is an ordinary character.
#[cfg(windows)]
const HOME_PREFIX_ALT: Option<&str> = Some("~\\");
#[cfg(not(windows))]
const HOME_PREFIX_ALT: Option<&str> = None;

/// Expands a leading `~/` the way ssh does, so `ssh -i ~/.ssh/id_ed25519` pasted into the form and
/// `IdentityFile ~/.ssh/id_ed25519` in the config both name a real file. The rest is joined
/// component by component so Windows gets native separators (a mixed `C:\Users\me\.ssh/id` reads
/// fine but no longer matches the key list the form offers). Anything else, including `~user/`,
/// is returned unchanged.
pub fn expand_home(path: &str, home: &Path) -> String {
    let rest = path
        .strip_prefix(HOME_PREFIX)
        .or_else(|| HOME_PREFIX_ALT.and_then(|prefix| path.strip_prefix(prefix)));
    let Some(rest) = rest else {
        return path.to_string();
    };
    rest.split(|c| c == '/' || (cfg!(windows) && c == '\\'))
        .filter(|part| !part.is_empty())
        .fold(home.to_path_buf(), |joined, part| joined.join(part))
        .to_string_lossy()
        .into_owned()
}

#[derive(Default, Clone)]
struct Settings {
    host_name: Option<String>,
    user: Option<String>,
    port: Option<u16>,
    identity_file: Option<String>,
    proxy_jump: Option<String>,
}

/// One `Host` block: the patterns it applies to and what it sets.
struct Block {
    patterns: Vec<String>,
    settings: Settings,
}

/// `*` and `?` only, which is all OpenSSH host patterns use besides negation.
fn glob(pattern: &str, name: &str) -> bool {
    fn step(pattern: &[u8], name: &[u8]) -> bool {
        match pattern.split_first() {
            None => name.is_empty(),
            Some((b'*', rest)) => (0..=name.len()).any(|skip| step(rest, &name[skip..])),
            Some((b'?', rest)) => !name.is_empty() && step(rest, &name[1..]),
            Some((c, rest)) => name.first() == Some(c) && step(rest, &name[1..]),
        }
    }
    step(pattern.as_bytes(), name.as_bytes())
}

/// OpenSSH semantics: a block applies when some pattern matches and no negated pattern does.
fn applies(patterns: &[String], alias: &str) -> bool {
    let mut matched = false;
    for pattern in patterns {
        match pattern.strip_prefix('!') {
            Some(negated) if glob(negated, alias) => return false,
            Some(_) => {}
            None => matched |= glob(pattern, alias),
        }
    }
    matched
}

fn is_concrete(pattern: &str) -> bool {
    !pattern.contains(['*', '?', '!'])
}

fn split_line(line: &str) -> Option<(String, String)> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    // Both `Key value` and `Key=value` are valid.
    let (key, value) = line.split_once(|c: char| c == '=' || c.is_whitespace())?;
    let value = value
        .trim()
        .trim_start_matches('=')
        .trim()
        .trim_matches('"');
    (!value.is_empty()).then(|| (key.to_ascii_lowercase(), value.to_string()))
}

fn parse_blocks(text: &str) -> Vec<Block> {
    let mut blocks: Vec<Block> = Vec::new();
    // Settings before the first Host line apply to every host, like `Host *`.
    let mut current = Some(Block {
        patterns: vec!["*".into()],
        settings: Settings::default(),
    });
    for (key, value) in text.lines().filter_map(split_line) {
        match key.as_str() {
            "host" => {
                blocks.extend(current.take());
                current = Some(Block {
                    patterns: value.split_whitespace().map(str::to_string).collect(),
                    settings: Settings::default(),
                });
            }
            // Match blocks depend on runtime conditions we cannot evaluate; skip their settings.
            "match" => blocks.extend(current.take()),
            _ => {
                let Some(block) = current.as_mut() else {
                    continue;
                };
                let settings = &mut block.settings;
                // Within a block, as across blocks, the first value obtained wins.
                match key.as_str() {
                    "hostname" if settings.host_name.is_none() => settings.host_name = Some(value),
                    "user" if settings.user.is_none() => settings.user = Some(value),
                    "port" if settings.port.is_none() => settings.port = value.parse().ok(),
                    "identityfile" if settings.identity_file.is_none() => {
                        settings.identity_file = Some(value)
                    }
                    "proxyjump" if settings.proxy_jump.is_none() => {
                        settings.proxy_jump = Some(value)
                    }
                    _ => {}
                }
            }
        }
    }
    blocks.extend(current);
    blocks
}

/// Hosts the user can pick, each with the settings OpenSSH would resolve for it.
pub fn parse(text: &str, home: &Path) -> Value {
    let blocks = parse_blocks(text);
    let mut aliases: Vec<&str> = Vec::new();
    for block in &blocks {
        for pattern in block.patterns.iter().filter(|p| is_concrete(p)) {
            if !aliases.contains(&pattern.as_str()) {
                aliases.push(pattern);
            }
        }
    }
    let hosts: Vec<Value> = aliases
        .into_iter()
        .take(MAX_HOSTS)
        .map(|alias| {
            let mut resolved = Settings::default();
            for block in blocks.iter().filter(|b| applies(&b.patterns, alias)) {
                let s = &block.settings;
                resolved.host_name = resolved.host_name.or_else(|| s.host_name.clone());
                resolved.user = resolved.user.or_else(|| s.user.clone());
                resolved.port = resolved.port.or(s.port);
                resolved.identity_file = resolved.identity_file.or_else(|| s.identity_file.clone());
                resolved.proxy_jump = resolved.proxy_jump.or_else(|| s.proxy_jump.clone());
            }
            let identity = resolved.identity_file.map(|file| expand_home(&file, home));
            json!({
                "alias": alias,
                "host": resolved.host_name.unwrap_or_else(|| alias.to_string()),
                "port": resolved.port.unwrap_or(DEFAULT_PORT),
                "user": resolved.user,
                "identityFile": identity,
                "proxyJump": resolved.proxy_jump.filter(|jump| jump != "none"),
            })
        })
        .collect();
    json!(hosts)
}

/// Missing or unreadable config simply means there is nothing to pick from.
pub fn load(home: &Path) -> Value {
    match std::fs::read_to_string(home.join(".ssh").join("config")) {
        Ok(text) => parse(&text, home),
        Err(e) => {
            if e.kind() != std::io::ErrorKind::NotFound {
                crate::log("ssh_config_unreadable", &e.kind().to_string());
            }
            json!([])
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_hosts_with_wildcard_defaults_and_first_value_wins() {
        let text = r#"
# comment
Host web prod-db
    HostName 10.0.1.30
    User deploy
    Port 2222
    IdentityFile ~/.ssh/id_ed25519
    ProxyJump bastion

Host bastion
    HostName=jump.example.test
    User "ops"

Host *.internal !secret.internal
    User internal

Host *
    User fallback
    Port 22
    IdentityFile ~/.ssh/id_rsa

Match host something
    User ignored
"#;
        let hosts = parse(text, Path::new("/home/me"));
        let hosts = hosts.as_array().unwrap();
        // Wildcard patterns are defaults, not hosts one can pick.
        let aliases: Vec<_> = hosts.iter().map(|h| h["alias"].as_str().unwrap()).collect();
        assert_eq!(aliases, ["web", "prod-db", "bastion"]);
        let web = &hosts[0];
        assert_eq!(web["host"], "10.0.1.30");
        assert_eq!(web["user"], "deploy");
        assert_eq!(web["port"], 2222);
        // Built with Path::join so the expectation holds on Windows too (native separators there).
        let home_key = |name: &str| {
            Path::new("/home/me")
                .join(".ssh")
                .join(name)
                .to_string_lossy()
                .into_owned()
        };
        assert_eq!(web["identityFile"], home_key("id_ed25519"));
        assert_eq!(web["proxyJump"], "bastion");
        let bastion = &hosts[2];
        assert_eq!(bastion["host"], "jump.example.test");
        // Its own User wins over the `Host *` default; missing values come from the default.
        assert_eq!(bastion["user"], "ops");
        assert_eq!(bastion["port"], 22);
        assert_eq!(bastion["identityFile"], home_key("id_rsa"));
        assert!(bastion["proxyJump"].is_null());
    }

    #[test]
    fn host_without_hostname_uses_its_alias_and_negation_excludes() {
        let hosts = parse(
            "Host 192.168.1.9\nHost a.internal\nHost *.internal !a.internal\n User x\n",
            Path::new("/h"),
        );
        assert_eq!(hosts[0]["host"], "192.168.1.9");
        assert_eq!(hosts[0]["port"], 22);
        assert!(hosts[1]["user"].is_null());
        assert_eq!(parse("", Path::new("/h")), json!([]));
    }

    #[test]
    fn expands_only_a_leading_home_prefix() {
        let home = Path::new("/home/me");
        let native = |parts: &[&str]| {
            parts
                .iter()
                .fold(home.to_path_buf(), |path, part| path.join(part))
                .to_string_lossy()
                .into_owned()
        };
        assert_eq!(
            expand_home("~/.ssh/id_ed25519", home),
            native(&[".ssh", "id_ed25519"])
        );
        // Doubled separators collapse instead of producing an empty component.
        assert_eq!(expand_home("~//keys/app", home), native(&["keys", "app"]));
        for unchanged in ["/keys/app", "C:\\keys\\app", "~other/.ssh/id", "a~/b", ""] {
            assert_eq!(expand_home(unchanged, home), unchanged);
        }
        #[cfg(windows)]
        assert_eq!(
            expand_home("~\\.ssh\\id_rsa", home),
            native(&[".ssh", "id_rsa"])
        );
    }
}

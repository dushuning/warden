//! Global MCP setup is a narrow config merge, never a shell command or a recursive home scan.
use crate::reasons;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use toml_edit::{DocumentMut, Item, Table, value};

const MAX_CONFIG_BYTES: u64 = 32 * 1024 * 1024;
const SERVER_NAME: &str = "warden";
const ABSENT_REVISION: &str = "absent";
// Keep one rollback copy, not an unbounded history of prior bearer credentials.
const RETAINED_BACKUPS: usize = 1;

/// Windows 上工具的可执行文件带这些后缀（npm 全局安装的是 .cmd）。
#[cfg(not(unix))]
const WINDOWS_CLI_SUFFIXES: &[&str] = &["exe", "cmd", "bat"];
/// VS Code 的用户配置：macOS 在用户目录的 Library 下，Windows 在 %APPDATA% 下。
const VSCODE_CONFIG: &str = if cfg!(windows) {
    "Code/User/mcp.json"
} else {
    "Library/Application Support/Code/User/mcp.json"
};
/// 测试夹具没有 %APPDATA%，按 Windows 默认的相对位置放在夹具的用户目录下。
const WINDOWS_ROAMING: &str = "AppData/Roaming";

/// `app` 是安装目录名：macOS 在「应用程序」里，Windows 在用户或系统的程序目录里；
/// 空串表示这个平台上没有固定的安装目录，只能靠命令行或配置文件判断。
#[derive(Clone, Copy)]
struct Client {
    id: &'static str,
    name: &'static str,
    app: &'static str,
    cli: &'static str,
    config: &'static str,
    section: &'static str,
}
const CLIENTS: &[Client] = &[
    Client {
        id: "claude-code",
        name: "Claude Code",
        app: if cfg!(windows) { "" } else { "Claude Code.app" },
        cli: "claude",
        config: ".claude.json",
        section: "mcpServers",
    },
    Client {
        id: "cursor",
        name: "Cursor",
        app: if cfg!(windows) {
            "cursor"
        } else {
            "Cursor.app"
        },
        cli: "cursor",
        config: ".cursor/mcp.json",
        section: "mcpServers",
    },
    Client {
        id: "codex",
        name: "Codex",
        app: if cfg!(windows) { "" } else { "Codex.app" },
        cli: "codex",
        config: ".codex/config.toml",
        section: "mcp_servers",
    },
    Client {
        id: "vscode",
        name: "VS Code",
        app: if cfg!(windows) {
            "Microsoft VS Code"
        } else {
            "Visual Studio Code.app"
        },
        cli: "code",
        config: VSCODE_CONFIG,
        section: "servers",
    },
];

/// Explicit roots keep fixtures isolated and avoid inheriting the developer's real AI settings in tests.
pub struct Context {
    home: PathBuf,
    apps: Vec<PathBuf>,
    bins: Vec<PathBuf>,
    codex_home: Option<PathBuf>,
    /// Windows 的 %APPDATA%；`None` 时（macOS、测试夹具）配置都相对用户目录。
    roaming: Option<PathBuf>,
}
impl Context {
    pub fn system() -> Self {
        // Explicit test/client root prevents release integration fixtures from touching real AI settings.
        if let Some(home) = std::env::var_os("WARDEN_CLIENT_HOME") {
            let home = PathBuf::from(home);
            return Self {
                apps: vec![home.join("Applications")],
                bins: vec![home.join("bin")],
                roaming: cfg!(windows).then(|| home.join(WINDOWS_ROAMING)),
                home,
                codex_home: None,
            };
        }
        let home = crate::service::home();
        #[cfg(windows)]
        {
            let folder = |name: &str| std::env::var_os(name).map(PathBuf::from);
            let roaming = folder("APPDATA").unwrap_or_else(|| home.join(WINDOWS_ROAMING));
            let mut bins: Vec<_> =
                std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
            // 从桌面启动的 App 不一定带着终端里的 PATH，补上各安装方式的默认位置。
            bins.extend([
                home.join(".local/bin"),
                home.join(".cargo/bin"),
                roaming.join("npm"),
            ]);
            let apps = [
                folder("LOCALAPPDATA").map(|local| local.join("Programs")),
                folder("ProgramFiles"),
            ];
            Self {
                apps: apps.into_iter().flatten().collect(),
                bins,
                codex_home: folder("CODEX_HOME"),
                roaming: Some(roaming),
                home,
            }
        }
        #[cfg(not(windows))]
        {
            let mut bins: Vec<_> =
                std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
            bins.extend([
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin"),
                home.join(".local/bin"),
                home.join(".cargo/bin"),
                home.join(".npm-global/bin"),
            ]);
            Self {
                apps: vec![PathBuf::from("/Applications"), home.join("Applications")],
                home,
                bins,
                codex_home: std::env::var_os("CODEX_HOME").map(PathBuf::from),
                roaming: None,
            }
        }
    }
    fn path(&self, client: Client) -> PathBuf {
        if client.id == "codex"
            && let Some(root) = &self.codex_home
        {
            return root.join("config.toml");
        }
        if client.id == "vscode"
            && let Some(roaming) = &self.roaming
        {
            return roaming.join(client.config);
        }
        self.home.join(client.config)
    }
}
fn client(id: &str) -> Result<Client> {
    CLIENTS
        .iter()
        .find(|c| c.id == id)
        .copied()
        .ok_or_else(|| anyhow::anyhow!(reasons::client_unsupported()))
}
fn read_config(path: &Path) -> Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                meta.is_file() && !meta.file_type().is_symlink(),
                reasons::client_config_not_file()
            );
            ensure!(
                meta.len() <= MAX_CONFIG_BYTES,
                reasons::client_config_too_large()
            );
            let mut bytes = Vec::new();
            fs::File::open(path)?
                .take(MAX_CONFIG_BYTES + 1)
                .read_to_end(&mut bytes)?;
            ensure!(
                bytes.len() as u64 <= MAX_CONFIG_BYTES,
                reasons::client_config_too_large()
            );
            Ok(Some(bytes))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn revision(bytes: Option<&[u8]>) -> String {
    bytes
        .map(|b| {
            openssl::sha::sha256(b)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        })
        .unwrap_or_else(|| ABSENT_REVISION.into())
}
fn parse_json(bytes: &[u8]) -> Result<Value> {
    // VS Code accepts JSONC. Parsing it before merging preserves unrelated settings; backup retains comments.
    let result: Value = json5::from_str(std::str::from_utf8(bytes)?.trim_start_matches('\u{feff}'))
        .map_err(|_| anyhow::anyhow!(reasons::client_config_json()))?;
    ensure!(result.is_object(), reasons::client_config_not_object());
    Ok(result)
}
fn parse_toml(bytes: &[u8]) -> Result<DocumentMut> {
    std::str::from_utf8(bytes)?
        .parse::<DocumentMut>()
        .map_err(|_| anyhow::anyhow!(reasons::client_config_toml()))
}
fn configured(client: Client, bytes: Option<&[u8]>) -> Result<bool> {
    let Some(bytes) = bytes else { return Ok(false) };
    if client.id == "codex" {
        let doc = parse_toml(bytes)?;
        return Ok(doc
            .get(client.section)
            .and_then(|s| s.get(SERVER_NAME))
            .is_some());
    }
    let config = parse_json(bytes)?;
    if let Some(section) = config.get(client.section) {
        ensure!(section.is_object(), reasons::client_config_structure_kept());
        return Ok(section.get(SERVER_NAME).is_some());
    }
    Ok(false)
}
fn merge(client: Client, old: Option<&[u8]>, url: &str, token: &str) -> Result<Vec<u8>> {
    if client.id == "codex" {
        let mut doc = match old {
            Some(b) => parse_toml(b)?,
            None => DocumentMut::new(),
        };
        if doc.get(client.section).is_none() {
            doc[client.section] = Item::Table(Table::new());
        }
        let section = doc
            .get_mut(client.section)
            .and_then(Item::as_table_like_mut)
            .ok_or_else(|| anyhow::anyhow!(reasons::client_config_structure_kept()))?;
        let mut server = Table::new();
        server["url"] = value(url);
        server["enabled"] = value(true);
        let mut headers = Table::new();
        headers["Authorization"] = value(format!("Bearer {token}"));
        server["http_headers"] = Item::Table(headers);
        section.insert(SERVER_NAME, Item::Table(server));
        return Ok(doc.to_string().into_bytes());
    }
    let mut config = match old {
        Some(bytes) => parse_json(bytes)?,
        None => json!({}),
    };
    if config.get(client.section).is_none() {
        config[client.section] = json!({});
    }
    let servers = config[client.section]
        .as_object_mut()
        .ok_or_else(|| anyhow::anyhow!(reasons::client_config_structure_kept()))?;
    let mut server = json!({"url":url,"headers":{"Authorization":format!("Bearer {token}")}});
    if client.id == "claude-code" || client.id == "vscode" {
        server["type"] = json!("http");
    }
    servers.insert(SERVER_NAME.into(), server);
    let mut bytes = serde_json::to_vec_pretty(&config)?;
    bytes.push(b'\n');
    Ok(bytes)
}
fn executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.is_file() && fs::metadata(path).is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    // Windows 没有可执行位，按后缀认：claude.exe、codex.cmd 这类。
    #[cfg(not(unix))]
    {
        WINDOWS_CLI_SUFFIXES
            .iter()
            .any(|suffix| path.with_extension(suffix).is_file())
    }
}
/// Detection returns metadata only; config contents and Authorization headers never reach this endpoint.
pub fn detect(ctx: &Context) -> Value {
    json!(CLIENTS.iter().map(|c| {
        let path = ctx.path(*c);
        let app = !c.app.is_empty() && ctx.apps.iter().any(|root|root.join(c.app).is_dir());
        let cli = ctx.bins.iter().any(|root|executable(&root.join(c.cli)));
        let mut item = json!({"id":c.id,"name":c.name,"detected":app||cli||path.exists(),"configPath":path,"configured":false,"revision":ABSENT_REVISION,"evidence":if app {"app"} else if cli {"cli"} else if path.exists() {"config"} else {"none"}});
        match read_config(&path).and_then(|bytes| { item["revision"]=json!(revision(bytes.as_deref()));configured(*c,bytes.as_deref()) }) {
            Ok(found)=>item["configured"]=json!(found),
            Err(_)=>item["error"]=json!(reasons::client_config_unreadable()),
        }
        item
    }).collect::<Vec<_>>())
}
fn private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file =
        crate::platform::private_file(fs::OpenOptions::new().write(true).create_new(true))
            .open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}
/// Backups preserve unrelated configuration but deliberately omit the Warden entry: rollback must
/// not become a long-lived copy of an old bearer token. Users can reconnect from the encrypted vault.
fn backup_bytes(client: Client, bytes: &[u8]) -> Result<Vec<u8>> {
    if !configured(client, Some(bytes))? {
        return Ok(bytes.to_vec());
    }
    if client.id == "codex" {
        let mut doc = parse_toml(bytes)?;
        doc.get_mut(client.section)
            .and_then(Item::as_table_like_mut)
            .ok_or_else(|| anyhow::anyhow!(reasons::client_config_structure()))?
            .remove(SERVER_NAME);
        Ok(doc.to_string().into_bytes())
    } else {
        let mut config = parse_json(bytes)?;
        config[client.section]
            .as_object_mut()
            .ok_or_else(|| anyhow::anyhow!(reasons::client_config_structure()))?
            .remove(SERVER_NAME);
        Ok(serde_json::to_vec_pretty(&config)?)
    }
}
/// Only files with our exact generated UUID suffix belong to this retention policy.
fn prune_backups(path: &Path, current: &Path) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!(reasons::client_config_path()))?;
    let prefix = format!(
        "{}.warden-backup-",
        path.file_name().unwrap().to_string_lossy()
    );
    let mut backups = Vec::new();
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        if entry.file_type()?.is_file()
            && entry
                .file_name()
                .to_str()
                .and_then(|n| n.strip_prefix(&prefix))
                .is_some_and(|suffix| uuid::Uuid::parse_str(suffix).is_ok())
        {
            backups.push(entry.path());
        }
    }
    backups.sort_by_key(|p| p != current);
    for old in backups.into_iter().skip(RETAINED_BACKUPS) {
        fs::remove_file(old)?;
    }
    Ok(())
}
/// One selected client per call provides clear partial-success handling and conflict checks in the UI.
pub fn install(
    ctx: &Context,
    id: &str,
    token: &str,
    port: u16,
    expected: &str,
    replace: bool,
) -> Result<Value> {
    let client = client(id)?;
    let path = ctx.path(client);
    let old = read_config(&path)?;
    ensure!(
        revision(old.as_deref()) == expected,
        reasons::client_config_changed()
    );
    if configured(client, old.as_deref())? && !replace {
        bail!(reasons::client_config_exists());
    }
    let next = merge(
        client,
        old.as_deref(),
        &format!("http://127.0.0.1:{port}/mcp"),
        token,
    )?;
    let parent = path
        .parent()
        .ok_or_else(|| anyhow::anyhow!(reasons::client_config_path()))?;
    fs::create_dir_all(parent)?;
    let nonce = uuid::Uuid::new_v4();
    let temporary = parent.join(format!(".warden-{nonce}.tmp"));
    let backup = parent.join(format!(
        "{}.warden-backup-{nonce}",
        path.file_name().unwrap().to_string_lossy()
    ));
    let result = (|| -> Result<Value> {
        private_file(&temporary, &next)?;
        if let Some(bytes) = &old {
            private_file(&backup, &backup_bytes(client, bytes)?)?;
        }
        ensure!(read_config(&path)? == old, reasons::client_config_raced());
        fs::rename(&temporary, &path)?;
        // A completed rename means success even if directory fsync is unsupported on this filesystem.
        if let Ok(dir) = fs::File::open(parent) {
            let _ = dir.sync_all();
        }
        let cleanup_warning = if old.is_some() && prune_backups(&path, &backup).is_err() {
            crate::log("mcp_backup_cleanup_failed", id);
            Some(reasons::client_backup_cleanup_failed())
        } else {
            None
        };
        crate::log("mcp_client_configured", id);
        Ok(
            json!({"ok":true,"client":id,"configPath":path,"backupPath":if old.is_some(){Some(backup.clone())}else{None},"revision":revision(Some(&next)),"backupCleanupWarning":cleanup_warning}),
        )
    })();
    if temporary.exists() {
        let _ = fs::remove_file(temporary);
    }
    if result.is_err() {
        let _ = fs::remove_file(&backup);
        crate::log("mcp_client_config_failed", id);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Fixture(Context);
    impl Fixture {
        fn new() -> Self {
            let home =
                std::env::temp_dir().join(format!("warden-ai-config-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&home).unwrap();
            Self(Context {
                apps: vec![home.join("Applications")],
                bins: vec![home.join("bin")],
                home,
                codex_home: None,
                roaming: None,
            })
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0.home);
        }
    }
    #[test]
    fn all_formats_merge_preserve_backup_and_private_permissions() {
        let f = Fixture::new();
        for c in CLIENTS {
            let path = f.0.path(*c);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let old = if c.id == "codex" {
                "# preserve this comment\nmodel = 'example'\n[mcp_servers.other]\ncommand='other'\n"
                    .to_string()
            } else {
                format!(
                    "{{/*original*/\"unrelated\":true,\"{}\":{{\"other\":{{\"command\":\"other\"}}}},}}",
                    c.section
                )
            };
            fs::write(&path, &old).unwrap();
            let result = install(
                &f.0,
                c.id,
                "wd_fixture",
                7799,
                &revision(Some(old.as_bytes())),
                false,
            )
            .unwrap();
            assert_eq!(
                fs::read(result["backupPath"].as_str().unwrap()).unwrap(),
                old.as_bytes()
            );
            let content = fs::read(&path).unwrap();
            assert!(configured(*c, Some(&content)).unwrap());
            if c.id == "codex" {
                let text = String::from_utf8(content.clone()).unwrap();
                assert!(text.contains("# preserve this comment"));
                assert!(text.contains("mcp_servers.other"));
                assert!(text.contains("http_headers"));
            } else {
                let config = parse_json(&content).unwrap();
                assert_eq!(config["unrelated"], true);
                assert_eq!(config[c.section]["other"]["command"], "other");
                assert_eq!(
                    config[c.section][SERVER_NAME]["url"],
                    "http://127.0.0.1:7799/mcp"
                );
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                    crate::platform::PRIVATE_FILE_MODE
                );
            }
            assert!(
                install(
                    &f.0,
                    c.id,
                    "wd_other",
                    7799,
                    &revision(Some(&content)),
                    false
                )
                .is_err()
            );
            assert!(install(&f.0, c.id, "wd_other", 7799, ABSENT_REVISION, true).is_err());
            assert_eq!(fs::read(&path).unwrap(), content);
            let replaced = install(
                &f.0,
                c.id,
                "wd_other",
                7799,
                &revision(Some(&content)),
                true,
            )
            .unwrap();
            let backup = fs::read(replaced["backupPath"].as_str().unwrap()).unwrap();
            assert!(!String::from_utf8_lossy(&backup).contains("wd_fixture"));
            assert!(!configured(*c, Some(&backup)).unwrap());
            let count = fs::read_dir(path.parent().unwrap())
                .unwrap()
                .filter_map(Result::ok)
                .filter(|e| {
                    e.file_name().to_string_lossy().starts_with(&format!(
                        "{}.warden-backup-",
                        path.file_name().unwrap().to_string_lossy()
                    ))
                })
                .count();
            assert_eq!(count, RETAINED_BACKUPS);
        }
    }
    #[test]
    fn detection_new_install_invalid_and_symlink_are_safe() {
        let f = Fixture::new();
        assert!(
            detect(&f.0)
                .as_array()
                .unwrap()
                .iter()
                .all(|c| c["detected"] == false)
        );
        fs::create_dir_all(f.0.apps[0].join(client("cursor").unwrap().app)).unwrap();
        assert_eq!(detect(&f.0)[1]["evidence"], "app");
        let c = client("cursor").unwrap();
        install(&f.0, c.id, "wd_secret", 7799, ABSENT_REVISION, false).unwrap();
        let listing = detect(&f.0).to_string();
        assert!(!listing.contains("wd_secret"));
        assert!(!listing.contains("Bearer"));
        let path = f.0.path(c);
        fs::write(&path, b"broken config").unwrap();
        assert!(
            install(
                &f.0,
                c.id,
                "wd_secret",
                7799,
                &revision(Some(b"broken config")),
                true
            )
            .is_err()
        );
        assert_eq!(fs::read(&path).unwrap(), b"broken config");
        #[cfg(unix)]
        {
            fs::remove_file(&path).unwrap();
            let target = f.0.home.join("target");
            fs::write(&target, b"untouched").unwrap();
            std::os::unix::fs::symlink(&target, &path).unwrap();
            assert!(install(&f.0, c.id, "wd_secret", 7799, ABSENT_REVISION, true).is_err());
            assert_eq!(fs::read(target).unwrap(), b"untouched");
        }
    }
}

//! Warden's shared core keeps credentials and authorization independent of the desktop host.
pub mod approvals;
pub mod audit;
pub mod catalog;
pub mod connectors;
pub mod data_connectors;
mod driver;
pub mod integrations;
pub mod keychain;
pub mod limits;
pub mod maintenance;
pub mod platform;
pub mod policy;
pub mod reasons;
pub mod server;
pub mod service;
pub mod settings;
pub mod sql_rules;
mod sql_syntax;
pub mod ssh_config;
pub mod vault;

use serde_json::Value;
/// Shared negotiation version keeps the bundled CLI compatible with its gateway.
pub const MCP_PROTOCOL_VERSION: &str = "2025-11-25";
pub const DEFAULT_PORT: u16 = 7788;
pub const MAX_BODY: usize = 1024 * 1024;
const PORT_VAR: &str = "WARDEN_PORT";
const HOME_VAR: &str = "WARDEN_HOME";
const DATA_DIR_NAME: &str = ".warden";
const LOG_FILE_NAME: &str = "gateway.log";

/// The CLI and the desktop shell must agree on the port, or the shell would talk to another gateway.
pub fn configured_port() -> u16 {
    std::env::var(PORT_VAR)
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(DEFAULT_PORT)
}
/// One rule for the data directory keeps every entry point on the same vault.
pub fn data_dir() -> std::path::PathBuf {
    std::env::var_os(HOME_VAR)
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| service::home().join(DATA_DIR_NAME))
}
pub fn log_path(dir: &std::path::Path) -> std::path::PathBuf {
    dir.join(LOG_FILE_NAME)
}
pub fn text<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}
pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub fn random_token() -> String {
    use base64::Engine;
    let mut bytes = [0; 24];
    openssl::rand::rand_bytes(&mut bytes).expect("operating system random source");
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}
pub fn hash_token(token: &str) -> String {
    openssl::sha::sha256(token.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
static LOG_FILE: std::sync::OnceLock<std::sync::Mutex<std::fs::File>> = std::sync::OnceLock::new();

/// A gateway embedded in the desktop shell has nobody collecting its stderr (launchd or a parent
/// used to), so it appends to the log file itself. Append mode keeps working across the
/// copy-and-truncate rotation. The file is private like everything else in the data directory.
pub fn log_to_file(path: &std::path::Path) -> std::io::Result<()> {
    let file =
        platform::private_file(std::fs::OpenOptions::new().create(true).append(true)).open(path)?;
    // A second call (tests, restart within one process) keeps the first sink.
    let _ = LOG_FILE.set(std::sync::Mutex::new(file));
    Ok(())
}

/// Logging must never abort a lifecycle or request worker when the desktop closes its output pipe.
pub fn log(event: &str, detail: &str) {
    use std::io::Write;
    let line = serde_json::json!({"event":event,"detail":detail,"ts":now()}).to_string();
    if let Some(file) = LOG_FILE.get() {
        let _ = writeln!(file.lock().unwrap_or_else(|e| e.into_inner()), "{line}");
    }
    let _ = writeln!(std::io::stderr().lock(), "{line}");
}

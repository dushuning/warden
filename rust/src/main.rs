//! Native entry point also supplies the existing AI CLI without shipping a JavaScript runtime.
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::io::Write;
/// Who the CLI speaks as: AI commands carry the token, admin commands a session, status needs nothing.
enum Auth {
    Token,
    Session(String),
    None,
}
/// Follow mode polls this often; the audit page refreshes at the same pace.
const FOLLOW_INTERVAL: std::time::Duration = std::time::Duration::from_secs(3);
const DEFAULT_AUDIT_ROWS: usize = 20;
const MAX_AUDIT_ROWS: usize = 500;
const CONTENT_PREVIEW_CHARS: usize = 120;
// A command may use the connection's maximum 600-second timeout; leave time to report its outcome.
const AI_REQUEST_TIMEOUT_SECS: u64 = 720;
const ADMIN_REQUEST_TIMEOUT_SECS: u64 = 70;
use warden_core::MCP_PROTOCOL_VERSION;
const MCP_INITIALIZE_ID: u64 = 1;
const MCP_TOOL_ID: u64 = 2;

/// The loopback client never follows redirects or proxies: credentials stay with this gateway.
fn call(port: u16, method: &str, path: &str, body: Option<Value>, auth: &Auth) -> Result<Value> {
    let timeout = if matches!(auth, Auth::Token) {
        AI_REQUEST_TIMEOUT_SECS
    } else {
        ADMIN_REQUEST_TIMEOUT_SECS
    };
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(timeout))
        .build()?;
    let mut request = client.request(method.parse()?, format!("http://127.0.0.1:{port}{path}"));
    match auth {
        Auth::Token => {
            let token = std::env::var("WARDEN_TOKEN").unwrap_or_default();
            ensure!(
                !token.is_empty(),
                "The WARDEN_TOKEN environment variable is not set (issue a token in the Warden app)"
            );
            request = request
                .bearer_auth(token)
                .header("X-Warden-Via", "cli")
                .header("MCP-Protocol-Version", MCP_PROTOCOL_VERSION)
                .header("Accept", "application/json, text/event-stream");
        }
        Auth::Session(session) => request = request.header("X-Warden-Session", session),
        Auth::None => {}
    }
    if let Some(body) = body {
        ensure!(
            serde_json::to_vec(&body)?.len() <= warden_core::MAX_BODY,
            "The request is larger than 1 MB"
        );
        request = request.json(&body);
    }
    let response = request.send().map_err(|e| {
        if e.is_connect() {
            anyhow::anyhow!("The gateway is not running (127.0.0.1:{port}): {e}")
        } else {
            anyhow::anyhow!("The request to the gateway failed: {e}")
        }
    })?;
    let status = response.status();
    if status == reqwest::StatusCode::ACCEPTED {
        return Ok(Value::Null);
    }
    let value: Value = response.json()?;
    ensure!(
        status.is_success(),
        "{}",
        value["error"]["message"]
            .as_str()
            .or_else(|| value["error"].as_str())
            .unwrap_or("The request to the gateway failed")
    );
    Ok(value)
}

/// JSON-RPC errors must fail the CLI even when HTTP itself succeeded.
fn rpc(port: u16, method: &str, params: Value, id: Option<u64>) -> Result<Value> {
    let mut body = json!({"jsonrpc":"2.0","method":method,"params":params});
    if let Some(id) = id {
        body["id"] = json!(id);
    }
    let value = call(port, "POST", "/mcp", Some(body), &Auth::Token)?;
    if id.is_none() {
        return Ok(Value::Null);
    }
    ensure!(
        value["jsonrpc"] == "2.0" && value["id"] == json!(id),
        "The MCP reply is not valid"
    );
    if let Some(error) = value.get("error") {
        bail!(
            "{}",
            error["message"]
                .as_str()
                .unwrap_or("The MCP request failed")
        );
    }
    value
        .get("result")
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("The MCP reply has no result"))
}

/// Each CLI invocation is a short MCP client session; task labels travel as JSON, preserving Unicode.
fn call_tool(port: u16, name: &str, mut args: Value) -> Result<Value> {
    for (key, var) in [("task_id", "WARDEN_TASK_ID"), ("task", "WARDEN_TASK")] {
        if let Ok(value) = std::env::var(var) {
            args[key] = json!(value.replace(['\r', '\n'], " "));
        }
    }
    let init = rpc(
        port,
        "initialize",
        json!({"protocolVersion":MCP_PROTOCOL_VERSION,"capabilities":{},"clientInfo":{"name":"warden-cli","version":env!("CARGO_PKG_VERSION")}}),
        Some(MCP_INITIALIZE_ID),
    )?;
    ensure!(
        init["protocolVersion"] == MCP_PROTOCOL_VERSION,
        "The MCP version of the gateway is not compatible; update Warden"
    );
    rpc(port, "notifications/initialized", json!({}), None)?;
    let result = rpc(
        port,
        "tools/call",
        json!({"name":name,"arguments":args}),
        Some(MCP_TOOL_ID),
    )?;
    if result["isError"] == true {
        let reason = result["structuredContent"]["error"]
            .as_str()
            .or_else(|| result["content"][0]["text"].as_str())
            .unwrap_or("The tool call failed");
        // Scripts and AI tools driving the CLI need the same next step the MCP caller gets.
        match result["structuredContent"]["hint"].as_str() {
            Some(hint) => bail!("{reason}\n{hint}"),
            None => bail!("{reason}"),
        }
    }
    // The CLI's existing JSON output is stable: MCP wraps connection arrays, but object
    // results (including Redis's `result` field and audit warnings) must stay intact.
    let structured = result
        .get("structuredContent")
        .ok_or_else(|| anyhow::anyhow!("The MCP reply has no structured result"))?;
    if name == "list_connections" {
        ensure!(
            structured["result"].is_array(),
            "The MCP connection list is not valid"
        );
        Ok(structured["result"].clone())
    } else {
        Ok(structured.clone())
    }
}
/// Terminal prompt with echo off; a non-terminal stdin (scripts, tests) still reads the line.
fn read_password(prompt: &str) -> Result<String> {
    eprint!("{prompt}");
    std::io::stderr().flush()?;
    warden_core::platform::set_echo(false);
    let mut line = String::new();
    let read = std::io::stdin().read_line(&mut line);
    warden_core::platform::set_echo(true);
    eprintln!();
    read?;
    Ok(line.trim_end_matches(['\r', '\n']).to_string())
}
const SECONDS_PER_MINUTE: u64 = 60;
fn status_report(port: u16) -> Result<()> {
    let s = call(port, "GET", "/api/admin/status", None, &Auth::None)?;
    let text = |k: &str| s[k].as_str().unwrap_or("").to_string();
    let service = match text("service").as_str() {
        "launchd" => "background service",
        // 网关在 Warden 界面程序的进程里：界面退出它就停。
        "app" => "inside the Warden app",
        _ => "started manually",
    };
    println!(
        "Gateway: online  127.0.0.1:{port}  version {} ({})",
        text("version"),
        text("backend")
    );
    println!(
        "Vault: {}",
        if s["initialized"] != true {
            "not set up"
        } else if s["unlocked"] == true {
            "unlocked"
        } else {
            "locked (AI requests are refused; unlock it in the app)"
        }
    );
    println!("Run mode: {service}");
    println!("Data directory: {}", text("dataDir"));
    if let Some(seconds) = s["uptimeSeconds"].as_u64() {
        println!("Uptime: {} minutes", seconds / SECONDS_PER_MINUTE);
    }
    Ok(())
}
/// `audit [--limit N] [--all] [--follow]`: the same records as the App's audit page, for people who
/// live in a terminal. Admin data stays behind the master password; the AI token cannot read it.
/// Follow mode reads by revision, so a row that finishes after being shown as pending is printed
/// again with its outcome, and bursts larger than one page are drained page by page.
fn audit_report(port: u16, args: &[String]) -> Result<()> {
    let mut limit = DEFAULT_AUDIT_ROWS;
    let mut follow = false;
    let mut actor = "ai";
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--follow" | "-f" => follow = true,
            "--all" => actor = "all",
            "--limit" | "-n" => {
                i += 1;
                limit = args
                    .get(i)
                    .and_then(|v| v.parse().ok())
                    .filter(|v| (1..=MAX_AUDIT_ROWS).contains(v))
                    .ok_or_else(|| anyhow::anyhow!("--limit must be from 1 to {MAX_AUDIT_ROWS}"))?;
            }
            other => bail!("Unknown option: {other}"),
        }
        i += 1;
    }
    let password = read_password("Master password: ")?;
    let unlocked = call(
        port,
        "POST",
        "/api/admin/unlock",
        Some(json!({"password":password})),
        &Auth::None,
    )?;
    let auth = Auth::Session(unlocked["session"].as_str().unwrap_or("").to_string());
    let page = call(
        port,
        "GET",
        &format!("/api/admin/audit?limit={limit}&actor={actor}"),
        None,
        &auth,
    )?;
    let mut items: Vec<&Value> = page["items"]
        .as_array()
        .map(|a| a.iter().collect())
        .unwrap_or_default();
    items.reverse();
    let mut shown: std::collections::HashSet<i64> = std::collections::HashSet::new();
    let mut cursor: i64 = 0;
    for item in &items {
        print_audit_line(item, false);
        shown.insert(item["id"].as_i64().unwrap_or(0));
        cursor = cursor.max(item["rev"].as_i64().unwrap_or(0));
    }
    if !follow {
        return Ok(());
    }
    loop {
        std::thread::sleep(FOLLOW_INTERVAL);
        loop {
            let batch = call(
                port,
                "GET",
                &format!(
                    "/api/admin/audit-changes?after={cursor}&limit={MAX_AUDIT_ROWS}&actor={actor}"
                ),
                None,
                &auth,
            )?;
            let changes = batch["items"].as_array().cloned().unwrap_or_default();
            for item in &changes {
                let id = item["id"].as_i64().unwrap_or(0);
                print_audit_line(item, !shown.insert(id));
                cursor = cursor.max(item["rev"].as_i64().unwrap_or(0));
            }
            if changes.len() < MAX_AUDIT_ROWS {
                break;
            }
        }
    }
}
/// Keep waiting, execution and outcome labels distinct in terminal audit reports.
fn audit_status_label(status: &str) -> &'static str {
    match status {
        "ok" => "ok",
        "denied" => "denied",
        "awaiting_approval" => "awaiting approval",
        "error" => "failed",
        "pending" => "running",
        "unknown" => "result unknown",
        _ => "unexpected",
    }
}
/// `update` marks a row already printed as pending whose outcome has now arrived.
fn print_audit_line(item: &Value, update: bool) {
    let text = |k: &str| item[k].as_str().unwrap_or("");
    let time = chrono::DateTime::parse_from_rfc3339(text("ts"))
        .map(|t| {
            t.with_timezone(&chrono::Local)
                .format("%m-%d %H:%M:%S")
                .to_string()
        })
        .unwrap_or_else(|_| text("ts").to_string());
    let status = if text("status") == "ok" && text("outcome") == "no_match" {
        "no match"
    } else if text("outcome") == warden_core::connectors::EXIT_NONZERO_OUTCOME {
        "non-zero exit"
    } else {
        audit_status_label(text("status"))
    };
    let content: String = text("content")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(CONTENT_PREVIEW_CHARS)
        .collect();
    let who = [text("client"), text("via"), text("connection")]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" · ");
    let task = text("taskTitle");
    println!(
        "{time}  {}{status}  {who}{}  {content}",
        if update { "↺ " } else { "" },
        if task.is_empty() {
            String::new()
        } else {
            format!("  [{task}]")
        }
    );
    if text("status") != "ok" && !text("message").is_empty() {
        println!("                 ↳ {}", text("message"));
    }
}
/// Where the gateway that runs without the app can be downloaded.
#[cfg(not(feature = "standalone"))]
const STANDALONE_DOWNLOADS: &str = "https://github.com/dushuning/warden/releases";
/// The two commands that need the gateway itself; the client-only build does not list them.
#[cfg(feature = "standalone")]
const STANDALONE_HELP: &str = "warden-gateway serve [port]\nwarden-gateway service <install|uninstall|start|stop|restart|status>\n";
#[cfg(not(feature = "standalone"))]
const STANDALONE_HELP: &str = "";
fn run() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map(String::as_str).unwrap_or("help");
    let default_port = warden_core::configured_port();
    let port = if command == "serve" {
        args.iter()
            .skip(1)
            .find_map(|s| s.parse::<u16>().ok())
            .unwrap_or(default_port)
    } else {
        default_port
    };
    match command {
        #[cfg(feature = "standalone")]
        "serve" => warden_core::server::serve(
            warden_core::data_dir(),
            port,
            warden_core::server::Host::Standalone,
        ),
        #[cfg(feature = "standalone")]
        "service" => {
            let dir = warden_core::data_dir();
            let action = args.get(1).map(String::as_str).unwrap_or("status");
            let result = if action == "install" {
                warden_core::service::install(&dir, port, false)?
            } else {
                warden_core::service::control(action, port)?
            };
            println!("{}", serde_json::to_string_pretty(&result)?);
            Ok(())
        }
        // The command line shipped next to the app is a client only: the gateway already runs
        // inside the app, and a second copy of it here would double the size of the package.
        #[cfg(not(feature = "standalone"))]
        "serve" | "service" => bail!(
            "This build of warden-gateway is the client that ships with the Warden app, so it has no `{command}` command: the gateway runs inside the app. To run a gateway without the app, download the standalone gateway from {STANDALONE_DOWNLOADS}"
        ),
        "status" => status_report(port),
        "audit" => audit_report(port, &args),
        "ls" => {
            println!(
                "{}",
                serde_json::to_string_pretty(&call_tool(port, "list_connections", json!({}))?)?
            );
            Ok(())
        }
        "check" => {
            ensure!(
                args.len() >= 3,
                "Usage: warden-gateway check <connection> <SQL or command>"
            );
            // check_policy resolves the actual connection type; no extra list call or client-side catalog is needed.
            let result = call_tool(
                port,
                "check_policy",
                json!({"connection":args[1],"command":args[2..].join(" ")}),
            )?;
            println!("{}", serde_json::to_string_pretty(&result)?);
            Ok(())
        }
        "sql" | "mysql" | "mariadb" | "postgres" | "sqlserver" | "sqlite" | "clickhouse"
        | "mongodb" | "elasticsearch" | "opensearch" | "http" | "redis" | "ssh" => {
            ensure!(
                args.len() >= 3,
                "Usage: warden-gateway {command} <connection> <SQL or command>"
            );
            let kind = if command == "sql" { "mysql" } else { command };
            let mut body = json!({"connection":args[1]});
            body[warden_core::catalog::command_field(kind)] = json!(args[2..].join(" "));
            println!(
                "{}",
                serde_json::to_string_pretty(&call_tool(
                    port,
                    &warden_core::catalog::tool_name(kind),
                    body
                )?)?
            );
            Ok(())
        }
        "--version" => {
            println!("Warden {} (Rust)", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        "help" | "--help" => {
            println!(
                "{}warden-gateway status                      whether the gateway is online and the vault unlocked\nwarden-gateway audit [--limit N] [--all] [--follow]   show audit records (needs the master password; AI events only by default)\nwarden-gateway ls\nwarden-gateway check <connection> <SQL or command>   dry run: returns allowed / requiresApproval as JSON, runs nothing\nwarden-gateway <sql|mysql|mariadb|postgres|sqlite|clickhouse|mongodb|elasticsearch|opensearch|redis|ssh> <connection> <command>\nEnvironment: WARDEN_TOKEN (token), WARDEN_PORT (port), WARDEN_TASK_ID / WARDEN_TASK (optional task id and one-line description, used to group the audit log)",
                STANDALONE_HELP
            );
            Ok(())
        }
        _ => bail!("Unknown command: {command}"),
    }
}
fn main() {
    if let Err(e) = run() {
        warden_core::log("gateway_failed", &format!("{e:#}"));
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn audit_labels_distinguish_approval_from_failures() {
        assert_eq!(audit_status_label("awaiting_approval"), "awaiting approval");
        assert_eq!(audit_status_label("ok"), "ok");
        assert_eq!(audit_status_label("error"), "failed");
        assert_eq!(audit_status_label("pending"), "running");
    }
}

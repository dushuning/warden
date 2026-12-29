//! HTTP/MCP share the same authorization path; the mutex protects vault mutations, never remote I/O.
use crate::{
    audit::Audit, connectors, now, policy, reasons, settings::Settings, text, vault::Vault,
};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tiny_http::{Header, Request, Response, StatusCode};
const SECRET_FIELDS: &[&str] = &["password", "privateKey", "passphrase"];
const EDITABLE_FIELDS: &[&str] = &[
    "name",
    "type",
    "host",
    "port",
    "username",
    "database",
    "tls",
    "filePath",
    "authDatabase",
    "readonly",
    "maskSecrets",
    WRITE_APPROVAL_FIELD,
    GROUP_FIELD,
    "timeoutSecs",
    "description",
    "environment",
    "via",
    policy::EXTRA_COMMANDS,
    policy::SSH_UNRESTRICTED,
    "deniedPaths",
    "allowSudo",
    "basePath",
    "authHeader",
    "httpPaths",
    crate::sql_rules::DENIED_TABLES,
    crate::sql_rules::DENIED_COLUMNS,
    "password",
    "privateKey",
    "passphrase",
];
/// Fields that decide where a connection's saved secrets are sent, and over what channel.
const DESTINATION_FIELDS: &[&str] = &["type", "host", "port", "via", "tls"];
/// Body field carrying the master password that confirms such a change.
const MOVE_CONFIRMATION_FIELD: &str = "masterPassword";
/// Lets the desktop UI tell "ask for the master password" apart from an ordinary rejection.
const MASTER_REQUIRED_CODE: &str = "master_required";
/// The confirmation was given but did not verify; the UI keeps its prompt open on this one and
/// treats every other failure as belonging to the save or test itself.
const MASTER_REJECTED_CODE: &str = "master_rejected";
/// Error code of a request refused only because the vault is locked.
const LOCKED_CODE: &str = "locked";
const HTTP_WORKERS: usize = 8;
const MAX_FAILURES: u32 = 5;
const KEYCHAIN_RETRY_INTERVAL: Duration = Duration::from_secs(30);
const BLOCK_DURATION: Duration = Duration::from_secs(5 * 60);
const HANDOVER_DELAY: Duration = Duration::from_millis(300);
/// 自动锁定检查间隔：锁屏后最多几秒内锁定。
const MAINTENANCE_TICK: Duration = Duration::from_secs(3);
/// 审计清理间隔（按清醒时间计）；日志在每次维护检查时按大小轮转。
const UPKEEP_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
const LOG_KEEP: usize = 2;
const MAX_TOKEN_DAYS: u64 = 3650;
/// 任务规则随 MCP 握手下发：Claude Code 等会把服务器 instructions 放进上下文，比只靠参数描述可靠。
const MCP_INSTRUCTIONS: &str = "When a tool returns a refusal such as policy_denied or out_of_scope, it is a permission limit and not a mistake in the command: read the returned hint and continue in a way that is allowed (for example split it into several commands, or use a query or an allowed command instead), or tell the user that the permission needs adjusting; do not retry it unchanged. Pass task_id and task with every Warden tool call. Group calls by the goal the user wants to reach, not by step or by how similar the text is. You generate task_id (for example t_ plus a random suffix). Everything under one goal keeps the same id: discovering connections, queries across connections or tools, diagnosis, changes, retries after a failure, changes of approach and verifying the result. Do not change the id because you switch connection or tool, move to the next phase, or the user asks a follow-up. Start a new id only when the user raises a new goal that could be delivered on its own, or starts separate work after the previous one has finished; different goals must not share an id even when they use the same connection or similar SQL. When working on several goals in parallel, keep an id for each and reuse it when you return to that goal. When it is unclear, decide from the context of the conversation; do not split on a time gap or a change of wording alone, and do not treat a whole conversation as one task. task is one sentence that sums up the goal of the user (within 60 characters), in the language the user is writing in, for example \"Find out why orders are duplicated\" and not \"Query the orders table\"; when your understanding changes, update task and keep task_id, and the audit log shows the latest wording. For example, checking MySQL, Redis and SSH logs to find out why orders are duplicated, then fixing and verifying it, is all one task; totalling the sales of this month separately needs a new id. Both fields are your own description, used only to group the audit log. They are not a client session id and do not affect permissions or approval.";
const TASK_ID_DESCRIPTION: &str = "A task id you generate for the goal of the user (for example t_ plus a random suffix). Reuse it for everything under the same goal: queries, other tools or connections, diagnosis, changes, retries, changes of approach, verification and follow-up questions; start a new one only for a separate new goal. Keep an id per goal when working in parallel and reuse it when you return. Do not group by time or text similarity alone, and do not use one id for a whole conversation. Used only for the audit log; it does not affect permissions or approval.";
const TASK_TITLE_DESCRIPTION: &str = "One sentence that sums up the overall goal of the user (within 60 characters), in the language the user is writing in, for example \"Find out why orders are duplicated\" and not a single step such as \"Query the orders table\". Pass it with every call; update the title when your understanding changes, but keep the task_id of the same goal. Used only to group the audit log; it does not mean the work is done and does not affect permissions.";
struct State {
    // Monotonic service lifetime survives UI reconnects and ignores wall-clock changes.
    started_at: Instant,
    limits: crate::limits::Limits,
    ai_capacity: crate::limits::AiCapacity,
    approvals: crate::approvals::Queue,
    vault: Vault,
    // Shared outside the state lock so audit searches can run without blocking AI requests.
    audit: Arc<Audit>,
    settings: Settings,
    sleeping: bool,
    sessions: HashSet<String>,
    failures: u32,
    blocked: Option<Instant>,
    mode: String,
    /// Where the bundled CLI lives when it is not this process (embedded gateway).
    cli: Option<PathBuf>,
    auth_epoch: u64,
    keychain_busy: bool,
    keychain_last_attempt: Option<Instant>,
    /// When a valid token last made a request; the desktop shows "the AI is at work" from it.
    last_ai_request: Option<Instant>,
    /// Secret known only to the desktop shell that hosts this gateway; `None` when standalone.
    shell_key: Option<String>,
}
/// What an admin request presented about itself. Kept together so routes cannot read one
/// credential and forget that the other exists.
#[derive(Default)]
struct Caller<'a> {
    session: &'a str,
    /// Proof that the request was forwarded by the desktop shell, not sent by another process.
    shell_key: &'a str,
}
type Shared = Arc<Mutex<State>>;
/// A request turned away because every AI slot is busy can try again this soon.
const AI_CAPACITY_RETRY_SECS: u64 = 1;
/// Machine-readable error codes let AI clients and scripts branch without parsing Chinese text.
#[derive(Debug)]
struct ApiError {
    status: u16,
    code: &'static str,
    message: String,
    /// Seconds the caller should wait; becomes the `Retry-After` header on 429.
    retry_after: Option<u64>,
    /// What the caller can do instead. Kept apart from `message` so audit records and people
    /// still read the plain reason, while the AI gets a next step rather than a dead end.
    hint: Option<String>,
    /// The specific cause as a code and its values, when the failing site reported one. `code`
    /// above stays the coarse class clients branch on; this is what the interface translates.
    reason: Option<reasons::Reason>,
}
impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for ApiError {}
impl ApiError {
    fn new(status: u16, code: &'static str, reason: reasons::Reason) -> Self {
        Self {
            status,
            code,
            message: reason.message.clone(),
            retry_after: None,
            hint: None,
            reason: Some(reason),
        }
    }
    fn retry_after(mut self, seconds: u64) -> Self {
        self.retry_after = Some(seconds);
        self
    }
    fn hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }
}
/// Generic codes by status; sites that know a more specific cause use `coded`.
fn default_code(status: u16) -> &'static str {
    match status {
        400 => "bad_request",
        401 => "unauthorized",
        403 => "forbidden",
        404 => "not_found",
        413 => "payload_too_large",
        415 => "unsupported_media_type",
        423 => "locked",
        429 => "rate_limited",
        502 => "execution_failed",
        503 => "service_unavailable",
        _ => "error",
    }
}
fn error<T>(status: u16, reason: reasons::Reason) -> Result<T> {
    coded(status, default_code(status), reason)
}
fn coded<T>(status: u16, code: &'static str, reason: reasons::Reason) -> Result<T> {
    Err(ApiError::new(status, code, reason).into())
}
fn status(e: &anyhow::Error) -> u16 {
    e.downcast_ref::<ApiError>()
        .map(|e| e.status)
        .unwrap_or(400)
}
fn code(e: &anyhow::Error) -> &'static str {
    e.downcast_ref::<ApiError>()
        .map(|e| e.code)
        .unwrap_or_else(|| default_code(400))
}
/// The specific cause, whether the site wrapped it in an `ApiError` or let it propagate bare.
fn reason(e: &anyhow::Error) -> Option<&reasons::Reason> {
    e.downcast_ref::<ApiError>()
        .and_then(|e| e.reason.as_ref())
        .or_else(|| reasons::of(e))
}
/// Records how a request ended: the English sentence for people reading the raw log, and the
/// reason code with its values so the interface can show it in the user's language.
fn describe_outcome(event: &mut Value, e: &anyhow::Error) {
    match reason(e) {
        Some(reason) => note_reason(event, reason),
        None => event["message"] = json!(e.to_string()),
    }
}
/// The same record for an outcome that is not an error on its way out (a result note, a refusal
/// decided here).
fn note_reason(event: &mut Value, reason: &reasons::Reason) {
    event["message"] = json!(reason.message);
    event["reason"] = json!(reason.code);
    event["params"] = Value::Object(reason.params.clone());
}
fn hint(e: &anyhow::Error) -> Option<&str> {
    e.downcast_ref::<ApiError>().and_then(|e| e.hint.as_deref())
}
/// An error that also tells the AI how to proceed.
fn hinted<T>(status: u16, code: &'static str, reason: reasons::Reason, hint: &str) -> Result<T> {
    Err(ApiError::new(status, code, reason).hint(hint).into())
}
fn retry_after(e: &anyhow::Error) -> Option<u64> {
    e.downcast_ref::<ApiError>().and_then(|e| e.retry_after)
}
/// Error body shared by HTTP and MCP so both audiences see the same code and text.
/// The body for a refusal decided before a request reaches any handler.
fn reason_body(reason: &reasons::Reason) -> Value {
    json!({"error":reason.message,"reason":reason.code,"params":reason.params})
}
fn error_body(e: &anyhow::Error) -> Value {
    let mut value = json!({"error":format!("{e:#}"),"code":code(e)});
    if let Some(reason) = reason(e) {
        value["reason"] = json!(reason.code);
        value["params"] = Value::Object(reason.params.clone());
    }
    if let Some(seconds) = retry_after(e) {
        value["retryAfterSecs"] = json!(seconds);
    }
    if let Some(hint) = hint(e) {
        value["hint"] = json!(hint);
    }
    value
}
fn public(mut c: Value) -> Value {
    for field in SECRET_FIELDS {
        let has = !text(&c, field).is_empty();
        c.as_object_mut().unwrap().remove(*field);
        let mut chars = field.chars();
        let key = format!(
            "has{}{}",
            chars.next().unwrap().to_uppercase(),
            chars.as_str()
        );
        c[key] = json!(has);
    }
    c
}
/// Tokens without expiresAt never expire (older vaults and the 「永久」 option); a malformed date fails closed.
fn expired(t: &Value) -> bool {
    match t.get("expiresAt") {
        None | Some(Value::Null) => false,
        Some(v) => v
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .is_none_or(|at| at <= chrono::Utc::now()),
    }
}
/// 签发和续期共用：不传为永久，否则从现在起算若干天（1–3650）。
fn expires_at(body: &Value) -> Result<Value> {
    if let Some(value) = body.get("expiresAt").filter(|v| !v.is_null()) {
        ensure!(
            body["expiresInDays"].is_null(),
            reasons::token_expiry_both()
        );
        let raw = value
            .as_str()
            .ok_or_else(|| anyhow::anyhow!(reasons::token_expiry_format()))?;
        let at = chrono::DateTime::parse_from_rfc3339(raw)?;
        let now = chrono::Utc::now();
        ensure!(
            at > now && at <= now + chrono::Duration::days(MAX_TOKEN_DAYS as i64),
            reasons::token_expiry_range()
        );
        return Ok(json!(
            at.with_timezone(&chrono::Utc)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        ));
    }
    match &body["expiresInDays"] {
        Value::Null => Ok(Value::Null),
        days => {
            let days = days
                .as_u64()
                .filter(|d| (1..=MAX_TOKEN_DAYS).contains(d))
                .ok_or_else(|| anyhow::anyhow!(reasons::token_validity_invalid()))?;
            Ok(json!(
                (chrono::Utc::now() + chrono::Duration::days(days as i64))
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            ))
        }
    }
}
fn usable(t: &Value) -> bool {
    t["revoked"] != true && t["disabled"] != true && !expired(t)
}
/// The connection itself, or a jump host on its way, that the administrator has switched off.
/// A disabled jump host blocks everything behind it: reaching those still means going through
/// the machine the administrator asked the AI to leave alone.
fn disabled_hop<'a>(c: &'a Value, all: &'a [Value]) -> Option<&'a Value> {
    let mut current = c;
    // Saved chains are already validated to be acyclic and short; the bound only keeps a
    // hand-edited vault from looping here.
    for _ in 0..=policy::MAX_JUMP_DEPTH {
        if current["disabled"] == true {
            return Some(current);
        }
        let via = text(current, "via");
        if via.is_empty() {
            return None;
        }
        current = all.iter().find(|next| text(next, "id") == via)?;
    }
    None
}
fn public_token(mut token: Value) -> Value {
    token["expired"] = json!(expired(&token));
    token["hasSecret"] = json!(!text(&token, "secret").is_empty());
    token.as_object_mut().unwrap().remove("secret");
    token.as_object_mut().unwrap().remove("hash");
    token
}
/// Where the vault keeps the settings that decide what the AI may do. settings.json is a plain
/// file that any program of this user can rewrite, the AI's shell included; the copy in here is
/// encrypted and authenticated, so only an unlocked admin session can change it.
const SEALED_SETTINGS: &str = "settings";
const SEALED_WRITE_APPROVAL: &str = "requireWriteApproval";

/// After an unlock, "writes need a person's approval" is whatever the vault says. Before this the
/// switch was read from settings.json at start-up: editing that file turned approval off at the
/// next launch, with nothing in the audit. The file's value is now only what a locked gateway
/// reports and what a vault that has never stored the switch starts from.
fn adopt_sealed_settings(s: &mut State) {
    let Some(sealed) = s.vault.data[SEALED_SETTINGS][SEALED_WRITE_APPROVAL].as_bool() else {
        // First unlock since the switch moved: there is nothing better to start from than the
        // file, so its value is sealed once and never taken from there again.
        if let Err(e) = seal_write_approval(s, s.settings.require_write_approval) {
            crate::log("settings_seal_failed", &format!("{e:#}"));
        }
        return;
    };
    if sealed == s.settings.require_write_approval {
        return;
    }
    crate::log(
        "settings_file_overruled",
        &format!(
            "requireWriteApproval file={} vault={sealed}",
            s.settings.require_write_approval
        ),
    );
    s.settings.require_write_approval = sealed;
    // A damaged file used to mean "approval forced on"; that sentence would now be untrue.
    s.settings.load_warning = Some(reasons::settings_file_overruled());
    // Somebody other than Warden changed the file (or it was damaged): leave a trace where the
    // user looks. Written after the fact, like every admin record; a failure only reaches the log.
    admin_record(
        &s.audit,
        "settings_file_overruled",
        &Value::Null,
        reasons::settings_file_overruled(),
    );
    // Put the file back in step so the next start does not report the same difference again.
    if let Err(e) = crate::settings::save(&s.vault.dir, &s.settings) {
        crate::log("settings_save_failed", &e.to_string());
    }
}
/// Fields of the SSH permission model before `policy::SshAccess`.
const RETIRED_SSH_FIELDS: &[&str] = &[
    "sshPolicy",
    "commandAllowlist",
    "sudoServices",
    "configPaths",
];
/// What the migration took out of force, kept on the connection so that the interface can say
/// what changed and offer the old command list back as extra commands. Nothing reads it to decide
/// anything.
const SSH_RETIRED_FIELD: &str = "sshRetired";
/// Rewrites SSH connections saved under the earlier permission model into the current one. Runs
/// on every unlock and does nothing once no connection carries the old fields.
///
/// The earlier model had three command modes, a list of sudo-managed services and a list of
/// allowed directories. Two of the modes carry over unchanged:
/// - view only → read-only;
/// - unrestricted → unrestricted.
///
/// The rest has no counterpart, and the rule for each is "never leave the AI with more than the
/// user had agreed to without the user seeing it":
/// - a custom command list (it replaced the view commands) → read-only. Writes it allowed are
///   gone; the view commands it did not list are now available. The list is kept, out of force.
/// - an empty custom list meant "refuse everything" → read-only *and disabled*, so that it
///   still runs nothing until someone looks.
/// - sudo-managed services → out of force, kept for reference.
/// - allowed directories were a restriction, so dropping them widens what can be reached →
///   the connection is disabled until someone has reviewed it.
///
/// Each changed connection gets an audit record and a note the interface shows on it.
fn migrate_ssh_access(s: &mut State) {
    let mut data = s.vault.data.clone();
    let mut records: Vec<(Value, reasons::Reason)> = Vec::new();
    for c in data["connections"].as_array_mut().into_iter().flatten() {
        let carries_old = RETIRED_SSH_FIELDS.iter().any(|field| !c[*field].is_null());
        // Older still: saved before the mode field existed, when a connection that was not
        // read-only ran anything. In the current model "not read-only" is always spelled out by
        // one of the two access fields, so a connection with neither is one of those.
        let predates_modes = c["readonly"] != true
            && c[policy::SSH_UNRESTRICTED] != true
            && c[policy::EXTRA_COMMANDS].is_null();
        if c["type"] != "ssh" || !(carries_old || predates_modes) {
            continue;
        }
        let list = |field: &str| c[field].as_array().cloned().unwrap_or_default();
        let (commands, services, directories) = (
            list("commandAllowlist"),
            list("sudoServices"),
            list("configPaths"),
        );
        // Read the old fields the way the old check did: restricted when the flag was set or the
        // mode was the custom list; a custom list when the mode said so or a list was present.
        let was_restricted =
            c["readonly"].as_bool().unwrap_or(false) || c["sshPolicy"] == "allowlist";
        let had_custom_list =
            was_restricted && (c["sshPolicy"] == "allowlist" || !commands.is_empty());
        let mut retired = serde_json::Map::new();
        let mut disable = false;
        if had_custom_list {
            retired.insert("commands".into(), json!(commands));
            if commands.is_empty() {
                disable = true;
                records.push((c.clone(), reasons::event_ssh_empty_list_disabled()));
            } else {
                records.push((
                    c.clone(),
                    reasons::event_ssh_custom_list_retired(commands.len()),
                ));
            }
        }
        if !services.is_empty() {
            retired.insert("sudoServices".into(), json!(services));
            records.push((
                c.clone(),
                reasons::event_ssh_sudo_services_retired(services.len()),
            ));
        }
        if !directories.is_empty() {
            retired.insert("configPaths".into(), json!(directories));
            disable = true;
            records.push((
                c.clone(),
                reasons::event_ssh_directories_retired(directories.len()),
            ));
        }
        let fields = c.as_object_mut().unwrap();
        for field in RETIRED_SSH_FIELDS {
            fields.remove(*field);
        }
        fields.remove(policy::EXTRA_COMMANDS);
        if was_restricted {
            fields.remove(policy::SSH_UNRESTRICTED);
        } else {
            fields.insert(policy::SSH_UNRESTRICTED.into(), json!(true));
        }
        fields.insert("readonly".into(), json!(was_restricted));
        if disable {
            fields.insert("disabled".into(), json!(true));
        }
        if !retired.is_empty() {
            fields.insert(SSH_RETIRED_FIELD.into(), Value::Object(retired));
        }
    }
    if data == s.vault.data {
        return;
    }
    // Until this is written the old fields are still in the vault and the check, which no longer
    // reads them, treats those connections as read-only: failing here narrows, never widens.
    if let Err(e) = s.vault.commit(data) {
        crate::log("ssh_access_migration_failed", &format!("{e:#}"));
        return;
    }
    for (connection, what) in records {
        crate::log("ssh_access_migrated", text(&connection, "id"));
        admin_record(&s.audit, "connection_migrated", &connection, what);
    }
}
fn seal_write_approval(s: &mut State, required: bool) -> Result<()> {
    let mut data = s.vault.data.clone();
    data[SEALED_SETTINGS][SEALED_WRITE_APPROVAL] = json!(required);
    s.vault.commit(data)
}
/// Every way of unlocking ends here, which is why the sealed settings are taken up here: no
/// route can hand out a session while the switch still holds what the file said.
fn session(s: &mut State) -> Value {
    adopt_sealed_settings(s);
    migrate_ssh_access(s);
    let token = crate::random_token();
    s.sessions.insert(token.clone());
    json!({"ok":true,"session":token})
}
/// Saving is best-effort: a denied Keychain write must not undo successful vault creation or unlock.
fn remember_master(s: &State, body: &Value, result: &mut Value) {
    if body["remember"] == true
        && let Err(e) = crate::keychain::account(&s.vault.dir)
            .and_then(|account| crate::keychain::save(&account, text(body, "password")))
    {
        crate::log("keychain_save_failed", &e.to_string());
        result["warning"] = json!(reasons::from_error(&e));
    }
}
/// The stored Instant is a deadline, not the start of a second blocking interval.
fn master_blocked(deadline: Option<Instant>, now: Instant) -> bool {
    deadline.is_some_and(|until| now < until)
}
/// Whether the desktop shell hosting this gateway forwarded the request. A standalone gateway
/// has no shell, so nothing qualifies. Compared in constant time: the key is a bearer secret.
fn from_shell(s: &State, caller: &Caller) -> bool {
    s.shell_key.as_deref().is_some_and(|key| {
        key.len() == caller.shell_key.len()
            && openssl::memcmp::eq(key.as_bytes(), caller.shell_key.as_bytes())
    })
}
/// A person asked for the lock, from the page (with a session) or from the tray (the shell).
fn lock_by_administrator(s: &mut State, origin: &str) {
    s.auth_epoch += 1;
    s.vault.cancel_handover();
    s.vault.lock();
    s.sessions.clear();
    crate::log("vault_locked", origin);
}
/// What the desktop shows next to "gateway online". Only for a logged-in session: the status
/// route itself needs none, and when the AI works is nobody else's business.
const AI_RECENT_SECONDS: u64 = 15;
fn ai_activity(s: &State) -> Value {
    let recent = s
        .last_ai_request
        .is_some_and(|at| at.elapsed().as_secs() < AI_RECENT_SECONDS);
    json!({"active":s.ai_capacity.active(),"recent":recent})
}
/// Unauthenticated loopback callers cannot repeatedly prompt macOS or unlock an already open vault.
fn keychain_request_allowed(
    unlocked: bool,
    busy: bool,
    blocked: Option<Instant>,
    last: Option<Instant>,
    now: Instant,
) -> Result<()> {
    if unlocked {
        return error(409, reasons::keychain_already_unlocked());
    }
    if busy {
        return error(409, reasons::keychain_busy());
    }
    let retry = if let Some(until) = blocked.filter(|_| master_blocked(blocked, now)) {
        until.saturating_duration_since(now)
    } else if let Some(attempt) =
        last.filter(|t| now.saturating_duration_since(*t) < KEYCHAIN_RETRY_INTERVAL)
    {
        KEYCHAIN_RETRY_INTERVAL.saturating_sub(now.saturating_duration_since(attempt))
    } else {
        return Ok(());
    };
    crate::log(
        "keychain_unlock_throttled",
        &format!("retry_after_secs={}", retry.as_secs() + 1),
    );
    Err(
        ApiError::new(429, "rate_limited", reasons::keychain_rate_limited())
            .retry_after(retry.as_secs() + 1)
            .into(),
    )
}
fn master(s: &mut State, password: &str, unlock: bool) -> Result<()> {
    ensure!(
        !master_blocked(s.blocked, Instant::now()),
        reasons::master_blocked()
    );
    let result = if unlock {
        s.vault.unlock(password)
    } else {
        match s.vault.verify(password) {
            Ok(true) => Ok(()),
            Ok(false) => bail_master(),
            Err(e) => Err(e),
        }
    };
    match result {
        Ok(()) => {
            s.failures = 0;
            s.blocked = None;
            Ok(())
        }
        Err(e) => {
            s.failures += 1;
            if s.failures >= MAX_FAILURES {
                s.failures = 0;
                s.blocked = Some(Instant::now() + BLOCK_DURATION);
            }
            crate::log("master_password_rejected", "authentication failed");
            Err(e)
        }
    }
}
fn bail_master() -> Result<()> {
    bail!(reasons::master_wrong())
}
/// Header names that would break the request or impersonate the transport if used to carry
/// the credential.
const HTTP_API_RESERVED_HEADERS: &[&str] = &[
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "content-type",
    "accept",
];
/// The settings only an HTTP API connection has. Checked on save so that a path limit that
/// would match nothing, or a header name the request cannot carry, is refused then and not
/// discovered at the first request. Other types must not carry these fields at all.
fn normalize_http_api(next: &mut Value) -> Result<()> {
    const FIELDS: [&str; 3] = ["basePath", "authHeader", "httpPaths"];
    if text(next, "type") != crate::catalog::HTTP_API {
        for field in FIELDS {
            let unset = match &next[field] {
                Value::Null => true,
                Value::String(text) => text.is_empty(),
                Value::Array(items) => items.is_empty(),
                _ => false,
            };
            ensure!(unset, reasons::http_settings_unsupported());
            next.as_object_mut().unwrap().remove(field);
        }
        return Ok(());
    }
    let base = text(next, "basePath")
        .trim()
        .trim_end_matches('/')
        .to_string();
    ensure!(
        base.is_empty() || policy::http_api_path_ok(&base),
        reasons::http_base_path()
    );
    next["basePath"] = if base.is_empty() {
        Value::Null
    } else {
        json!(base)
    };
    let header = text(next, "authHeader").trim().to_string();
    ensure!(
        header.is_empty()
            || (header
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                && !HTTP_API_RESERVED_HEADERS.contains(&header.to_ascii_lowercase().as_str())),
        reasons::http_auth_header_name()
    );
    next["authHeader"] = if header.is_empty() {
        Value::Null
    } else {
        json!(header)
    };
    let secret = text(next, "password");
    ensure!(
        !secret.contains(['\r', '\n']),
        reasons::http_auth_header_value()
    );
    let mut prefixes: Vec<String> = Vec::new();
    match &next["httpPaths"] {
        Value::Null => {}
        Value::Array(items) => {
            ensure!(
                items.len() <= policy::HTTP_API_MAX_PATHS,
                reasons::http_allowed_paths_limit(policy::HTTP_API_MAX_PATHS)
            );
            for item in items {
                let prefix = item.as_str().unwrap_or_default().trim();
                ensure!(
                    policy::http_api_path_ok(prefix),
                    reasons::http_allowed_path(prefix)
                );
                let prefix = match prefix.trim_end_matches('/') {
                    "" => "/",
                    trimmed => trimmed,
                };
                if !prefixes.iter().any(|known| known == prefix) {
                    prefixes.push(prefix.to_string());
                }
            }
        }
        _ => bail!(reasons::http_allowed_paths_shape()),
    }
    next["httpPaths"] = if prefixes.is_empty() {
        Value::Null
    } else {
        json!(prefixes)
    };
    Ok(())
}
/// One destination field in a form that ignores how it was written (`"22"` vs `22`, a missing
/// port vs the type's default, `null` vs `false`), so only a real change of target counts.
fn destination_part(conn: &Value, field: &str) -> String {
    match field {
        // An unusable port is compared as written: it is rejected later, and until then two
        // different bad values must not look like the same destination.
        "port" => crate::connectors::port(conn)
            .map(|port| port.to_string())
            .unwrap_or_else(|_| conn["port"].to_string()),
        "tls" => (conn["tls"] == true).to_string(),
        "host" => text(conn, "host").trim().to_ascii_lowercase(),
        _ => text(conn, field).to_string(),
    }
}
/// Why saving or testing `body` would send secrets the administrator typed for one place to
/// another, or `None` when it would not.
///
/// An empty secret field means "keep the saved one", which is what makes editing bearable but
/// also means a session alone could repoint a connection at a listener of its choosing and
/// have the gateway deliver the saved password there, sidestepping the one audited way to
/// read a secret. Two shapes of that:
/// - the connection itself moves while reusing a saved secret;
/// - a jump host moves: every connection routed through it then hands its own secrets to
///   whatever answers at the new address, even though the jump host's secrets were retyped.
fn move_reuses_secrets(body: &Value, s: &State) -> Option<reasons::Reason> {
    let old = connections(s)
        .iter()
        .find(|c| c["id"] == body["id"] && !body["id"].is_null())?;
    let mut new = old.clone();
    for field in DESTINATION_FIELDS {
        if let Some(value) = body.get(*field) {
            new[*field] = value.clone();
        }
    }
    if DESTINATION_FIELDS
        .iter()
        .all(|field| destination_part(old, field) == destination_part(&new, field))
    {
        return None;
    }
    if connections(s).iter().any(|c| c["via"] == old["id"]) {
        return Some(reasons::move_jump_needs_master());
    }
    let cleared = |field: &str| {
        body["clearSecrets"]
            .as_array()
            .is_some_and(|names| names.iter().any(|name| name == field))
    };
    SECRET_FIELDS
        .iter()
        .any(|field| {
            !text(old, field).is_empty() && text(body, field).is_empty() && !cleared(field)
        })
        .then_some(reasons::move_needs_credentials())
}
/// Gate for both saving and draft-testing. Guarantee: a saved secret is only ever sent to the
/// destination it was entered for, unless the master password confirms the move. The master
/// password is something a stolen session does not have.
fn confirm_move(s: &mut State, body: &Value) -> Result<bool> {
    let Some(reason) = move_reuses_secrets(body, s) else {
        return Ok(false);
    };
    let password = text(body, MOVE_CONFIRMATION_FIELD);
    if password.is_empty() {
        crate::log("connection_move_unconfirmed", text(body, "id"));
        return coded(403, MASTER_REQUIRED_CODE, reason);
    }
    if let Err(e) = master(s, password, false) {
        return coded(403, MASTER_REJECTED_CODE, reasons::from_error(&e));
    }
    Ok(true)
}
/// Connection fields that decide what the AI may do through it, with the names the audit
/// page shows. Values are left out of the record on purpose: a command list can be long, and
/// the point is that a human later sees *that* the rules changed, when, and on what.
const POLICY_FIELDS: &[(&str, &str)] = &[
    ("readonly", "read-only"),
    (policy::SSH_UNRESTRICTED, "unrestricted commands"),
    (policy::EXTRA_COMMANDS, "extra commands"),
    ("allowSudo", "sudo"),
    ("deniedPaths", "denied paths"),
    (crate::sql_rules::DENIED_TABLES, "table restrictions"),
    (crate::sql_rules::DENIED_COLUMNS, "column restrictions"),
    ("maskSecrets", "masking of sensitive columns"),
    (WRITE_APPROVAL_FIELD, "approval for writes"),
    ("environment", "environment"),
];
/// Per-connection switch: writes through this connection wait for a person even when the global
/// switch is off. The usual wish is "ask me on production, not on the test database"; one global
/// switch made that all or nothing, and all was too noisy to keep on.
const WRITE_APPROVAL_FIELD: &str = "requireWriteApproval";
/// A free-form label the connection list is sectioned by. Presentation only: no rule reads it.
const GROUP_FIELD: &str = "group";
const GROUP_MAX_CHARS: usize = 30;
/// Whether a write through `conn` must be approved: everywhere (the global switch, sealed in the
/// vault) or on this connection. Every place that asks goes through here, so the dry run, the
/// admission, the wait and the final recheck cannot disagree about it.
fn write_approval_required(s: &State, conn: &Value) -> bool {
    s.settings.require_write_approval || conn[WRITE_APPROVAL_FIELD] == true
}
/// Whether the desktop has to keep polling for approvals. It only polls when something can ask
/// for one, and a request is refused outright when no reviewer has polled recently.
fn approvals_in_use(s: &State) -> bool {
    s.settings.require_write_approval
        || s.vault.data["connections"]
            .as_array()
            .is_some_and(|all| all.iter().any(|c| c[WRITE_APPROVAL_FIELD] == true))
}
/// A policy field as it takes effect, so that only a real change of rules is reported: a field
/// that was never saved means the same as its empty value (`false`, `""`, `[]`), and the form
/// sends every field on each save. Masking is the exception, because it is on unless turned off.
fn rule_value(conn: &Value, field: &str) -> Value {
    let value = &conn[field];
    if field == "maskSecrets" {
        return json!(value != false);
    }
    let unset = match value {
        Value::Null => true,
        Value::Bool(on) => !on,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(entries) => entries.is_empty(),
        Value::Number(_) => false,
    };
    if unset { Value::Null } else { value.clone() }
}
/// Leaves a trace of an administrator's change next to the AI's own records. Changes that widen
/// or remove access (saving a connection's rules, issuing or re-scoping a token, turning write
/// approval off) used to reach only the log file, which the audit page does not show.
/// Written after the change is committed, like the other admin records: by then the change has
/// happened, so a failed write is logged instead of being reported as a failed change.
fn admin_record(audit: &Audit, action: &str, connection: &Value, what: reasons::Reason) {
    let event = described(
        json!({"client":ADMIN_CLIENT,"via":"app","connection":connection["name"],"connType":connection["type"],"environment":connection["environment"],"action":action,"status":"ok"}),
        &what,
    );
    if let Err(e) = audit.record(&event) {
        crate::log("audit_record_failed", &format!("{action} {e:#}"));
    }
}
/// Who an audit row is about when it is not a token. The interface shows these two names in the
/// user's language; rows written before they existed carry the Chinese names of the time.
const ADMIN_CLIENT: &str = "Administrator";
const GATEWAY_CLIENT: &str = "Gateway";
/// Fills in what an administrator or the gateway did: the English sentence as `content`, and the
/// code with its values as `summary` for the interface to translate.
fn described(mut event: Value, what: &reasons::Reason) -> Value {
    event["content"] = json!(what.message);
    event["summary"] = json!({"code":what.code,"params":what.params});
    event
}
/// How many connections a token is limited to; `None` means all, including future ones.
fn scope_size(token: &Value) -> Option<usize> {
    token["connections"].as_array().map(Vec::len)
}
fn connections(s: &State) -> &Vec<Value> {
    s.vault.data["connections"].as_array().unwrap()
}
fn identity(s: &State, auth: &str) -> Result<Value> {
    if !s.vault.unlocked() {
        return coded(423, LOCKED_CODE, reasons::vault_locked_unlock_in_app());
    }
    let token = auth
        .split_once(' ')
        .filter(|(prefix, _)| prefix.eq_ignore_ascii_case("bearer"))
        .map(|(_, t)| t.trim())
        .unwrap_or(auth.trim());
    if token.is_empty() {
        return coded(401, "token_missing", reasons::token_missing());
    }
    let hash = crate::hash_token(token);
    let found = s.vault.data["tokens"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["hash"] == hash && t["revoked"] != true);
    if found.is_some_and(expired) {
        return coded(401, "token_expired", reasons::token_expired());
    }
    if found.is_some_and(|t| t["disabled"] == true) {
        return coded(401, "token_disabled", reasons::token_disabled());
    }
    found
        .cloned()
        .ok_or_else(|| ApiError::new(401, "token_invalid", reasons::token_invalid()).into())
}
fn list(s: &State, t: &Value) -> Result<Value> {
    // Authentication and listing hold separate locks; lock/revoke/scope changes must win here too.
    if !s.vault.unlocked() {
        return error(423, reasons::vault_locked());
    }
    let live = s.vault.data["tokens"]
        .as_array()
        .and_then(|tokens| tokens.iter().find(|v| v["id"] == t["id"] && usable(v)));
    let Some(t) = live else {
        return coded(401, "token_invalid", reasons::token_no_longer_valid());
    };
    // A disabled connection is not offered at all; asking for it by name still gets a clear refusal.
    Ok(json!(connections(s).iter().filter(|c| policy::allowed(t, c) && disabled_hop(c, connections(s)).is_none()).map(|c| {
        let effective = effective_connection(t, c);
        let mut value = json!({"name":c["name"], "type":c["type"], "readonly":effective["readonly"].as_bool().unwrap_or(false), "description":text(c,"description"), "environment":c["environment"], "maskSecrets":c["maskSecrets"] != false, "timeoutSecs":connectors::command_timeout(c).as_secs()});
        // Which of several similar connections is meant is often only clear from its group.
        if !text(c, GROUP_FIELD).is_empty() { value["group"] = c[GROUP_FIELD].clone(); }
        // Lets the AI say "this will wait for your approval" before it tries, instead of after.
        if c[WRITE_APPROVAL_FIELD] == true && effective["readonly"] != true { value["writesNeedApproval"] = json!(true); }
        match text(c, "type") {
            "mysql" | "mariadb" | "postgres" | "sqlserver" | "mongodb" | "clickhouse" if !text(c, "database").is_empty() => value["database"] = c["database"].clone(),
            "http" => {
                // What the caller needs to form a request; the credential header is not among it.
                if !c["httpPaths"].is_null() { value["allowedPaths"] = c["httpPaths"].clone(); }
                if !text(c, "basePath").is_empty() { value["basePath"] = c["basePath"].clone(); }
            }
            "redis" => value["db"] = json!(c["database"].as_u64().or_else(||text(c,"database").parse::<u64>().ok()).unwrap_or(0)),
            "ssh" if policy::SshAccess::of(&effective).restricted() => {
                value["commandSyntax"] = json!(policy::RESTRICTED_SYNTAX);
                // View commands first (they also limit arguments), then whatever the user added.
                // A token tightened to read-only sees no extra entries: `effective` has none.
                value["allowedCommands"] = json!(policy::SshAccess::of(&effective).entries());
            }
            _ => {}
        }
        // Telling the AI the boundary up front costs nothing: table and column names are not the
        // secret, the rows are.
        if crate::sql_rules::configured(c) {
            let (tables, columns) = crate::sql_rules::describe(c);
            value[crate::sql_rules::DENIED_TABLES] = json!(tables);
            value[crate::sql_rules::DENIED_COLUMNS] = json!(columns);
            value["accessRuleUsage"] = json!(if effective["readonly"] == true {
                "Tables in deniedTables must not appear in a statement; columns in deniedColumns must not appear in statements that involve their table. Other columns can be queried as usual; SELECT * works in the outermost query, where denied columns come back as ******."
            } else {
                "Tables in deniedTables must not appear in a statement; columns in deniedColumns must not appear in statements that involve their table, and a table with column restrictions cannot have its structure changed or be copied elsewhere. Other columns can be queried as usual; SELECT * works in the outermost query, where denied columns come back as ******."
            });
        }
        if c["type"] == "ssh" {
            value["deniedPaths"] = c["deniedPaths"].as_array().map(|a| json!(a)).unwrap_or(json!([]));
            value["pathRestrictionMode"] = json!("auxiliary");
            // The AI needs the exact accepted form, otherwise it guesses sudo variants that are all denied.
            if policy::sudo_allowed(c) {
                value["sudo"] = json!(true);
                value["sudoUsage"] = json!(if policy::SshAccess::of(&effective).restricted() {
                    "An allowed command can be prefixed with sudo to run as root (for example sudo tail -n 100 /var/log/messages). Only \"sudo <command>\" is accepted, without options such as -u or -i; each stage of a pipe, ; or && chain can take its own sudo. It cannot be used to read account passwords, sudo rules or private keys."
                } else {
                    "sudo can be used to run commands as root."
                });
            }
        }
        value
    }).collect::<Vec<_>>()))
}
/// Compare only permission fields so a stale menu cannot overwrite a newer permission change.
fn permission_snapshot(c: &Value) -> Value {
    json!({"readonly":c["readonly"].as_bool().unwrap_or(false),"sshUnrestricted":c[policy::SSH_UNRESTRICTED] == true,"extraCommands":c[policy::EXTRA_COMMANDS].as_array().cloned().unwrap_or_default()})
}
fn types() -> Value {
    crate::catalog::types()
}
fn normalize_scope(body: &Value, s: &State) -> Result<Value> {
    if body["connections"].is_null() {
        return Ok(Value::Null);
    }
    let ids = body["connections"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!(reasons::token_scope_shape()))?;
    Ok(json!(
        ids.iter()
            .filter(|id| connections(s).iter().any(|c| c["id"] == **id))
            .collect::<Vec<_>>()
    ))
}
/// Overrides can only narrow an existing grant; unknown modes fail closed.
fn normalize_modes(body: &Value, s: &State) -> Result<Value> {
    let mut modes = serde_json::Map::new();
    if let Some(value) = body.get("connectionModes") {
        let input = value
            .as_object()
            .ok_or_else(|| anyhow::anyhow!(reasons::token_modes_shape()))?;
        let scope = normalize_scope(body, s)?;
        for (id, mode) in input {
            ensure!(mode == "readonly", reasons::token_modes_readonly_only());
            if connections(s).iter().any(|c| c["id"] == *id)
                && (scope.is_null() || scope.as_array().unwrap().iter().any(|v| v == id))
            {
                modes.insert(id.clone(), mode.clone());
            }
        }
    }
    Ok(Value::Object(modes))
}
/// The connection as this token sees it. A token can only tighten, and only to read-only: for
/// SSH that leaves the view commands and nothing the user added on top of them.
fn effective_connection(t: &Value, c: &Value) -> Value {
    if t["connectionModes"][text(c, "id")] != "readonly" {
        return c.clone();
    }
    if c["type"] == "ssh" {
        return policy::ssh_view_only(c);
    }
    let mut effective = c.clone();
    effective["readonly"] = json!(true);
    effective
}
fn private_key(body: &mut Value) -> Result<()> {
    if !text(body, "privateKeyPath").is_empty() {
        // A pasted `ssh -i ~/.ssh/id_ed25519` arrives with the `~` unexpanded; the page cannot
        // expand it because it does not know the home directory. Expanding only changes how the
        // same user's own path is written, not which files the administrator may pick.
        let path =
            crate::ssh_config::expand_home(text(body, "privateKeyPath"), &crate::service::home());
        let contents = std::fs::read_to_string(&path)?;
        ensure!(
            contents.starts_with("-----BEGIN"),
            reasons::private_key_format()
        );
        body["privateKey"] = json!(contents);
        body.as_object_mut().unwrap().remove("privateKeyPath");
    }
    Ok(())
}
/// Environment labels a connection may carry; anything else is rejected on save.
/// Long enough for "工具名 + 用途", short enough to stay on one line in the token list.
const TOKEN_NAME_MAX_CHARS: usize = 60;
const ENVIRONMENTS: [&str; 4] = ["development", "test", "staging", "production"];
/// Staging mirrors production closely enough that an accidental write is costly too, so both
/// start read-only unless the caller explicitly asks for write access.
const GUARDED_ENVIRONMENTS: [&str; 2] = ["staging", "production"];
fn guarded_environment(environment: &str) -> bool {
    GUARDED_ENVIRONMENTS.contains(&environment)
}
fn draft(body: &mut Value, s: &State) -> Result<Value> {
    private_key(body)?;
    ensure!(
        body["environment"].is_null() || ENVIRONMENTS.contains(&text(body, "environment")),
        reasons::environment_invalid()
    );
    ensure!(
        crate::catalog::KINDS.contains(&text(body, "type")),
        reasons::connection_type_invalid()
    );
    // API callers receive the same safe production default as the editor, unless explicitly overridden.
    ensure!(
        body["maskSecrets"].is_null() || body["maskSecrets"].is_boolean(),
        reasons::mask_secrets_shape()
    );
    ensure!(
        body[WRITE_APPROVAL_FIELD].is_null() || body[WRITE_APPROVAL_FIELD].is_boolean(),
        reasons::write_approval_shape()
    );
    if let Some(group) = body.get(GROUP_FIELD).filter(|value| !value.is_null()) {
        let name = group
            .as_str()
            .ok_or_else(|| anyhow::anyhow!(reasons::group_shape()))?
            .trim()
            .to_string();
        ensure!(
            name.chars().count() <= GROUP_MAX_CHARS && !name.chars().any(char::is_control),
            reasons::group_too_long(GROUP_MAX_CHARS)
        );
        body[GROUP_FIELD] = json!(name);
    }
    // The form sends "" for "use the default" and digits as text; both normalize before validation.
    if let Some(raw) = body["timeoutSecs"].as_str() {
        body["timeoutSecs"] = match raw.trim() {
            "" => Value::Null,
            digits => digits.parse::<u64>().map(Value::from).unwrap_or(json!(-1)),
        };
    }
    ensure!(
        body["timeoutSecs"].is_null()
            || body["timeoutSecs"].as_u64().is_some_and(|s| {
                (connectors::MIN_TIMEOUT_SECS..=connectors::MAX_TIMEOUT_SECS).contains(&s)
            }),
        reasons::timeout_range(connectors::MIN_TIMEOUT_SECS, connectors::MAX_TIMEOUT_SECS)
    );
    if guarded_environment(text(body, "environment")) && body["readonly"].is_null() {
        body["readonly"] = json!(true);
    }
    let kind = text(body, "type");
    if kind == "sqlite" {
        let path = std::path::Path::new(text(body, "filePath"));
        ensure!(
            path.is_absolute() && path.is_file(),
            reasons::sqlite_file_missing()
        );
    } else {
        let host = text(body, "host");
        ensure!(
            !host.trim().is_empty() && !host.contains(['/', '?', '#', '@', '\\', '\r', '\n']),
            reasons::host_invalid()
        );
        crate::connectors::port(body)?;
    }
    ensure!(
        !["sqlite", "mongodb"].contains(&kind) || text(body, "via").is_empty(),
        reasons::jump_unsupported()
    );
    ensure!(
        !(["mysql", "mariadb"].contains(&kind)
            && body["tls"] == true
            && !text(body, "via").is_empty()),
        reasons::mysql_tls_via_jump()
    );
    let existing = connections(s)
        .iter()
        .find(|c| c["id"] == body["id"] && !body["id"].is_null());
    if !body["id"].is_null() {
        ensure!(existing.is_some(), reasons::connection_missing());
    }
    let mut next = existing
        .cloned()
        .unwrap_or_else(|| json!({"id":uuid::Uuid::new_v4().to_string(),"createdAt":now()}));
    for field in EDITABLE_FIELDS {
        if let Some(value) = body.get(*field) {
            if SECRET_FIELDS.contains(field) && value == "" {
                continue;
            }
            next[*field] = value.clone();
        }
    }
    // A caller that leaves the port out is using the type's default. Save that default: the
    // connection works either way, but the list would otherwise show it without any port.
    if kind != "sqlite"
        && next["port"].as_u64().is_none()
        && text(&next, "port").parse::<u64>().is_err()
    {
        next["port"] = json!(crate::catalog::connection_port(&next));
    }
    // An empty secret means "keep the saved one", so removal needs its own explicit request:
    // otherwise a saved private key can never be dropped and keeps winning over a new password.
    if let Some(list) = body.get("clearSecrets").filter(|v| !v.is_null()) {
        let names = list
            .as_array()
            .ok_or_else(|| anyhow::anyhow!(reasons::clear_secrets_shape()))?;
        for name in names {
            let name = name.as_str().unwrap_or_default();
            ensure!(
                SECRET_FIELDS.contains(&name),
                reasons::clear_secret_unknown(name)
            );
            // A replacement supplied in the same request wins over removal.
            if text(body, name).is_empty() {
                next.as_object_mut().unwrap().remove(name);
            }
        }
    }
    normalize_ssh_access(&mut next, body)?;
    next["readonly"] = json!(next["readonly"].as_bool().unwrap_or(false));
    if text(&next, "via").is_empty() {
        next["via"] = Value::Null;
    }
    normalize_http_api(&mut next)?;
    let mut all = connections(s).clone();
    all.retain(|c| c["id"] != next["id"]);
    all.push(next.clone());
    if next["type"] == "ssh"
        && let Some(paths) = next.get("deniedPaths").filter(|v| !v.is_null())
    {
        let list = paths
            .as_array()
            .ok_or_else(|| anyhow::anyhow!(reasons::denied_paths_shape()))?;
        ensure!(
            list.len() <= MAX_DENIED_PATHS,
            reasons::denied_paths_limit(MAX_DENIED_PATHS)
        );
        let mut normalized = Vec::new();
        for value in list {
            let path = value
                .as_str()
                .ok_or_else(|| anyhow::anyhow!(reasons::denied_paths_shape()))?;
            ensure!(
                path.starts_with('/') && !path.contains(['\n', '\r', '\0']),
                reasons::denied_path_relative()
            );
            let path = policy::normalize_remote_path(path);
            ensure!(path != "/", reasons::denied_path_root());
            if !normalized.contains(&path) {
                normalized.push(path);
            }
        }
        next["deniedPaths"] = json!(normalized);
    }
    normalize_ssh_capabilities(&mut next)?;
    crate::sql_rules::normalize(&mut next)?;
    policy::jumps(&next, &all)?;
    Ok(next)
}
/// Every command is checked against each denied path, so the list stays short.
const MAX_DENIED_PATHS: usize = 50;
/// The date part of an RFC 3339 timestamp (`2027-02-01`).
const DATE_CHARS: usize = 10;
/// What an SSH connection lets the AI run, put into the one shape the policy reads (see
/// `policy::SshAccess`). `readonly` is not a setting of its own for SSH: it is worked out here
/// from the two access fields, so the three can never disagree in a saved connection.
fn normalize_ssh_access(next: &mut Value, body: &Value) -> Result<()> {
    let fields = next.as_object_mut().unwrap();
    // Left over from the permission model before this one. `migrate_ssh_access` has already
    // turned them into the fields below; a connection is never saved with both.
    for retired in RETIRED_SSH_FIELDS {
        fields.remove(*retired);
    }
    if next["type"] != "ssh" {
        let fields = next.as_object_mut().unwrap();
        fields.remove(policy::SSH_UNRESTRICTED);
        fields.remove(policy::EXTRA_COMMANDS);
        fields.remove(SSH_RETIRED_FIELD);
        return Ok(());
    }
    let unrestricted = &next[policy::SSH_UNRESTRICTED];
    ensure!(
        unrestricted.is_null() || unrestricted.is_boolean(),
        reasons::ssh_unrestricted_shape()
    );
    let unrestricted = unrestricted == true;
    let mut extra: Vec<String> = Vec::new();
    if !next[policy::EXTRA_COMMANDS].is_null() {
        let items = next[policy::EXTRA_COMMANDS]
            .as_array()
            .filter(|items| items.iter().all(Value::is_string))
            .ok_or_else(|| anyhow::anyhow!(reasons::extra_commands_shape()))?;
        for entry in items.iter().filter_map(Value::as_str).map(str::trim) {
            // One entry is one command prefix; a line break would read as two in the interface.
            ensure!(
                !entry.contains(['\n', '\r', '\0']),
                reasons::extra_commands_shape()
            );
            if !entry.is_empty() && !extra.iter().any(|known| known == entry) {
                extra.push(entry.to_string());
            }
        }
    }
    ensure!(
        extra.len() <= policy::MAX_EXTRA_COMMANDS,
        reasons::extra_commands_limit(policy::MAX_EXTRA_COMMANDS)
    );
    next["readonly"] = json!(!unrestricted && extra.is_empty());
    // Stored only when they say something, so a read-only connection carries neither field.
    let fields = next.as_object_mut().unwrap();
    if unrestricted {
        fields.insert(policy::SSH_UNRESTRICTED.into(), json!(true));
    } else {
        fields.remove(policy::SSH_UNRESTRICTED);
    }
    if extra.is_empty() {
        fields.remove(policy::EXTRA_COMMANDS);
    } else {
        fields.insert(policy::EXTRA_COMMANDS.into(), json!(extra));
    }
    // The note left by the migration can only be dismissed, never written, by a caller.
    if body.get(SSH_RETIRED_FIELD).is_some_and(Value::is_null) {
        fields.remove(SSH_RETIRED_FIELD);
    }
    Ok(())
}
/// The sudo switch is the only SSH capability left besides the command fields.
fn normalize_ssh_capabilities(next: &mut Value) -> Result<()> {
    let is_ssh = next["type"] == "ssh";
    // The switch only means something for SSH; other types never store it.
    ensure!(
        next[policy::ALLOW_SUDO].is_null() || next[policy::ALLOW_SUDO].is_boolean(),
        reasons::allow_sudo_shape()
    );
    if !is_ssh || next[policy::ALLOW_SUDO] != true {
        next[policy::ALLOW_SUDO] = Value::Null;
    }
    Ok(())
}
fn ssh_keys() -> Value {
    let dir = crate::service::home().join(".ssh");
    let mut result = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.')
                || name.ends_with(".pub")
                || [
                    "known_hosts",
                    "known_hosts.old",
                    "config",
                    "authorized_keys",
                    "environment",
                    "rc",
                ]
                .contains(&name.as_str())
            {
                continue;
            }
            if entry.path().is_file()
                && let Ok(mut file) = std::fs::File::open(entry.path())
            {
                let mut probe = [0; 64];
                if file.read(&mut probe).is_ok() && probe.starts_with(b"-----BEGIN") {
                    result.push(json!({"name":name,"path":entry.path()}));
                }
            }
        }
    }
    json!(result)
}
/// TOFU pins live inside the encrypted vault and are checked before any SSH credentials are sent.
/// The host identity is the configured endpoint, never the ephemeral tunnel transport address.
fn verify_ssh_host(shared: &Shared, conn: &Value, key: &[u8]) -> Result<()> {
    use base64::Engine;
    let fingerprint = format!(
        "SHA256:{}",
        base64::engine::general_purpose::STANDARD_NO_PAD.encode(openssl::sha::sha256(key))
    );
    let identity = format!(
        "{}:{}",
        text(conn, "host").trim().to_lowercase(),
        conn["port"]
            .as_u64()
            .or_else(|| text(conn, "port").parse().ok())
            .unwrap_or(22)
    );
    let mut s = shared.lock().unwrap();
    ensure!(s.vault.unlocked(), reasons::vault_locked_ssh_cancelled());
    if let Some(pin) = s.vault.data["sshHostKeys"].get(&identity) {
        if pin["fingerprint"] != fingerprint {
            crate::log("ssh_host_key_mismatch", &identity);
            bail!(reasons::ssh_fingerprint_mismatch(
                &identity,
                text(pin, "fingerprint"),
                &fingerprint
            ));
        }
        return Ok(());
    }
    let mut data = s.vault.data.clone();
    if data["sshHostKeys"].is_null() {
        data["sshHostKeys"] = json!({});
    }
    data["sshHostKeys"][&identity] = json!({"fingerprint":fingerprint,"firstSeenAt":now()});
    s.vault.commit(data)?;
    crate::log("ssh_host_key_enrolled", &identity);
    let audit = s.audit.clone();
    drop(s);
    audit.record(&described(json!({"client":GATEWAY_CLIENT,"via":"ssh","connection":conn["name"],"action":"trust_ssh_host","status":"ok"}), &reasons::event_ssh_fingerprint_recorded(&identity, &fingerprint)))?;
    Ok(())
}
/// Hash a zeroized temporary serialization instead of retaining unrelated connection secrets.
fn connection_revision(all: &[Value]) -> Result<[u8; 32]> {
    let bytes = zeroize::Zeroizing::new(serde_json::to_vec(all)?);
    Ok(openssl::sha::sha256(&bytes))
}
/// Only the target's jump chain is needed by drivers; an unrelated password must not be cloned.
fn execution_chain(all: &[Value], conn: &Value) -> Vec<Value> {
    let mut chain = Vec::new();
    let mut next = text(conn, "via");
    for _ in 0..policy::MAX_JUMP_DEPTH {
        let Some(c) = all.iter().find(|c| text(c, "id") == next) else {
            break;
        };
        chain.push(c.clone());
        next = text(c, "via");
    }
    chain
}
/// Validate before executing, since even malformed limits must never cause a write.
fn query_limit(value: &Value) -> Result<usize> {
    if value.is_null() {
        return Ok(connectors::DEFAULT_ROWS);
    }
    match value.as_u64() {
        Some(limit) if (1..=connectors::MAX_ROWS as u64).contains(&limit) => Ok(limit as usize),
        _ => error(400, reasons::limit_out_of_range()),
    }
}
/// AI-declared task labels only group audit rows, so malformed input is dropped instead of
/// failing the request: an id outside `[A-Za-z0-9_.:-]` or too long counts as absent.
fn task_value(id: &str, title: &str) -> Value {
    let id = id.trim();
    let valid_id = !id.is_empty()
        && id.chars().count() <= crate::audit::MAX_TASK_ID_CHARS
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.:-".contains(c));
    let title: String = title
        .trim()
        .chars()
        .take(crate::audit::MAX_TASK_TITLE_CHARS)
        .collect();
    if !valid_id && title.is_empty() {
        return Value::Null;
    }
    json!({"id": if valid_id { id } else { "" }, "title": title})
}
/// tiny_http rejects non-ASCII header values outright, so clients percent-encode UTF-8 titles.
/// Pure percent-decoding (no `+` as space); invalid UTF-8 yields an empty string.
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let decoded = (bytes[i] == b'%' && i + 2 < bytes.len())
            .then(|| std::str::from_utf8(&bytes[i + 1..i + 3]).ok())
            .flatten()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match decoded {
            Some(byte) => {
                out.push(byte);
                i += 3;
            }
            None => {
                out.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_default()
}
/// Caller-supplied extras that travel with one execution: the result cap and the AI's task label.
/// Grouping them keeps `execute` readable as more per-call options appear.
struct CallOptions<'a> {
    limit: &'a Value,
    task: &'a Value,
}
#[cfg(test)]
const NO_OPTIONS: CallOptions<'static> = CallOptions {
    limit: &Value::Null,
    task: &Value::Null,
};
// All pre-execution audit failures must report the same actionable protocol error.
fn audit_unavailable(error: anyhow::Error) -> anyhow::Error {
    crate::log(
        "audit_unavailable",
        &format!("phase=before_execution error={error}"),
    );
    coded::<()>(
        503,
        "audit_unavailable",
        reasons::audit_write_failed(&error),
    )
    .unwrap_err()
}
fn execute(
    shared: &Shared,
    t: &Value,
    via: &str,
    name: &str,
    kind: &str,
    content: &str,
    options: CallOptions,
) -> Result<Value> {
    let CallOptions { limit, task } = options;
    let row_limit = query_limit(limit)?;
    let mut event = json!({"client":t["name"],"tokenId":t["id"],"via":via,"connection":name,"connType":kind,"action":match kind{"redis"=>"command","ssh"=>"exec",_=>"query"},"content":content,"taskId":task["id"],"taskTitle":task["title"]});
    let (conn, all, revision, mut permit, approval, epoch, audit) = {
        let mut s = shared.lock().unwrap();
        // A lock/revocation that arrived after authentication must still win before remote access.
        let live = s.vault.unlocked()
            && s.vault.data["tokens"].as_array().is_some_and(|a| {
                a.iter().any(|x| {
                    x["id"] == t["id"]
                        && usable(x)
                        && x["connections"] == t["connections"]
                        && x["connectionModes"] == t["connectionModes"]
                })
            });
        if !live {
            return error(401, reasons::token_no_longer_valid_retry());
        }
        // Count policy denials too: a broken agent must not bypass limits by retrying rejected SQL.
        let permit = match s.limits.acquire(text(t, "id")) {
            Ok(permit) => permit,
            Err(rejected) => {
                event["status"] = json!("denied");
                note_reason(&mut event, &rejected.reason);
                let audit = s.audit.clone();
                drop(s);
                audit.record(&event).map_err(audit_unavailable)?;
                crate::log("token_rate_limited", text(t, "id"));
                return Err(ApiError::new(429, "rate_limited", rejected.reason)
                    .retry_after(rejected.retry_after_secs)
                    .into());
            }
        };
        // Recorded with the access, including refusals: "what happened on production" has to
        // cover the attempts that were turned away. Only the label is copied, never the connection.
        if let Some(environment) = connections(&s)
            .iter()
            .find(|c| text(c, "name") == name)
            .and_then(|c| c["environment"].as_str())
        {
            event["environment"] = json!(environment);
        }
        let effective = match authorize(&s, t, name, Some(kind), content, row_limit) {
            Ok(c) => crate::vault::SensitiveJson(c),
            Err(e) => {
                event["status"] = json!("denied");
                describe_outcome(&mut event, &e);
                let audit = s.audit.clone();
                drop(s);
                audit.record(&event).map_err(audit_unavailable)?;
                return Err(e);
            }
        };
        let needs_approval = write_approval_required(&s, &effective)
            && !policy::provably_readonly(&effective, content);
        let approval = if needs_approval {
            match s.approvals.enqueue(json!({"token":t["name"],"tokenId":t["id"],"connection":name,"kind":kind,"environment":effective["environment"],"content":content,"intent":task["title"],"taskId":task["id"],"via":via})) {
                Ok(id) => Some(id),
                Err(e) => {
                    // Approval forced on by a damaged settings file is worth saying: the user did
                    // not ask for it, and the fix is in Settings rather than in this request.
                    let forced = s.settings.load_warning.clone();
                    event["status"] = json!("denied");
                    describe_outcome(&mut event, &e);
                    let audit = s.audit.clone();
                    drop(s);
                    audit.record(&event).map_err(audit_unavailable)?;
                    let mut refusal =
                        ApiError::new(403, "approval_unavailable", reasons::from_error(&e));
                    if let Some(forced) = forced {
                        refusal = refusal.hint(forced.message);
                    }
                    return Err(refusal.into());
                }
            }
        } else {
            None
        };
        let chain = execution_chain(connections(&s), &effective);
        (
            effective,
            crate::vault::SensitiveJson(Value::Array(chain)),
            connection_revision(connections(&s))?,
            permit,
            approval,
            s.auth_epoch,
            s.audit.clone(),
        )
    };
    // Audit I/O can wait on SQLite; keep management and locking independent of that wait.
    let pending = match if approval.is_some() {
        audit.await_approval(&event)
    } else {
        audit.begin(&event)
    } {
        Ok(id) => id,
        Err(e) => {
            if let Some(id) = &approval {
                shared.lock().unwrap().approvals.remove(id);
            }
            return Err(audit_unavailable(e));
        }
    };
    if let Some(id) = approval {
        crate::log("approval_requested", &format!("id={id} audit={pending}"));
        permit.suspend();
        loop {
            let mut s = shared.lock().unwrap();
            // Approval never widens policy and cannot survive a lock, expiry, grant or connection change.
            let live = s.auth_epoch == epoch
                && s.vault.unlocked()
                && write_approval_required(&s, &conn)
                && s.vault.data["tokens"]
                    .as_array()
                    .is_some_and(|xs| xs.iter().any(|x| x == t && usable(x)))
                && connection_revision(connections(&s))? == revision;
            let decision = if live {
                s.approvals.decision(&id)
            } else {
                Some(crate::approvals::Decision::AuthorizationChanged)
            };
            if let Some(decision) = decision {
                s.approvals.remove(&id);
                if decision != crate::approvals::Decision::Allowed {
                    event["status"] = json!("denied");
                    let reason = decision.reason();
                    note_reason(&mut event, &reason);
                    drop(s);
                    audit.finish(pending, &event).map_err(audit_unavailable)?;
                    crate::log("approval_cancelled", &format!("id={id}"));
                    return coded(403, "approval_denied", reason);
                }
                // Preserve the human decision independently of the eventual execution outcome.
                event["approvedAt"] = json!(chrono::Utc::now().to_rfc3339());
                // Recheck policy at dispatch, never rely on what was true when the dialog opened.
                if let Err(e) = authorize(&s, t, name, Some(kind), content, row_limit) {
                    event["status"] = json!("denied");
                    event["message"] = json!(e.to_string());
                    drop(s);
                    audit.finish(pending, &event).map_err(audit_unavailable)?;
                    return Err(e);
                }
                if let Err(rejected) = permit.resume() {
                    event["status"] = json!("denied");
                    note_reason(&mut event, &rejected.reason);
                    drop(s);
                    audit.finish(pending, &event).map_err(audit_unavailable)?;
                    crate::log(
                        "approval_execution_busy",
                        &format!("id={id} token={}", text(t, "id")),
                    );
                    return Err(ApiError::new(429, "rate_limited", rejected.reason)
                        .retry_after(rejected.retry_after_secs)
                        .into());
                }
                event["status"] = json!("pending");
                drop(s);
                audit.finish(pending, &event).map_err(audit_unavailable)?;
                crate::log("approval_consumed", &format!("id={id} audit={pending}"));
                break;
            }
            drop(s);
            std::thread::sleep(crate::approvals::POLL_INTERVAL);
        }
    }
    // Revalidate after unlocked audit I/O: a concurrent lock or edit must still prevent dispatch.
    let live = {
        let s = shared.lock().unwrap();
        s.auth_epoch == epoch
            && s.vault.unlocked()
            && connection_revision(connections(&s))? == revision
            && s.vault.data["tokens"]
                .as_array()
                .is_some_and(|tokens| tokens.iter().any(|current| current == t && usable(current)))
            && !(write_approval_required(&s, &conn)
                && !policy::provably_readonly(&conn, content)
                && event["approvedAt"].is_null())
    };
    if !live {
        event["status"] = json!("denied");
        let reason = reasons::authorization_changed_recheck();
        note_reason(&mut event, &reason);
        audit.finish(pending, &event).map_err(audit_unavailable)?;
        return coded(403, "policy_denied", reason);
    }
    // Every check has passed and the request is about to reach the connection: that is "used".
    // A refusal is not. Bookkeeping only, so a failure here must not stop the request.
    if let Err(e) = audit.touch_connection(text(&conn, "id"), text(t, "name")) {
        crate::log("connection_activity_failed", &e.to_string());
    }
    // Cap plain SELECTs in the database itself; the audit keeps the AI's original text.
    let run_content = if crate::catalog::sql(kind) {
        policy::cap_rows(kind, content, row_limit + 1).unwrap_or_else(|| content.to_string())
    } else {
        content.to_string()
    };
    let started = Instant::now();
    let result = connectors::run(&conn, all.as_array().unwrap(), &run_content, &|c, key| {
        verify_ssh_host(shared, c, key)
    });
    event["durationMs"] = json!(started.elapsed().as_millis() as u64);
    let result = match result {
        Ok(mut value) => {
            event["status"] = json!("ok");
            // An accepted SSH request can still fail remotely; success now describes execution, not admission.
            if kind == "ssh" && value["code"].as_i64().is_some_and(|code| code != 0) {
                if connectors::grep_no_match(content, &value) {
                    event["outcome"] = json!("no_match");
                    note_reason(&mut event, &reasons::grep_no_match());
                    value["outcome"] = json!("no_match");
                } else {
                    // Still a failed result for filters and counts, but marked apart from "could not
                    // run at all": the command did run and its output was returned.
                    event["status"] = json!("error");
                    event["outcome"] = json!(connectors::EXIT_NONZERO_OUTCOME);
                    note_reason(
                        &mut event,
                        &reasons::exit_nonzero(value["code"].as_i64().unwrap_or_default()),
                    );
                }
            }
            event["rows"] = value
                .get("rowCount")
                .or_else(|| value.get("affectedRows"))
                .cloned()
                .unwrap_or(Value::Null);
            if crate::catalog::sql(kind)
                && value["columns"].as_array().is_some_and(|a| !a.is_empty())
            {
                event["rowsKind"] = json!("returned");
            }
            if value["truncated"] == true {
                note_reason(&mut event, &reasons::result_truncated());
            }
            let mut masked = std::collections::BTreeSet::new();
            // SSH output is free text; everything else is structured and can be masked by key.
            if kind != "ssh" && conn["maskSecrets"] != false {
                policy::mask_secrets(&mut value, &mut masked);
            }
            // Denied columns are the owner's explicit choice and do not depend on the generic switch.
            if crate::catalog::sql(kind) {
                crate::sql_rules::mask_denied(&conn, content, &mut value, &mut masked);
            }
            if !masked.is_empty() {
                value["maskedColumns"] = json!(masked.iter().collect::<Vec<_>>());
            }
            Ok(value)
        }
        Err(e) => {
            let denied = e
                .downcast_ref::<mysql::Error>()
                .is_some_and(|e| matches!(e,mysql::Error::MySqlError(e) if e.code==1792))
                || e.downcast_ref::<tokio_postgres::Error>()
                    .and_then(|e| e.as_db_error())
                    .is_some_and(|e| e.code().code() == "25006");
            event["status"] = json!(if denied { "denied" } else { "error" });
            if denied {
                // The database's own words go along as a value: they say which statement tripped.
                let reason = reasons::readonly_transaction_refused(&e);
                note_reason(&mut event, &reason);
                Err(ApiError::new(403, "readonly_violation", reason).into())
            } else {
                let (reason, unreached) = connectors::failure(&conn, all.as_array().unwrap(), &e);
                note_reason(&mut event, &reason);
                let code = if unreached {
                    "network_unreachable"
                } else {
                    "execution_failed"
                };
                Err(ApiError::new(502, code, reason).into())
            }
        }
    };
    // The operation already happened; an audit storage problem is reported, never turned into a failure.
    let audit = shared.lock().unwrap().audit.clone();
    match (audit.finish(pending, &event), result) {
        (Ok(()), result) => result,
        (Err(e), Ok(mut value)) => {
            crate::log("audit_finish_failed", &e.to_string());
            value["auditWarning"] = json!(
                "It ran successfully, but writing the audit result failed; the record will show as unfinished"
            );
            Ok(value)
        }
        (Err(e), Err(failure)) => {
            crate::log("audit_finish_failed", &e.to_string());
            Err(failure)
        }
    }
}
/// Scope, type and policy checks shared by real executions and `check_policy` dry runs. Errors carry
/// the code the AI should branch on; `kind` is None when the caller only knows the connection name.
fn authorize(
    s: &State,
    t: &Value,
    name: &str,
    kind: Option<&str>,
    content: &str,
    row_limit: usize,
) -> Result<Value> {
    let c = connections(s)
        .iter()
        .find(|c| text(c, "name") == name)
        .ok_or_else(|| {
            ApiError::new(
                404,
                "connection_not_found",
                reasons::connection_not_found(name),
            )
        })?;
    if !policy::allowed(t, c) {
        return hinted(
            403,
            "out_of_scope",
            reasons::connection_out_of_scope(name),
            "This is the scope of the token, not a missing connection: use list_connections to see what you can access. If this connection is needed, ask the user to add it to the token under AI Tokens in Warden.",
        );
    }
    // Checked after scope, so a token that may not see this connection learns nothing about it.
    if let Some(hop) = disabled_hop(c, connections(s)) {
        let message = if std::ptr::eq(hop, c) {
            reasons::connection_disabled(name)
        } else {
            reasons::jump_disabled(name, text(hop, "name"))
        };
        return hinted(
            403,
            "connection_disabled",
            message,
            "The administrator has disabled this for now; nothing is wrong with the command or the permission. Do not retry and do not work around it. Tell the user, who can re-enable it on the Connections page in Warden when needed.",
        );
    }
    if kind.is_some_and(|k| k != text(c, "type")) {
        return coded(403, "type_mismatch", reasons::connection_type_mismatch());
    }
    let mut effective = effective_connection(t, c);
    // A refusal alone looks like a broken command and gets retried verbatim; tell the AI it is a
    // permission boundary and what it can do instead.
    // The advice is only worth composing for a refusal; most requests pass.
    let denied = |effective: &Value, e: anyhow::Error| {
        let hint = policy::denial_hint(effective, content);
        ApiError::new(403, "policy_denied", reasons::from_error(&e)).hint(hint)
    };
    policy::check(c, content).map_err(|e| denied(&effective, e))?;
    effective["_rowLimit"] = json!(row_limit);
    policy::check(&effective, content).map_err(|e| denied(&effective, e))?;
    Ok(effective)
}
/// Dry run for the AI: same checks as an execution, nothing touches the database, no quota, no audit.
fn check_policy(shared: &Shared, t: &Value, name: &str, content: &str) -> Result<Value> {
    let s = shared.lock().unwrap();
    if !s.vault.unlocked() {
        return coded(423, "locked", reasons::vault_locked());
    }
    let limit = query_limit(&Value::Null)?;
    Ok(match authorize(&s, t, name, None, content, limit) {
        Ok(effective) => {
            let kind = text(&effective, "type");
            let mut verdict = json!({"allowed":true,"connection":name,"readonly":effective["readonly"] == true,"requiresApproval":write_approval_required(&s, &effective) && !policy::provably_readonly(&effective, content)});
            if crate::catalog::sql(kind) {
                verdict["rowCap"] = json!(policy::cap_rows(kind, content, limit + 1).is_some());
            }
            verdict
        }
        Err(e) => {
            let mut verdict =
                json!({"allowed":false,"connection":name,"code":code(&e),"reason":e.to_string()});
            if let Some(hint) = hint(&e) {
                verdict["hint"] = json!(hint);
            }
            verdict
        }
    })
}
/// The form's「测试连接」gets the same VPN / DNS hint as AI requests, so the person fixes the network before issuing tokens.
fn test_connection(shared: &Shared, conn: &Value, all: &[Value]) -> Result<Value> {
    let pinned = || -> HashSet<String> {
        shared.lock().unwrap().vault.data["sshHostKeys"]
            .as_object()
            .map(|pins| pins.keys().cloned().collect())
            .unwrap_or_default()
    };
    let before = pinned();
    let mut result = connectors::test(conn, all, &|c, key| verify_ssh_host(shared, c, key))
        .map_err(|e| connectors::failure(conn, all, &e).0)?;
    // Trust on first use happens silently inside the handshake; surface it where the user is
    // looking, otherwise nobody knows there is a fingerprint to check.
    let mut enrolled: Vec<String> = pinned().difference(&before).cloned().collect();
    if !enrolled.is_empty() {
        enrolled.sort();
        // Show the fingerprint itself, right here: a pointer to another page is a check that
        // rarely happens, and this is the one moment the user is looking at this server.
        let fingerprints: Vec<Value> = {
            let s = shared.lock().unwrap();
            enrolled
                .iter()
                .map(|host| {
                    json!({"host":host,"fingerprint":s.vault.data["sshHostKeys"][host]["fingerprint"]})
                })
                .collect()
        };
        result["notes"] = json!([reasons::ssh_fingerprint_recorded(
            fingerprints
                .iter()
                .map(|f| format!("{} {}", text(f, "host"), text(f, "fingerprint")))
                .collect::<Vec<_>>()
        )]);
        result["enrolledHosts"] = json!(enrolled);
        result["enrolledFingerprints"] = json!(fingerprints);
    }
    Ok(result)
}
fn admin(
    shared: &Shared,
    method: &str,
    path: &str,
    caller: &Caller,
    mut body: Value,
    query: &HashMap<String, String>,
    port: u16,
) -> Result<Value> {
    let session_header = caller.session;
    let mut s = shared.lock().unwrap();
    if method == "GET" && path == "status" {
        return Ok(
            // While a keychain unlock is waiting on the system's confirmation, do not query the
            // keychain again: that query can block behind the prompt, and this handler holds the
            // state lock, so every request (the health probe, AI calls) would stall with it.
            // The unlock in flight already tells us an entry exists.
            json!({"initialized":s.vault.initialized(),"unlocked":s.vault.unlocked(),"loggedIn":s.sessions.contains(session_header),"requireWriteApproval":s.settings.require_write_approval,"approvalsInUse":approvals_in_use(&s),"aiActivity":if s.sessions.contains(session_header) { ai_activity(&s) } else { Value::Null },"dataDir":s.vault.dir,"service":s.mode,"serviceSupported":crate::service::supported() && s.mode != EMBEDDED_MODE,"autoLockSupported":crate::maintenance::auto_lock_supported(),"executable":s.cli.clone().or_else(|| std::env::current_exe().ok()),"keychainSupported":crate::keychain::supported(),"keychainSaved":crate::keychain::supported() && (s.keychain_busy || crate::keychain::account(&s.vault.dir).is_ok_and(|a| crate::keychain::saved(&a))),"uptimeSeconds":s.started_at.elapsed().as_secs(),"backend":"rust","version":env!("CARGO_PKG_VERSION")}),
        );
    }
    // A sleep notification can arrive while Keychain authentication is still in flight.
    // Keep new unlocks out until the native monitor reports that wake-up has completed.
    if s.sleeping
        && s.settings.auto_lock != "never"
        && ["setup", "unlock", "unlock-keychain", "handover/resume"].contains(&path)
    {
        return error(423, reasons::mac_asleep());
    }
    if method == "POST" && path == "setup" {
        s.vault.setup(text(&body, "password"))?;
        crate::log("vault_initialized", "setup");
        s.auth_epoch += 1;
        s.vault.cancel_handover();
        let mut result = session(&mut s);
        remember_master(&s, &body, &mut result);
        return Ok(result);
    }
    if method == "POST" && path == "unlock" {
        master(&mut s, text(&body, "password"), true)?;
        crate::log("vault_unlocked", "master password accepted");
        s.auth_epoch += 1;
        s.vault.cancel_handover();
        let mut result = session(&mut s);
        remember_master(&s, &body, &mut result);
        return Ok(result);
    }
    if method == "POST" && path == "unlock-keychain" {
        // This route hands a session to whoever asked, and the only human check is a system
        // prompt that names Warden, not the requester. Any local process could otherwise ask,
        // wait for the user to approve what looks like Warden's own prompt, and walk away
        // with an admin session. Only the shell that hosts this gateway may start it.
        if !from_shell(&s, caller) {
            crate::log("keychain_unlock_rejected", "reason=not_shell");
            return error(403, reasons::keychain_shell_only());
        }
        ensure!(
            crate::keychain::supported(),
            reasons::keychain_unsupported()
        );
        let attempt = Instant::now();
        keychain_request_allowed(
            s.vault.unlocked(),
            s.keychain_busy,
            s.blocked,
            s.keychain_last_attempt,
            attempt,
        )?;
        s.keychain_last_attempt = Some(attempt);
        let account = crate::keychain::account(&s.vault.dir)?;
        let epoch = s.auth_epoch;
        s.keychain_busy = true;
        drop(s);
        // The system dialog must never block lock requests or connector authorization.
        let password = crate::keychain::read(&account);
        let mut s = shared.lock().unwrap();
        s.keychain_busy = false;
        ensure!(
            s.auth_epoch == epoch && crate::keychain::account(&s.vault.dir)? == account,
            reasons::unlock_request_stale()
        );
        let password = password?;
        master(&mut s, std::str::from_utf8(&password)?, true)?;
        s.auth_epoch += 1;
        s.vault.cancel_handover();
        crate::log("vault_unlocked", "macOS user authentication accepted");
        return Ok(session(&mut s));
    }
    if method == "POST" && path == "handover/resume" {
        let mode = s.mode.clone();
        s.vault.resume_handover(text(&body, "ticket"), &mode)?;
        s.auth_epoch += 1;
        crate::log("handover_resumed", &mode);
        return Ok(session(&mut s));
    }
    // The tray's "lock" has no session to send: the session lives in the page, and the tray is
    // the shell. Locking only ever takes access away, so the shell's own key is enough for it;
    // any other caller without a session is refused as before.
    if method == "POST"
        && path == "lock"
        && !s.sessions.contains(session_header)
        && from_shell(&s, caller)
    {
        lock_by_administrator(&mut s, "shell");
        return Ok(json!({"ok":true}));
    }
    if !s.sessions.contains(session_header) {
        return error(401, reasons::session_required());
    }
    if !s.vault.unlocked() {
        return error(423, reasons::vault_locked());
    }
    let parts: Vec<_> = path.split('/').collect();
    match (method, parts.as_slice()) {
        ("POST", ["lock"]) => {
            lock_by_administrator(&mut s, "administrator");
            Ok(json!({"ok":true}))
        }
        ("POST", ["handover", "prepare"]) => {
            let ticket = s.vault.prepare_handover(text(&body, "mode"))?;
            crate::log("handover_prepared", text(&body, "mode"));
            Ok(json!({"ticket":ticket}))
        }
        ("POST", ["handover", "cancel"]) => {
            s.vault.cancel_handover();
            Ok(json!({"ok":true}))
        }
        ("POST", ["keychain", "forget"]) => {
            crate::keychain::forget(&crate::keychain::account(&s.vault.dir)?)?;
            crate::log("keychain_forgotten", "administrator");
            Ok(json!({"ok":true}))
        }
        ("GET", ["ai-clients"]) => Ok(crate::integrations::detect(
            &crate::integrations::Context::system(),
        )),
        ("POST", ["ai-clients", id, "install"]) => {
            let token_id = text(&body, "tokenId");
            let item = s.vault.data["tokens"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == token_id && usable(t))
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::token_unusable()))?;
            let token = if !text(&item, "secret").is_empty() {
                text(&item, "secret")
            } else {
                text(&body, "token")
            };
            ensure!(
                !token.is_empty() && crate::hash_token(token) == text(&item, "hash"),
                reasons::token_secret_invalid()
            );
            let result = crate::integrations::install(
                &crate::integrations::Context::system(),
                id,
                token,
                port,
                text(&body, "revision"),
                body["replace"] == true,
            )?;
            // Do not report a completed file write as failed if the audit store becomes unavailable afterwards.
            let audit = s.audit.clone();
            drop(s);
            if let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"install_mcp","status":"ok"}), &reasons::event_mcp_installed(id))) {
                crate::log("mcp_config_audit_failed", &e.to_string());
            }
            Ok(result)
        }
        ("GET", ["ssh-hostkeys"]) => Ok(s.vault.data["sshHostKeys"]
            .as_object()
            .map(|pins| json!(pins))
            .unwrap_or(json!({}))),
        ("POST", ["ssh-hostkeys", "forget"]) => {
            master(&mut s, text(&body, "password"), false)?;
            let identity = text(&body, "identity");
            let expected = text(&body, "fingerprint");
            ensure!(
                !expected.is_empty()
                    && text(&s.vault.data["sshHostKeys"][identity], "fingerprint") == expected,
                reasons::fingerprint_changed()
            );
            let mut data = s.vault.data.clone();
            data["sshHostKeys"]
                .as_object_mut()
                .ok_or_else(|| anyhow::anyhow!(reasons::fingerprint_missing()))?
                .remove(identity);
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":identity,"action":"forget_ssh_host","status":"ok"}), &reasons::event_ssh_trust_removed()))?;
            crate::log("ssh_host_key_forgotten", identity);
            Ok(json!({"ok":true}))
        }
        ("GET", ["types"]) => Ok(types()),
        ("GET", ["connections"]) => Ok(json!(
            connections(&s)
                .iter()
                .cloned()
                .map(public)
                .collect::<Vec<_>>()
        )),
        ("GET", ["ssh-keys"]) => Ok(ssh_keys()),
        // Lets the form prefill from a host the user already configured for ssh.
        ("GET", ["ssh-config"]) => Ok(crate::ssh_config::load(&crate::service::home())),
        ("POST", ["connections", id, "permissions"]) => {
            let current = connections(&s)
                .iter()
                .find(|c| c["id"] == *id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::connection_missing()))?;
            if body["expected"] != permission_snapshot(&current) {
                return coded(409, "permission_changed", reasons::permission_changed());
            }
            let mut patch = public(current.clone());
            ensure!(body["readonly"].is_boolean(), reasons::readonly_shape());
            patch["readonly"] = body["readonly"].clone();
            if current["type"] == "ssh" {
                // The menu sends the access fields; `readonly` is what they add up to and is
                // compared only so that a caller with a different idea of it is told.
                patch[policy::SSH_UNRESTRICTED] = body[policy::SSH_UNRESTRICTED].clone();
                patch[policy::EXTRA_COMMANDS] = body[policy::EXTRA_COMMANDS].clone();
            }
            let mut next = draft(&mut patch, &s)?;
            ensure!(
                next["readonly"] == body["readonly"],
                reasons::ssh_permission_inconsistent()
            );
            next["updatedAt"] = json!(now());
            let before = permission_snapshot(&current);
            let after = permission_snapshot(&next);
            // Record the administrator's intent before committing; audit failure must not silently widen access.
            let mut event = described(
                json!({"client":ADMIN_CLIENT,"via":"app","connection":current["name"],"connType":current["type"],"environment":current["environment"],"action":"connection_permissions"}),
                &reasons::event_permissions_changed(&before, &after),
            );
            let audit = s.audit.clone();
            let epoch = s.auth_epoch;
            drop(s);
            let audit_id = audit.begin(&event).map_err(audit_unavailable)?;
            let mut s = shared.lock().unwrap();
            if !s.vault.unlocked()
                || s.auth_epoch != epoch
                || !s.sessions.contains(session_header)
                || !connections(&s).iter().any(|c| c == &current)
            {
                drop(s);
                event["status"] = json!("denied");
                let reason = reasons::permission_not_changed();
                note_reason(&mut event, &reason);
                audit.finish(audit_id, &event).map_err(audit_unavailable)?;
                return coded(409, "permission_changed", reason);
            }
            let mut data = s.vault.data.clone();
            let entry = data["connections"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|c| c["id"] == *id)
                .unwrap();
            *entry = next.clone();
            let committed = s.vault.commit(data);
            drop(s);
            if let Err(e) = committed {
                event["status"] = json!("error");
                event["message"] = json!(e.to_string());
                if let Err(audit_error) = audit.finish(audit_id, &event) {
                    crate::log("permission_audit_finish_failed", &audit_error.to_string());
                }
                crate::log(
                    "connection_permissions_failed",
                    &format!("id={id} error={e}"),
                );
                return Err(e);
            }
            event["status"] = json!("ok");
            if let Err(e) = audit.finish(audit_id, &event) {
                crate::log("permission_audit_finish_failed", &e.to_string());
            }
            crate::log(
                "connection_permissions_changed",
                &format!("id={id} before={before} after={after}"),
            );
            Ok(public(next))
        }
        ("POST", ["connections"]) => {
            ensure!(
                !text(&body, "name").trim().is_empty(),
                reasons::name_and_type_required()
            );
            ensure!(
                !connections(&s)
                    .iter()
                    .any(|c| c["name"] == body["name"] && c["id"] != body["id"]),
                reasons::connection_name_taken()
            );
            let moved = confirm_move(&mut s, &body)?;
            let mut conn = draft(&mut body, &s)?;
            conn["updatedAt"] = json!(now());
            let previous = connections(&s).iter().find(|c| c["id"] == conn["id"]);
            let changed: Vec<&str> = POLICY_FIELDS
                .iter()
                .filter(|(field, _)| {
                    previous.is_some_and(|old| rule_value(old, field) != rule_value(&conn, field))
                })
                .map(|(_, label)| *label)
                .collect();
            let created = previous.is_none();
            let mut data = s.vault.data.clone();
            let all = data["connections"].as_array_mut().unwrap();
            // The list order is the administrator's own arrangement, so an edit must stay where it
            // is; only a new connection goes to the end.
            match all.iter_mut().find(|c| c["id"] == conn["id"]) {
                Some(entry) => *entry = conn.clone(),
                None => all.push(conn.clone()),
            }
            s.vault.commit(data)?;
            crate::log("connection_saved", text(&conn, "id"));
            let audit = s.audit.clone();
            drop(s);
            if moved {
                admin_record(
                    &audit,
                    "connection_moved",
                    &conn,
                    reasons::event_connection_moved(),
                );
            }
            if created {
                let what = if conn["readonly"] == true {
                    reasons::event_connection_created_readonly()
                } else {
                    reasons::event_connection_created_writable()
                };
                admin_record(&audit, "connection_created", &conn, what);
            } else if !changed.is_empty() {
                admin_record(
                    &audit,
                    "connection_rules_changed",
                    &conn,
                    reasons::event_rules_changed(
                        changed
                            .iter()
                            .map(|field| field.to_string())
                            .collect::<Vec<_>>(),
                    ),
                );
            }
            Ok(public(conn))
        }
        // Switching a connection off keeps its settings and grants; only the AI's access stops.
        ("POST", ["connections", id, "enabled"]) => {
            ensure!(body["enabled"].is_boolean(), reasons::enabled_shape());
            let enabled = body["enabled"] == true;
            let mut data = s.vault.data.clone();
            let entry = data["connections"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|c| c["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::connection_missing()))?;
            if enabled {
                entry.as_object_mut().unwrap().remove("disabled");
            } else {
                entry["disabled"] = json!(true);
            }
            entry["updatedAt"] = json!(now());
            let saved = entry.clone();
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            let what = if enabled {
                reasons::event_connection_enabled()
            } else {
                reasons::event_connection_disabled()
            };
            if let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":saved["name"],"connType":saved["type"],"environment":saved["environment"],"action":if enabled {"connection_enabled"} else {"connection_disabled"},"status":"ok"}), &what)) {
                crate::log("audit_record_failed", &e.to_string());
            }
            crate::log(
                if enabled {
                    "connection_enabled"
                } else {
                    "connection_disabled"
                },
                id,
            );
            Ok(public(saved))
        }
        ("POST", ["connections", "order"]) => {
            // The page sends the complete arrangement. Anything other than a permutation of the
            // saved connections means its list is stale, and applying it could drop or duplicate one.
            let wanted: Vec<&str> = body["ids"]
                .as_array()
                .map(|ids| ids.iter().filter_map(Value::as_str).collect())
                .unwrap_or_default();
            let current = connections(&s);
            let unique: HashSet<&str> = wanted.iter().copied().collect();
            if wanted.len() != current.len()
                || unique.len() != current.len()
                || !current.iter().all(|c| unique.contains(text(c, "id")))
            {
                return coded(409, "connections_changed", reasons::connections_changed());
            }
            let ordered: Vec<Value> = wanted
                .iter()
                .filter_map(|id| current.iter().find(|c| text(c, "id") == *id).cloned())
                .collect();
            let mut data = s.vault.data.clone();
            data["connections"] = json!(ordered);
            s.vault.commit(data)?;
            crate::log("connections_reordered", &format!("count={}", wanted.len()));
            Ok(json!({"ok":true}))
        }
        ("DELETE", ["connections", id]) => {
            let users: Vec<_> = connections(&s)
                .iter()
                .filter(|c| c["via"] == *id)
                .map(|c| text(c, "name"))
                .collect();
            ensure!(
                users.is_empty(),
                reasons::connection_used_as_jump(
                    users
                        .iter()
                        .map(|user| user.to_string())
                        .collect::<Vec<_>>()
                )
            );
            let mut data = s.vault.data.clone();
            data["connections"]
                .as_array_mut()
                .unwrap()
                .retain(|c| c["id"] != *id);
            // Remove stale grants atomically with the resource, including per-connection overrides.
            for token in data["tokens"].as_array_mut().unwrap() {
                if let Some(scope) = token["connections"].as_array_mut() {
                    scope.retain(|value| value != id);
                }
                if let Some(modes) = token["connectionModes"].as_object_mut() {
                    modes.remove(*id);
                }
            }
            // Only the labels: the audit line has no use for the connection's secrets.
            let removed = connections(&s)
                .iter()
                .find(|c| c["id"] == *id)
                .map(|c| json!({"name":c["name"],"type":c["type"],"environment":c["environment"]}));
            s.vault.commit(data)?;
            crate::log("connection_deleted", id);
            if let Some(removed) = removed {
                let audit = s.audit.clone();
                drop(s);
                admin_record(
                    &audit,
                    "connection_deleted",
                    &removed,
                    reasons::event_connection_deleted(),
                );
                if let Err(e) = audit.forget_connection(id) {
                    crate::log("connection_activity_failed", &e.to_string());
                }
            }
            Ok(json!({"ok":true}))
        }
        ("POST", ["connections", "test"]) => {
            // Testing a draft dials out with the saved secrets just as saving would.
            confirm_move(&mut s, &body)?;
            let conn = crate::vault::SensitiveJson(draft(&mut body, &s)?);
            let all =
                crate::vault::SensitiveJson(Value::Array(execution_chain(connections(&s), &conn)));
            drop(s);
            test_connection(shared, &conn, all.as_array().unwrap())
        }
        ("POST", ["connections", id, "test"]) => {
            let conn = connections(&s)
                .iter()
                .find(|c| c["id"] == *id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::connection_missing()))?;
            let conn = crate::vault::SensitiveJson(conn);
            let all =
                crate::vault::SensitiveJson(Value::Array(execution_chain(connections(&s), &conn)));
            drop(s);
            test_connection(shared, &conn, all.as_array().unwrap())
        }
        ("POST", ["connections", id, "reveal"]) => {
            let conn = connections(&s)
                .iter()
                .find(|c| c["id"] == *id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::connection_missing()))?;
            let conn = crate::vault::SensitiveJson(conn);
            master(&mut s, text(&body, "password"), false)?;
            let audit = s.audit.clone();
            let epoch = s.auth_epoch;
            drop(s);
            audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":conn["name"],"connType":conn["type"],"action":"reveal","status":"ok"}), &reasons::event_secret_viewed()))?;
            let s = shared.lock().unwrap();
            ensure!(
                s.vault.unlocked() && s.auth_epoch == epoch && s.sessions.contains(session_header),
                reasons::session_gone_no_secret()
            );
            ensure!(
                connections(&s).iter().any(|current| current == &*conn),
                reasons::connection_changed_no_secret()
            );

            Ok(
                json!({"password":text(&conn,"password"),"privateKey":text(&conn,"privateKey"),"passphrase":text(&conn,"passphrase")}),
            )
        }
        ("GET", ["token-activity"]) => {
            let audit = s.audit.clone();
            drop(s);
            audit.token_activity()
        }
        ("GET", ["connection-activity"]) => {
            let audit = s.audit.clone();
            drop(s);
            audit.connection_activity()
        }
        ("GET", ["tokens"]) => Ok(json!(
            s.vault.data["tokens"]
                .as_array()
                .unwrap()
                .iter()
                .cloned()
                .map(public_token)
                .collect::<Vec<_>>()
        )),
        ("POST", ["tokens"]) => {
            ensure!(
                !text(&body, "name").trim().is_empty(),
                reasons::token_name_required()
            );
            // 有效期：不传为永久；界面提供 30 / 90 天。
            let expires_at = expires_at(&body)?;
            let token = format!("wd_{}", crate::random_token());
            let item = json!({"id":uuid::Uuid::new_v4().to_string(),"name":body["name"],"prefix":&token[..7],"hash":crate::hash_token(&token),"secret":token,"createdAt":now(),"expiresAt":expires_at,"revoked":false,"connections":normalize_scope(&body,&s)?,"connectionModes":normalize_modes(&body,&s)?});
            let mut data = s.vault.data.clone();
            data["tokens"].as_array_mut().unwrap().push(item.clone());
            s.vault.commit(data)?;
            let mut output = public_token(item);
            let audit = s.audit.clone();
            drop(s);
            admin_record(
                &audit,
                "token_issued",
                &Value::Null,
                match scope_size(&output) {
                    Some(count) => reasons::event_token_issued_some(text(&output, "name"), count),
                    None => reasons::event_token_issued_all(text(&output, "name")),
                },
            );
            output["token"] = json!(token);
            crate::log("token_issued", text(&output, "id"));
            Ok(output)
        }
        // Reusable secrets stay inside the encrypted vault; ordinary listing never returns them.
        ("POST", ["tokens", id, "reveal"]) => {
            master(&mut s, text(&body, "password"), false)?;
            let item = s.vault.data["tokens"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == *id)
                .cloned()
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            ensure!(item["revoked"] != true, reasons::token_revoked());
            ensure!(!expired(&item), reasons::token_expired_issue_new());
            ensure!(
                !text(&item, "secret").is_empty(),
                reasons::token_secret_not_stored()
            );
            let audit = s.audit.clone();
            let epoch = s.auth_epoch;
            drop(s);
            audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"reveal_token","status":"ok"}), &reasons::event_token_setup_viewed()))?;
            let s = shared.lock().unwrap();
            ensure!(
                s.vault.unlocked() && s.auth_epoch == epoch && s.sessions.contains(session_header),
                reasons::session_gone_no_secret()
            );
            ensure!(
                s.vault.data["tokens"]
                    .as_array()
                    .is_some_and(|tokens| tokens
                        .iter()
                        .any(|current| current == &item && usable(current))),
                reasons::token_changed_no_secret()
            );

            crate::log("token_revealed", id);
            Ok(json!({"token":item["secret"]}))
        }
        // 续期：令牌原文不变，AI 工具里的配置无需改动；已过期的也能恢复，已吊销的不行。
        ("POST", ["tokens", id, "expiry"]) => {
            let expires = expires_at(&body)?;
            let mut data = s.vault.data.clone();
            let item = data["tokens"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|t| t["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            ensure!(item["revoked"] != true, reasons::token_revoked_no_renew());
            item["expiresAt"] = expires.clone();
            let name = text(item, "name").to_string();
            s.vault.commit(data)?;
            let what = match expires.as_str() {
                Some(date) => reasons::event_token_renewed_until(&name, &date[..DATE_CHARS]),
                None => reasons::event_token_renewed_forever(&name),
            };
            let audit = s.audit.clone();
            drop(s);
            if let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"renew_token","status":"ok"}), &what)) {
                crate::log("audit_record_failed", &e.to_string());
            }
            crate::log("token_renewed", id);
            Ok(json!({"ok":true,"expiresAt":expires}))
        }
        // Unlike revoking, switching a token off can be undone and keeps its scope and secret.
        ("POST", ["tokens", id, "enabled"]) => {
            ensure!(body["enabled"].is_boolean(), reasons::enabled_shape());
            let enabled = body["enabled"] == true;
            let mut data = s.vault.data.clone();
            let item = data["tokens"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|t| t["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            ensure!(item["revoked"] != true, reasons::token_revoked_no_toggle());
            if enabled {
                item.as_object_mut().unwrap().remove("disabled");
            } else {
                item["disabled"] = json!(true);
            }
            let saved = item.clone();
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            let name = text(&saved, "name");
            let what = if enabled {
                reasons::event_token_enabled(name)
            } else {
                reasons::event_token_disabled(name)
            };
            if let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":if enabled {"token_enabled"} else {"token_disabled"},"status":"ok"}), &what)) {
                crate::log("audit_record_failed", &e.to_string());
            }
            crate::log(
                if enabled {
                    "token_enabled"
                } else {
                    "token_disabled"
                },
                id,
            );
            Ok(public_token(saved))
        }
        // The name is only a label: grants and audit attribution go by the token id.
        ("POST", ["tokens", id, "name"]) => {
            let name = text(&body, "name").trim().to_string();
            ensure!(!name.is_empty(), reasons::token_name_required());
            ensure!(
                name.chars().count() <= TOKEN_NAME_MAX_CHARS,
                reasons::token_name_too_long(TOKEN_NAME_MAX_CHARS)
            );
            let mut data = s.vault.data.clone();
            let item = data["tokens"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|t| t["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            let previous = text(item, "name").to_string();
            item["name"] = json!(name);
            let saved = item.clone();
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            if previous != name
                && let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"token_renamed","status":"ok"}), &reasons::event_token_renamed(&previous, &name)))
            {
                crate::log("audit_record_failed", &e.to_string());
            }
            crate::log("token_renamed", id);
            Ok(public_token(saved))
        }
        ("POST", ["tokens", id, action]) if *action == "scope" || *action == "revoke" => {
            let modes = if *action == "scope" {
                normalize_modes(&body, &s)?
            } else {
                Value::Null
            };
            let scope = if *action == "scope" {
                normalize_scope(&body, &s)?
            } else {
                Value::Null
            };
            let mut data = s.vault.data.clone();
            let item = data["tokens"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|t| t["id"] == *id)
                .ok_or_else(|| anyhow::anyhow!(reasons::token_missing_record()))?;
            if *action == "scope" {
                item["connections"] = scope;
                item["connectionModes"] = modes;
            } else {
                item["revoked"] = json!(true);
            }
            let name = text(item, "name");
            let what = if *action != "scope" {
                reasons::event_token_revoked(name)
            } else {
                match scope_size(item) {
                    Some(count) => reasons::event_token_scope_some(name, count),
                    None => reasons::event_token_scope_all(name),
                }
            };
            s.vault.commit(data)?;
            let audit = s.audit.clone();
            drop(s);
            admin_record(
                &audit,
                if *action == "scope" {
                    "token_scope_changed"
                } else {
                    "token_revoked"
                },
                &Value::Null,
                what,
            );
            crate::log(
                if *action == "scope" {
                    "token_scope_changed"
                } else {
                    "token_revoked"
                },
                id,
            );
            Ok(json!({"ok":true}))
        }
        // The App has no file API; the gateway writes to a path the user picked in a system save panel.
        ("POST", ["audit", "export"]) => {
            let path = PathBuf::from(text(&body, "path"));
            ensure!(path.is_absolute(), reasons::export_path_relative());
            ensure!(
                path.extension().is_some_and(
                    |e| e.eq_ignore_ascii_case("csv") || e.eq_ignore_ascii_case("json")
                ),
                reasons::export_format()
            );
            let filters: HashMap<String, String> = body
                .as_object()
                .map(|o| {
                    o.iter()
                        .filter(|(k, _)| k.as_str() != "path")
                        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string())))
                        .collect()
                })
                .unwrap_or_default();
            let audit = s.audit.clone();
            drop(s);
            let count = audit.export(&filters, &path)?;
            audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"export_audit","status":"ok"}), &reasons::event_audit_exported(count, &path.display())))?;
            Ok(json!({"count":count,"path":path.display().to_string()}))
        }
        ("GET", ["audit-review"]) => {
            let audit = s.audit.clone();
            drop(s);
            audit.work_review(query)
        }
        ("GET", ["audit-task"]) => {
            let token_id = query.get("tokenId").map(String::as_str).unwrap_or("");
            let task_id = query.get("taskId").map(String::as_str).unwrap_or("");
            ensure!(
                !token_id.is_empty() && !task_id.is_empty(),
                reasons::task_ids_required()
            );
            let audit = s.audit.clone();
            drop(s);
            audit.task_summary(token_id, task_id)
        }
        ("GET", ["audit-changes"]) => {
            let number = |key: &str, fallback: i64| -> Result<i64> {
                Ok(query
                    .get(key)
                    .map(|value| value.parse::<i64>())
                    .transpose()?
                    .unwrap_or(fallback))
            };
            let after = number("after", 0)?;
            let limit = number("limit", 100)?;
            ensure!(after >= 0 && limit >= 1, reasons::changes_cursor_invalid());
            let actor = query
                .get("actor")
                .map(String::as_str)
                .unwrap_or("all")
                .to_string();
            let audit = s.audit.clone();
            drop(s);
            audit.changes(after, limit as usize, &actor)
        }
        ("GET", ["audit-denials"]) => {
            let after = query
                .get("after")
                .map(|value| value.parse::<i64>())
                .transpose()?
                .unwrap_or(0);
            ensure!(after >= 0, reasons::read_position_invalid());
            let audit = s.audit.clone();
            drop(s);
            audit.denied_summary(after)
        }
        ("GET", ["audit"]) => {
            // Searches may scan the whole table; never hold the state lock while they run.
            let audit = s.audit.clone();
            drop(s);
            audit.query(query)
        }
        ("GET", ["approvals"]) => Ok(s.approvals.list()),
        ("GET", ["approvals", id]) => s.approvals.detail(id),
        ("POST", ["approvals", id]) => {
            let allow = body["allow"]
                .as_bool()
                .ok_or_else(|| anyhow::anyhow!(reasons::approval_decision_invalid()))?;
            s.approvals.decide(id, allow)?;
            crate::log("approval_decided", &format!("id={id} allow={allow}"));
            Ok(json!({"ok":true}))
        }
        ("GET", ["settings"]) => {
            let mut value = serde_json::to_value(&s.settings)?;
            if let Some(warning) = &s.settings.load_warning {
                value["warning"] = json!(warning);
            }
            Ok(value)
        }
        ("POST", ["settings"]) => {
            // Partial updates: fields not sent keep their current values.
            let mut merged = serde_json::to_value(&s.settings)?;
            for (key, value) in body.as_object().into_iter().flatten() {
                merged[key] = value.clone();
            }
            let next: Settings = serde_json::from_value(merged)?;
            crate::settings::save(&s.vault.dir, &next)?;
            // The vault's copy is the one that counts (see `adopt_sealed_settings`). If sealing
            // fails the request fails and the old value stays in force; the next unlock puts
            // the file back in step.
            if next.require_write_approval != s.settings.require_write_approval {
                seal_write_approval(&mut s, next.require_write_approval)?;
            }
            let retention_changed = next.audit_retention_days != s.settings.audit_retention_days;
            // The two switches that decide how much stands between the AI and a write, or
            // between a walked-away laptop and the vault.
            let mut loosened = Vec::new();
            if next.require_write_approval != s.settings.require_write_approval {
                loosened.push(if next.require_write_approval {
                    reasons::event_write_approval_on()
                } else {
                    reasons::event_write_approval_off()
                });
            }
            if next.auto_lock != s.settings.auto_lock {
                loosened.push(reasons::event_auto_lock_changed(
                    &s.settings.auto_lock,
                    &next.auto_lock,
                ));
            }
            s.settings = next.clone();
            crate::log(
                "settings_saved",
                &format!(
                    "auditRetentionDays={} autoLock={} requireWriteApproval={}",
                    next.audit_retention_days, next.auto_lock, next.require_write_approval
                ),
            );
            let audit = s.audit.clone();
            drop(s);
            // One row per change: each has its own code, and a row holds one.
            for change in loosened {
                admin_record(&audit, "settings_changed", &Value::Null, change);
            }
            if retention_changed {
                match audit.purge(next.audit_retention_days) {
                    Ok(n) => crate::log("audit_purged", &n.to_string()),
                    Err(e) => crate::log("audit_purge_failed", &e.to_string()),
                }
            }
            Ok(serde_json::to_value(&next)?)
        }
        ("POST", ["master-password"]) => {
            master(&mut s, text(&body, "password"), false)?;
            let next = text(&body, "newPassword");
            ensure!(next != text(&body, "password"), reasons::master_unchanged());
            // The Keychain record is bound to the vault salt, so it has to move with the new salt.
            let keychain_account = crate::keychain::supported()
                .then(|| crate::keychain::account(&s.vault.dir).ok())
                .flatten()
                .filter(|account| crate::keychain::saved(account));
            s.vault.rekey(next)?;
            s.auth_epoch += 1;
            s.vault.cancel_handover();
            crate::log("master_password_changed", "administrator");
            let mut result = json!({"ok":true});
            if let Some(old) = keychain_account {
                let moved = crate::keychain::forget(&old)
                    .and_then(|_| crate::keychain::account(&s.vault.dir))
                    .and_then(|account| crate::keychain::save(&account, next));
                if let Err(e) = moved {
                    crate::log("keychain_update_failed", &e.to_string());
                    let warning = reasons::master_changed_keychain_stale(&e);
                    result["warning"] = json!(warning);
                }
            }
            let audit = s.audit.clone();
            drop(s);
            if let Err(e) = audit.record(&described(json!({"client":ADMIN_CLIENT,"via":"app","connection":"","action":"change_master_password","status":"ok"}), &reasons::event_master_changed())) {
                crate::log("audit_record_failed", &e.to_string());
            }
            Ok(result)
        }
        ("POST", ["service", action]) if ["install", "uninstall", "stop"].contains(action) => {
            let dir = s.vault.dir.clone();
            let mode = s.mode.clone();
            let action = action.to_string();
            drop(s);
            // Installing would register the desktop shell itself as the background service and
            // exit this process, taking the window with it.
            ensure!(mode != EMBEDDED_MODE, reasons::service_embedded());
            if action == "install" {
                if mode == "launchd" {
                    return Ok(json!({"ok":true,"already":true}));
                }
                crate::service::install(&dir, port, true)?;
                std::thread::spawn(|| {
                    std::thread::sleep(HANDOVER_DELAY);
                    std::process::exit(0);
                });
            } else {
                if mode != "launchd" {
                    if action == "uninstall" {
                        return Ok(json!({"ok":true,"already":true}));
                    }
                    bail!(reasons::service_not_installed());
                }
                std::thread::spawn(move || {
                    std::thread::sleep(HANDOVER_DELAY);
                    if let Err(e) = crate::service::control(&action, port) {
                        crate::log("service_control_failed", &e.to_string());
                    }
                });
            }
            Ok(json!({"ok":true}))
        }
        _ => error(404, reasons::endpoint_missing()),
    }
}
fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
/// Protocol-level failures retain the same domain codes as tool failures for all clients.
fn rpc_failure(id: Value, number: i64, e: &anyhow::Error) -> Value {
    let mut value = rpc_error(id, number, &e.to_string());
    value["error"]["data"] = error_body(e);
    value
}
/// Fixed metadata queries share execution authorization, rate limits and audit with user queries.
fn describe_connection(
    shared: &Shared,
    token: &Value,
    name: &str,
    task: &Value,
    via: &str,
) -> Result<Value> {
    let visible = list(&shared.lock().unwrap(), token)?;
    let connection = visible
        .as_array()
        .unwrap()
        .iter()
        .find(|c| text(c, "name") == name)
        .ok_or_else(|| anyhow::anyhow!(reasons::connection_unavailable()))?;
    let kind = text(connection, "type");
    let query = match kind {
        "mysql" | "mariadb" => {
            "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION"
        }
        "postgres" => {
            "SELECT table_schema, table_name, column_name, data_type, is_nullable FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_schema, table_name, ordinal_position"
        }
        "sqlserver" => {
            "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE FROM INFORMATION_SCHEMA.COLUMNS ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION"
        }
        "sqlite" => {
            "SELECT s.name AS table_name, p.name AS column_name, p.type AS data_type FROM sqlite_schema AS s JOIN pragma_table_info(s.name) AS p WHERE s.type IN ('table', 'view') AND s.name NOT LIKE 'sqlite_%' ORDER BY s.name, p.cid"
        }
        "clickhouse" => {
            "SELECT database, table, name, type FROM system.columns WHERE database = currentDatabase() ORDER BY table, position"
        }
        "mongodb" => r#"{"operation":"listCollections"}"#,
        _ => return error(400, reasons::describe_unsupported()),
    };
    let mut structure = execute(
        shared,
        token,
        via,
        name,
        kind,
        query,
        CallOptions {
            limit: &Value::Null,
            task,
        },
    )?;
    // The structure still lists restricted tables and columns; say which ones cannot be read, so
    // the AI does not plan a query around them.
    for field in [
        crate::sql_rules::DENIED_TABLES,
        crate::sql_rules::DENIED_COLUMNS,
        "accessRuleUsage",
    ] {
        if !connection[field].is_null() {
            structure[field] = connection[field].clone();
        }
    }
    Ok(structure)
}
/// Every tool accepts the same optional task fields so grouping covers listing and discovery too.
fn with_task_properties(mut properties: Value) -> Value {
    properties["task_id"] = json!({"type":"string","description":TASK_ID_DESCRIPTION});
    properties["task"] = json!({"type":"string","description":TASK_TITLE_DESCRIPTION});
    properties
}
fn tools() -> Value {
    let mut tools = vec![
        json!({"name":"check_policy","description":"Dry run: tells whether a SQL statement or command would be allowed or refused on the given connection, with a reason code. allowed only means the policy permits it; requiresApproval says whether running it would need approval by a person. Nothing is executed, counted against rate limits or audited. Use it first when unsure, to avoid repeated refusals.","inputSchema":{"type":"object","properties":with_task_properties(json!({"connection":{"type":"string","description":"Connection name"},"sql":{"type":"string","description":"The SQL to check (SQL connections)"},"command":{"type":"string","description":"The command or JSON to check (Redis, SSH, MongoDB, search engines)"}})),"required":["connection"]},"annotations":{"readOnlyHint":true}}),
        json!({"name":"describe_connection","description":"Read-only structure discovery: MySQL/MariaDB, PostgreSQL, SQLite and ClickHouse return table and column definitions, and MongoDB returns collection names. At most 200 items by default; when truncated is set, use the query tool of that type to filter by table. It reads no data rows and does not support SSH, Redis or search engines. MySQL needs a default database configured. Subject to the permission of the token, rate limits and auditing.","inputSchema":{"type":"object","properties":with_task_properties(json!({"connection":{"type":"string"}})),"required":["connection"]},"annotations":{"readOnlyHint":true}}),
        json!({"name":"list_connections","description":"Lists the connections this token may access and whether each is read-only, without credentials. List the connections first, then use the tool for the type of each.","inputSchema":{"type":"object","properties":with_task_properties(json!({}))},"annotations":{"readOnlyHint":true}}),
    ];
    for kind in crate::catalog::KINDS {
        let field = crate::catalog::command_field(kind);
        let description = match *kind {
            "mongodb" => {
                "A structured MongoDB request as a JSON string. operation: ping/listCollections/find/aggregate/count/insertOne/updateMany/deleteMany; collection is the collection name; filter/projection/sort/document/update are objects; pipeline is an array; limit defaults to 100 and is at most 2000. $out/$merge and server-side JavaScript are not allowed, and writes need a read-write connection."
            }
            "http" => {
                "Sends a request to an HTTP API. Write it as a JSON string: {\"method\":\"GET\",\"path\":\"/api/v1/status\",\"query\":{\"limit\":10}}, with optional body (JSON or a string) and headers (only Accept, Content-Type and Accept-Language can be set). Give the path only, not the host: Warden adds the address and the authentication header from the settings of the connection, so you neither get nor need the credentials. Put query parameters in query, not in path. A read-only connection allows only GET and HEAD; when the connection limits paths, see allowedPaths from list_connections, and the path is appended to basePath. Redirects are not followed (a 3xx comes back as it is, with Location). Returns status, headers and body."
            }
            "elasticsearch" | "opensearch" => {
                "A search engine request as a JSON string, such as {\"method\":\"POST\",\"path\":\"/my-index/_search\",\"body\":{\"query\":{\"match_all\":{}},\"size\":20}}. A read-only connection allows only searches and specific metadata endpoints. External URLs and query parameters in the path are not allowed."
            }
            "ssh" => {
                "Runs a command over SSH, within the command permission of the connection: for which commands a restricted connection allows and how to write them, see allowedCommands and commandSyntax from list_connections. The timeout follows the connection (60 seconds by default, see timeoutSecs from list_connections)."
            }
            "redis" => {
                "Runs a command in redis-cli format. A read-only connection allows only reads; use SCAN instead of KEYS."
            }
            "sqlserver" => {
                "Runs one T-SQL statement on SQL Server. A read-only connection allows only SELECT / WITH queries and runs them in a transaction that is always rolled back; EXEC, SELECT INTO, OPENROWSET and the like are not allowed. There is no LIMIT: use SELECT TOP (200) … to limit rows. At most 200 rows are returned by default, and the limit parameter can raise that to 2000. After a permission refusal do not repeat the request; rewrite it as a query or ask the user to adjust the permission. Every operation is authorized by the token and audited."
            }
            "sqlite" => {
                "Runs one SQL statement on the local SQLite file chosen by the administrator. A read-only connection does not allow writes, and no connection allows ATTACH, extensions or file functions."
            }
            _ => {
                "Runs one SQL statement; a read-only connection uses the read-only protection of the database. At most 200 rows are returned by default, and the limit parameter can raise that to 2000. Prefer to write LIMIT 200 yourself and select only the columns you need: truncating the response does not reduce the work the database does. On a read-only connection, CTEs that write and EXPLAIN ANALYZE are not allowed. After a permission refusal do not repeat the request; rewrite it as a query or ask the user to adjust the permission. Every operation is authorized by the token and audited."
            }
        };
        let mut properties = json!({"connection":{"type":"string","description":"Connection name; confirm it with list_connections first"}});
        if *kind != "ssh" {
            properties["limit"] = json!({"type":"integer","minimum":1,"maximum":2000,"default":200,"description":"Upper limit on the number of items returned; combine it with SQL LIMIT or the search size to reduce the work the database does."});
        }
        let field_description = match *kind {
            "mongodb" => "A MongoDB operation as a JSON string",
            "elasticsearch" | "opensearch" => {
                "A JSON string with method, path and an optional body"
            }
            "http" => "A JSON string with method, path and optional query, body and headers",
            "ssh" => "The command to run",
            "redis" => "A command in redis-cli format",
            _ => "One SQL statement",
        };
        properties[field] = json!({"type":"string","description":field_description});
        tools.push(json!({"name":crate::catalog::tool_name(kind),"description":format!("{description} {}", crate::approvals::AI_GUIDANCE),"inputSchema":{"type":"object","properties":with_task_properties(properties),"required":["connection",field]}}));
    }
    json!(tools)
}
/// Receiving an authenticated request proves reachability, not that a database query succeeded.
fn observe_token(shared: &Shared, token: &Value, via: &str) {
    let audit = {
        let mut s = shared.lock().unwrap();
        s.last_ai_request = Some(Instant::now());
        s.audit.clone()
    };
    if let Err(e) = audit.touch_token(text(token, "id"), via) {
        crate::log("token_activity_failed", &e.to_string());
    }
}
/// Handshake and listing events make a new integration visible before its first database query.
fn record_client_event(
    shared: &Shared,
    token: &Value,
    via: &str,
    action: &str,
    result: &Result<Value>,
    task: &Value,
) {
    let audit = shared.lock().unwrap().audit.clone();
    let (status, message) = match result {
        Ok(_) => ("ok", None),
        Err(e) => ("error", Some(e.to_string())),
    };
    let what = match action {
        "initialize" => Some(reasons::event_mcp_handshake()),
        "tools/list" => Some(reasons::event_tools_listed()),
        "list_connections" => Some(reasons::event_connections_listed()),
        _ => None,
    };
    if let Err(e) = audit.record(&{
        let event = json!({"tokenId":token["id"],"client":token["name"],"via":via,"action":action,"content":action,"status":status,"message":message,"taskId":task["id"],"taskTitle":task["title"]});
        match &what {
            Some(what) => described(event, what),
            None => event,
        }
    }) {
        crate::log("audit_record_failed", &e.to_string());
    }
}
const CONNECTIONS_RESOURCE: &str = "warden://connections";
/// Resources let clients like Claude Code attach a connection or its schema with `@` instead of a
/// tool round-trip. They reuse the same listing and discovery paths, so scope and audit still apply.
fn resources(shared: &Shared, token: &Value) -> Result<Vec<Value>> {
    let visible = list(&shared.lock().unwrap(), token)?;
    let mut items = vec![
        json!({"uri":CONNECTIONS_RESOURCE,"name":"Connections","description":"The connections this token may access, with their permissions","mimeType":"application/json"}),
    ];
    for c in visible.as_array().unwrap() {
        let mut uri = url::Url::parse(CONNECTIONS_RESOURCE).unwrap();
        uri.path_segments_mut().unwrap().push(text(c, "name"));
        let description = if text(c, "description").is_empty() {
            format!("{} connection", text(c, "type"))
        } else {
            text(c, "description").to_string()
        };
        items.push(json!({"uri":uri.to_string(),"name":c["name"],"description":description,"mimeType":"application/json"}));
    }
    Ok(items)
}
/// Per-connection resources carry the listing entry plus discovered structure where supported;
/// a discovery failure is reported inside the resource rather than failing the read.
fn read_resource(shared: &Shared, token: &Value, uri: &str, via: &str) -> Result<Option<Value>> {
    let visible = list(&shared.lock().unwrap(), token)?;
    if uri == CONNECTIONS_RESOURCE {
        return Ok(Some(visible));
    }
    let Ok(parsed) = url::Url::parse(uri) else {
        return Ok(None);
    };
    let name = parsed
        .path_segments()
        .and_then(|mut segments| segments.next_back())
        .map(percent_decode)
        .unwrap_or_default();
    if parsed.scheme() != "warden" || parsed.host_str() != Some("connections") || name.is_empty() {
        return Ok(None);
    }
    let Some(entry) = visible
        .as_array()
        .unwrap()
        .iter()
        .find(|c| text(c, "name") == name)
    else {
        return Ok(None);
    };
    let mut value = json!({"connection":entry});
    let kind = text(entry, "type");
    if crate::catalog::sql(kind) || kind == "mongodb" {
        match describe_connection(shared, token, &name, &Value::Null, via) {
            Ok(schema) => value["schema"] = schema,
            Err(e) => value["schemaError"] = json!(e.to_string()),
        }
    }
    Ok(Some(value))
}
/// The part of MCP that says nothing about the vault: protocol negotiation, liveness, and the
/// fixed catalog of tools. `None` for every other method.
fn mcp_handshake(body: &Value) -> Option<Value> {
    Some(match text(body, "method") {
        "initialize" => {
            let version = text(&body["params"], "protocolVersion");
            let negotiated = if [
                "2024-11-05",
                "2025-03-26",
                "2025-06-18",
                crate::MCP_PROTOCOL_VERSION,
            ]
            .contains(&version)
            {
                version
            } else {
                crate::MCP_PROTOCOL_VERSION
            };
            json!({"protocolVersion":negotiated,"capabilities":{"tools":{"listChanged":false},"resources":{"listChanged":false,"subscribe":false}},"serverInfo":{"name":"warden","version":env!("CARGO_PKG_VERSION")},"instructions":format!("{} {}", MCP_INSTRUCTIONS, crate::approvals::AI_GUIDANCE)})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":tools()}),
        _ => return None,
    })
}
/// What an MCP client gets while the vault is locked: the handshake, and nothing else.
///
/// Tokens are checked against hashes kept inside the encrypted vault, so while it is locked no
/// caller can be told apart from any other. Refusing the handshake for that reason made every
/// AI tool that starts before the vault is unlocked record the server as failed, and it then
/// stays failed until someone reconnects it by hand. The handshake carries nothing that needs
/// protecting: the protocol version and a tool catalog that is the same for every token and
/// names no connection. So it is answered without a token check, and only it:
/// - every tool call, the connection list and the resources still need an unlocked vault and a
///   valid token, exactly as before;
/// - nothing is written to the audit or the token activity, since there is no identity to
///   attribute it to and an unauthenticated caller must not be able to fill them;
/// - a wrong token is not noticed here, only at the first call after unlocking.
///
/// Everything else is still refused, but as a well-formed MCP answer over HTTP 200 instead of
/// an HTTP 423: clients treat a non-2xx status as the transport breaking (the official SDK
/// throws), which would fail the connection after all. A tool call gets an ordinary failed
/// tool result saying the vault is locked, so the AI can tell the user and simply try again
/// after unlocking.
///
/// `None` (a request that is not valid JSON-RPC) keeps the plain HTTP refusal.
fn mcp_while_locked(body: &Value, locked: &anyhow::Error) -> Option<(u16, Value)> {
    if body["jsonrpc"] != "2.0" || !body["method"].is_string() || body.is_array() {
        return None;
    }
    // Notifications (`notifications/initialized` completes the handshake) expect no reply.
    if body.get("id").is_none() {
        return Some((202, Value::Null));
    }
    let id = body["id"].clone();
    let method = text(body, "method");
    if let Some(value) = mcp_handshake(body) {
        if method == "initialize" {
            crate::log(
                "mcp_handshake_while_locked",
                "tools stay locked until the vault is unlocked",
            );
        }
        return Some((200, json!({"jsonrpc":"2.0","id":id,"result":value})));
    }
    Some((
        200,
        if method == "tools/call" {
            let failed = json!({"isError":true,"content":[{"type":"text","text":locked.to_string()}],"structuredContent":error_body(locked)});
            json!({"jsonrpc":"2.0","id":id,"result":failed})
        } else {
            rpc_failure(id, -32001, locked)
        },
    ))
}
fn mcp(shared: &Shared, token: &Value, body: &Value, via: &str) -> (u16, Value) {
    let id = body["id"].clone();
    if body["jsonrpc"] != "2.0" || !body["method"].is_string() || body.is_array() {
        return (400, rpc_error(id, -32600, "Invalid Request"));
    }
    if body.get("id").is_none() {
        return (202, Value::Null);
    }
    let result = if let Some(value) = mcp_handshake(body) {
        Ok(value)
    } else {
        match text(body, "method") {
            "resources/list" => resources(shared, token).map(|list| json!({"resources":list})),
            "resources/templates/list" => Ok(json!({"resourceTemplates":[]})),
            "resources/read" => {
                match read_resource(shared, token, text(&body["params"], "uri"), via) {
                    Ok(Some(value)) => Ok(
                        json!({"contents":[{"uri":text(&body["params"],"uri"),"mimeType":"application/json","text":serde_json::to_string_pretty(&value).unwrap()}]}),
                    ),
                    Ok(None) => return (200, rpc_error(id, -32002, "Resource not found")),
                    Err(e) => Err(e),
                }
            }
            "tools/call" => {
                let args = &body["params"]["arguments"];
                let name = text(&body["params"], "name");
                let kind = if name == "describe_connection" {
                    "describe"
                } else if name == "list_connections" {
                    "list"
                } else if name == "check_policy" {
                    "check"
                } else {
                    match crate::catalog::KINDS
                        .iter()
                        .find(|kind| crate::catalog::tool_name(kind) == name)
                    {
                        Some(kind) => *kind,
                        None => return (200, rpc_error(id, -32602, "Unknown tool")),
                    }
                };
                if kind != "list"
                    && kind != "describe"
                    && kind != "check"
                    && (!args["connection"].is_string()
                        || !args[crate::catalog::command_field(kind)].is_string())
                {
                    return (
                        200,
                        rpc_error(id, -32602, "connection and command/sql must be strings"),
                    );
                }
                let task = task_value(text(args, "task_id"), text(args, "task"));
                let value = if kind == "describe" {
                    describe_connection(shared, token, text(args, "connection"), &task, via)
                } else if kind == "check" {
                    let content = if args["sql"].is_string() {
                        text(args, "sql")
                    } else {
                        text(args, "command")
                    };
                    check_policy(shared, token, text(args, "connection"), content)
                } else if kind == "list" {
                    let result = list(&shared.lock().unwrap(), token);
                    record_client_event(shared, token, via, "list_connections", &result, &task);
                    result
                } else {
                    execute(
                        shared,
                        token,
                        via,
                        text(args, "connection"),
                        kind,
                        text(args, crate::catalog::command_field(kind)),
                        CallOptions {
                            limit: &args["limit"],
                            task: &task,
                        },
                    )
                };
                Ok(match value {
                    Ok(v) => {
                        // structuredContent must be an object; listings are arrays, so wrap those.
                        let structured = if v.is_object() {
                            v.clone()
                        } else {
                            json!({"result": v})
                        };
                        json!({"content":[{"type":"text","text":serde_json::to_string_pretty(&v).unwrap()}],"structuredContent":structured})
                    }
                    Err(e) => {
                        {
                            // Many clients show the model only the text block, so the next step goes there too.
                            let text = match hint(&e) {
                                Some(hint) => format!("{e}\n{hint}"),
                                None => e.to_string(),
                            };
                            json!({"isError":true,"content":[{"type":"text","text":text}],"structuredContent":error_body(&e)})
                        }
                    }
                })
            }
            _ => return (200, rpc_error(id, -32601, "Method not found")),
        }
    };
    // CLI handshakes carry no additional execution history; preserve failures and normal MCP discovery.
    if crate::catalog::is_connection_activity(text(body, "method"))
        && !(via == "cli" && text(body, "method") == "initialize" && result.is_ok())
    {
        record_client_event(
            shared,
            token,
            via,
            text(body, "method"),
            &result,
            &Value::Null,
        );
    }
    match result {
        Ok::<Value, anyhow::Error>(value) => (200, json!({"jsonrpc":"2.0","id":id,"result":value})),
        Err(e) => (200, rpc_failure(id, -32603, &e)),
    }
}
fn header(req: &Request, name: &'static str) -> String {
    req.headers()
        .iter()
        .find(|h| h.field.equiv(name))
        .map(|h| h.value.to_string())
        .unwrap_or_default()
}
fn respond(req: Request, status: u16, value: Value) {
    respond_with(req, status, value, Vec::new());
}
/// Rejections carry their code in the body and, for throttling, a standard Retry-After header.
fn respond_error(req: Request, e: &anyhow::Error) {
    let headers = retry_after(e)
        .map(|seconds| vec![Header::from_bytes("Retry-After", seconds.to_string()).unwrap()])
        .unwrap_or_default();
    respond_with(req, status(e), error_body(e), headers);
}
fn respond_with(req: Request, status: u16, value: Value, headers: Vec<Header>) {
    let data = if status == 202 {
        String::new()
    } else {
        value.to_string()
    };
    let mut response = Response::from_string(data)
        .with_status_code(StatusCode(status))
        .with_header(Header::from_bytes("Content-Type", "application/json; charset=utf-8").unwrap())
        .with_header(Header::from_bytes("Cache-Control", "no-store").unwrap());
    for header in headers {
        response = response.with_header(header);
    }
    if let Err(e) = req.respond(response) {
        crate::log("http_response_failed", &e.to_string());
    }
}
/// One bad connector must not permanently shrink the worker pool or leave poisoned state unlocked.
fn isolate_request(shared: &Shared, run: impl FnOnce()) {
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(run)).is_err() {
        let mut s = shared.lock().unwrap_or_else(|poison| poison.into_inner());
        s.vault.lock();
        s.sessions.clear();
        s.auth_epoch = s.auth_epoch.wrapping_add(1);
        s.approvals = crate::approvals::Queue::default();
        s.keychain_busy = false;
        shared.clear_poison();
        crate::log(
            "request_panicked",
            "action=vault_locked sessions_cleared=true worker=continuing",
        );
    }
}
fn request(mut req: Request, shared: &Shared, port: u16) {
    let host = header(&req, "host");
    if host != format!("127.0.0.1:{port}") && host != format!("localhost:{port}") {
        respond(req, 403, reason_body(&reasons::host_not_local()));
        return;
    }
    // CORS response headers alone do not stop simple cross-site requests from mutating local state.
    let origins: Vec<_> = req
        .headers()
        .iter()
        .filter(|h| h.field.equiv("origin"))
        .collect();
    let allowed_origins = [
        format!("http://127.0.0.1:{port}"),
        format!("http://localhost:{port}"),
    ];
    if origins.len() > 1
        || origins
            .first()
            .is_some_and(|h| !allowed_origins.iter().any(|o| o == h.value.as_str()))
        || header(&req, "sec-fetch-site") == "cross-site"
    {
        crate::log("http_origin_rejected", "untrusted browser origin");
        respond(req, 403, reason_body(&reasons::cross_origin()));
        return;
    }
    if matches!(req.method().as_str(), "POST" | "PUT" | "PATCH" | "DELETE") {
        let types: Vec<_> = req
            .headers()
            .iter()
            .filter(|h| h.field.equiv("content-type"))
            .collect();
        if types.len() != 1
            || !types[0]
                .value
                .as_str()
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("application/json")
        {
            crate::log("http_content_type_rejected", "JSON required");
            respond(req, 415, reason_body(&reasons::content_type_json()));
            return;
        }
    }
    let method = req.method().as_str().to_string();
    let raw = req.url().to_string();
    let (path, search) = raw.split_once('?').unwrap_or((&raw, ""));
    let path = path.to_string();
    let query: HashMap<String, String> = url::form_urlencoded::parse(search.as_bytes())
        .into_owned()
        .collect();
    let session_header = header(&req, "x-warden-session");
    let shell_header = header(&req, SHELL_KEY_HEADER);
    let auth = header(&req, "authorization");
    let via = if header(&req, "x-warden-via") == "cli" {
        "cli"
    } else {
        "mcp"
    };
    let mut bytes = Vec::new();
    if req
        .as_reader()
        .take((crate::MAX_BODY + 1) as u64)
        .read_to_end(&mut bytes)
        .is_err()
    {
        respond(req, 400, reason_body(&reasons::request_unreadable()));
        return;
    }
    if bytes.len() > crate::MAX_BODY {
        respond(req, 413, reason_body(&reasons::request_too_large()));
        return;
    }
    let body = if bytes.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(v) => v,
            Err(_) => {
                respond(
                    req,
                    400,
                    if path == "/mcp" {
                        rpc_error(Value::Null, -32700, "Parse error")
                    } else {
                        reason_body(&reasons::json_malformed())
                    },
                );
                return;
            }
        }
    };
    if path == "/mcp" {
        if method != "POST" {
            respond(
                req,
                405,
                rpc_error(Value::Null, -32000, "Method not allowed"),
            );
            return;
        }
        let capacity = shared.lock().unwrap().ai_capacity.clone();
        let Some(_slot) = capacity.try_acquire() else {
            let error: anyhow::Error =
                ApiError::new(429, "rate_limited", reasons::ai_capacity_full())
                    .retry_after(AI_CAPACITY_RETRY_SECS)
                    .into();
            crate::log(
                "ai_capacity_rejected",
                &format!("retry_after_secs={AI_CAPACITY_RETRY_SECS}"),
            );
            respond_with(
                req,
                429,
                rpc_failure(body["id"].clone(), -32001, &error),
                vec![Header::from_bytes("Retry-After", "1").unwrap()],
            );
            return;
        };
        let token = identity(&shared.lock().unwrap(), &auth);
        match token {
            Ok(t) => {
                observe_token(shared, &t, via);
                let (status, value) = mcp(shared, &t, &body, via);
                respond(req, status, value)
            }
            Err(e) => match Some(&e)
                .filter(|e| code(e) == LOCKED_CODE)
                .and_then(|e| mcp_while_locked(&body, e))
            {
                Some((status, value)) => respond(req, status, value),
                None => respond(req, status(&e), rpc_failure(body["id"].clone(), -32001, &e)),
            },
        }
        return;
    }
    let result = if let Some(route) = path.strip_prefix("/api/admin/") {
        let caller = Caller {
            session: &session_header,
            shell_key: &shell_header,
        };
        admin(shared, &method, route, &caller, body, &query, port)
    } else {
        error(404, reasons::endpoint_missing())
    };
    match result {
        Ok(v) => respond(req, 200, v),
        Err(e) => {
            crate::log(
                "request_rejected",
                &format!("{method} {path} status={} code={}", status(&e), code(&e)),
            );
            respond_error(req, &e);
        }
    }
}
/// Same effect as the administrator「锁定」, triggered by the auto-lock setting.
fn lock_automatically(s: &mut State, reason: &str) -> Option<Value> {
    if !s.vault.unlocked() {
        return None;
    }
    s.auth_epoch += 1;
    s.vault.cancel_handover();
    s.vault.lock();
    s.sessions.clear();
    crate::log("vault_locked", reason);
    let what = if reason == crate::maintenance::LOCKED_BY_SCREEN {
        reasons::event_auto_locked_screen()
    } else {
        reasons::event_auto_locked_sleep()
    };
    Some(described(
        json!({"client":GATEWAY_CLIENT,"via":"app","connection":"","action":"auto_lock","status":"ok"}),
        &what,
    ))
}
/// A request worker that panics while holding the state leaves the mutex poisoned until
/// `isolate_request` has cleaned up. A request that meets the poison may fail; these two callers
/// may not. The upkeep thread would end, and with it auto-lock, log rotation and audit cleanup,
/// silently, until the next start; the power callback is called from native code, where a panic
/// ends the whole process. Both only lock the vault or read settings, which is safe on a state
/// another thread abandoned halfway.
fn lock_for_upkeep(shared: &Shared) -> std::sync::MutexGuard<'_, State> {
    shared.lock().unwrap_or_else(|poison| poison.into_inner())
}
/// Sleep transitions and lock decisions share the state mutex, so mode changes cannot race them.
fn power_event(shared: &Shared, sleeping: bool) {
    let mut s = lock_for_upkeep(shared);
    s.sleeping = sleeping;
    crate::log(
        "system_power_changed",
        if sleeping { "sleeping" } else { "awake" },
    );
    let event = crate::maintenance::lock_reason(&s.settings.auto_lock, sleeping, false)
        .and_then(|reason| lock_automatically(&mut s, reason));
    let audit = s.audit.clone();
    drop(s);
    if let Some(event) = event
        && let Err(e) = audit.record(&event)
    {
        crate::log("audit_record_failed", &e.to_string());
    }
}

/// Screen checks and log rotation run every tick; only audit cleanup uses the daily interval.
fn spawn_maintenance(shared: Shared, log: PathBuf) {
    std::thread::spawn(move || {
        let mut last_upkeep: Option<Instant> = None;
        loop {
            let screen = crate::maintenance::screen_locked();
            let (retention, audit, lock_event) = {
                let mut s = lock_for_upkeep(&shared);
                let event = crate::maintenance::lock_reason(&s.settings.auto_lock, false, screen)
                    .and_then(|reason| lock_automatically(&mut s, reason));
                (s.settings.audit_retention_days, s.audit.clone(), event)
            };
            if let Some(event) = lock_event
                && let Err(e) = audit.record(&event)
            {
                crate::log("audit_record_failed", &e.to_string());
            }
            if let Err(e) = crate::maintenance::rotate_log(&log, LOG_MAX_BYTES, LOG_KEEP) {
                crate::log("log_rotate_failed", &e.to_string());
            }
            if last_upkeep.is_none_or(|t| t.elapsed() >= UPKEEP_INTERVAL) {
                last_upkeep = Some(Instant::now());
                match audit.purge(retention) {
                    Ok(n) if n > 0 => crate::log("audit_purged", &n.to_string()),
                    Ok(_) => {}
                    Err(e) => crate::log("audit_purge_failed", &e.to_string()),
                }
            }
            std::thread::sleep(MAINTENANCE_TICK);
        }
    });
}
/// `status.service` for a gateway running inside the desktop shell's process.
const EMBEDDED_MODE: &str = "app";

/// Who runs this gateway decides how it stops and what it reports about itself.
pub enum Host {
    /// Started by hand or by launchd; runs until stopped.
    Standalone,
    /// Runs on a thread of the desktop shell; `cli` is the bundled command-line gateway that
    /// AI tools should be pointed at, since this process is the window, not a CLI.
    ///
    /// `shell_key` is a secret the shell made up for this run and attaches to the requests it
    /// forwards; routes that must only be reachable from the shell check for it.
    Embedded {
        cli: Option<PathBuf>,
        shell_key: String,
    },
}
/// Header carrying [`Host::Embedded::shell_key`]. Public so the shell sends the same name.
pub const SHELL_KEY_HEADER: &str = "x-warden-shell";

pub fn serve(dir: PathBuf, port: u16, host: Host) -> Result<()> {
    // Only the selected server process owns the vault; binding first prevents two writers sharing a data directory/port.
    let server =
        Arc::new(tiny_http::Server::http(("127.0.0.1", port)).map_err(|e| anyhow::anyhow!("{e}"))?);
    std::fs::create_dir_all(&dir)?;
    crate::platform::private_dir(&dir)?;
    // Different ports must not become independent writers for the same encrypted vault.
    let lock_file = crate::platform::private_file(
        std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true),
    )
    .open(dir.join("gateway.lock"))?;
    ensure!(
        crate::platform::try_lock(&lock_file),
        reasons::gateway_already_running()
    );
    let (mode, cli, shell_key) = match host {
        Host::Standalone => (
            std::env::var("WARDEN_SERVICE").unwrap_or("manual".into()),
            None,
            None,
        ),
        Host::Embedded { cli, shell_key } => {
            // Nothing else captures this process's stderr; a failure here must not stop the gateway.
            if let Err(e) = crate::log_to_file(&crate::log_path(&dir)) {
                crate::log("log_file_unavailable", &e.to_string());
            }
            (EMBEDDED_MODE.to_string(), cli, Some(shell_key))
        }
    };
    let state = Arc::new(Mutex::new(State {
        started_at: Instant::now(),
        limits: crate::limits::Limits::default(),
        ai_capacity: crate::limits::AiCapacity::default(),
        approvals: crate::approvals::Queue::default(),
        audit: Arc::new(Audit::open(&dir)?),
        settings: crate::settings::load(&dir),
        sleeping: false,
        vault: Vault::new(dir.clone()),
        sessions: HashSet::new(),
        failures: 0,
        blocked: None,
        auth_epoch: 0,
        keychain_busy: false,
        keychain_last_attempt: None,
        last_ai_request: None,
        mode,
        cli,
        shell_key,
    }));
    let power_state = state.clone();
    crate::maintenance::watch_power(move |sleeping| power_event(&power_state, sleeping))?;
    crate::log("power_monitor_started", "system sleep notifications");
    spawn_maintenance(state.clone(), crate::log_path(&dir));
    crate::log(
        "gateway_started",
        &format!("127.0.0.1:{port} dataDir={} backend=rust", dir.display()),
    );
    // Fixed workers cap parallel connector operations and password-derivation memory use.
    let mut workers = Vec::new();
    for _ in 0..HTTP_WORKERS {
        let server = server.clone();
        let state = state.clone();
        workers.push(std::thread::spawn(move || {
            while let Ok(req) = server.recv() {
                isolate_request(&state, || request(req, &state, port));
            }
        }));
    }
    let _vault_writer = lock_file;
    for worker in workers {
        worker
            .join()
            .map_err(|_| anyhow::anyhow!("HTTP worker panicked"))?;
    }
    Ok(())
}

#[cfg(test)]
mod disabled_connections {
    use super::*;
    #[test]
    fn a_disabled_jump_host_blocks_everything_behind_it() {
        let all = vec![
            json!({"id":"jump","name":"jump","type":"ssh","disabled":true}),
            json!({"id":"middle","name":"middle","type":"ssh","via":"jump"}),
            json!({"id":"db","name":"db","type":"mysql","via":"middle"}),
            json!({"id":"direct","name":"direct","type":"mysql"}),
            json!({"id":"orphan","name":"orphan","type":"mysql","via":"missing"}),
        ];
        let blocked = |id: &str| {
            let c = all.iter().find(|c| c["id"] == id).unwrap();
            disabled_hop(c, &all).map(|hop| text(hop, "id").to_string())
        };
        assert_eq!(blocked("jump").as_deref(), Some("jump"));
        assert_eq!(blocked("middle").as_deref(), Some("jump"));
        assert_eq!(blocked("db").as_deref(), Some("jump"));
        assert_eq!(blocked("direct"), None);
        // A dangling jump reference is reported by the connector, not treated as disabled.
        assert_eq!(blocked("orphan"), None);
    }
    #[test]
    fn a_disabled_token_is_not_usable() {
        assert!(usable(&json!({"id":"t"})));
        assert!(!usable(&json!({"id":"t","disabled":true})));
        assert!(!usable(&json!({"id":"t","revoked":true})));
    }
}
#[cfg(test)]
mod environments {
    use super::*;
    #[test]
    fn staging_and_production_default_to_readonly_and_are_valid_labels() {
        for guarded in ["staging", "production"] {
            assert!(guarded_environment(guarded));
            assert!(ENVIRONMENTS.contains(&guarded));
        }
        for open in ["development", "test", ""] {
            assert!(!guarded_environment(open));
        }
        assert!(!ENVIRONMENTS.contains(&"prod"));
    }
}

#[cfg(test)]
mod authorization_races {
    use super::*;
    fn test_state(vault: Vault, dir: &std::path::Path) -> State {
        State {
            started_at: Instant::now(),
            limits: crate::limits::Limits::default(),
            ai_capacity: crate::limits::AiCapacity::default(),
            approvals: crate::approvals::Queue::default(),
            vault,
            audit: Arc::new(Audit::open(dir).unwrap()),
            settings: Settings::default(),
            sleeping: false,
            sessions: HashSet::new(),
            failures: 0,
            blocked: None,
            auth_epoch: 0,
            keychain_busy: false,
            keychain_last_attempt: None,
            last_ai_request: None,
            mode: "test".into(),
            cli: None,
            shell_key: Some("shell-fixture".into()),
        }
    }
    /// While locked, a client may complete the handshake and nothing more. The function is not
    /// given the state at all, so it cannot read a connection or write an audit record.
    #[test]
    fn a_locked_vault_answers_the_handshake_and_nothing_else() {
        let locked: anyhow::Error =
            coded::<()>(423, LOCKED_CODE, reasons::vault_locked()).unwrap_err();
        let ask = |method: &str| json!({"jsonrpc":"2.0","id":7,"method":method,"params":{}});
        let answer = |body: &Value| mcp_while_locked(body, &locked);
        for method in ["initialize", "ping", "tools/list"] {
            let (status, reply) = answer(&ask(method)).expect(method);
            assert_eq!((status, &reply["id"]), (200, &json!(7)), "{method}");
            assert!(
                reply["result"].is_object() && reply["error"].is_null(),
                "{method}"
            );
        }
        let (_, listed) = answer(&ask("tools/list")).unwrap();
        assert_eq!(listed["result"], json!({"tools":tools()}));
        // `notifications/initialized` ends the handshake and expects no body.
        assert_eq!(
            answer(&json!({"jsonrpc":"2.0","method":"notifications/initialized"})),
            Some((202, Value::Null))
        );
        // A tool call is refused as an ordinary failed tool result, not as a broken transport.
        let (status, call) = answer(&ask("tools/call")).unwrap();
        assert_eq!(status, 200);
        assert_eq!(call["result"]["isError"], true);
        assert_eq!(call["result"]["structuredContent"]["code"], LOCKED_CODE);
        assert_eq!(
            call["result"]["content"][0]["text"],
            reasons::vault_locked().message
        );
        // Every other method is refused too, as a JSON-RPC error and never with a result.
        for method in [
            "resources/list",
            "resources/read",
            "resources/templates/list",
            "prompts/list",
            "no/such/method",
        ] {
            let (status, reply) = answer(&ask(method)).expect(method);
            assert_eq!(status, 200, "{method}");
            assert!(reply["result"].is_null(), "{method}");
            assert_eq!(reply["error"]["data"]["code"], LOCKED_CODE, "{method}");
        }
        // What is not JSON-RPC at all keeps the plain HTTP refusal.
        for malformed in [
            json!({"id":1,"method":"initialize"}),
            json!({"jsonrpc":"2.0","id":1}),
            json!([{"jsonrpc":"2.0","id":1,"method":"initialize"}]),
        ] {
            assert!(answer(&malformed).is_none(), "{malformed}");
        }
    }
    /// Connections saved under the earlier SSH permission model are rewritten at the first unlock.
    /// What must hold: the two modes that carry over run exactly what they ran before; whatever has
    /// no counterpart ends up read-only, and disabled wherever dropping it would have widened access.
    #[test]
    fn ssh_connections_of_the_earlier_model_are_migrated_at_unlock() {
        const MASTER: &str = "ssh-migration-master";
        let dir = std::env::temp_dir().join(format!("warden-sshmig-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut vault = Vault::new(dir.clone());
        vault.setup(MASTER).unwrap();
        let old = |id: &str, rest: Value| {
            let mut c = json!({"id":id,"name":id,"type":"ssh","host":"h","port":22});
            for (key, value) in rest.as_object().unwrap() {
                c[key] = value.clone();
            }
            c
        };
        let services = json!([{"name":"nginx","operations":["restart","status"]}]);
        let directories = json!([{"path":"/etc/nginx","access":"read_write"}]);
        vault
            .commit(json!({"tokens":[],"connections":[
                old("view", json!({"readonly":true,"sshPolicy":"readonly"})),
                old("open", json!({"readonly":false,"sshPolicy":"unrestricted","allowSudo":true})),
                // Saved before the mode field existed: the flag alone decided.
                old("ancient-view", json!({"readonly":true})),
                old("ancient-open", json!({"readonly":false})),
                old("custom", json!({"readonly":false,"sshPolicy":"allowlist","commandAllowlist":["tail","systemctl restart nginx"]})),
                old("empty", json!({"readonly":false,"sshPolicy":"allowlist","commandAllowlist":[]})),
                old("services", json!({"readonly":true,"sshPolicy":"readonly","sudoServices":services})),
                old("fenced", json!({"readonly":false,"sshPolicy":"unrestricted","configPaths":directories})),
                {"id":"db","name":"db","type":"mysql","host":"h","port":3306,"readonly":false},
            ]}))
            .unwrap();
        let before = vault.data.clone();
        drop(vault);
        let mut s = test_state(Vault::new(dir.clone()), &dir);
        s.vault.unlock(MASTER).unwrap();
        session(&mut s);
        let get = |s: &State, id: &str| {
            connections(s)
                .iter()
                .find(|c| c["id"] == id)
                .cloned()
                .unwrap()
        };
        // No connection keeps a field of the earlier model.
        for c in connections(&s) {
            for field in RETIRED_SSH_FIELDS {
                assert!(c[*field].is_null(), "{} {field}", c["id"]);
            }
        }
        // Carried over unchanged.
        let view = get(&s, "view");
        assert_eq!(view["readonly"], true);
        assert!(view[SSH_RETIRED_FIELD].is_null() && view["disabled"].is_null());
        assert!(policy::check(&view, "ls").is_ok() && policy::check(&view, "rm x").is_err());
        let open = get(&s, "open");
        assert_eq!(open["readonly"], false);
        assert_eq!(open[policy::SSH_UNRESTRICTED], true);
        assert_eq!(open["allowSudo"], true);
        assert!(policy::check(&open, "sudo rm -rf /tmp/x > /dev/null").is_ok());
        // Never rewritten: it had nothing to convert and already reads as read-only.
        assert_eq!(get(&s, "ancient-view"), before["connections"][2]);
        assert_eq!(get(&s, "db"), before["connections"][8]);
        // The same age, but it ran anything: it still does.
        let ancient_open = get(&s, "ancient-open");
        assert_eq!(ancient_open[policy::SSH_UNRESTRICTED], true);
        assert!(policy::check(&ancient_open, "rm x").is_ok());
        assert!(ancient_open[SSH_RETIRED_FIELD].is_null());
        // A custom list: read-only, the list kept out of force.
        let custom = get(&s, "custom");
        assert_eq!(custom["readonly"], true);
        assert!(custom["disabled"].is_null());
        assert_eq!(
            custom[SSH_RETIRED_FIELD]["commands"],
            json!(["tail", "systemctl restart nginx"])
        );
        assert!(policy::check(&custom, "tail -n 5 /var/log/syslog").is_ok());
        assert!(policy::check(&custom, "systemctl restart nginx").is_err());
        // An empty list refused everything; it still runs nothing.
        let empty = get(&s, "empty");
        assert_eq!(empty["readonly"], true);
        assert_eq!(empty["disabled"], true);
        assert_eq!(empty[SSH_RETIRED_FIELD]["commands"], json!([]));
        // The service list no longer grants its restart.
        let with_services = get(&s, "services");
        assert_eq!(with_services[SSH_RETIRED_FIELD]["sudoServices"], services);
        assert!(with_services["disabled"].is_null());
        assert!(policy::check(&with_services, "sudo systemctl restart nginx").is_err());
        // Allowed directories were a limit: without them the connection waits for a person.
        let fenced = get(&s, "fenced");
        assert_eq!(fenced["disabled"], true);
        assert_eq!(fenced[policy::SSH_UNRESTRICTED], true);
        assert_eq!(fenced[SSH_RETIRED_FIELD]["configPaths"], directories);
        // It is written to the vault, and a second unlock finds nothing left to do.
        let migrated = s.vault.data.clone();
        drop(s);
        let mut s = test_state(Vault::new(dir.clone()), &dir);
        s.vault.unlock(MASTER).unwrap();
        assert_eq!(s.vault.data, migrated);
        session(&mut s);
        assert_eq!(s.vault.data, migrated);
        // Saving the connection again keeps the note; only an explicit null dismisses it.
        let mut resave = public(get(&s, "custom"));
        resave[policy::EXTRA_COMMANDS] = json!(["systemctl restart nginx"]);
        let saved = draft(&mut resave, &s).unwrap();
        assert_eq!(saved["readonly"], false);
        assert!(!saved[SSH_RETIRED_FIELD].is_null());
        let mut dismissed = resave.clone();
        dismissed[SSH_RETIRED_FIELD] = Value::Null;
        assert!(draft(&mut dismissed, &s).unwrap()[SSH_RETIRED_FIELD].is_null());
        // A caller cannot write the note, or bring a field of the earlier model back.
        let mut forged = public(get(&s, "view"));
        forged[SSH_RETIRED_FIELD] = json!({"commands":["rm"]});
        forged["sshPolicy"] = json!("unrestricted");
        forged["commandAllowlist"] = json!(["rm"]);
        let saved = draft(&mut forged, &s).unwrap();
        assert!(saved[SSH_RETIRED_FIELD].is_null() && saved["sshPolicy"].is_null());
        assert_eq!(saved["readonly"], true);
        std::fs::remove_dir_all(&dir).ok();
    }
    #[test]
    fn ssh_access_fields_are_normalized_on_save() {
        const MASTER: &str = "ssh-access-master";
        let dir = std::env::temp_dir().join(format!("warden-sshacc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut vault = Vault::new(dir.clone());
        vault.setup(MASTER).unwrap();
        let s = test_state(vault, &dir);
        let save = |extra: Value| {
            let mut body = json!({"name":"box","type":"ssh","host":"h","port":22,"username":"u","password":"p"});
            for (key, value) in extra.as_object().unwrap() {
                body[key] = value.clone();
            }
            draft(&mut body, &s)
        };
        // Nothing said: read-only, and neither access field is stored.
        let plain = save(json!({})).unwrap();
        assert_eq!(plain["readonly"], true);
        assert!(
            plain[policy::SSH_UNRESTRICTED].is_null() && plain[policy::EXTRA_COMMANDS].is_null()
        );
        // `readonly` is worked out, not taken from the caller.
        let claimed =
            save(json!({"readonly":true,"extraCommands":[" rm ","rm","","ls -l"]})).unwrap();
        assert_eq!(claimed["readonly"], false);
        assert_eq!(claimed[policy::EXTRA_COMMANDS], json!(["rm", "ls -l"]));
        let open = save(json!({"readonly":true,"sshUnrestricted":true})).unwrap();
        assert_eq!(open["readonly"], false);
        assert_eq!(open[policy::SSH_UNRESTRICTED], true);
        for malformed in [
            json!({"extraCommands":"rm"}),
            json!({"extraCommands":[1]}),
            json!({"extraCommands":["a\nb"]}),
            json!({"sshUnrestricted":"yes"}),
        ] {
            assert!(save(malformed.clone()).is_err(), "{malformed}");
        }
        let many: Vec<String> = (0..=policy::MAX_EXTRA_COMMANDS)
            .map(|i| format!("tool{i}"))
            .collect();
        assert!(save(json!({"extraCommands":many})).is_err());
        // Other types never store the SSH fields.
        let mut db = json!({"name":"db","type":"mysql","host":"h","port":3306,"username":"u","password":"p","readonly":false,"sshUnrestricted":true,"extraCommands":["rm"]});
        let db = draft(&mut db, &s).unwrap();
        assert!(db[policy::SSH_UNRESTRICTED].is_null() && db[policy::EXTRA_COMMANDS].is_null());
        assert_eq!(db["readonly"], false);
        std::fs::remove_dir_all(&dir).ok();
    }
    /// settings.json is a plain file the AI's own shell can rewrite; the approval switch must
    /// not be something it can turn off there.
    #[test]
    fn the_write_approval_switch_is_read_from_the_vault_not_the_settings_file() {
        const MASTER: &str = "sealed-settings-master";
        let dir = std::env::temp_dir().join(format!("warden-sealed-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut vault = Vault::new(dir.clone());
        vault.setup(MASTER).unwrap();
        let file = |required: bool| {
            let settings = Settings {
                require_write_approval: required,
                ..Settings::default()
            };
            crate::settings::save(&dir, &settings).unwrap();
        };
        // What a restart does: read the file, come up locked, and be unlocked by a person.
        let restart = |dir: &std::path::Path| {
            let mut s = test_state(Vault::new(dir.to_path_buf()), dir);
            s.settings = crate::settings::load(dir);
            s.vault.unlock(MASTER).unwrap();
            session(&mut s);
            s
        };
        let sealed = |s: &State| s.vault.data[SEALED_SETTINGS][SEALED_WRITE_APPROVAL].clone();
        // A vault from before the switch moved takes the file's value, once.
        file(true);
        let mut s = restart(&dir);
        assert!(s.settings.require_write_approval);
        assert_eq!(sealed(&s), json!(true));
        assert!(s.settings.load_warning.is_none());
        drop(s);
        // Rewriting or deleting the file while Warden is closed changes nothing.
        for tamper in [Some(false), None] {
            match tamper {
                Some(value) => file(value),
                None => std::fs::remove_file(dir.join("settings.json")).unwrap(),
            }
            s = restart(&dir);
            assert!(s.settings.require_write_approval, "{tamper:?}");
            assert_eq!(
                s.settings.load_warning.as_ref().map(|warning| warning.code),
                Some("settings_file_overruled")
            );
            // The difference is in the audit, and the file is back in step.
            let logged = s.audit.query(&Default::default()).unwrap();
            assert!(
                logged["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|item| item["action"] == "settings_file_overruled"),
                "{logged}"
            );
            assert!(crate::settings::load(&dir).require_write_approval);
            drop(s);
        }
        // Turning it off the proper way is sealed too, and survives a restart quietly.
        let mut s = restart(&dir);
        seal_write_approval(&mut s, false).unwrap();
        drop(s);
        file(false);
        let s = restart(&dir);
        assert!(!s.settings.require_write_approval);
        assert!(s.settings.load_warning.is_none());
        // A damaged file no longer forces approval on once the vault has spoken.
        std::fs::write(dir.join("settings.json"), "{").unwrap();
        drop(s);
        let s = restart(&dir);
        assert!(!s.settings.require_write_approval);
        assert_eq!(sealed(&s), json!(false));
        // Windows will not remove a directory while the audit database in it is still open.
        drop(s);
        std::fs::remove_dir_all(dir).unwrap();
    }
    /// A session alone must not be able to have saved secrets delivered somewhere new.
    #[test]
    fn moving_a_connection_does_not_carry_saved_secrets_without_the_master_password() {
        const MASTER: &str = "move-fixture-master";
        let dir = std::env::temp_dir().join(format!("warden-move-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut vault = Vault::new(dir.clone());
        vault.setup(MASTER).unwrap();
        let mut data = vault.data.clone();
        data["connections"] = json!([
            {"id":"jump","name":"jump","type":"ssh","host":"10.0.0.2","port":22,"username":"ops","password":"jump-secret"},
            {"id":"db","name":"db","type":"redis","host":"10.0.1.20","port":6379,"via":"jump","password":"db-secret"},
            {"id":"open","name":"open","type":"redis","host":"10.0.1.21"},
        ]);
        vault.commit(data).unwrap();
        let mut s = test_state(vault, &dir);
        let needs = |s: &State, body: Value| move_reuses_secrets(&body, s).is_some();
        // Not a move: new connections, untouched targets, and the same target written differently.
        assert!(!needs(&s, json!({"type":"redis","host":"evil.example"})));
        assert!(!needs(
            &s,
            json!({"id":"db","name":"renamed","readonly":true})
        ));
        assert!(!needs(
            &s,
            json!({"id":"db","host":" 10.0.1.20 ","port":"6379","tls":false})
        ));
        assert!(!needs(&s, json!({"id":"open","port":6379})));
        // Nothing saved to leak, so a move needs no confirmation.
        assert!(!needs(&s, json!({"id":"open","host":"elsewhere.example"})));
        // Each destination field counts on its own.
        for change in [
            json!({"host":"evil.example"}),
            json!({"port":6380}),
            json!({"via":null}),
            json!({"tls":true}),
            json!({"type":"mysql"}),
        ] {
            let mut body = json!({"id":"db","password":""});
            body.as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            assert!(needs(&s, body.clone()), "{body}");
            // Retyping the secret, or dropping it, leaves nothing saved to be redirected.
            body["password"] = json!("typed-again");
            assert!(!needs(&s, body.clone()), "{body}");
            body["password"] = json!("");
            body["clearSecrets"] = json!(["password"]);
            assert!(!needs(&s, body.clone()), "{body}");
        }
        // A jump host carries other connections' secrets: retyping its own is not enough.
        assert!(needs(
            &s,
            json!({"id":"jump","host":"evil.example","password":"attacker-chosen"})
        ));
        let moved = json!({"id":"db","name":"db","type":"redis","host":"evil.example"});
        let refused = confirm_move(&mut s, &moved).unwrap_err();
        assert_eq!(
            (status(&refused), code(&refused)),
            (403, MASTER_REQUIRED_CODE)
        );
        let mut wrong = moved.clone();
        wrong[MOVE_CONFIRMATION_FIELD] = json!("not-the-master");
        let rejected = confirm_move(&mut s, &wrong).unwrap_err();
        assert_eq!(code(&rejected), MASTER_REJECTED_CODE);
        // A wrong guess counts toward the same lockout as unlocking.
        assert_eq!(s.failures, 1);
        let mut confirmed = moved.clone();
        confirmed[MOVE_CONFIRMATION_FIELD] = json!(MASTER);
        assert!(confirm_move(&mut s, &confirmed).unwrap());
        assert!(!confirm_move(&mut s, &json!({"id":"db","name":"renamed"})).unwrap());
        // Rules are compared as they take effect: saving a form that spells out the defaults
        // of a connection that never stored them is not a change of rules.
        let bare = json!({"readonly":true});
        let spelled = json!({"readonly":true,"allowSudo":false,"sshUnrestricted":false,"extraCommands":[],"deniedPaths":null,"environment":"","maskSecrets":true});
        for (field, _) in POLICY_FIELDS {
            assert_eq!(
                rule_value(&bare, field),
                rule_value(&spelled, field),
                "{field}"
            );
        }
        assert_ne!(
            rule_value(&bare, "maskSecrets"),
            rule_value(&json!({"maskSecrets":false}), "maskSecrets")
        );
        assert_ne!(
            rule_value(&bare, "readonly"),
            rule_value(&json!({"readonly":false}), "readonly")
        );
        // The draft that gets saved or tested never keeps the confirmation.
        let draft = draft(&mut confirmed, &s).unwrap();
        assert!(draft.get(MOVE_CONFIRMATION_FIELD).is_none());
        assert_eq!(draft["password"], "db-secret");
    }
    /// The tray has no session. Its lock goes through on the shell's key alone, because a lock
    /// only takes access away; nothing else does, and nobody but the shell gets even that.
    #[test]
    fn the_shell_can_lock_without_a_session_and_do_nothing_else() {
        let dir = std::env::temp_dir().join(format!("warden-tray-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut vault = Vault::new(dir.clone());
        vault.setup("tray-fixture-master").unwrap();
        let shared = Arc::new(Mutex::new(test_state(vault, &dir)));
        let session = text(&session(&mut shared.lock().unwrap()), "session").to_string();
        let call = |method: &str, path: &str, session: &str, shell_key: &str| {
            admin(
                &shared,
                method,
                path,
                &Caller { session, shell_key },
                json!({}),
                &HashMap::new(),
                7799,
            )
        };
        // Some other local process: no session, no shell key.
        assert_eq!(status(&call("POST", "lock", "", "").unwrap_err()), 401);
        assert_eq!(status(&call("POST", "lock", "", "guess").unwrap_err()), 401);
        assert!(shared.lock().unwrap().vault.unlocked());
        // The shell's key opens no other door.
        assert_eq!(
            status(&call("GET", "connections", "", "shell-fixture").unwrap_err()),
            401
        );
        // Who is asking decides whether activity is reported at all.
        assert!(call("GET", "status", "", "").unwrap()["aiActivity"].is_null());
        let seen = call("GET", "status", &session, "").unwrap();
        assert_eq!(seen["aiActivity"], json!({"active":0,"recent":false}));
        shared.lock().unwrap().last_ai_request = Some(Instant::now());
        assert_eq!(
            call("GET", "status", &session, "").unwrap()["aiActivity"]["recent"],
            true
        );
        // The tray's lock: vault locked, the page's session gone with it.
        call("POST", "lock", "", "shell-fixture").unwrap();
        let s = shared.lock().unwrap();
        assert!(!s.vault.unlocked() && s.sessions.is_empty());
        drop(s);
        // Locking what is already locked is not an error for the tray.
        call("POST", "lock", "", "shell-fixture").unwrap();
        drop(shared);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn listing_after_lock_or_revocation_fails_without_poisoning_state() {
        let dir = std::env::temp_dir().join(format!("warden-race-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut vault = Vault::new(dir.clone());
        vault.setup("race-fixture-master").unwrap();
        let raw = "wd_race_fixture";
        let token = json!({"id":"fixture","name":"fixture","hash":crate::hash_token(raw),"connections":null});
        let mut data = vault.data.clone();
        data["tokens"] = json!([token]);
        vault.commit(data).unwrap();
        let shared = Arc::new(Mutex::new(test_state(vault, &dir)));
        // Keychain unlock hands out a session, so only the hosting shell may ask for it: a
        // caller without the shell's key is refused before the keychain is ever touched.
        for presented in ["", "shell-fixtur", "shell-fixture-", "SHELL-FIXTURE"] {
            let caller = Caller {
                session: "",
                shell_key: presented,
            };
            assert!(!from_shell(&shared.lock().unwrap(), &caller));
            let refused = admin(
                &shared,
                "POST",
                "unlock-keychain",
                &caller,
                json!({}),
                &HashMap::new(),
                7799,
            )
            .unwrap_err();
            assert_eq!(status(&refused), 403, "{presented:?}");
        }
        assert!(!shared.lock().unwrap().keychain_busy);
        assert!(from_shell(
            &shared.lock().unwrap(),
            &Caller {
                session: "",
                shell_key: "shell-fixture"
            }
        ));
        let authenticated = identity(&shared.lock().unwrap(), raw).unwrap();
        shared.lock().unwrap().vault.data["tokens"][0]["connectionModes"] =
            json!({"db":"readonly"});
        let rejected = execute(
            &shared,
            &authenticated,
            "mcp",
            "fixture",
            "mysql",
            "SELECT 1",
            NO_OPTIONS,
        )
        .unwrap_err();
        assert_eq!(status(&rejected), 401);
        shared.lock().unwrap().vault.data["tokens"][0]
            .as_object_mut()
            .unwrap()
            .remove("connectionModes");
        // Exercise the exact seam between request authentication and dispatch, without relying on timing.
        shared.lock().unwrap().vault.lock();
        assert!(list(&shared.lock().unwrap(), &authenticated).is_err());
        assert!(!shared.is_poisoned());
        shared
            .lock()
            .unwrap()
            .vault
            .unlock("race-fixture-master")
            .unwrap();
        let mut s = shared.lock().unwrap();
        s.vault.data["tokens"][0]["connections"] = json!([]);
        assert_eq!(list(&s, &authenticated).unwrap(), json!([]));
        s.vault.data["tokens"][0]["revoked"] = json!(true);
        assert!(list(&s, &authenticated).is_err());
        s.vault.data["tokens"][0]["revoked"] = json!(false);
        s.vault.data["tokens"][0]["expiresAt"] = json!("2000-01-01T00:00:00.000Z");
        assert!(list(&s, &authenticated).is_err());
        assert!(identity(&s, raw).is_err());
        s.vault.data["tokens"][0]["expiresAt"] = json!("not a date");
        assert!(identity(&s, raw).is_err());
        s.vault.data["tokens"][0]["expiresAt"] = json!("2999-01-01T00:00:00.000Z");
        assert!(identity(&s, raw).is_ok());
        // Simulate notifications without putting the developer's Mac to sleep.
        s.settings.auto_lock = "sleep".into();
        s.sessions.insert("preview-session".into());
        drop(s);
        power_event(&shared, true);
        {
            let s = shared.lock().unwrap();
            assert!(!s.vault.unlocked());
            assert!(s.sessions.is_empty());
            assert!(s.sleeping);
        }
        assert!(
            admin(
                &shared,
                "POST",
                "unlock",
                &Caller::default(),
                json!({"password":"race-fixture-master"}),
                &HashMap::new(),
                7799
            )
            .is_err()
        );
        power_event(&shared, false);
        assert!(
            admin(
                &shared,
                "POST",
                "unlock",
                &Caller::default(),
                json!({"password":"race-fixture-master"}),
                &HashMap::new(),
                7799
            )
            .is_ok()
        );
        // Even a short sleep produces a notification; disabling auto-lock still preserves access.
        shared.lock().unwrap().settings.auto_lock = "never".into();
        power_event(&shared, true);
        assert!(shared.lock().unwrap().vault.unlocked());
        power_event(&shared, false);
        isolate_request(&shared, || {
            let _guard = shared.lock().unwrap();
            panic!("fixture request panic");
        });
        assert!(!shared.is_poisoned());
        assert!(!shared.lock().unwrap().vault.unlocked());
        isolate_request(&shared, || {
            assert!(shared.lock().unwrap().sessions.is_empty())
        });
        // The state owns the open audit database; Windows cannot delete it until it is closed.
        drop(shared);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod narrowed_grants {
    use super::*;
    #[test]
    fn token_readonly_preserves_resource_boundaries() {
        let token = json!({"connectionModes":{"db":"readonly"}});
        let write = json!({"id":"db","type":"mysql","readonly":false});
        let effective = effective_connection(&token, &write);
        assert!(policy::check(&write, "DELETE FROM items").is_ok());
        assert!(policy::check(&effective, "DELETE FROM items").is_err());
        assert!(policy::check(&effective, "SELECT 1").is_ok());
        let read = json!({"id":"db","type":"mysql","readonly":true});
        assert!(
            policy::check(
                &effective_connection(&json!({}), &read),
                "DELETE FROM items"
            )
            .is_err()
        );
        assert_eq!(write["readonly"], false);
    }
    #[test]
    fn ssh_narrowing_leaves_the_view_commands_and_drops_the_extra_ones() {
        let token = json!({"connectionModes":{"ssh":"readonly"}});
        for original in [
            json!({"id":"ssh","type":"ssh","extraCommands":["rm", "git branch"]}),
            json!({"id":"ssh","type":"ssh","sshUnrestricted":true}),
        ] {
            let effective = effective_connection(&token, &original);
            assert!(policy::check(&original, "rm file").is_ok());
            assert!(policy::check(&effective, "rm file").is_err());
            assert!(policy::check(&effective, "ls -l /tmp").is_ok());
            assert_eq!(effective["readonly"], true);
            // The extra entry lifted the argument rule; narrowed, the rule is back.
            assert!(policy::check(&original, "git branch -D main").is_ok());
            assert!(policy::check(&effective, "git branch -D main").is_err());
        }
        // A token that does not narrow sees the connection as it is.
        let plain = json!({"id":"ssh","type":"ssh","extraCommands":["rm"]});
        assert_eq!(effective_connection(&json!({}), &plain), plain);
    }
    #[test]
    fn tool_arguments_only_describe_their_fields() {
        let schema = tools();
        let tools = schema.as_array().unwrap();
        let ssh = tools.iter().find(|v| v["name"] == "ssh_exec").unwrap();
        assert!(ssh["inputSchema"]["properties"].get("limit").is_none());
        let sql = tools.iter().find(|v| v["name"] == "mysql_query").unwrap();
        assert_eq!(
            sql["inputSchema"]["properties"]["sql"]["description"],
            "One SQL statement"
        );
        assert_eq!(sql["inputSchema"]["properties"]["limit"]["default"], 200);
        for tool in tools {
            let properties = &tool["inputSchema"]["properties"];
            assert!(
                properties["task"].is_object() && properties["task_id"].is_object(),
                "{}",
                tool["name"]
            );
            let required = tool["inputSchema"]["required"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            assert!(!required.iter().any(|r| r == "task" || r == "task_id"));
        }
    }
    #[test]
    fn task_labels_are_sanitized_not_rejected() {
        assert!(task_value("", "").is_null());
        assert!(task_value("   ", "\n").is_null());
        let ok = task_value(" t_1.a:b-c ", " 核对订单 ");
        assert_eq!(ok, json!({"id":"t_1.a:b-c","title":"核对订单"}));
        let bad_id = task_value("has space", "标题");
        assert_eq!(bad_id, json!({"id":"","title":"标题"}));
        assert!(task_value("has space", "").is_null());
        let long: String = "字".repeat(crate::audit::MAX_TASK_TITLE_CHARS + 5);
        assert_eq!(
            task_value("t", &long)["title"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            crate::audit::MAX_TASK_TITLE_CHARS
        );
        assert_eq!(percent_decode("%E6%A0%B8%E5%AF%B9%20%41"), "核对 A");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%FF"), "");
    }

    #[test]
    fn invalid_caps_fail_before_execution() {
        assert_eq!(query_limit(&Value::Null).unwrap(), 200);
        assert_eq!(query_limit(&json!(2000)).unwrap(), 2000);
        for value in [
            json!(0),
            json!(2001),
            json!(-1),
            json!(1.5),
            json!("200"),
            json!(true),
        ] {
            assert!(query_limit(&value).is_err());
        }
    }
}

#[cfg(test)]
mod master_deadline_tests {
    use super::*;
    #[test]
    fn keychain_gate_blocks_redundant_and_repeated_prompts() {
        let now = Instant::now();
        assert!(keychain_request_allowed(true, false, None, None, now).is_err());
        assert!(keychain_request_allowed(false, true, None, None, now).is_err());
        assert!(keychain_request_allowed(false, false, None, Some(now), now).is_err());
        assert!(
            keychain_request_allowed(false, false, None, Some(now), now + KEYCHAIN_RETRY_INTERVAL)
                .is_ok()
        );
        assert!(
            keychain_request_allowed(false, false, Some(now + BLOCK_DURATION), None, now).is_err()
        );
        assert!(keychain_request_allowed(false, false, Some(now), None, now).is_ok());
    }
    #[test]
    fn block_expires_at_the_saved_deadline() {
        let start = Instant::now();
        let deadline = start + BLOCK_DURATION;
        assert!(master_blocked(Some(deadline), start));
        assert!(!master_blocked(Some(deadline), deadline));
        assert!(!master_blocked(
            Some(deadline),
            deadline + Duration::from_secs(1)
        ));
        assert!(!master_blocked(None, start));
    }
}

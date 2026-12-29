//! SQLite uses the existing schema so upgrade never splits the audit history.
//! Writes share one connection; searches open their own read-only connection (WAL), so a slow
//! search never holds the gateway lock or blocks AI requests from being recorded.
use crate::reasons;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params, params_from_iter};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};
/// 搜索词上限：每行都要对它做 lower/instr，过长只会放大扫描开销。
const MAX_QUERY_CHARS: usize = 200;
// Old AI events predate token IDs; entry type keeps those visible without guessing from display names.
const AI_EVENTS: &str =
    "((token_id IS NOT NULL AND token_id <> '') OR via IN ('mcp','http','cli'))";
/// 任务是 AI 自述的归类标签，超长只截断，不值得为它拒绝请求；server 侧校验与这里共用上限。
pub const MAX_TASK_ID_CHARS: usize = 64;
pub const MAX_TASK_TITLE_CHARS: usize = 120;
/// 只带标题不带 id 时，同一令牌多久内的同名任务算同一个：跨天复用会把不相干的事串起来。
const TASK_TITLE_REUSE_HOURS: i64 = 24;
const TASK_ID_RANDOM_CHARS: usize = 8;
/// Status of a row whose execution has started but not reported back (in flight, or the gateway died).
pub const PENDING_STATUS: &str = "pending";
/// Status of a row that was pending when the gateway restarted: the outcome can never be learned here.
pub const UNKNOWN_STATUS: &str = "unknown";
/// Audit storage and approval polling share a bounded Unicode preview; execution keeps the original.
pub const MAX_CONTENT_CHARS: usize = 4000;
/// 导出上限：够排查一两周的量，又不会让一次导出把网关卡住。
pub const MAX_EXPORT_ROWS: usize = 10000;
const EXPORT_COLUMNS: &[&str] = &[
    "id",
    "ts",
    "client",
    "via",
    "connection",
    "conn_type",
    "action",
    "status",
    "content",
    "message",
    "rows",
    "duration_ms",
    "token_id",
    "task_id",
    "task_title",
    "operation",
    "rows_kind",
    "approved_at",
    "outcome",
    "environment",
    // The code behind `message`: the exported sentence is English, and a reader filtering or
    // counting by cause should not have to match its wording. Empty for older rows.
    "reason",
];
/// 列迁移清单：旧库按名字补列，顺序即历史顺序。
const ADDED_COLUMNS: &[(&str, &str)] = &[
    ("token_id", "token_id TEXT"),
    ("task_id", "task_id TEXT"),
    ("task_title", "task_title TEXT"),
    ("rev", "rev INTEGER"),
    ("operation", "operation TEXT"),
    ("rows_kind", "rows_kind TEXT"),
    ("approved_at", "approved_at TEXT"),
    ("outcome", "outcome TEXT"),
    // The connection's environment label at the time of the access: later relabelling must not
    // rewrite what an old record says it touched.
    ("environment", "environment TEXT"),
    // Why the access ended the way it did, as a code and its values. `message` keeps the English
    // sentence; the interface renders these two in the user's language. Rows written before
    // these columns exist have only `message`, in the language of the time.
    ("reason", "reason TEXT"),
    ("params", "params TEXT"),
    // What an administrator or the gateway did, as a code and its values, for rows where
    // `content` is a description rather than a statement the AI submitted.
    ("summary", "summary TEXT"),
];
/// Reason parameters are kept as JSON text; a reason without parameters stores nothing.
fn stored_params(e: &Value) -> Option<String> {
    e["params"]
        .as_object()
        .filter(|params| !params.is_empty())
        .map(|params| Value::Object(params.clone()).to_string())
}
pub struct Audit {
    record_failed: std::sync::atomic::AtomicBool,
    db: Mutex<Connection>,
    path: PathBuf,
}
impl Audit {
    pub fn open(dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(dir)?;
        let path = dir.join("audit.db");
        let db = Connection::open(&path)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        // WAL lets the read-only search connections run beside the writer.
        db.pragma_update(None, "journal_mode", "WAL")?;
        db.execute_batch("CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT NOT NULL,client TEXT NOT NULL,via TEXT NOT NULL,connection TEXT NOT NULL,conn_type TEXT NOT NULL,action TEXT NOT NULL,content TEXT NOT NULL,status TEXT NOT NULL,rows INTEGER,duration_ms INTEGER,message TEXT,token_id TEXT); CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(ts);")?;
        // Token IDs disambiguate identically named grants; task columns group rows by the AI's
        // declared purpose. Both arrived after the first release, so old files gain them in place.
        let columns = db
            .prepare("PRAGMA table_info(audit)")?
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        for (name, ddl) in ADDED_COLUMNS {
            if !columns.iter().any(|c| c == name) {
                db.execute_batch(&format!("ALTER TABLE audit ADD COLUMN {ddl};"))?;
            }
        }
        // Classify old history once before filtering; otherwise unknown legacy writes disappear from pages/exports.
        {
            let started = std::time::Instant::now();
            let tx = db.unchecked_transaction()?;
            let old: Vec<(i64, String, String, String)> = tx
                .prepare(
                    "SELECT id, conn_type, action, content FROM audit WHERE operation IS NULL",
                )?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<std::result::Result<_, _>>()?;
            let classified = old.len();
            for (id, kind, action, content) in old {
                let operation = crate::policy::audit_operation(&kind, &action, &content);
                let rows_kind = crate::policy::audit_rows_kind(&kind, &content, operation);
                tx.execute(
                    "UPDATE audit SET operation=?,rows_kind=? WHERE id=?",
                    params![operation, rows_kind, id],
                )?;
            }
            tx.commit()?;
            if classified > 0 {
                let elapsed = started.elapsed();
                crate::log(
                    "audit_history_classified",
                    &format!("rows={classified} duration_ms={}", elapsed.as_millis()),
                );
                const SLOW_CLASSIFICATION: std::time::Duration = std::time::Duration::from_secs(1);
                if elapsed >= SLOW_CLASSIFICATION {
                    crate::log(
                        "audit_history_classification_slow",
                        &format!(
                            "rows={classified} duration_ms={} reason=legacy_history_migration",
                            elapsed.as_millis()
                        ),
                    );
                }
            }
        }
        db.execute_batch("CREATE INDEX IF NOT EXISTS idx_audit_operation ON audit(operation,id);")?;
        // Revisions order *changes*, not creations: a pending row that is later denied gets a new
        // revision, so unread badges and follow mode see it. Old rows start with rev = id.
        // The counter lives outside the audit table so retention cleanup can never make it go
        // backwards: a reused revision would hide a denial from a watermark that already passed it.
        db.execute_batch("UPDATE audit SET rev = id WHERE rev IS NULL; CREATE INDEX IF NOT EXISTS idx_audit_rev ON audit(rev); CREATE TABLE IF NOT EXISTS audit_meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT OR IGNORE INTO audit_meta(key, value) VALUES('rev', (SELECT coalesce(max(rev), 0) FROM audit));")?;
        // A row still pending at startup was interrupted: nothing will ever report back, and
        // "executing" would mislead the user into waiting. Mark it so the UI can say "unknown".
        {
            let tx = db.unchecked_transaction()?;
            let interrupted: Vec<i64> = tx
                .prepare("SELECT id FROM audit WHERE status = ?")?
                .query_map([PENDING_STATUS], |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            for id in interrupted {
                let rev = next_rev(&tx)?;
                let interrupted = reasons::gateway_interrupted();
                tx.execute(
                    "UPDATE audit SET status = ?, message = ?, reason = ?, rev = ? WHERE id = ?",
                    params![
                        UNKNOWN_STATUS,
                        interrupted.message,
                        interrupted.code,
                        rev,
                        id
                    ],
                )?;
            }
            tx.commit()?;
        }
        // These operations never began: restart cancels approvals rather than suggesting an unknown write.
        {
            let tx = db.unchecked_transaction()?;
            let ids: Vec<i64> = tx
                .prepare("SELECT id FROM audit WHERE status='awaiting_approval'")?
                .query_map([], |r| r.get(0))?
                .collect::<std::result::Result<_, _>>()?;
            for id in ids {
                let rev = next_rev(&tx)?;
                let cancelled = reasons::approval_cancelled_by_restart();
                tx.execute(
                    "UPDATE audit SET status='denied', message=?, reason=?, rev=? WHERE id=?",
                    params![cancelled.message, cancelled.code, rev, id],
                )?;
            }
            tx.commit()?;
        }
        // Task lookups are keyed by token: AI-generated ids are only unique within one grant.
        db.execute_batch("CREATE INDEX IF NOT EXISTS idx_audit_denied ON audit(status, id); CREATE INDEX IF NOT EXISTS idx_audit_token ON audit(token_id, id); CREATE INDEX IF NOT EXISTS idx_audit_task ON audit(token_id, task_id, id); CREATE INDEX IF NOT EXISTS idx_audit_task_title ON audit(token_id, task_title, id); CREATE TABLE IF NOT EXISTS token_activity(token_id TEXT PRIMARY KEY, last_used_at TEXT NOT NULL, via TEXT NOT NULL); CREATE TABLE IF NOT EXISTS connection_activity(connection_id TEXT PRIMARY KEY, last_used_at TEXT NOT NULL, client TEXT NOT NULL);")?;
        Ok(Self {
            record_failed: std::sync::atomic::AtomicBool::new(false),
            db: Mutex::new(db),
            path,
        })
    }
    pub fn record(&self, e: &Value) -> Result<()> {
        self.insert(e, crate::text(e, "status"))
            .map(|_| ())
            .inspect_err(|_| {
                self.record_failed
                    .store(true, std::sync::atomic::Ordering::Relaxed);
            })
    }
    /// Sticky for this run: a subsequent write cannot recover missing history.
    pub fn record_failed(&self) -> bool {
        self.record_failed
            .load(std::sync::atomic::Ordering::Relaxed)
    }
    /// Waiting for a human is distinct from an operation already executing remotely.
    pub fn await_approval(&self, e: &Value) -> Result<i64> {
        self.insert(e, "awaiting_approval")
    }
    /// Written before dispatch so a crash cannot hide an attempted remote operation.
    pub fn begin(&self, e: &Value) -> Result<i64> {
        self.insert(e, PENDING_STATUS)
    }
    /// Outcome update for a `begin` row. Callers must not fail the already-executed operation
    /// when this errors; they log and tell the client the audit may be incomplete.
    pub fn finish(&self, id: i64, e: &Value) -> Result<()> {
        let message = e["message"]
            .as_str()
            .map(|s| s.chars().take(1000).collect::<String>());
        let db = self.db.lock().unwrap();
        let tx = db.unchecked_transaction()?;
        let rev = next_rev(&tx)?;
        tx.execute(
            "UPDATE audit SET status = ?, rows = ?, duration_ms = ?, message = ?, rev = ?, rows_kind = coalesce(?, rows_kind), approved_at = coalesce(approved_at, ?), outcome = ?, reason = ?, params = ? WHERE id = ?",
            params![
                crate::text(e, "status"),
                e["rows"].as_i64(),
                e["durationMs"].as_i64(),
                message,
                rev,
                e["rowsKind"].as_str(),
                e["approvedAt"].as_str(),
                e["outcome"].as_str(),
                e["reason"].as_str(),
                stored_params(e),
                id
            ],
        )?;
        tx.commit()?;
        Ok(())
    }
    fn insert(&self, e: &Value, status: &str) -> Result<i64> {
        let s = |k| crate::text(e, k);
        let operation = crate::policy::audit_operation(s("connType"), s("action"), s("content"));
        let rows_kind = crate::policy::audit_rows_kind(s("connType"), s("content"), operation);
        let content: String = s("content").chars().take(MAX_CONTENT_CHARS).collect();
        let message = e["message"]
            .as_str()
            .map(|s| s.chars().take(1000).collect::<String>());
        let task_id: String = s("taskId").chars().take(MAX_TASK_ID_CHARS).collect();
        let task_title: String = s("taskTitle")
            .trim()
            .chars()
            .take(MAX_TASK_TITLE_CHARS)
            .collect();
        // The lookup and the insert share one lock, so two concurrent calls with the same new
        // title cannot both mint an id.
        let db = self.db.lock().unwrap();
        let tx = db.unchecked_transaction()?;
        let (task_id, task_title) = resolve_task(&tx, e["tokenId"].as_str(), task_id, task_title)?;
        let rev = next_rev(&tx)?;
        tx.execute("INSERT INTO audit(ts,client,via,connection,conn_type,action,content,status,rows,duration_ms,message,token_id,task_id,task_title,rev,operation,rows_kind,outcome,environment,reason,params,summary) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",params![crate::now(),s("client"),s("via"),s("connection"),s("connType"),s("action"),content,status,e["rows"].as_i64(),e["durationMs"].as_i64(),message,e["tokenId"].as_str(),task_id,task_title,rev,operation,rows_kind,e["outcome"].as_str(),e["environment"].as_str(),e["reason"].as_str(),stored_params(e),e["summary"].as_object().map(|summary| Value::Object(summary.clone()).to_string())])?;
        let id = tx.last_insert_rowid();
        tx.commit()?;
        Ok(id)
    }
    pub fn query(&self, args: &std::collections::HashMap<String, String>) -> Result<Value> {
        let db = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        // Total, rows and task labels must describe one WAL snapshot.
        let tx = db.unchecked_transaction()?;
        let result = query_on(&tx, args)?;
        tx.commit()?;
        Ok(result)
    }
    /// One snapshot keeps the badge count and its acknowledgement watermark consistent. The
    /// watermark is a revision, so a denial that lands on an older pending row still counts.
    pub fn denied_summary(&self, after: i64) -> Result<Value> {
        let db = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let (latest, count): (i64, i64) = db.query_row(
            &format!("SELECT coalesce((SELECT value FROM audit_meta WHERE key = 'rev'),0), count(CASE WHEN rev > ? THEN 1 END) FROM audit WHERE status='denied' AND {AI_EVENTS}"),
            [after], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(json!({"latest":latest,"count":count}))
    }
    /// Rows whose revision is above `after`, oldest change first: inserts and outcome updates alike.
    /// Followers page through this until a batch comes back short.
    pub fn changes(&self, after: i64, limit: usize, actor: &str) -> Result<Value> {
        let db = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let scope = match actor {
            "ai" => format!(" AND {AI_EVENTS}"),
            "admin" => " AND via = 'app'".to_string(),
            "all" => String::new(),
            _ => anyhow::bail!(reasons::audit_actor_invalid()),
        };
        let mut stmt = db.prepare(&format!(
            "SELECT {AUDIT_COLUMNS} FROM audit WHERE rev > ?{scope} ORDER BY rev ASC LIMIT ?"
        ))?;
        let items: Vec<Value> = stmt
            .query_map(params![after, limit.clamp(1, 500) as i64], row_json)?
            .collect::<std::result::Result<_, _>>()?;
        Ok(json!({"items":items}))
    }
    /// Whole-task totals for the filter header: the page only sees 50 rows, a task may span more.
    pub fn task_summary(&self, token_id: &str, task_id: &str) -> Result<Value> {
        let db = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let row = db.query_row(
            "SELECT count(*), min(ts), max(ts), coalesce(sum(status = 'denied'), 0), coalesce(sum(status = 'error'), 0), coalesce(sum(status = 'unknown'), 0), coalesce(sum(status = 'pending'), 0), (SELECT task_title FROM audit WHERE token_id = ?1 AND task_id = ?2 AND task_title IS NOT NULL ORDER BY id DESC LIMIT 1), coalesce(sum(status = 'awaiting_approval'), 0) FROM audit WHERE token_id = ?1 AND task_id = ?2",
            params![token_id, task_id],
            |r| Ok(json!({"count":r.get::<_,i64>(0)?,"first":r.get::<_,Option<String>>(1)?,"last":r.get::<_,Option<String>>(2)?,"denied":r.get::<_,i64>(3)?,"errors":r.get::<_,i64>(4)?,"unknown":r.get::<_,i64>(5)?,"pending":r.get::<_,i64>(6)?,"title":r.get::<_,Option<String>>(7)?,"awaitingApproval":r.get::<_,i64>(8)?})),
        )?;
        Ok(row)
    }
    /// Aggregate inside SQLite, independent of UI pagination, using one snapshot and no raw SQL content.
    pub fn work_review(&self, args: &std::collections::HashMap<String, String>) -> Result<Value> {
        let since = chrono::DateTime::parse_from_rfc3339(
            args.get("since").map(String::as_str).unwrap_or(""),
        )?
        .with_timezone(&chrono::Utc);
        let until = chrono::DateTime::parse_from_rfc3339(
            args.get("until").map(String::as_str).unwrap_or(""),
        )?
        .with_timezone(&chrono::Utc);
        ensure!(since < until, reasons::audit_range_invalid());
        let since = timestamp(since);
        let until = timestamp(until);
        let token = args.get("tokenId").map(String::as_str).unwrap_or("");
        let connection = args.get("connection").map(String::as_str).unwrap_or("");
        let db = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        // Half-open dates avoid counting midnight twice. Missing task IDs remain explicitly ungrouped.
        let sql = format!(
            r#"
            WITH filtered AS (
                SELECT *, CASE WHEN token_id IS NOT NULL AND token_id <> '' THEN 'token:' || token_id ELSE 'legacy:' || client END AS owner,
                    coalesce(nullif(task_id, ''), '') AS task_key
                FROM audit WHERE ts >= ?1 AND ts < ?2 AND {AI_EVENTS}
                    AND action IN ('query','command','exec') AND via <> 'app'
                    AND (?3 = '' OR token_id = ?3) AND (?4 = '' OR connection = ?4)
            ), ranked AS (
                SELECT *, row_number() OVER (PARTITION BY owner, task_key ORDER BY id DESC) AS latest FROM filtered
            )
            SELECT token_id, nullif(task_key,''), max(CASE WHEN latest=1 THEN task_title END),
                max(CASE WHEN latest=1 THEN client END), min(ts), max(ts), count(*),
                sum(status='ok' AND coalesce(outcome,'') <> 'no_match'),
                sum(status='ok' AND outcome='no_match'), sum(status='error'), sum(status='denied'),
                sum(status='unknown'), sum(status='pending'), sum(status='awaiting_approval'),
                sum(approved_at IS NOT NULL), sum(operation='read'), sum(operation='write'),
                json_group_array(DISTINCT connection) FILTER (WHERE connection <> '')
            FROM ranked GROUP BY owner, task_key ORDER BY min(ts), owner, task_key
        "#
        );
        let mut stmt = db.prepare(&sql)?;
        let groups: Vec<Value> = stmt.query_map(params![since, until, token, connection], |r| {
            let count = |i| r.get::<_,Option<i64>>(i).map(|n| n.unwrap_or(0));
            Ok(json!({"tokenId":r.get::<_,Option<String>>(0)?,"taskId":r.get::<_,Option<String>>(1)?,"title":r.get::<_,Option<String>>(2)?,"client":r.get::<_,String>(3)?,"first":r.get::<_,String>(4)?,"last":r.get::<_,String>(5)?,"count":count(6)?,"success":count(7)?,"noMatch":count(8)?,"errors":count(9)?,"denied":count(10)?,"unknown":count(11)?,"pending":count(12)?,"awaitingApproval":count(13)?,"approved":count(14)?,"reads":count(15)?,"writes":count(16)?,"connections":serde_json::from_str::<Value>(&r.get::<_,String>(17)?).unwrap_or(json!([]))}))
        })?.collect::<std::result::Result<_,_>>()?;
        let mut totals = json!({});
        for field in [
            "count",
            "success",
            "noMatch",
            "errors",
            "denied",
            "unknown",
            "pending",
            "awaitingApproval",
            "approved",
            "reads",
            "writes",
        ] {
            totals[field] = json!(
                groups
                    .iter()
                    .map(|g| g[field].as_i64().unwrap_or(0))
                    .sum::<i64>()
            );
        }
        let tasks = groups.iter().filter(|g| g["taskId"].is_string()).count();
        crate::log(
            "work_review_generated",
            &format!("groups={} executions={}", groups.len(), totals["count"]),
        );
        Ok(
            json!({"since":since,"until":until,"generatedAt":crate::now(),"taskCount":tasks,"totals":totals,"groups":groups}),
        )
    }
    /// Activity stores no token secret and never rewrites the encrypted vault on each AI request.
    pub fn touch_token(&self, token_id: &str, via: &str) -> Result<()> {
        self.db.lock().unwrap().execute(
            "INSERT INTO token_activity(token_id,last_used_at,via) VALUES(?,?,?) ON CONFLICT(token_id) DO UPDATE SET last_used_at=excluded.last_used_at,via=excluded.via",
            params![token_id, crate::now(), via],
        )?;
        Ok(())
    }
    /// When an AI last got as far as running something on a connection, and under which token's
    /// name. Kept beside the audit rows and not derived from them: those are removed after the
    /// retention period and name the connection by its name, which a rename changes. What this
    /// answers is "is anything still using this connection", and that has to outlive both.
    pub fn touch_connection(&self, connection_id: &str, client: &str) -> Result<()> {
        self.db.lock().unwrap().execute(
            "INSERT INTO connection_activity(connection_id,last_used_at,client) VALUES(?,?,?) ON CONFLICT(connection_id) DO UPDATE SET last_used_at=excluded.last_used_at,client=excluded.client",
            params![connection_id, crate::now(), client],
        )?;
        Ok(())
    }
    /// A deleted connection's id is never reused; its row would only be dead weight.
    pub fn forget_connection(&self, connection_id: &str) -> Result<()> {
        self.db.lock().unwrap().execute(
            "DELETE FROM connection_activity WHERE connection_id=?",
            params![connection_id],
        )?;
        Ok(())
    }
    /// Same separate read connection as `token_activity`, for the same reason.
    pub fn connection_activity(&self) -> Result<Value> {
        let db = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let mut stmt =
            db.prepare("SELECT connection_id,last_used_at,client FROM connection_activity")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                json!({"lastUsedAt":row.get::<_,String>(1)?,"client":row.get::<_,String>(2)?}),
            ))
        })?;
        let mut result = serde_json::Map::new();
        for row in rows {
            let (id, activity) = row?;
            result.insert(id, activity);
        }
        Ok(Value::Object(result))
    }
    /// Read on a separate WAL connection so activity polling cannot hold up gateway authorization.
    pub fn token_activity(&self) -> Result<Value> {
        let db = Connection::open_with_flags(&self.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let mut stmt = db.prepare("SELECT token_id,last_used_at,via FROM token_activity")?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                json!({"lastUsedAt":row.get::<_,String>(1)?,"via":row.get::<_,String>(2)?}),
            ))
        })?;
        let mut result = serde_json::Map::new();
        for row in rows {
            let (id, activity) = row?;
            result.insert(id, activity);
        }
        Ok(Value::Object(result))
    }
    /// Writes the current selection to `path` as CSV (UTF-8 with BOM so Excel opens it) or JSON,
    /// newest first, capped at MAX_EXPORT_ROWS. Returns the number of rows written.
    pub fn export(
        &self,
        args: &std::collections::HashMap<String, String>,
        path: &Path,
    ) -> Result<usize> {
        let db = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let (clause, values) = selection(args)?;
        let mut stmt = db.prepare(&format!(
            "SELECT {AUDIT_COLUMNS} FROM audit{clause} ORDER BY id DESC LIMIT {MAX_EXPORT_ROWS}"
        ))?;
        let items: Vec<Value> = stmt
            .query_map(params_from_iter(&values), row_json)?
            .collect::<std::result::Result<_, _>>()?;
        let json = path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
        let body = if json {
            serde_json::to_string_pretty(&items)?
        } else {
            csv(&items)
        };
        // Write beside the target and rename so a failed export never leaves a half file.
        let tmp = path.with_extension("warden-export.tmp");
        std::fs::write(&tmp, body)?;
        std::fs::rename(&tmp, path)?;
        Ok(items.len())
    }
    /// 删除超过保留天数的记录；0 表示永久保留。返回删除条数。
    pub fn purge(&self, retention_days: u32) -> Result<usize> {
        if retention_days == 0 {
            return Ok(0);
        }
        let cutoff = timestamp(chrono::Utc::now() - chrono::Duration::days(retention_days.into()));
        Ok(self
            .db
            .lock()
            .unwrap()
            .execute("DELETE FROM audit WHERE ts < ?", [cutoff])?)
    }
}
/// Monotonic change counter; must run inside the caller's transaction so the increment and the row
/// that carries it commit together.
fn next_rev(tx: &Connection) -> Result<i64> {
    tx.execute(
        "UPDATE audit_meta SET value = value + 1 WHERE key = 'rev'",
        [],
    )?;
    Ok(
        tx.query_row("SELECT value FROM audit_meta WHERE key = 'rev'", [], |r| {
            r.get(0)
        })?,
    )
}
/// 与写入时 crate::now() 完全相同的格式（UTC、毫秒、Z），文本比较即时间比较，且能走 ts 索引。
fn timestamp(t: chrono::DateTime<chrono::Utc>) -> String {
    t.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
/// Rows always store the id and title as a pair so readers never have to join: a title alone
/// reuses the id of the same token's recent task with that title (or mints one), an id alone
/// borrows the title from that task's latest row — the AI refines its description as it
/// understands the request, so the newest wording wins. Events without a token keep whatever came in.
fn resolve_task(
    db: &Connection,
    token_id: Option<&str>,
    id: String,
    title: String,
) -> Result<(Option<String>, Option<String>)> {
    let non_empty = |s: String| (!s.is_empty()).then_some(s);
    let Some(token_id) = token_id.filter(|t| !t.is_empty()) else {
        return Ok((non_empty(id), non_empty(title)));
    };
    if id.is_empty() && title.is_empty() {
        return Ok((None, None));
    }
    if id.is_empty() {
        let since = timestamp(chrono::Utc::now() - chrono::Duration::hours(TASK_TITLE_REUSE_HOURS));
        let reused: Option<String> = db
            .query_row(
                "SELECT task_id FROM audit WHERE token_id = ? AND task_title = ? AND ts >= ? AND task_id IS NOT NULL ORDER BY id DESC LIMIT 1",
                params![token_id, title, since],
                |r| r.get(0),
            )
            .optional()?;
        return Ok((Some(reused.unwrap_or_else(generated_task_id)), Some(title)));
    }
    if title.is_empty() {
        let borrowed: Option<String> = db
            .query_row(
                "SELECT task_title FROM audit WHERE token_id = ? AND task_id = ? AND task_title IS NOT NULL ORDER BY id DESC LIMIT 1",
                params![token_id, id],
                |r| r.get(0),
            )
            .optional()?;
        return Ok((Some(id), borrowed));
    }
    Ok((Some(id), Some(title)))
}
/// Short and readable in the audit list; derived from the OS random source the tokens use.
fn generated_task_id() -> String {
    let mut suffix = String::new();
    while suffix.len() < TASK_ID_RANDOM_CHARS {
        suffix.extend(
            crate::random_token()
                .chars()
                .filter(char::is_ascii_alphanumeric)
                .take(TASK_ID_RANDOM_CHARS - suffix.len()),
        );
    }
    format!("t_{suffix}")
}
/// WHERE clause and bound values shared by the page query and the export.
fn selection(
    args: &std::collections::HashMap<String, String>,
) -> Result<(String, Vec<rusqlite::types::Value>)> {
    let mut filters = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    for key in [
        "client",
        "connection",
        "status",
        "tokenId",
        "taskId",
        "environment",
    ] {
        if let Some(s) = args.get(key).filter(|s| !s.is_empty()) {
            let column = match key {
                "tokenId" => "token_id",
                "taskId" => "task_id",
                other => other,
            };
            filters.push(format!("{column} = ?"));
            values.push(s.clone().into());
        }
    }
    match args.get("actor").map(String::as_str).unwrap_or("all") {
        "ai" => filters.push(AI_EVENTS.to_owned()),
        "admin" => filters.push("via = 'app'".to_owned()),
        "all" => {}
        _ => anyhow::bail!(reasons::audit_actor_invalid()),
    }
    if let Some(operation) = args.get("operation").filter(|v| !v.is_empty()) {
        ensure!(
            ["read", "write"].contains(&operation.as_str()),
            reasons::audit_operation_invalid()
        );
        filters.push("operation = ?".to_owned());
        values.push(operation.clone().into());
    }
    // Opt-in presentation filter: keep raw history and API defaults intact. Apply before
    // COUNT/LIMIT and share it with exports so hidden handshakes cannot consume a page.
    if args
        .get("hideConnectionActivity")
        .is_some_and(|v| v == "true")
    {
        let placeholders = vec!["?"; crate::catalog::CONNECTION_ACTIVITY_METHODS.len()].join(",");
        filters.push(format!(
            "NOT (status = 'ok' AND action IN ({placeholders}))"
        ));
        values.extend(
            crate::catalog::CONNECTION_ACTIVITY_METHODS
                .iter()
                .map(|m| (*m).to_owned().into()),
        );
    }
    // 用绑定参数做字面子串搜索，避免 %、_ 或 SQL 片段改变筛选含义。
    if let Some(q) = args.get("q").map(|q| q.trim()).filter(|q| !q.is_empty()) {
        ensure!(
            q.chars().count() <= MAX_QUERY_CHARS,
            reasons::audit_query_too_long(MAX_QUERY_CHARS)
        );
        filters.push("(instr(lower(content), lower(?)) > 0 OR instr(lower(coalesce(message, '')), lower(?)) > 0)".to_owned());
        values.push(q.to_owned().into());
        values.push(q.to_owned().into());
    }
    // 先把参数换算成存储格式再比较字符串；julianday(ts) 会让 ts 索引失效。
    for (key, comparison) in [("since", ">="), ("until", "<=")] {
        if let Some(value) = args.get(key).filter(|value| !value.is_empty()) {
            let parsed = chrono::DateTime::parse_from_rfc3339(value)?;
            filters.push(format!("ts {comparison} ?"));
            values.push(timestamp(parsed.with_timezone(&chrono::Utc)).into());
        }
    }
    // 慢查询筛选：耗时阈值由界面决定，这里只做比较。
    if let Some(value) = args.get("minDurationMs").filter(|value| !value.is_empty()) {
        let min: i64 = value
            .parse()
            .map_err(|_| anyhow::anyhow!(reasons::audit_duration_invalid()))?;
        ensure!(min >= 0, reasons::audit_duration_invalid());
        filters.push("duration_ms >= ?".to_owned());
        values.push(min.into());
    }
    let clause = if filters.is_empty() {
        String::new()
    } else {
        format!(" WHERE {}", filters.join(" AND "))
    };
    Ok((clause, values))
}
const AUDIT_COLUMNS: &str = "id, ts, client, via, connection, conn_type, action, content, status, rows, duration_ms, message, token_id, task_id, task_title, rev, operation, rows_kind, approved_at, outcome, environment, reason, params, summary";
fn row_json(r: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    Ok(json!({
        "id":r.get::<_,i64>("id")?,
        "ts":r.get::<_,String>("ts")?,
        "client":r.get::<_,String>("client")?,
        "via":r.get::<_,String>("via")?,
        "connection":r.get::<_,String>("connection")?,
        "conn_type":r.get::<_,String>("conn_type")?,
        "action":r.get::<_,String>("action")?,
        "connectionActivity":crate::catalog::is_connection_activity(&r.get::<_,String>("action")?),
        "content":r.get::<_,String>("content")?,
        "status":r.get::<_,String>("status")?,
        "rows":r.get::<_,Option<i64>>("rows")?,
        "duration_ms":r.get::<_,Option<i64>>("duration_ms")?,
        "message":r.get::<_,Option<String>>("message")?,
        "tokenId":r.get::<_,Option<String>>("token_id")?,
        "taskId":r.get::<_,Option<String>>("task_id")?,
        "taskTitle":r.get::<_,Option<String>>("task_title")?,
        "rev":r.get::<_,Option<i64>>("rev")?,
        "operation":r.get::<_,Option<String>>("operation")?,
        "rows_kind":r.get::<_,Option<String>>("rows_kind")?,
        "approvedAt":r.get::<_,Option<String>>("approved_at")?,
        "outcome":r.get::<_,Option<String>>("outcome")?,
        "environment":r.get::<_,Option<String>>("environment")?,
        "reason":r.get::<_,Option<String>>("reason")?,
        "params":r.get::<_,Option<String>>("params")?.and_then(|text| serde_json::from_str::<Value>(&text).ok()),
        "summary":r.get::<_,Option<String>>("summary")?.and_then(|text| serde_json::from_str::<Value>(&text).ok())
    }))
}
fn query_on(db: &Connection, args: &std::collections::HashMap<String, String>) -> Result<Value> {
    let (clause, mut values) = selection(args)?;
    let total: i64 = db.query_row(
        &format!("SELECT COUNT(*) FROM audit{clause}"),
        params_from_iter(&values),
        |r| r.get(0),
    )?;
    let number = |k: &str, fallback: i64| {
        args.get(k)
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(fallback)
    };
    values.push(number("limit", 50).clamp(1, 500).into());
    values.push(number("offset", 0).max(0).into());
    let mut stmt = db.prepare(&format!(
        "SELECT {AUDIT_COLUMNS} FROM audit{clause} ORDER BY id DESC LIMIT ? OFFSET ?"
    ))?;
    let mut items: Vec<Value> = stmt
        .query_map(params_from_iter(&values), row_json)?
        .collect::<std::result::Result<_, _>>()?;
    attach_current_titles(db, &mut items)?;
    Ok(json!({"items":items,"total":total}))
}
/// Each row keeps the wording the AI used at the time; the group header wants the task's latest
/// wording even when that row is on another page, so look it up once per task in the page.
fn attach_current_titles(db: &Connection, items: &mut [Value]) -> Result<()> {
    let mut current: std::collections::HashMap<(String, String), Option<String>> =
        std::collections::HashMap::new();
    for item in items.iter_mut() {
        let (Some(token), Some(task)) = (item["tokenId"].as_str(), item["taskId"].as_str()) else {
            continue;
        };
        let key = (token.to_string(), task.to_string());
        if !current.contains_key(&key) {
            let title: Option<String> = db
                .query_row(
                    "SELECT task_title FROM audit WHERE token_id = ? AND task_id = ? AND task_title IS NOT NULL ORDER BY id DESC LIMIT 1",
                    params![token, task],
                    |r| r.get(0),
                )
                .optional()?;
            current.insert(key.clone(), title);
        }
        if let Some(title) = current.get(&key).and_then(|t| t.clone()) {
            item["taskCurrentTitle"] = json!(title);
        }
    }
    Ok(())
}
/// Characters a spreadsheet treats as the start of a formula when they open a cell.
const FORMULA_LEADS: [char; 6] = ['=', '+', '-', '@', '\t', '\r'];
/// Leading apostrophe: spreadsheets read the rest of the cell as text.
const FORMULA_GUARD: char = '\'';
/// RFC 4180 quoting; the JSON keys map onto the stored column names so the header is stable.
fn csv(items: &[Value]) -> String {
    fn key(column: &'static str) -> &'static str {
        match column {
            "token_id" => "tokenId",
            "approved_at" => "approvedAt",
            "task_id" => "taskId",
            "task_title" => "taskTitle",
            other => other,
        }
    }
    let cell = |v: &Value| -> String {
        let raw = match v {
            Value::Null => String::new(),
            // The file carries a BOM so spreadsheets open it, and a spreadsheet runs any cell
            // that starts like a formula. Statements and task titles are written by the AI, so
            // text cells that start that way are marked as plain text. Numbers are left alone.
            Value::String(s) if s.starts_with(FORMULA_LEADS) => format!("{FORMULA_GUARD}{s}"),
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        if raw.contains(['"', ',', '\n', '\r']) {
            format!("\"{}\"", raw.replace('"', "\"\""))
        } else {
            raw
        }
    };
    let mut out = String::from("\u{feff}");
    out.push_str(&EXPORT_COLUMNS.join(","));
    out.push('\n');
    for item in items {
        let line: Vec<String> = EXPORT_COLUMNS
            .iter()
            .map(|column| cell(&item[key(column)]))
            .collect();
        out.push_str(&line.join(","));
        out.push('\n');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    // 内存数据库验证完整查询和分页，避免 UI 只搜索当前页而漏掉旧记录。
    fn fixture() -> Connection {
        let audit = Connection::open_in_memory().unwrap();
        audit.execute_batch("CREATE TABLE audit(id INTEGER PRIMARY KEY,ts TEXT,client TEXT,via TEXT,connection TEXT,conn_type TEXT,action TEXT,content TEXT,status TEXT,rows INTEGER,duration_ms INTEGER,message TEXT,token_id TEXT,task_id TEXT,task_title TEXT,rev INTEGER,operation TEXT,rows_kind TEXT,approved_at TEXT,outcome TEXT,environment TEXT,reason TEXT,params TEXT,summary TEXT);").unwrap();
        for (id, ts, content, message) in [
            (1, "2026-11-05T08:00:00.000Z", "SELECT 100%_done", ""),
            (
                2,
                "2026-11-06T08:00:00.000Z",
                "SELECT orders",
                "Connection refused",
            ),
            (3, "2026-11-06T09:00:00.000Z", "UPDATE orders", ""),
        ] {
            audit.execute("INSERT INTO audit(id,ts,client,via,connection,conn_type,action,content,status,message) VALUES(?,?,'Fixture AI','mcp','Fixture','mysql','query',?,'ok',?)", params![id, ts, content, message]).unwrap();
        }
        audit
    }

    #[test]
    fn failed_record_remains_visible_after_the_next_success() {
        let dir =
            std::env::temp_dir().join(format!("warden-audit-failure-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        let event = json!({"client":"admin","via":"app","action":"change","status":"ok"});
        assert!(!audit.record_failed());
        audit
            .db
            .lock()
            .unwrap()
            .execute_batch("PRAGMA query_only=ON")
            .unwrap();
        assert!(audit.record(&event).is_err());
        audit
            .db
            .lock()
            .unwrap()
            .execute_batch("PRAGMA query_only=OFF")
            .unwrap();
        audit.record(&event).unwrap();
        assert!(audit.record_failed());
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn actors_and_denial_watermarks_do_not_depend_on_display_names() {
        let dir = std::env::temp_dir().join(format!("warden-denials-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        for (via, token) in [
            ("app", None),
            ("mcp", Some("token")),
            ("http", None),
            ("ssh", None),
        ] {
            audit.record(&json!({"client":"Same name","via":via,"tokenId":token,"status":"denied","content":"fixture"})).unwrap();
        }
        assert_eq!(
            audit
                .query(&HashMap::from([("actor".into(), "ai".into())]))
                .unwrap()["total"],
            2
        );
        assert_eq!(
            audit
                .query(&HashMap::from([("actor".into(), "admin".into())]))
                .unwrap()["total"],
            1
        );
        assert_eq!(audit.query(&HashMap::new()).unwrap()["total"], 4);
        assert!(
            audit
                .query(&HashMap::from([("actor".into(), "invalid".into())]))
                .is_err()
        );
        assert_eq!(
            audit.denied_summary(0).unwrap(),
            // latest is the newest revision overall, not just among denials
            json!({"latest":4,"count":2})
        );
        assert_eq!(
            audit.denied_summary(2).unwrap(),
            json!({"latest":4,"count":1})
        );
        assert_eq!(audit.denied_summary(3).unwrap()["count"], 0);
        audit
            .record(&json!({"tokenId":"token","via":"cli","status":"denied"}))
            .unwrap();
        assert_eq!(
            audit.denied_summary(3).unwrap(),
            json!({"latest":5,"count":1})
        );
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_reason_is_stored_with_its_values_and_read_back() {
        let dir =
            std::env::temp_dir().join(format!("warden-audit-reason-{}", crate::random_token()));
        std::fs::create_dir_all(&dir).unwrap();
        let audit = Audit::open(&dir).unwrap();
        audit
            .record(&json!({"client":"AI","via":"mcp","connection":"box","connType":"ssh","action":"exec","content":"rm x","status":"denied","message":"The command rm is not in the allowlist of this connection","reason":"command_not_allowed","params":{"command":"rm"}}))
            .unwrap();
        let pending = audit
            .begin(&json!({"client":"AI","via":"mcp","connection":"db","connType":"mysql","action":"query","content":"SELECT 1"}))
            .unwrap();
        audit
            .finish(pending, &json!({"status":"ok","params":{}}))
            .unwrap();
        let page = audit.query(&HashMap::new()).unwrap();
        let denied = &page["items"][1];
        assert_eq!(denied["reason"], "command_not_allowed");
        assert_eq!(denied["params"]["command"], "rm");
        let finished = &page["items"][0];
        assert!(finished["reason"].is_null() && finished["params"].is_null());
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn search_is_literal_and_combines_with_time_and_pagination() {
        let audit = fixture();
        let mut args = HashMap::from([
            ("q".into(), "orders".into()),
            ("since".into(), "2026-11-06T15:00:00+08:00".into()),
            ("until".into(), "2026-11-06T10:00:00Z".into()),
            ("limit".into(), "1".into()),
        ]);
        let result = query_on(&audit, &args).unwrap();
        assert_eq!(result["total"], 2);
        assert_eq!(result["items"][0]["id"], 3);
        args.insert("offset".into(), "1".into());
        assert_eq!(query_on(&audit, &args).unwrap()["items"][0]["id"], 2);
        for (query, count) in [("%_", 1), ("REFUSED", 1), ("' OR 1=1 --", 0)] {
            let result = query_on(&audit, &HashMap::from([("q".into(), query.into())])).unwrap();
            assert_eq!(result["total"], count);
        }
        args.insert("since".into(), "invalid".into());
        assert!(query_on(&audit, &args).is_err());
        let long = "x".repeat(MAX_QUERY_CHARS + 1);
        assert!(query_on(&audit, &HashMap::from([("q".into(), long)])).is_err());
    }

    #[test]
    fn activity_and_audit_are_keyed_by_token_id_and_survive_reopen() {
        let dir = std::env::temp_dir().join(format!("warden-activity-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        for id in ["same-name-a", "same-name-b"] {
            audit.record(&json!({"tokenId":id,"client":"Same AI","via":"mcp","action":"query","content":"SELECT 1","status":"ok"})).unwrap();
        }
        audit.touch_token("same-name-a", "mcp").unwrap();
        assert!(audit.token_activity().unwrap().get("same-name-b").is_none());
        let filtered = audit
            .query(&std::collections::HashMap::from([(
                "tokenId".into(),
                "same-name-a".into(),
            )]))
            .unwrap();
        assert_eq!(filtered["total"], 1);
        assert_eq!(filtered["items"][0]["tokenId"], "same-name-a");
        drop(audit);
        let audit = Audit::open(&dir).unwrap();
        assert_eq!(audit.token_activity().unwrap()["same-name-a"]["via"], "mcp");
        // Connections are tracked the same way, by id: the latest use wins, and it survives
        // the retention purge that removes the audit rows themselves.
        audit.touch_connection("conn-1", "Cursor").unwrap();
        audit.touch_connection("conn-1", "Claude Code").unwrap();
        audit.touch_connection("conn-2", "Cursor").unwrap();
        audit.purge(7).unwrap();
        let used = audit.connection_activity().unwrap();
        assert_eq!(used["conn-1"]["client"], "Claude Code");
        assert!(
            used["conn-1"]["lastUsedAt"]
                .as_str()
                .is_some_and(|t| !t.is_empty())
        );
        audit.forget_connection("conn-1").unwrap();
        let used = audit.connection_activity().unwrap();
        assert!(used.get("conn-1").is_none() && used.get("conn-2").is_some());
        assert!(
            audit.token_activity().unwrap()["same-name-a"]["lastUsedAt"]
                .as_str()
                .is_some()
        );
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn time_filter_uses_the_ts_index() {
        let audit = fixture();
        audit
            .execute_batch("CREATE INDEX idx_audit_ts ON audit(ts);")
            .unwrap();
        let plan: String = audit
            .query_row(
                "EXPLAIN QUERY PLAN SELECT COUNT(*) FROM audit WHERE ts >= ?",
                ["2026-11-06T00:00:00.000Z"],
                |r| r.get(3),
            )
            .unwrap();
        assert!(plan.contains("idx_audit_ts"), "{plan}");
    }

    #[test]
    fn purge_respects_retention_and_reads_do_not_need_the_writer() {
        let dir = std::env::temp_dir().join(format!("warden-audit-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        let old = timestamp(chrono::Utc::now() - chrono::Duration::days(20));
        audit.db.lock().unwrap().execute("INSERT INTO audit(ts,client,via,connection,conn_type,action,content,status) VALUES(?,'a','mcp','c','mysql','query','SELECT old','ok')", [old]).unwrap();
        audit.record(&serde_json::json!({"client":"a","via":"mcp","connection":"c","connType":"mysql","action":"query","content":"SELECT new","status":"ok"})).unwrap();
        assert_eq!(audit.purge(0).unwrap(), 0);
        assert_eq!(audit.purge(30).unwrap(), 0);
        // Hold the writer while searching: the read-only connection must not wait for it.
        let writer = audit.db.lock().unwrap();
        assert_eq!(audit.query(&HashMap::new()).unwrap()["total"], 2);
        drop(writer);
        assert_eq!(audit.purge(15).unwrap(), 1);
        assert_eq!(
            audit.query(&HashMap::new()).unwrap()["items"][0]["content"],
            "SELECT new"
        );
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod task_tests {
    use super::*;
    use std::collections::HashMap;
    fn event(token: &str, task_id: &str, title: &str) -> Value {
        json!({"tokenId":token,"client":"Fixture AI","via":"mcp","connection":"db","connType":"mysql","action":"query","content":"SELECT 1","status":"ok","taskId":task_id,"taskTitle":title})
    }
    fn rows(audit: &Audit, filters: &[(&str, &str)]) -> Vec<Value> {
        let args: HashMap<String, String> = filters
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        audit.query(&args).unwrap()["items"]
            .as_array()
            .unwrap()
            .clone()
    }
    #[test]
    fn connection_activity_filter_preserves_failures_and_paginates_before_export() {
        let dir = std::env::temp_dir().join(format!("warden-activity-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        audit.record(&event("tok", "", "")).unwrap();
        // A full page of newer handshakes must not bury the actual execution.
        for _ in 0..55 {
            for action in crate::catalog::CONNECTION_ACTIVITY_METHODS {
                audit.record(&json!({"tokenId":"tok","client":"AI","via":"mcp","action":action,"status":"ok"})).unwrap();
            }
        }
        for status in ["denied", "error", "pending", "unknown"] {
            audit.record(&json!({"tokenId":"tok","client":"AI","via":"mcp","action":"initialize","status":status})).unwrap();
        }
        let mut args = HashMap::from([
            ("hideConnectionActivity".into(), "true".into()),
            ("limit".into(), "2".into()),
        ]);
        let first = audit.query(&args).unwrap();
        assert_eq!(first["total"], 5);
        assert_eq!(first["items"][0]["connectionActivity"], true);
        assert_eq!(first["items"].as_array().unwrap().len(), 2);
        args.insert("offset".into(), "4".into());
        assert_eq!(audit.query(&args).unwrap()["items"][0]["action"], "query");
        assert_eq!(
            audit.query(&args).unwrap()["items"][0]["connectionActivity"],
            false
        );
        let path = dir.join("filtered.json");
        assert_eq!(audit.export(&args, &path).unwrap(), 5);
        let exported: Vec<Value> =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(
            exported
                .iter()
                .all(|r| r["status"] != "ok" || r["action"] == "query")
        );
        // The filter never deletes history or changes existing API consumers' defaults.
        assert_eq!(audit.query(&HashMap::new()).unwrap()["total"], 115);
        args.insert("hideConnectionActivity".into(), "false".into());
        assert_eq!(audit.query(&args).unwrap()["total"], 115);
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn task_pairs_are_completed_per_token() {
        let dir = std::env::temp_dir().join(format!("warden-task-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        // Title only, twice: the second call reuses the id minted for the first.
        audit.record(&event("tok-a", "", "核对订单")).unwrap();
        audit.record(&event("tok-a", "", "核对订单")).unwrap();
        let titled = rows(&audit, &[("tokenId", "tok-a")]);
        assert_eq!(titled.len(), 2);
        let minted = titled[0]["taskId"].as_str().unwrap().to_string();
        assert!(
            minted.starts_with("t_") && minted.len() == 2 + TASK_ID_RANDOM_CHARS,
            "{minted}"
        );
        assert_eq!(titled[1]["taskId"], minted);
        assert_eq!(titled[0]["taskTitle"], "核对订单");
        // Id only: the title comes from the task's latest row (the AI refines wording over
        // time), but never from another token.
        audit.record(&event("tok-a", "t_demo", "查库存")).unwrap();
        audit
            .record(&event("tok-a", "t_demo", "排查库存页报错"))
            .unwrap();
        audit.record(&event("tok-a", "t_demo", "")).unwrap();
        audit.record(&event("tok-b", "t_demo", "")).unwrap();
        let demo = rows(&audit, &[("tokenId", "tok-a"), ("taskId", "t_demo")]);
        assert_eq!(demo.len(), 3);
        assert_eq!(demo[0]["taskTitle"], "排查库存页报错");
        assert_eq!(demo[2]["taskTitle"], "查库存");
        let other = rows(&audit, &[("tokenId", "tok-b")]);
        assert_eq!(other[0]["taskId"], "t_demo");
        assert!(other[0]["taskTitle"].is_null());
        // No task at all stays empty; admin events without a token are stored verbatim.
        audit.record(&event("tok-a", "", "")).unwrap();
        assert!(rows(&audit, &[("tokenId", "tok-a")])[0]["taskId"].is_null());
        audit.record(&json!({"client":"管理员","via":"app","action":"lock","content":"锁定","status":"ok","taskTitle":"手动"})).unwrap();
        let admin = rows(&audit, &[("actor", "admin")]);
        assert!(admin[0]["taskId"].is_null());
        assert_eq!(admin[0]["taskTitle"], "手动");
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn old_databases_gain_task_columns_in_place() {
        let dir = std::env::temp_dir().join(format!("warden-task-old-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let old = Connection::open(dir.join("audit.db")).unwrap();
        old.execute_batch("CREATE TABLE audit(id INTEGER PRIMARY KEY AUTOINCREMENT,ts TEXT NOT NULL,client TEXT NOT NULL,via TEXT NOT NULL,connection TEXT NOT NULL,conn_type TEXT NOT NULL,action TEXT NOT NULL,content TEXT NOT NULL,status TEXT NOT NULL,rows INTEGER,duration_ms INTEGER,message TEXT); INSERT INTO audit(ts,client,via,connection,conn_type,action,content,status) VALUES('2026-11-01T00:00:00.000Z','Old AI','mcp','db','mysql','query','SELECT 1','ok');").unwrap();
        drop(old);
        let audit = Audit::open(&dir).unwrap();
        audit.record(&event("tok-a", "t_new", "升级后")).unwrap();
        let all = rows(&audit, &[]);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0]["taskTitle"], "升级后");
        assert!(all[1]["taskId"].is_null());
        // The environment column arrives the same way: old rows have none, new rows keep the
        // label they were recorded with and can be filtered by it.
        let mut production = event("tok-a", "t_prod", "生产上的操作");
        production["environment"] = json!("production");
        audit.record(&production).unwrap();
        let all = rows(&audit, &[]);
        assert_eq!(all[0]["environment"], "production");
        assert!(all[1]["environment"].is_null());
        assert!(all[2]["environment"].is_null());
        let filtered = rows(&audit, &[("environment", "production")]);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0]["taskTitle"], "生产上的操作");
        assert!(rows(&audit, &[("environment", "staging")]).is_empty());
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod export_tests {
    use super::*;
    use std::collections::HashMap;
    #[test]
    fn export_writes_csv_and_json_with_filters() {
        let dir = std::env::temp_dir().join(format!("warden-export-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        for (status, ms, content) in [
            ("ok", 50, "SELECT a"),
            ("denied", 10, "DELETE b"),
            ("ok", 7000, "SELECT \"quoted\", c"),
            ("ok", 1, "=HYPERLINK(\"http://x\",\"a\")"),
            ("ok", 1, "-1+cmd|' /C calc'!A0"),
            ("ok", 1, "@SUM(1)"),
        ] {
            audit.record(&json!({"tokenId":"tok","client":"AI","via":"mcp","connection":"db","connType":"mysql","action":"query","content":content,"status":status,"durationMs":ms})).unwrap();
        }
        let csv_path = dir.join("out.csv");
        let n = audit.export(&HashMap::new(), &csv_path).unwrap();
        assert_eq!(n, 6);
        let text = std::fs::read_to_string(&csv_path).unwrap();
        assert!(text.starts_with("\u{feff}id,ts,client"));
        assert!(text.contains("\"SELECT \"\"quoted\"\", c\""), "{text}");
        assert_eq!(text.lines().count(), 7);
        // A spreadsheet must show AI-written text, never evaluate it.
        assert!(
            text.contains("\"'=HYPERLINK(\"\"http://x\"\",\"\"a\"\")\""),
            "{text}"
        );
        assert!(text.contains(",'-1+cmd|' /C calc'!A0,"), "{text}");
        assert!(text.contains(",'@SUM(1),"), "{text}");
        assert!(
            !text.contains(",=") && !text.contains(",@") && !text.contains(",\"="),
            "{text}"
        );
        let slow: HashMap<String, String> =
            HashMap::from([("minDurationMs".to_string(), "5000".to_string())]);
        let json_path = dir.join("slow.json");
        assert_eq!(audit.export(&slow, &json_path).unwrap(), 1);
        let items: Vec<Value> =
            serde_json::from_str(&std::fs::read_to_string(&json_path).unwrap()).unwrap();
        assert_eq!(items[0]["duration_ms"], 7000);
        assert_eq!(audit.query(&slow).unwrap()["total"], 1);
        assert!(
            audit
                .query(&HashMap::from([(
                    "minDurationMs".to_string(),
                    "-1".to_string()
                )]))
                .is_err()
        );
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;
    use std::collections::HashMap;
    #[test]
    fn begin_then_finish_and_current_titles() {
        let dir = std::env::temp_dir().join(format!("warden-lifecycle-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        let mut event = json!({"tokenId":"tok","client":"AI","via":"mcp","connection":"db","connType":"mysql","action":"query","content":"SELECT 1","taskId":"t_1","taskTitle":"旧说法"});
        let id = audit.begin(&event).unwrap();
        let args: HashMap<String, String> =
            HashMap::from([("tokenId".to_string(), "tok".to_string())]);
        let pending = audit.query(&args).unwrap();
        assert_eq!(pending["items"][0]["status"], PENDING_STATUS);
        event["status"] = json!("ok");
        event["rows"] = json!(3);
        event["durationMs"] = json!(42);
        audit.finish(id, &event).unwrap();
        // A later row refines the wording; both rows expose it as the task's current title.
        event["taskTitle"] = json!("新说法");
        audit.record(&event).unwrap();
        let page = audit.query(&args).unwrap();
        let items = page["items"].as_array().unwrap();
        assert_eq!(items[1]["status"], "ok");
        assert_eq!(items[1]["rows"], 3);
        assert_eq!(items[1]["taskTitle"], "旧说法");
        assert_eq!(items[1]["taskCurrentTitle"], "新说法");
        assert_eq!(items[0]["taskCurrentTitle"], "新说法");
        assert!(items[1]["rev"].as_i64().unwrap() > 0);
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn late_denials_count_as_unread_and_show_up_in_changes() {
        let dir = std::env::temp_dir().join(format!("warden-late-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        let base = json!({"tokenId":"tok","client":"AI","via":"mcp","connection":"db","connType":"mysql","action":"query","content":"SELECT 1"});
        // ID 1 is still running when ID 2 is denied and the user marks everything read.
        let running = audit.begin(&base).unwrap();
        let mut denied = base.clone();
        denied["status"] = json!("denied");
        audit.record(&denied).unwrap();
        let first = audit.denied_summary(0).unwrap();
        assert_eq!(first["count"], 1);
        let read_through = first["latest"].as_i64().unwrap();
        assert_eq!(audit.denied_summary(read_through).unwrap()["count"], 0);
        // ID 1 finishes as denied afterwards: a creation-id watermark would hide it; revisions do not.
        let mut outcome = base.clone();
        outcome["status"] = json!("denied");
        audit.finish(running, &outcome).unwrap();
        assert_eq!(audit.denied_summary(read_through).unwrap()["count"], 1);
        let changes = audit.changes(read_through, 100, "ai").unwrap();
        let rows = changes["items"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["id"].as_i64().unwrap(), running);
        assert_eq!(rows[0]["status"], "denied");
        assert!(audit.changes(0, 100, "nope").is_err());
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn pending_rows_become_unknown_after_a_restart() {
        let dir = std::env::temp_dir().join(format!("warden-interrupt-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        let event = json!({"tokenId":"tok","client":"AI","via":"mcp","connection":"db","connType":"mysql","action":"query","content":"UPDATE t SET x = 1"});
        audit.begin(&event).unwrap();
        let waiting = audit.await_approval(&event).unwrap();
        let before = audit.denied_summary(0).unwrap()["latest"].as_i64().unwrap();
        drop(audit);
        let reopened = Audit::open(&dir).unwrap();
        let rows = reopened.query(&HashMap::new()).unwrap();
        assert_eq!(rows["items"][0]["id"], waiting);
        assert_eq!(rows["items"][0]["status"], "denied");
        assert_eq!(rows["items"][1]["status"], UNKNOWN_STATUS);
        assert_eq!(rows["items"][1]["reason"], "gateway_interrupted");
        assert!(
            rows["items"][0]["rev"].as_i64().unwrap() > before,
            "the change must be visible to followers"
        );
        drop(reopened);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn task_summary_counts_the_whole_task() {
        let dir = std::env::temp_dir().join(format!("warden-tasksum-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        for (status, title) in [
            ("ok", "查订单"),
            ("denied", "查订单"),
            ("ok", "排查订单页报错"),
        ] {
            audit.record(&json!({"tokenId":"tok","client":"AI","via":"mcp","connection":"db","connType":"mysql","action":"query","content":"SELECT 1","status":status,"taskId":"t_1","taskTitle":title})).unwrap();
        }
        let summary = audit.task_summary("tok", "t_1").unwrap();
        assert_eq!(summary["count"], 3);
        assert_eq!(summary["denied"], 1);
        assert_eq!(summary["errors"], 0);
        assert_eq!(summary["title"], "排查订单页报错");
        assert!(summary["first"].as_str().unwrap() <= summary["last"].as_str().unwrap());
        assert_eq!(audit.task_summary("other", "t_1").unwrap()["count"], 0);
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn revisions_survive_retention_cleanup() {
        let dir = std::env::temp_dir().join(format!("warden-revpurge-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        let denied = json!({"tokenId":"tok","client":"AI","via":"mcp","connection":"db","connType":"mysql","action":"query","content":"SELECT 1","status":"denied"});
        for _ in 0..3 {
            audit.record(&denied).unwrap();
        }
        let read_through = audit.denied_summary(0).unwrap()["latest"].as_i64().unwrap();
        assert_eq!(read_through, 3);
        // Age every row past the retention window and purge: the table is empty but the counter is not.
        Connection::open(&audit.path)
            .unwrap()
            .execute("UPDATE audit SET ts = '2020-01-01T00:00:00.000Z'", [])
            .unwrap();
        assert_eq!(audit.purge(1).unwrap(), 3);
        assert_eq!(audit.query(&HashMap::new()).unwrap()["total"], 0);
        audit.record(&denied).unwrap();
        let after = audit.denied_summary(read_through).unwrap();
        assert_eq!(
            after["count"], 1,
            "a denial after cleanup must still be unread"
        );
        assert_eq!(after["latest"], 4);
        assert_eq!(
            audit.changes(read_through, 10, "ai").unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        // Reopening keeps the counter: no reuse after a restart either.
        drop(audit);
        let reopened = Audit::open(&dir).unwrap();
        reopened.record(&denied).unwrap();
        assert_eq!(reopened.denied_summary(0).unwrap()["latest"], 5);
        drop(reopened);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod operation_tests {
    use super::*;
    use std::collections::HashMap;
    #[test]
    fn writes_include_unknown_and_filter_before_pagination_and_export() {
        let dir = std::env::temp_dir().join(format!("warden-operations-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        for (kind, action, content) in [
            ("mysql", "query", "SELECT 1"),
            ("mysql", "query", "ALTER TABLE t ADD x INT"),
            ("ssh", "exec", "custom-script"),
            ("mysql", "query", "UPDATE t SET x=1"),
            ("mysql", "query", "SELECT GET_LOCK('x', 10)"),
            ("mysql", "initialize", ""),
        ] {
            audit.record(&json!({"client":"AI","tokenId":"tok","via":"mcp","connType":kind,"action":action,"content":content,"status":"ok","rows":0})).unwrap();
        }
        let args = HashMap::from([
            ("operation".into(), "write".into()),
            ("limit".into(), "1".into()),
        ]);
        let page = audit.query(&args).unwrap();
        assert_eq!(page["total"], 4);
        assert_eq!(page["items"].as_array().unwrap().len(), 1);
        let path = dir.join("writes.json");
        assert_eq!(audit.export(&args, &path).unwrap(), 4);
        let rows: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert!(
            rows.as_array()
                .unwrap()
                .iter()
                .all(|r| r["operation"] == "write")
        );
        let all = audit.query(&HashMap::new()).unwrap();
        let rows = all["items"].as_array().unwrap();
        assert_eq!(
            rows.iter()
                .find(|r| r["content"] == "UPDATE t SET x=1")
                .unwrap()["rows_kind"],
            "affected"
        );
        assert_eq!(
            rows.iter()
                .find(|r| r["content"] == "ALTER TABLE t ADD x INT")
                .unwrap()["rows_kind"],
            "none"
        );
        assert_eq!(
            rows.iter().find(|r| r["content"] == "SELECT 1").unwrap()["rows_kind"],
            "returned"
        );
        assert!(
            audit
                .query(&HashMap::from([("operation".into(), "invalid".into())]))
                .is_err()
        );
        // Simulate an old row before restarting: migration must retain it in the write filter.
        audit
            .db
            .lock()
            .unwrap()
            .execute(
                "UPDATE audit SET operation=NULL,rows_kind=NULL WHERE content LIKE 'ALTER%'",
                [],
            )
            .unwrap();
        drop(audit);
        let audit = Audit::open(&dir).unwrap();
        assert_eq!(audit.query(&args).unwrap()["total"], 4);
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod approval_trace_tests {
    use super::*;
    #[test]
    fn confirmation_survives_failure_restart_and_exports() {
        let dir = std::env::temp_dir().join(format!("warden-approved-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        let id = audit
            .await_approval(&json!({"action":"query","content":"DELETE FROM items"}))
            .unwrap();
        let approved = "2026-11-09T10:00:00Z";
        audit
            .finish(id, &json!({"status":"pending","approvedAt":approved}))
            .unwrap();
        audit
            .finish(id, &json!({"status":"error","message":"execution failed"}))
            .unwrap();
        drop(audit);
        let audit = Audit::open(&dir).unwrap();
        let args = std::collections::HashMap::new();
        let page = audit.query(&args).unwrap();
        assert_eq!(page["items"][0]["approvedAt"], approved);
        assert_eq!(page["items"][0]["message"], "execution failed");
        let csv_path = dir.join("export.csv");
        audit.export(&args, &csv_path).unwrap();
        let csv = std::fs::read_to_string(csv_path).unwrap();
        assert!(csv.contains("approved_at"));
        assert!(csv.contains(approved));
        let json_path = dir.join("export.json");
        audit.export(&args, &json_path).unwrap();
        let exported: Value =
            serde_json::from_str(&std::fs::read_to_string(json_path).unwrap()).unwrap();
        assert_eq!(exported[0]["approvedAt"], approved);
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
}

#[cfg(test)]
mod review_tests {
    use super::*;
    use std::collections::HashMap;
    #[test]
    fn review_aggregates_the_whole_interval_without_merging_tokens_or_counting_activity() {
        let dir = std::env::temp_dir().join(format!("warden-review-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        for n in 0..65 {
            let id=audit.begin(&json!({"client":"AI","tokenId":"a","taskId":"shared","taskTitle":"调查订单","via":"mcp","connection":if n==0{"Server"}else{"DB"},"connType":"mysql","action":"query","content":"SELECT 1"})).unwrap();
            audit.finish(id,&json!({"status":if n==1{"error"}else{"ok"},"outcome":if n==0{json!("no_match")}else{Value::Null},"approvedAt":if n==2{json!("2026-11-10T10:00:00Z")}else{Value::Null}})).unwrap();
        }
        for (token, task, via, action) in [
            ("b", "shared", "mcp", "exec"),
            ("a", "", "cli", "exec"),
            ("a", "shared", "mcp", "initialize"),
            ("a", "shared", "app", "exec"),
        ] {
            audit.record(&json!({"client":"AI","tokenId":token,"taskId":task,"via":via,"action":action,"connection":"DB","status":"denied"})).unwrap();
        }
        // Fixed times make the end-exclusive boundary and range-local title deterministic.
        audit
            .db
            .lock()
            .unwrap()
            .execute("UPDATE audit SET ts='2026-11-10T10:00:00.000Z'", [])
            .unwrap();
        audit.record(&json!({"client":"AI","tokenId":"a","taskId":"shared","taskTitle":"区间外标题","via":"mcp","action":"query","status":"ok"})).unwrap();
        audit.db.lock().unwrap().execute("UPDATE audit SET ts='2026-11-11T00:00:00.000Z' WHERE id=(SELECT max(id) FROM audit)",[]).unwrap();
        let mut q = HashMap::from([
            ("since".into(), "2026-11-10T00:00:00Z".into()),
            ("until".into(), "2026-11-11T00:00:00Z".into()),
        ]);
        let r = audit.work_review(&q).unwrap();
        assert_eq!(r["totals"]["count"], 67);
        assert_eq!(r["taskCount"], 2);
        assert_eq!(r["groups"].as_array().unwrap().len(), 3);
        assert_eq!(r["totals"]["success"], 63);
        assert_eq!(r["totals"]["noMatch"], 1);
        assert_eq!(r["totals"]["errors"], 1);
        assert_eq!(r["totals"]["denied"], 2);
        assert_eq!(r["totals"]["approved"], 1);
        let group = r["groups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["tokenId"] == "a" && g["taskId"] == "shared")
            .unwrap();
        assert_eq!(group["title"], "调查订单");
        assert_eq!(group["connections"].as_array().unwrap().len(), 2);
        q.insert("connection".into(), "Server".into());
        assert_eq!(audit.work_review(&q).unwrap()["totals"]["count"], 1);
        q.remove("connection");
        q.insert("tokenId".into(), "b".into());
        assert_eq!(audit.work_review(&q).unwrap()["totals"]["count"], 1);
        q.insert("tokenId".into(), "missing".into());
        let empty = audit.work_review(&q).unwrap();
        assert_eq!(empty["totals"]["count"], 0);
        assert_eq!(empty["taskCount"], 0);
        assert!(empty["groups"].as_array().unwrap().is_empty());
        q.insert("since".into(), "2026-11-12T00:00:00Z".into());
        assert!(audit.work_review(&q).is_err());
        drop(audit);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
/// How the audit store behaves at a size a heavy user reaches in about a year. The numbers
/// decided several "should we optimize this" questions in November 2026 (a composite index on
/// `connection`, batching the title lookup): at 100,000 rows none of them was worth its cost.
/// Kept so the question can be asked again with data when the store or the queries change.
/// Ignored by default because it writes a 40 MB database:
/// `cargo test --release --locked -p warden-core --lib audit_at_scale -- --ignored --nocapture`
#[cfg(test)]
mod scale {
    use super::*;
    use std::collections::HashMap;
    use std::time::Instant;
    const ROWS: i64 = 100_000;
    const ROWS_PER_TASK: i64 = 12;
    const TOKENS: u64 = 6;
    const CONNECTIONS: u64 = 15;
    const SECONDS_BETWEEN_ROWS: i64 = 77;
    const RUNS: usize = 5;
    /// Far above what was measured (under 1 ms with an index, 5 to 15 ms for a scan, 60 ms for a
    /// substring search, on a 2024 laptop): these catch a query that stopped using its index or a
    /// change that made a page cost seconds, not ordinary variance between machines.
    const INDEXED_PAGE_BUDGET_MS: f64 = 50.0;
    const SCANNED_PAGE_BUDGET_MS: f64 = 500.0;
    const EXPORT_BUDGET_MS: f64 = 5_000.0;
    const WRITE_BUDGET_MS: f64 = 50.0;
    /// One thing a user does on the audit page.
    struct Case<'a> {
        action: &'a str,
        filters: Vec<(&'a str, &'a str)>,
        /// Whether an index is expected to serve it, which decides the budget.
        indexed: bool,
    }
    /// Deterministic, so two runs measure the same data.
    struct Generator(u64);
    impl Generator {
        fn below(&mut self, limit: u64) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0 % limit
        }
    }
    fn fill(path: &Path) {
        let mut db = Connection::open(path).unwrap();
        let tx = db.transaction().unwrap();
        {
            let mut insert = tx
                .prepare(
                    "INSERT INTO audit(ts,client,via,connection,conn_type,action,content,status,rows,duration_ms,token_id,task_id,task_title,rev,operation,rows_kind,environment) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                )
                .unwrap();
            let mut random = Generator(0x9e37_79b9_7f4a_7c15);
            let start = chrono::Utc::now() - chrono::Duration::seconds(ROWS * SECONDS_BETWEEN_ROWS);
            for row in 0..ROWS {
                let status = match random.below(100) {
                    0..=87 => "ok",
                    88..=93 => "error",
                    94..=98 => "denied",
                    _ => "pending",
                };
                let (via, action, operation) = match random.below(100) {
                    0..=84 => ("mcp", "query", "read"),
                    85..=94 => ("mcp", "query", "write"),
                    95..=97 => ("mcp", "initialize", "activity"),
                    _ => ("app", "save_connection", "activity"),
                };
                insert
                    .execute(params![
                        timestamp(start + chrono::Duration::seconds(row * SECONDS_BETWEEN_ROWS)),
                        "claude code",
                        via,
                        format!("conn-{}", random.below(CONNECTIONS)),
                        "mysql",
                        action,
                        format!(
                            "SELECT id, name, status FROM orders_{} WHERE user_id = {} ORDER BY id DESC",
                            random.below(40),
                            random.below(100_000)
                        ),
                        status,
                        random.below(200) as i64,
                        random.below(900) as i64,
                        format!("tok{}", random.below(TOKENS)),
                        format!("t_{:05}", row / ROWS_PER_TASK + random.below(3) as i64),
                        format!("排查订单问题 {}", row / ROWS_PER_TASK),
                        row + 1,
                        operation,
                        "returned",
                        if random.below(3) == 0 { "production" } else { "test" },
                    ])
                    .unwrap();
            }
        }
        tx.execute("UPDATE audit_meta SET value = ? WHERE key = 'rev'", [ROWS])
            .unwrap();
        tx.commit().unwrap();
    }
    fn median_ms(mut samples: Vec<f64>) -> f64 {
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        samples[samples.len() / 2]
    }
    fn timed<T>(mut work: impl FnMut() -> T) -> (f64, T) {
        let mut samples = Vec::new();
        let mut last = None;
        for _ in 0..RUNS {
            let started = Instant::now();
            last = Some(work());
            samples.push(started.elapsed().as_secs_f64() * 1e3);
        }
        (median_ms(samples), last.unwrap())
    }
    #[test]
    #[ignore = "writes a 40 MB database; run when the audit schema or its queries change"]
    fn audit_at_scale() {
        let dir = std::env::temp_dir().join(format!("warden-scale-{}", uuid::Uuid::new_v4()));
        let audit = Audit::open(&dir).unwrap();
        fill(&audit.path);
        let recent = (chrono::Utc::now() - chrono::Duration::days(7)).to_rfc3339();
        let cases = [
            Case {
                action: "第一页",
                filters: vec![],
                indexed: true,
            },
            Case {
                action: "只看拒绝",
                filters: vec![("status", "denied")],
                indexed: true,
            },
            Case {
                action: "只看写入",
                filters: vec![("operation", "write")],
                indexed: true,
            },
            Case {
                action: "某个令牌",
                filters: vec![("tokenId", "tok2")],
                indexed: true,
            },
            Case {
                action: "某个任务",
                filters: vec![("tokenId", "tok2"), ("taskId", "t_04000")],
                indexed: true,
            },
            Case {
                action: "近 7 天",
                filters: vec![("since", recent.as_str())],
                indexed: true,
            },
            Case {
                action: "界面默认：只看 AI、隐藏握手",
                filters: vec![("actor", "ai"), ("hideConnectionActivity", "true")],
                indexed: false,
            },
            Case {
                action: "某个连接",
                filters: vec![("connection", "conn-3")],
                indexed: false,
            },
            Case {
                action: "某个环境",
                filters: vec![("environment", "production")],
                indexed: false,
            },
            Case {
                action: "慢操作",
                filters: vec![("minDurationMs", "800")],
                indexed: false,
            },
            Case {
                action: "搜索一个词",
                filters: vec![("q", "orders_17")],
                indexed: false,
            },
            Case {
                action: "搜索不存在的词",
                filters: vec![("q", "zzz_nothing_here")],
                indexed: false,
            },
            Case {
                action: "翻到第 1000 页",
                filters: vec![("offset", "50000")],
                indexed: false,
            },
            Case {
                action: "每页 500 条",
                filters: vec![("limit", "500")],
                indexed: false,
            },
        ];
        for case in cases {
            let args: HashMap<String, String> = case
                .filters
                .iter()
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .collect();
            let (elapsed, page) = timed(|| audit.query(&args).unwrap());
            let name = case.action;
            println!("{name}: {elapsed:.2} ms，命中 {} 条", page["total"]);
            let budget = if case.indexed {
                INDEXED_PAGE_BUDGET_MS
            } else {
                SCANNED_PAGE_BUDGET_MS
            };
            assert!(
                elapsed < budget,
                "{name} 用了 {elapsed:.1} ms，预算 {budget} ms"
            );
        }
        // The filters that have an index must keep using it.
        let db =
            Connection::open_with_flags(&audit.path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        for (filter, index) in [
            ("status = 'denied'", "idx_audit_denied"),
            ("operation = 'write'", "idx_audit_operation"),
            ("token_id = 'tok2'", "idx_audit_token"),
            (
                "token_id = 'tok2' AND task_id = 't_04000'",
                "idx_audit_task",
            ),
        ] {
            let plan: Vec<String> = db
                .prepare(&format!(
                    "EXPLAIN QUERY PLAN SELECT * FROM audit WHERE {filter} ORDER BY id DESC LIMIT 50"
                ))
                .unwrap()
                .query_map([], |row| row.get(3))
                .unwrap()
                .collect::<std::result::Result<_, _>>()
                .unwrap();
            assert!(
                plan.iter().any(|step| step.contains(index)),
                "{filter} 没有用到 {index}：{plan:?}"
            );
        }
        let target = dir.join("export.csv");
        let started = Instant::now();
        let exported = audit.export(&HashMap::new(), &target).unwrap();
        let elapsed = started.elapsed().as_secs_f64() * 1e3;
        println!("导出 {exported} 行: {elapsed:.0} ms");
        assert!(elapsed < EXPORT_BUDGET_MS, "导出用了 {elapsed:.0} ms");
        let (elapsed, _) = timed(|| {
            audit
                .record(&json!({"tokenId":"tok1","client":"AI","via":"mcp","connection":"conn-1","connType":"mysql","action":"query","content":"SELECT 1","status":"ok","durationMs":5,"taskId":"t_write","task":"写入"}))
                .unwrap()
        });
        println!("写入一条: {elapsed:.3} ms");
        assert!(elapsed < WRITE_BUDGET_MS, "写入一条用了 {elapsed:.2} ms");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

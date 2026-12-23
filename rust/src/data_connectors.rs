//! Native drivers and bounded responses share existing token, audit and SSH transport boundaries.
use crate::{
    connectors::{CONNECT_TIMEOUT, MAX_RESPONSE_BYTES, Transport, command_timeout, row_limit},
    text,
};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{io::Read, time::Instant};
fn database<'a>(c: &'a Value, fallback: &'a str) -> &'a str {
    c["database"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
}

/// A private socket pair is handed directly to PostgreSQL, including when TLS is enabled.
pub(crate) fn postgres(c: &Value, stream: Transport, sql: &str) -> Result<Value> {
    use tokio_postgres::config::SslMode;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        tokio::time::timeout(command_timeout(c), async {
            let mut config = tokio_postgres::Config::new();
            config
                .user(text(c, "username"))
                .password(text(c, "password"))
                .dbname(database(c, "postgres"))
                .ssl_mode(if c["tls"] == true {
                    SslMode::Require
                } else {
                    SslMode::Disable
                });
            let tls = postgres_native_tls::TlsConnector::new(
                native_tls::TlsConnector::builder().build()?,
                text(c, "host"),
            );
            let (client, connection) = config.connect_raw(async_socket(stream)?, tls).await?;
            let task = tokio::spawn(connection);
            let result = postgres_statement(c, &client, sql).await;
            drop(client);
            task.abort();
            result
        })
        .await
        .map_err(|_| anyhow::anyhow!("PostgreSQL 操作超时"))?
    })
}
/// tokio takes a socket over only once it is non-blocking. Must run inside the runtime.
fn async_socket(stream: Transport) -> Result<Box<dyn AsyncSocket>> {
    Ok(match stream {
        Transport::Tcp(s) => {
            s.set_nonblocking(true)?;
            Box::new(tokio::net::TcpStream::from_std(s)?)
        }
        #[cfg(unix)]
        Transport::Private(s) => {
            s.set_nonblocking(true)?;
            Box::new(tokio::net::UnixStream::from_std(s)?)
        }
        #[cfg(windows)]
        Transport::Private(s) => {
            s.set_nonblocking(true)?;
            Box::new(tokio::net::TcpStream::from_std(s)?)
        }
    })
}
/// Runs one statement in its own transaction. A read-only connection opens it READ ONLY and
/// rolls it back, so the server itself refuses a write the policy check let through (a writing
/// CTE). The timeouts are set inside the transaction and end with it.
async fn postgres_statement(
    c: &Value,
    client: &tokio_postgres::Client,
    sql: &str,
) -> Result<Value> {
    use futures_util::TryStreamExt;
    use tokio_postgres::SimpleQueryMessage;
    let readonly = c["readonly"] == true;
    client
        .batch_execute(if readonly { "BEGIN READ ONLY" } else { "BEGIN" })
        .await?;
    client
        .batch_execute(&format!(
            "SET LOCAL statement_timeout = '{}s'; SET LOCAL lock_timeout = '10s'",
            command_timeout(c).as_secs()
        ))
        .await?;
    let mut messages = Box::pin(client.simple_query_raw(sql).await?);
    let mut columns = Vec::new();
    let mut rows = Vec::new();
    let mut count = 0u64;
    let mut affected = 0u64;
    let mut bytes = 0usize;
    while let Some(message) = messages.try_next().await? {
        match message {
            SimpleQueryMessage::RowDescription(described) => {
                columns = described
                    .iter()
                    .map(|column| column.name().to_string())
                    .collect();
            }
            SimpleQueryMessage::Row(row) => {
                // Rows past the limit are still counted, so the caller can say "truncated".
                count += 1;
                if rows.len() < row_limit(c) {
                    let item: serde_json::Map<String, Value> = row
                        .columns()
                        .iter()
                        .enumerate()
                        .map(|(index, column)| {
                            let value = row.get(index).map(|v| json!(v)).unwrap_or(Value::Null);
                            (column.name().to_string(), value)
                        })
                        .collect();
                    bytes += serde_json::to_vec(&item)?.len();
                    ensure!(
                        bytes <= MAX_RESPONSE_BYTES,
                        "结果超过 16 MB，请缩小查询范围"
                    );
                    rows.push(Value::Object(item));
                }
            }
            SimpleQueryMessage::CommandComplete(n) => affected = n,
            _ => {}
        }
    }
    client
        .batch_execute(if readonly { "ROLLBACK" } else { "COMMIT" })
        .await?;
    let row_count = if columns.is_empty() { affected } else { count };
    Ok(json!({
        "columns": columns,
        "rows": rows,
        "rowCount": row_count,
        "affectedRows": affected,
        "truncated": count > row_limit(c) as u64,
    }))
}
/// Seconds a statement may wait on someone else's lock before giving up, as in PostgreSQL.
const SQLSERVER_LOCK_TIMEOUT_MS: u32 = 10_000;
const SQLSERVER_LABEL: &str = "SQL Server";

/// SQL Server over the same transport as the other drivers, so a jump host works unchanged and
/// TLS is negotiated end to end inside the tunnel.
///
/// TLS switch on: the whole session is encrypted and the certificate must chain to the system
/// trust store and match the host name. Switch off: no promise is made about the channel, but
/// the login is still encrypted when the server offers it (without checking who the server is),
/// because TDS otherwise sends the password merely scrambled. That keeps a passive listener
/// from reading the password; it is not protection against an active one.
pub(crate) fn sqlserver(c: &Value, stream: Transport, sql: &str) -> Result<Value> {
    use tiberius::{AuthMethod, Client, Config, EncryptionLevel};
    use tokio_util::compat::TokioAsyncWriteCompatExt;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        tokio::time::timeout(command_timeout(c), async {
            let mut config = Config::new();
            config.host(text(c, "host").trim());
            config.port(crate::connectors::port(c)?);
            config.application_name("Warden");
            if !text(c, "database").is_empty() {
                config.database(text(c, "database"));
            }
            config.authentication(AuthMethod::sql_server(
                text(c, "username"),
                text(c, "password"),
            ));
            if c["tls"] == true {
                config.encryption(EncryptionLevel::Required);
            } else {
                config.encryption(EncryptionLevel::Off);
                config.trust_cert();
            }
            let mut client = Client::connect(config, async_socket(stream)?.compat_write())
                .await
                .map_err(sqlserver_error)?;
            sqlserver_statement(c, &mut client, sql).await
        })
        .await
        .map_err(|_| anyhow::anyhow!("{SQLSERVER_LABEL} 操作超时"))?
    })
}
/// The driver's error text is kept, minus nothing: it never contains the password, and the
/// server's own message is what the administrator needs to see.
fn sqlserver_error(e: tiberius::error::Error) -> anyhow::Error {
    anyhow::anyhow!("{SQLSERVER_LABEL}：{e}")
}
type SqlServerClient = tiberius::Client<tokio_util::compat::Compat<Box<dyn AsyncSocket>>>;
/// Runs a batch that is ours (transaction control, counters) and returns its first row, if any.
async fn sqlserver_control(
    client: &mut SqlServerClient,
    sql: &str,
) -> Result<Option<tiberius::Row>> {
    client
        .simple_query(sql)
        .await
        .map_err(sqlserver_error)?
        .into_row()
        .await
        .map_err(sqlserver_error)
}
/// SQL Server has no read-only transaction, so the server cannot be asked to refuse writes the
/// way MySQL and PostgreSQL are. A read-only connection instead runs its one statement inside a
/// transaction that is always rolled back: whatever the policy check failed to recognise as a
/// write is undone. Implicit transactions are switched on as well, so a statement that rolls
/// the guard back and then writes (`ROLLBACK DELETE …`) only opens another transaction, which
/// is rolled back just the same.
///
/// What this cannot stop, and the statement check therefore refuses outright: enough `COMMIT`s
/// after the write to close every level (with implicit transactions on, `BEGIN TRANSACTION`
/// opens two, so one `COMMIT` changes nothing; two do, and that is reported below, but by then
/// it has happened), and effects that are not transactional at all (extended stored
/// procedures, sequences, remote servers). A read-only database account remains the only hard
/// guarantee.
async fn sqlserver_statement(c: &Value, client: &mut SqlServerClient, sql: &str) -> Result<Value> {
    use futures_util::TryStreamExt;
    use tiberius::QueryItem;
    let readonly = c["readonly"] == true;
    sqlserver_control(
        client,
        &format!("SET LOCK_TIMEOUT {SQLSERVER_LOCK_TIMEOUT_MS}; SET XACT_ABORT ON"),
    )
    .await?;
    if readonly {
        sqlserver_control(client, "SET IMPLICIT_TRANSACTIONS ON; BEGIN TRANSACTION").await?;
    }
    let mut columns: Vec<String> = Vec::new();
    let mut rows = Vec::new();
    let mut count = 0u64;
    let mut bytes = 0usize;
    {
        let mut items = client.simple_query(sql).await.map_err(sqlserver_error)?;
        while let Some(item) = items.try_next().await.map_err(sqlserver_error)? {
            match item {
                // Only the first result set is returned; later ones are drained so the
                // connection is ready for the statements that follow.
                QueryItem::Metadata(meta) if meta.result_index() == 0 => {
                    columns = meta
                        .columns()
                        .iter()
                        .map(|c| c.name().to_string())
                        .collect();
                }
                QueryItem::Row(row) if row.result_index() == 0 => {
                    count += 1;
                    if rows.len() < row_limit(c) {
                        let item: serde_json::Map<String, Value> = columns
                            .iter()
                            .cloned()
                            .zip(row.into_iter().map(sqlserver_value))
                            .collect();
                        bytes += serde_json::to_vec(&item)?.len();
                        ensure!(
                            bytes <= MAX_RESPONSE_BYTES,
                            "结果超过 16 MB，请缩小查询范围"
                        );
                        rows.push(Value::Object(item));
                    }
                }
                _ => {}
            }
        }
    }
    let number = |row: Option<tiberius::Row>| -> u64 {
        row.and_then(|row| row.get::<i32, _>(0)).unwrap_or(0).max(0) as u64
    };
    let mut affected = 0u64;
    if readonly {
        // No open transaction means the statement committed and left nothing to roll back.
        let open = number(sqlserver_control(client, "SELECT @@TRANCOUNT").await?);
        sqlserver_control(client, "IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION").await?;
        ensure!(
            open > 0,
            "只读连接的保护事务被这条语句提交了，其中的修改可能已经生效；请检查数据，并只执行单条查询"
        );
    } else if columns.is_empty() {
        // Nothing has run on this session since the statement, so the counter is still its own.
        affected = number(sqlserver_control(client, "SELECT @@ROWCOUNT").await?);
    }
    let row_count = if columns.is_empty() { affected } else { count };
    Ok(json!({
        "columns": columns,
        "rows": rows,
        "rowCount": row_count,
        "affectedRows": affected,
        "truncated": count > row_limit(c) as u64,
    }))
}
/// JSON has no dates, decimals or binary: dates use ISO 8601, decimals stay exact as text,
/// binary is hex with the `0x` prefix SQL Server itself prints.
fn sqlserver_value(data: tiberius::ColumnData<'static>) -> Value {
    use chrono::{DateTime, FixedOffset, NaiveDate, NaiveDateTime, NaiveTime};
    use tiberius::{ColumnData, FromSql};
    fn text<T: ToString>(value: tiberius::Result<Option<T>>) -> Value {
        value
            .ok()
            .flatten()
            .map_or(Value::Null, |v| json!(v.to_string()))
    }
    match &data {
        ColumnData::U8(v) => json!(v),
        ColumnData::I16(v) => json!(v),
        ColumnData::I32(v) => json!(v),
        ColumnData::I64(v) => json!(v),
        ColumnData::F32(v) => json!(v),
        ColumnData::F64(v) => json!(v),
        ColumnData::Bit(v) => json!(v),
        ColumnData::String(v) => json!(v),
        ColumnData::Guid(v) => json!(v.map(|id| id.to_string())),
        ColumnData::Numeric(v) => json!(v.map(|n| n.to_string())),
        ColumnData::Xml(v) => json!(v.as_ref().map(|xml| xml.to_string())),
        ColumnData::Binary(v) => json!(v.as_ref().map(|bytes| {
            bytes.iter().fold(String::from("0x"), |mut hex, byte| {
                hex.push_str(&format!("{byte:02x}"));
                hex
            })
        })),
        ColumnData::DateTime(_) | ColumnData::SmallDateTime(_) | ColumnData::DateTime2(_) => {
            text(NaiveDateTime::from_sql(&data))
        }
        ColumnData::Date(_) => text(NaiveDate::from_sql(&data)),
        ColumnData::Time(_) => text(NaiveTime::from_sql(&data)),
        ColumnData::DateTimeOffset(_) => {
            text(DateTime::<FixedOffset>::from_sql(&data).map(|v| v.map(|d| d.to_rfc3339())))
        }
    }
}
trait AsyncSocket: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> AsyncSocket for T {}

/// SQLite is restricted to the administrator-selected existing file, even for write-enabled tokens.
pub fn sqlite(c: &Value, sql: &str) -> Result<Value> {
    use rusqlite::{
        OpenFlags,
        hooks::{AuthAction, AuthContext, Authorization},
        types::ValueRef,
    };
    let flags = if c["readonly"] == true {
        OpenFlags::SQLITE_OPEN_READ_ONLY
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
    };
    let conn = rusqlite::Connection::open_with_flags(
        text(c, "filePath"),
        flags | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    conn.busy_timeout(CONNECT_TIMEOUT)?;
    if c["readonly"] == true {
        conn.pragma_update(None, "query_only", true)?;
    }
    conn.authorizer(Some(|ctx: AuthContext<'_>| match ctx.action {
        AuthAction::Attach { .. }
        | AuthAction::Detach { .. }
        | AuthAction::CreateVtable { .. }
        | AuthAction::DropVtable { .. } => Authorization::Deny,
        AuthAction::Function { function_name }
            if ["load_extension", "readfile", "writefile"]
                .contains(&function_name.to_ascii_lowercase().as_str()) =>
        {
            Authorization::Deny
        }
        AuthAction::Pragma { pragma_name, .. }
            if ![
                "table_info",
                "table_xinfo",
                "index_list",
                "index_info",
                "index_xinfo",
                "foreign_key_list",
                "database_list",
                "compile_options",
            ]
            .contains(&pragma_name.to_ascii_lowercase().as_str()) =>
        {
            Authorization::Deny
        }
        _ => Authorization::Allow,
    }));
    let started = Instant::now();
    let timeout = command_timeout(c);
    conn.progress_handler(1000, Some(move || started.elapsed() >= timeout));
    let mut statement = conn.prepare(sql)?;
    ensure!(
        c["readonly"] != true || statement.readonly(),
        "只读 SQLite 连接禁止写入"
    );
    let columns: Vec<String> = statement
        .column_names()
        .iter()
        .map(|s| s.to_string())
        .collect();
    if columns.is_empty() {
        let n = statement.execute([])?;
        return Ok(json!({"affectedRows":n,"rowCount":n}));
    }
    let mut cursor = statement.query([])?;
    let mut rows = Vec::new();
    let mut count = 0;
    let mut bytes = 0;
    while let Some(row) = cursor.next()? {
        count += 1;
        if rows.len() < row_limit(c) {
            let mut item = serde_json::Map::new();
            for (i, name) in columns.iter().enumerate() {
                let value = match row.get_ref(i)? {
                    ValueRef::Null => Value::Null,
                    ValueRef::Integer(n) => json!(n.to_string()),
                    ValueRef::Real(n) => json!(n),
                    ValueRef::Text(v) => json!(String::from_utf8_lossy(v)),
                    ValueRef::Blob(v) => {
                        use base64::Engine;
                        json!({"base64":base64::engine::general_purpose::STANDARD.encode(v)})
                    }
                };
                item.insert(name.clone(), value);
            }
            bytes += serde_json::to_vec(&item)?.len();
            ensure!(
                bytes <= MAX_RESPONSE_BYTES,
                "结果超过 16 MB，请缩小查询范围"
            );
            rows.push(Value::Object(item));
        }
    }
    Ok(json!({"columns":columns,"rows":rows,"rowCount":count,"truncated":count>row_limit(c)}))
}

// Direct endpoints can share a credential-free transport pool. Temporary SSH sockets must not.
static DIRECT_HTTP_CLIENT: std::sync::LazyLock<Result<reqwest::blocking::Client, String>> =
    std::sync::LazyLock::new(|| http_client().build().map_err(|e| e.to_string()));
fn http_client() -> reqwest::blocking::ClientBuilder {
    reqwest::blocking::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
}
/// A client that enters the tunnel through its adapter. On Unix the adapter is a socket path that
/// replaces the connection alone, so the URL (TLS name, Host header) is left untouched.
#[cfg(unix)]
fn tunnel_http_client(
    adapter: &str,
    _c: &Value,
    _url: &mut url::Url,
) -> Result<(reqwest::blocking::Client, Option<String>)> {
    Ok((http_client().unix_socket(adapter).build()?, None))
}
/// On Windows the adapter is a loopback address, so the request must be pointed at it while the
/// server still sees its own name. A host name keeps the URL (TLS still verifies that name) and
/// only resolves to loopback; an IP literal cannot be redirected that way, so the URL itself goes
/// to loopback, which is only possible without TLS. Returns the Host header the server expects.
#[cfg(windows)]
fn tunnel_http_client(
    adapter: &str,
    c: &Value,
    url: &mut url::Url,
) -> Result<(reqwest::blocking::Client, Option<String>)> {
    let adapter: std::net::SocketAddr = adapter.parse()?;
    let authority = url::Url::parse(url.as_str())?;
    let host_header = match authority.port() {
        Some(port) => format!("{}:{port}", authority.host_str().unwrap_or_default()),
        None => authority.host_str().unwrap_or_default().to_string(),
    };
    let mut builder = http_client();
    if text(c, "host").parse::<std::net::IpAddr>().is_ok() {
        ensure!(
            c["tls"] != true,
            "Windows 版经跳板机访问 HTTPS 时，主机需要填域名而不是 IP"
        );
        url.set_ip_host(adapter.ip())
            .map_err(|_| anyhow::anyhow!("跳板通道地址无效"))?;
    } else {
        // The override ignores the port: it comes from the URL, set just below.
        builder = builder.resolve(text(c, "host"), adapter);
    }
    url.set_port(Some(adapter.port()))
        .map_err(|_| anyhow::anyhow!("跳板通道地址无效"))?;
    Ok((builder.build()?, Some(host_header)))
}
/// Disable proxies and redirects so credentials cannot escape the configured endpoint, including over SSH.
pub fn http(c: &Value, socket: Option<&str>, command: &str) -> Result<Value> {
    let kind = text(c, "type");
    let scheme = if c["tls"] == true { "https" } else { "http" };
    let host = text(c, "host");
    let host = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.into()
    };
    let port = crate::connectors::port(c)?;
    let mut url = url::Url::parse(&format!("{scheme}://{host}:{port}/"))?;
    let tunnel_client;
    let mut host_header = None;
    let client = if let Some(socket) = socket {
        (tunnel_client, host_header) = tunnel_http_client(socket, c, &mut url)?;
        &tunnel_client
    } else {
        DIRECT_HTTP_CLIENT
            .as_ref()
            .map_err(|e| anyhow::anyhow!("HTTP 客户端初始化失败：{e}"))?
    };
    let request = if kind == "clickhouse" {
        url.query_pairs_mut()
            .append_pair("database", database(c, "default"))
            .append_pair("default_format", "JSON")
            .append_pair(
                "max_execution_time",
                &command_timeout(c).as_secs().to_string(),
            )
            .append_pair("max_result_rows", &(row_limit(c) + 1).to_string())
            .append_pair("result_overflow_mode", "break");
        if c["readonly"] == true {
            url.query_pairs_mut().append_pair("readonly", "1");
        }
        client.post(url).body(command.to_string())
    } else {
        let mut input: Value = serde_json::from_str(command)?;
        if text(&input, "path").ends_with("/_search") {
            if input["body"].is_null() {
                input["body"] = json!({});
            }
            if input["body"].is_object() {
                let size = input["body"]["size"]
                    .as_u64()
                    .unwrap_or(row_limit(c) as u64)
                    .min(row_limit(c) as u64);
                input["body"]["size"] = json!(size);
            }
        }
        url.set_path(text(&input, "path"));
        // The read-only rule judged the path by its shape; it has to arrive in that shape.
        ensure!(
            crate::policy::path_sent_as_written(url.path(), text(&input, "path")),
            "请求路径无效"
        );
        url.query_pairs_mut().append_pair("format", "json");
        let method = reqwest::Method::from_bytes(text(&input, "method").as_bytes())?;
        let mut request = client.request(method, url);
        if let Some(body) = input.get("body") {
            request = request.json(body);
        }
        request
    };
    let request = if !text(c, "username").is_empty() || !text(c, "password").is_empty() {
        request.basic_auth(text(c, "username"), Some(text(c, "password")))
    } else {
        request
    };
    let request = match host_header {
        Some(host) => request.header(reqwest::header::HOST, host),
        None => request,
    };
    let response = request.timeout(command_timeout(c)).send()?;
    let status = response.status();
    let mut bytes = Vec::new();
    response
        .take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= MAX_RESPONSE_BYTES,
        "结果超过 16 MB，请缩小查询范围"
    );
    // Never echo remote error bodies: they may contain credentials embedded in a submitted query.
    ensure!(status.is_success(), "远程服务返回 HTTP {}", status.as_u16());
    if bytes.is_empty() {
        return Ok(json!({"ok":true,"rowCount":0}));
    }
    let mut value: Value = serde_json::from_slice(&bytes)?;
    if kind == "clickhouse" {
        let all_rows = value["data"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("ClickHouse 未返回 JSON 数据行"))?;
        let rows: Vec<_> = all_rows.iter().take(row_limit(c)).cloned().collect();
        let truncated = all_rows.len() > row_limit(c)
            || value["rows_before_limit_at_least"].as_u64().unwrap_or(0) > row_limit(c) as u64;
        let columns: Vec<_> = value["meta"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|c| c["name"].clone())
            .collect();
        return Ok(
            json!({"columns":columns,"rows":rows,"rowCount":value["rows"],"truncated":truncated}),
        );
    }
    // Search totals remain untouched; truncation only describes returned hit payloads.
    let total = value["hits"]["total"]["value"]
        .as_u64()
        .or_else(|| value["hits"]["total"].as_u64())
        .unwrap_or(0);
    if let Some(hits) = value["hits"]["hits"].as_array_mut() {
        let truncated = hits.len() > row_limit(c) || total > hits.len() as u64;
        hits.truncate(row_limit(c));
        value["truncated"] = json!(truncated);
    } else if let Some(rows) = value.as_array_mut() {
        rows.truncate(row_limit(c));
    }
    Ok(value)
}

/// Header used for the saved credential when the administrator names none.
pub(crate) const HTTP_API_DEFAULT_AUTH_HEADER: &str = "Authorization";
/// Response headers worth showing the caller. Cookies and the like stay out.
const HTTP_API_SHOWN_HEADERS: &[&str] = &["content-type", "location"];
/// Text bodies are cut here for the caller; the 16 MB transfer limit still applies before it.
const HTTP_API_TEXT_LIMIT: usize = 256 * 1024;
const REDACTED: &str = "******";
/// The saved credential as it may come back in a response: whole, and without its scheme
/// (`Bearer abc` is also recognisable as `abc`). Short fragments are left alone so that a
/// one-letter secret does not blank out half of every response.
fn http_api_secret_forms(secret: &str) -> Vec<&str> {
    const SHORTEST_REDACTED: usize = 6;
    let mut forms = vec![secret];
    if let Some((_, token)) = secret.split_once(' ') {
        forms.push(token.trim());
    }
    forms.retain(|form| form.len() >= SHORTEST_REDACTED);
    forms
}
fn redact_text(text: &mut String, forms: &[&str]) {
    for form in forms {
        if text.contains(form) {
            *text = text.replace(form, REDACTED);
        }
    }
}
/// The credential again, in what the parsed response holds. Replacing it in the raw text is not
/// enough: a service that echoes `Bearer a/b` as `"Bearer a\/b"` (PHP's default) does not match
/// there, and parsing the JSON turns it back into the exact value.
fn redact_json(value: &mut Value, forms: &[&str]) {
    match value {
        Value::String(text) => redact_text(text, forms),
        Value::Array(items) => items.iter_mut().for_each(|item| redact_json(item, forms)),
        Value::Object(fields) => {
            if fields
                .keys()
                .any(|key| forms.iter().any(|form| key.contains(form)))
            {
                *fields = std::mem::take(fields)
                    .into_iter()
                    .map(|(mut key, field)| {
                        redact_text(&mut key, forms);
                        (key, field)
                    })
                    .collect();
            }
            fields
                .values_mut()
                .for_each(|field| redact_json(field, forms));
        }
        _ => {}
    }
}
/// A generic HTTP API. The caller supplies method, path, query, body and a few harmless
/// headers (all checked by `policy::check_http_api` first); the address, the scheme and the
/// credential header come from the connection.
///
/// Guarantees: the credential is only ever sent to the saved host (no caller-chosen host, no
/// proxy, no followed redirect, as for the other HTTP connectors), and it does not come back to
/// the caller even from a service that echoes request headers.
pub fn http_api(c: &Value, socket: Option<&str>, command: &str) -> Result<Value> {
    let input: Value = serde_json::from_str(command)?;
    let scheme = if c["tls"] == true { "https" } else { "http" };
    let host = text(c, "host").trim();
    let host = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    let port = crate::connectors::port(c)?;
    let mut url = url::Url::parse(&format!("{scheme}://{host}:{port}/"))?;
    let tunnel_client;
    let mut host_header = None;
    let client = if let Some(socket) = socket {
        (tunnel_client, host_header) = tunnel_http_client(socket, c, &mut url)?;
        &tunnel_client
    } else {
        DIRECT_HTTP_CLIENT
            .as_ref()
            .map_err(|e| anyhow::anyhow!("HTTP 客户端初始化失败：{e}"))?
    };
    let base = text(c, "basePath").trim_end_matches('/');
    let path = format!("{base}{}", text(&input, "path"));
    // Checked again here, on the path actually sent: this function is also reached by the
    // connection test, which does not go through the policy check.
    ensure!(crate::policy::http_api_path_ok(&path), "请求路径无效");
    url.set_path(&path);
    ensure!(
        crate::policy::path_sent_as_written(url.path(), &path),
        "请求路径无效"
    );
    if let Some(pairs) = input["query"].as_object().filter(|pairs| !pairs.is_empty()) {
        let mut query = url.query_pairs_mut();
        for (name, value) in pairs {
            let value = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            query.append_pair(name, &value);
        }
    }
    let method = reqwest::Method::from_bytes(text(&input, "method").as_bytes())?;
    let mut request = client.request(method, url);
    for (name, value) in input["headers"].as_object().into_iter().flatten() {
        if crate::policy::HTTP_API_CALLER_HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
            request = request.header(name.as_str(), value.as_str().unwrap_or_default());
        }
    }
    request = match &input["body"] {
        Value::Null => request,
        Value::String(raw) => request.body(raw.clone()),
        body => request.json(body),
    };
    let secret = text(c, "password");
    if !secret.is_empty() {
        let name = match text(c, "authHeader").trim() {
            "" => HTTP_API_DEFAULT_AUTH_HEADER,
            name => name,
        };
        // Added last, so nothing the caller sent can stand in for it.
        request = request.header(name, secret);
    }
    if let Some(host) = host_header {
        request = request.header(reqwest::header::HOST, host);
    }
    let response = request.timeout(command_timeout(c)).send()?;
    let status = response.status().as_u16();
    let secret_forms = http_api_secret_forms(secret);
    let headers: serde_json::Map<String, Value> = HTTP_API_SHOWN_HEADERS
        .iter()
        .filter_map(|name| {
            // A redirect target or a content type can echo the credential as well as a body can.
            let mut value = response.headers().get(*name)?.to_str().ok()?.to_string();
            redact_text(&mut value, &secret_forms);
            Some((name.to_string(), json!(value)))
        })
        .collect();
    let mut bytes = Vec::new();
    response
        .take((MAX_RESPONSE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= MAX_RESPONSE_BYTES,
        "结果超过 16 MB，请缩小查询范围"
    );
    let mut body = String::from_utf8(bytes)
        .map_err(|_| anyhow::anyhow!("响应不是文本（HTTP {status}），无法返回二进制内容"))?;
    redact_text(&mut body, &secret_forms);
    let mut result = json!({"status":status,"headers":headers});
    let structured = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|mut parsed| {
            redact_json(&mut parsed, &secret_forms);
            if let Some(items) = parsed.as_array_mut() {
                result["rowCount"] = json!(items.len());
                result["truncated"] = json!(items.len() > row_limit(c));
                items.truncate(row_limit(c));
            }
            // The row limit only bounds a top-level array. `{"data":[…]}`, the usual shape, or a
            // few enormous rows would otherwise go to the caller whole, up to 16 MB of it. What is
            // still too large is handed over the way any other long text is: cut, and marked.
            let size = serde_json::to_string(&parsed).map_or(usize::MAX, |text| text.len());
            (size <= HTTP_API_TEXT_LIMIT).then_some(parsed)
        });
    match structured {
        Some(parsed) => result["body"] = parsed,
        None => {
            let truncated = body.len() > HTTP_API_TEXT_LIMIT;
            if truncated {
                let mut end = HTTP_API_TEXT_LIMIT;
                while !body.is_char_boundary(end) {
                    end -= 1;
                }
                body.truncate(end);
            }
            result["truncated"] = json!(truncated);
            result["body"] = json!(body);
        }
    }
    Ok(result)
}

/// Expose bounded CRUD operations, never arbitrary admin commands or unaudited cursor handles.
pub fn mongo(c: &Value, command: &str) -> Result<Value> {
    use mongodb::bson::{self, Document};
    let input: Value = serde_json::from_str(command)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        tokio::time::timeout(command_timeout(c), async {
            let client = mongodb::Client::with_options(mongo_options(c))?;
            let db = client.database(database(c, "test"));
            let collection = db.collection::<Document>(text(&input, "collection"));
            // The operations are spelled out one by one: there is no path from a request to
            // `run_command` with caller-chosen content, which is what keeps admin commands out.
            let result = match text(&input, "operation") {
                "ping" => json!(db.run_command(bson::doc! {"ping": 1}).await?),
                "listCollections" => {
                    let names = db.list_collection_names().await?;
                    json!({
                        "collections": names.iter().take(row_limit(c)).collect::<Vec<_>>(),
                        "truncated": names.len() > row_limit(c),
                    })
                }
                "count" => {
                    let count = collection
                        .count_documents(mongo_document(&input["filter"])?)
                        .max_time(command_timeout(c))
                        .await?;
                    json!({ "count": count })
                }
                operation @ ("find" | "aggregate") => {
                    mongo_read(c, &collection, operation, &input).await?
                }
                "insertOne" => {
                    let document = mongo_document(&input["document"])?;
                    serde_json::to_value(collection.insert_one(document).await?)?
                }
                "updateMany" => {
                    let filter = mongo_document(&input["filter"])?;
                    let update = mongo_document(&input["update"])?;
                    serde_json::to_value(collection.update_many(filter, update).await?)?
                }
                "deleteMany" => {
                    let filter = mongo_document(&input["filter"])?;
                    serde_json::to_value(collection.delete_many(filter).await?)?
                }
                _ => bail!("不支持的 MongoDB 操作"),
            };
            ensure!(
                serde_json::to_vec(&result)?.len() <= MAX_RESPONSE_BYTES,
                "结果超过 16 MB，请缩小查询范围"
            );
            Ok::<_, anyhow::Error>(result)
        })
        .await
        .map_err(|_| anyhow::anyhow!("MongoDB 操作超时"))?
    })
}
/// A missing argument is an empty document; anything that is not an object is refused.
fn mongo_document(v: &Value) -> Result<mongodb::bson::Document> {
    let value = if v.is_null() { json!({}) } else { v.clone() };
    mongodb::bson::Bson::try_from(value)?
        .as_document()
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("MongoDB 参数必须是 JSON 对象"))
}
const MONGO_DEFAULT_PORT: u16 = 27017;
const MONGO_DEFAULT_AUTH_DATABASE: &str = "admin";
/// Talks to the one configured host over a single connection: no replica-set discovery (other
/// members are not reached) and no driver retries (one request is at most one attempt).
fn mongo_options(c: &Value) -> mongodb::options::ClientOptions {
    use mongodb::options::{ClientOptions, Credential, ServerAddress, Tls, TlsOptions};
    // Saving already rejects an out-of-range port; if one is here anyway, dial the default
    // rather than a truncated number that could be some other service.
    let port = crate::connectors::port(c).unwrap_or(MONGO_DEFAULT_PORT);
    let mut options = ClientOptions::default();
    options.hosts = vec![ServerAddress::Tcp {
        host: text(c, "host").into(),
        port: Some(port),
    }];
    options.direct_connection = Some(true);
    options.connect_timeout = Some(CONNECT_TIMEOUT);
    options.server_selection_timeout = Some(CONNECT_TIMEOUT);
    options.max_pool_size = Some(1);
    options.retry_reads = Some(false);
    options.retry_writes = Some(false);
    if c["tls"] == true {
        options.tls = Some(Tls::Enabled(TlsOptions::default()));
    }
    if !text(c, "username").is_empty() {
        let source = c["authDatabase"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(MONGO_DEFAULT_AUTH_DATABASE);
        options.credential = Some(
            Credential::builder()
                .username(text(c, "username").to_string())
                .password(text(c, "password").to_string())
                .source(source.to_string())
                .build(),
        );
    }
    options
}
/// Rows a `find` or `aggregate` returns when the request names no limit.
const MONGO_DEFAULT_LIMIT: u64 = 100;
/// `find` and `aggregate`: at most the connection's row limit, read through a cursor that is
/// drained here and never handed out.
async fn mongo_read(
    c: &Value,
    collection: &mongodb::Collection<mongodb::bson::Document>,
    operation: &str,
    input: &Value,
) -> Result<Value> {
    use futures_util::TryStreamExt;
    let limit = input["limit"]
        .as_u64()
        .unwrap_or(MONGO_DEFAULT_LIMIT)
        .clamp(1, row_limit(c) as u64) as usize;
    // One more than the limit is fetched, which is how "truncated" is known without a count.
    let fetch = limit + 1;
    let mut cursor = if operation == "find" {
        let mut find = collection
            .find(mongo_document(&input["filter"])?)
            .limit(fetch as i64)
            .max_time(command_timeout(c))
            .batch_size(fetch as u32);
        if input["projection"].is_object() {
            find = find.projection(mongo_document(&input["projection"])?);
        }
        if input["sort"].is_object() {
            find = find.sort(mongo_document(&input["sort"])?);
        }
        find.await?
    } else {
        let pipeline = input["pipeline"]
            .as_array()
            .ok_or_else(|| anyhow::anyhow!("pipeline 必须是数组"))?
            .iter()
            .map(mongo_document)
            .collect::<Result<Vec<_>>>()?;
        collection
            .aggregate(pipeline)
            .max_time(command_timeout(c))
            .batch_size(fetch as u32)
            .await?
    };
    let mut rows = Vec::new();
    let mut bytes = 0;
    let mut truncated = false;
    while let Some(row) = cursor.try_next().await? {
        if rows.len() == limit {
            truncated = true;
            break;
        }
        let row = serde_json::to_value(row)?;
        bytes += serde_json::to_vec(&row)?.len();
        ensure!(
            bytes <= MAX_RESPONSE_BYTES,
            "结果超过 16 MB，请缩小查询范围"
        );
        rows.push(row);
    }
    Ok(json!({"rowCount": rows.len(), "rows": rows, "truncated": truncated}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sqlite_native_readonly_and_single_file_boundary() {
        let dir = std::env::temp_dir().join(format!("warden-sqlite-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("fixture.db");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE items(id INTEGER, name TEXT); INSERT INTO items VALUES(1,'fixture')",
        )
        .unwrap();
        drop(db);
        let mut c = json!({"type":"sqlite","filePath":path,"readonly":true});
        assert_eq!(
            sqlite(&c, "SELECT name FROM items").unwrap()["rows"][0]["name"],
            "fixture"
        );
        assert!(sqlite(&c, "DELETE FROM items").is_err());
        assert!(sqlite(&c, "PRAGMA table_info(items)").is_ok());
        assert!(sqlite(&c, "PRAGMA query_only=OFF").is_err());
        c["readonly"] = json!(false);
        assert_eq!(
            sqlite(&c, "INSERT INTO items VALUES(2,'write')").unwrap()["affectedRows"],
            1
        );
        assert!(sqlite(&c, "ATTACH DATABASE ':memory:' AS other").is_err());
        assert!(sqlite(&c, "SELECT load_extension('/tmp/x')").is_err());
        assert!(sqlite(&c, "VACUUM INTO '/tmp/warden-escape.db'").is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn mongodb_driver_wire_handshake_and_crud() {
        use mongodb::bson::{self, Document, doc};
        use std::{
            io::{Read, Write},
            net::TcpListener,
            sync::{
                Arc, Mutex,
                atomic::{AtomicBool, Ordering},
            },
            thread,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        listener.set_nonblocking(true).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let done = stop.clone();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let recorded = seen.clone();
        let server = thread::spawn(move || {
            while !done.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut socket, _)) => {
                        let recorded = recorded.clone();
                        thread::spawn(move || {
                            // Accepted sockets inherit nonblocking mode on macOS.
                            socket.set_nonblocking(false).unwrap();
                            socket
                                .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                                .unwrap();
                            loop {
                                let mut header = [0u8; 16];
                                if socket.read_exact(&mut header).is_err() {
                                    break;
                                }
                                let length =
                                    i32::from_le_bytes(header[0..4].try_into().unwrap()) as usize;
                                if !(16..=MAX_RESPONSE_BYTES).contains(&length) {
                                    break;
                                }
                                let request_id =
                                    i32::from_le_bytes(header[4..8].try_into().unwrap());
                                let op = i32::from_le_bytes(header[12..16].try_into().unwrap());
                                let mut body = vec![0; length - 16];
                                if socket.read_exact(&mut body).is_err() {
                                    break;
                                }
                                let offset = if op == 2004 {
                                    let end = body[4..].iter().position(|b| *b == 0).unwrap() + 4;
                                    end + 1 + 8
                                } else {
                                    5
                                };
                                let command = Document::from_reader(&mut &body[offset..]).unwrap();
                                let name = command.keys().next().unwrap().to_ascii_lowercase();
                                recorded.lock().unwrap().push(name.clone());
                                let reply = match name.as_str() {
                                    "ismaster" | "hello" => {
                                        doc! {"ok":1.0,"isWritablePrimary":true,"ismaster":true,"helloOk":true,"minWireVersion":0,"maxWireVersion":17,"maxBsonObjectSize":16777216,"maxMessageSizeBytes":48000000,"maxWriteBatchSize":100000,"logicalSessionTimeoutMinutes":30}
                                    }
                                    "find" | "aggregate" => {
                                        doc! {"ok":1.0,"cursor":{"id":0i64,"ns":"test.items","firstBatch":[{"name":"fixture","n":1i64}]}}
                                    }
                                    "listcollections" => {
                                        doc! {"ok":1.0,"cursor":{"id":0i64,"ns":"test.$cmd.listCollections","firstBatch":[{"name":"items","type":"collection"}]}}
                                    }
                                    "count" => doc! {"ok":1.0,"n":1i64},
                                    "insert" | "update" | "delete" => {
                                        doc! {"ok":1.0,"n":1,"nModified":1}
                                    }
                                    _ => doc! {"ok":1.0},
                                };
                                let bytes = bson::to_vec(&reply).unwrap();
                                let mut payload = Vec::new();
                                if op == 2004 {
                                    payload.extend([0u8; 20]);
                                    payload[16..20].copy_from_slice(&1i32.to_le_bytes());
                                } else {
                                    payload.extend([0u8; 5]);
                                }
                                payload.extend(bytes);
                                let mut packet = Vec::new();
                                packet.extend(((16 + payload.len()) as i32).to_le_bytes());
                                packet.extend(1i32.to_le_bytes());
                                packet.extend(request_id.to_le_bytes());
                                packet.extend(
                                    (if op == 2004 { 1i32 } else { 2013i32 }).to_le_bytes(),
                                );
                                packet.extend(payload);
                                if socket.write_all(&packet).is_err() {
                                    break;
                                }
                            }
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(std::time::Duration::from_millis(5))
                    }
                    Err(_) => break,
                }
            }
        });
        let c = json!({"type":"mongodb","host":"127.0.0.1","port":port,"database":"test","readonly":false});
        for operation in [
            "ping",
            "find",
            "aggregate",
            "count",
            "listCollections",
            "insertOne",
            "updateMany",
            "deleteMany",
        ] {
            let command = json!({"operation":operation,"collection":"items","pipeline":[],"document":{"name":"new"},"update":{"$set":{"name":"updated"}}});
            let result = mongo(&c, &command.to_string());
            if let Err(e) = &result {
                stop.store(true, Ordering::Relaxed);
                server.join().unwrap();
                panic!("{operation}: {e:#}; seen={:?}", seen.lock().unwrap());
            }
            if operation == "find" {
                assert_eq!(result.unwrap()["rows"][0]["name"], "fixture");
            }
        }
        stop.store(true, Ordering::Relaxed);
        server.join().unwrap();
        assert!(seen.lock().unwrap().contains(&"find".to_string()));
    }
}

/// Against a real SQL Server. Not part of the default run: it needs a server, which the
/// protocol fixtures do not provide. Start one, then point the test at it:
///
/// ```sh
/// docker run -d --name warden-test-sqlserver -e ACCEPT_EULA=Y \
///   -e MSSQL_SA_PASSWORD='Warden-Fixture-1' -p 127.0.0.1:14333:1433 \
///   mcr.microsoft.com/mssql/server:2022-latest
/// WARDEN_TEST_SQLSERVER=127.0.0.1:14333 WARDEN_TEST_SQLSERVER_PASSWORD='Warden-Fixture-1' \
///   cargo test --locked -p warden-core --lib sqlserver_live -- --ignored --nocapture
/// ```
#[cfg(test)]
mod sqlserver_live {
    use super::*;
    use std::time::Duration;

    const ADDRESS_VAR: &str = "WARDEN_TEST_SQLSERVER";
    const PASSWORD_VAR: &str = "WARDEN_TEST_SQLSERVER_PASSWORD";
    const TABLE: &str = "warden_live_fixture";

    fn connection(readonly: bool, tls: bool) -> Value {
        let address = std::env::var(ADDRESS_VAR).expect("set WARDEN_TEST_SQLSERVER=host:port");
        let (host, port) = address.rsplit_once(':').expect("host:port");
        json!({
            "type": "sqlserver",
            "host": host,
            "port": port.parse::<u16>().unwrap(),
            "username": "sa",
            "password": std::env::var(PASSWORD_VAR).expect("set the fixture password"),
            "database": "tempdb",
            "readonly": readonly,
            "tls": tls,
        })
    }
    fn run(c: &Value, sql: &str) -> Result<Value> {
        let address = format!("{}:{}", text(c, "host"), c["port"]);
        let stream = std::net::TcpStream::connect_timeout(
            &address.parse().unwrap(),
            Duration::from_secs(10),
        )?;
        sqlserver(c, Transport::Tcp(stream), sql)
    }

    #[test]
    #[ignore = "needs a real SQL Server; see the module comment"]
    fn sqlserver_live() {
        let write = connection(false, false);
        let read = connection(true, false);
        run(
            &write,
            &format!("IF OBJECT_ID('{TABLE}') IS NOT NULL DROP TABLE {TABLE}"),
        )
        .unwrap();
        let created = run(
            &write,
            &format!("CREATE TABLE {TABLE} (id INT PRIMARY KEY, name NVARCHAR(50), amount DECIMAL(10,2), at DATETIME2, raw VARBINARY(4), ok BIT, uid UNIQUEIDENTIFIER)"),
        )
        .unwrap();
        assert_eq!(created["columns"], json!([]));
        let inserted = run(
            &write,
            &format!("INSERT INTO {TABLE} VALUES (1, N'订单甲', 12.50, '2026-11-20T08:09:10', 0x0AFF, 1, '6F9619FF-8B86-D011-B42D-00C04FC964FF'), (2, NULL, NULL, NULL, NULL, 0, NULL)"),
        )
        .unwrap();
        // DML reports how many rows it touched.
        assert_eq!(inserted["affectedRows"], 2, "{inserted}");
        assert_eq!(inserted["rowCount"], 2);

        let rows = run(&read, &format!("SELECT * FROM {TABLE} ORDER BY id")).unwrap();
        println!("{}", serde_json::to_string_pretty(&rows).unwrap());
        assert_eq!(
            rows["columns"],
            json!(["id", "name", "amount", "at", "raw", "ok", "uid"])
        );
        assert_eq!(rows["rowCount"], 2);
        let first = &rows["rows"][0];
        assert_eq!(first["id"], 1);
        assert_eq!(first["name"], "订单甲");
        assert_eq!(first["amount"], "12.50");
        assert!(
            first["at"]
                .as_str()
                .unwrap()
                .starts_with("2026-11-20 08:09:10"),
            "{first}"
        );
        assert_eq!(first["raw"], "0x0aff");
        assert_eq!(first["ok"], true);
        assert_eq!(
            first["uid"].as_str().unwrap().to_ascii_lowercase(),
            "6f9619ff-8b86-d011-b42d-00c04fc964ff"
        );
        assert!(rows["rows"][1]["name"].is_null() && rows["rows"][1]["amount"].is_null());

        // A query that touches no table opens nothing by itself; the guard must not mistake
        // that for a statement that ended it.
        assert_eq!(run(&read, "SELECT 1 AS one").unwrap()["rows"][0]["one"], 1);

        // The guard itself: on a read-only connection even a write that reaches the server
        // (as if the statement check had missed it) is rolled back.
        let slipped = run(&read, &format!("DELETE FROM {TABLE}"));
        println!("write on a read-only connection: {slipped:?}");
        assert_eq!(
            run(&read, &format!("SELECT COUNT(*) AS n FROM {TABLE}")).unwrap()["rows"][0]["n"],
            2,
            "a write on a read-only connection must not survive"
        );
        // Rolling the guard back first does not free the write: it lands in a new implicit
        // transaction, which is rolled back as well.
        let escaped = run(&read, &format!("ROLLBACK DELETE FROM {TABLE}"));
        println!("rollback, then write: {escaped:?}");
        assert_eq!(
            run(&read, &format!("SELECT COUNT(*) AS n FROM {TABLE}")).unwrap()["rows"][0]["n"],
            2,
            "a write after ROLLBACK must not survive either"
        );
        // One COMMIT only closes the inner of the two levels the guard holds open.
        let once = run(&read, &format!("DELETE FROM {TABLE} WHERE id = 2 COMMIT"));
        println!("write, then one commit: {once:?}");
        assert_eq!(
            run(&read, &format!("SELECT COUNT(*) AS n FROM {TABLE}")).unwrap()["rows"][0]["n"],
            2
        );
        // The limit of this layer, kept here so nobody mistakes it for a guarantee: enough
        // COMMITs after the write make it stick. The connector says so; refusing the statement
        // in the first place is the policy check's job (policy::check_readonly_sqlserver).
        let escape = format!("DELETE FROM {TABLE} WHERE id = 2 COMMIT COMMIT");
        let committed = run(&read, &escape);
        println!("write, then two commits: {committed:?}");
        assert!(committed.unwrap_err().to_string().contains("可能已经生效"));
        assert_eq!(
            run(&read, &format!("SELECT COUNT(*) AS n FROM {TABLE}")).unwrap()["rows"][0]["n"],
            1
        );
        assert!(crate::policy::check(&read, &escape).is_err());
        run(
            &write,
            &format!("INSERT INTO {TABLE} (id, ok) VALUES (2, 0)"),
        )
        .unwrap();

        // Writable connections commit.
        let updated = run(
            &write,
            &format!("UPDATE {TABLE} SET name = N'改' WHERE id = 2"),
        )
        .unwrap();
        assert_eq!(updated["affectedRows"], 1);
        assert_eq!(
            run(&read, &format!("SELECT name FROM {TABLE} WHERE id = 2")).unwrap()["rows"][0]["name"],
            "改"
        );

        // Errors come back as the server worded them, and without the password.
        let wrong = run(&read, "SELECT * FROM no_such_table_here")
            .unwrap_err()
            .to_string();
        println!("server error: {wrong}");
        assert!(wrong.contains("no_such_table_here"), "{wrong}");
        let mut bad_login = read.clone();
        bad_login["password"] = json!("definitely-not-the-password");
        let refused = run(&bad_login, "SELECT 1").unwrap_err().to_string();
        println!("login error: {refused}");
        assert!(!refused.contains("definitely-not-the-password"));

        // TLS on: the container's certificate is self-signed, so verification must refuse it
        // rather than connect anyway.
        let verified = run(&connection(true, true), "SELECT 1");
        println!("TLS with an untrusted certificate: {verified:?}");
        assert!(verified.is_err());

        run(&write, &format!("DROP TABLE {TABLE}")).unwrap();
    }
}

#[cfg(test)]
mod http_api_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        sync::{Arc, Mutex},
        thread,
    };

    const SECRET: &str = "Bearer fixture-token-0123456789";

    /// A tiny HTTP server: records every request it receives and answers from `reply`
    /// (given the request line and the raw request, returns status line tail, extra headers, body).
    fn server(
        reply: impl Fn(&str, &str) -> (&'static str, String, String) + Send + 'static,
    ) -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request = String::new();
                let mut length = 0usize;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap_or(0);
                    }
                    let end = line == "\r\n";
                    request.push_str(&line);
                    if end {
                        break;
                    }
                }
                let mut body = vec![0u8; length];
                let _ = reader.read_exact(&mut body);
                request.push_str(&String::from_utf8_lossy(&body));
                let first = request.lines().next().unwrap_or_default().to_string();
                log.lock().unwrap().push(request.clone());
                let (status, headers, body) = reply(&first, &request);
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
                    body.len()
                );
            }
        });
        (port, seen)
    }
    fn connection(port: u16) -> Value {
        json!({"type":"http","host":"127.0.0.1","port":port,"tls":false,
            "authHeader":"X-Api-Key","password":SECRET,"basePath":"/base"})
    }
    fn json_reply(body: &str) -> (&'static str, String, String) {
        (
            "200 OK",
            "Content-Type: application/json\r\n".into(),
            body.into(),
        )
    }

    #[test]
    fn the_saved_header_is_attached_and_the_request_is_built_from_parts() {
        let (port, seen) = server(|_, _| json_reply(r#"{"ok":true}"#));
        let reply = http_api(
            &connection(port),
            None,
            r#"{"method":"POST","path":"/v1/items","query":{"q":"a b&c","n":3},"body":{"name":"甲"},"headers":{"Accept":"application/json","X-Api-Key":"spoofed","Host":"evil.example"}}"#,
        )
        .unwrap();
        assert_eq!(reply["status"], 200);
        assert_eq!(reply["body"]["ok"], true);
        assert_eq!(reply["headers"]["content-type"], "application/json");
        let request = seen.lock().unwrap()[0].clone();
        let lower = request.to_ascii_lowercase();
        // Base path first, parameters encoded for the caller.
        assert!(
            request.starts_with("POST /base/v1/items?q=a+b%26c&n=3 HTTP/1.1"),
            "{request}"
        );
        assert!(
            lower.contains(&format!("x-api-key: {}", SECRET.to_ascii_lowercase())),
            "{request}"
        );
        // The caller's own attempt at the credential header, and at Host, went nowhere.
        assert!(
            !request.contains("spoofed") && !request.contains("evil.example"),
            "{request}"
        );
        assert_eq!(lower.matches("x-api-key:").count(), 1);
        assert!(lower.contains("accept: application/json"));
        assert!(request.ends_with(r#"{"name":"甲"}"#), "{request}");
    }

    #[test]
    fn a_service_that_echoes_the_credential_does_not_hand_it_back() {
        let (port, _) = server(|_, request| {
            let echoed = request
                .lines()
                .find(|line| line.to_ascii_lowercase().starts_with("x-api-key:"))
                .unwrap_or_default()
                .to_string();
            // Once whole, once without the scheme, as a debugging endpoint might print it.
            json_reply(&format!(
                r#"{{"headers":"{echoed}","token":"fixture-token-0123456789"}}"#
            ))
        });
        let reply = http_api(
            &connection(port),
            None,
            r#"{"method":"GET","path":"/echo"}"#,
        )
        .unwrap();
        let text = reply.to_string();
        assert!(!text.contains("fixture-token-0123456789"), "{text}");
        assert!(text.contains(REDACTED));
        // A short secret is not used as a pattern: it would blank unrelated text.
        assert!(http_api_secret_forms("abc").is_empty());
        assert_eq!(http_api_secret_forms(SECRET).len(), 2);
    }

    /// The raw text does not contain the credential when the service escapes it; the parsed
    /// JSON does. A redirect target can carry it too.
    #[test]
    fn a_credential_echoed_in_escaped_json_or_a_header_is_still_replaced() {
        const SLASHED: &str = "Basic dXNlcjpw/YXNz+d29yZA==";
        let (port, _) = server(|first, _| {
            if first.contains("/moved") {
                (
                    "302 Found",
                    "Location: /login?token=dXNlcjpw/YXNz+d29yZA==\r\n".into(),
                    String::new(),
                )
            } else {
                json_reply(
                    r#"{"auth":"Basic dXNlcjpw\/YXNz+d29yZA==","seen":["dXNlcjpw\/YXNz\u002bd29yZA=="],"dXNlcjpw\/YXNz+d29yZA==":1}"#,
                )
            }
        });
        let mut c = connection(port);
        c["password"] = json!(SLASHED);
        for path in ["/echo", "/moved"] {
            let request = json!({"method":"GET","path":path}).to_string();
            let text = http_api(&c, None, &request).unwrap().to_string();
            assert!(!text.contains("dXNlcjpw/YXNz"), "{text}");
            assert!(text.contains(REDACTED), "{text}");
        }
    }

    #[test]
    fn redirects_are_reported_not_followed() {
        let (elsewhere, elsewhere_seen) = server(|_, _| json_reply("{}"));
        let (port, _) = server(move |_, _| {
            (
                "302 Found",
                format!("Location: http://127.0.0.1:{elsewhere}/steal\r\n"),
                String::new(),
            )
        });
        let reply = http_api(&connection(port), None, r#"{"method":"GET","path":"/go"}"#).unwrap();
        assert_eq!(reply["status"], 302);
        assert!(
            reply["headers"]["location"]
                .as_str()
                .unwrap()
                .ends_with("/steal")
        );
        // The other host never saw a request, so it never saw the credential either.
        assert!(elsewhere_seen.lock().unwrap().is_empty());
    }

    #[test]
    fn errors_text_and_long_lists_come_back_bounded() {
        let (port, _) = server(|first, _| {
            if first.contains("/missing") {
                (
                    "404 Not Found",
                    "Content-Type: application/json\r\n".into(),
                    r#"{"error":"no such thing"}"#.into(),
                )
            } else if first.contains("/wrapped") {
                // The usual shape of a list endpoint: the rows are not at the top level.
                let rows: Vec<String> = (0..60_000).map(|n| format!(r#"{{"id":{n}}}"#)).collect();
                json_reply(&format!(r#"{{"data":[{}]}}"#, rows.join(",")))
            } else if first.contains("/list") {
                let items: Vec<String> = (0..500).map(|n| n.to_string()).collect();
                json_reply(&format!("[{}]", items.join(",")))
            } else {
                (
                    "200 OK",
                    "Content-Type: text/plain\r\n".into(),
                    "字".repeat(200_000),
                )
            }
        });
        let c = connection(port);
        // The service's own error body is what the caller needs to correct the request.
        let missing = http_api(&c, None, r#"{"method":"GET","path":"/missing"}"#).unwrap();
        assert_eq!(missing["status"], 404);
        assert_eq!(missing["body"]["error"], "no such thing");
        let list = http_api(&c, None, r#"{"method":"GET","path":"/list"}"#).unwrap();
        assert_eq!(list["rowCount"], 500);
        assert_eq!(list["truncated"], true);
        assert_eq!(list["body"].as_array().unwrap().len(), row_limit(&c));
        // An object is not exempt from the size limit because it parsed.
        let wrapped = http_api(&c, None, r#"{"method":"GET","path":"/wrapped"}"#).unwrap();
        assert_eq!(wrapped["truncated"], true);
        let cut = wrapped["body"].as_str().unwrap();
        assert!(cut.len() <= HTTP_API_TEXT_LIMIT && cut.starts_with(r#"{"data":[{"id":0}"#));
        let text = http_api(&c, None, r#"{"method":"GET","path":"/text"}"#).unwrap();
        assert_eq!(text["truncated"], true);
        let body = text["body"].as_str().unwrap();
        assert!(body.len() <= HTTP_API_TEXT_LIMIT && body.chars().all(|c| c == '字'));
    }

    #[test]
    fn without_a_saved_credential_no_header_is_invented() {
        let (port, seen) = server(|_, _| json_reply("{}"));
        let mut c = connection(port);
        c["password"] = json!("");
        c["basePath"] = Value::Null;
        http_api(&c, None, r#"{"method":"GET","path":"/"}"#).unwrap();
        let request = seen.lock().unwrap()[0].to_ascii_lowercase();
        assert!(request.starts_with("get / http/1.1"));
        assert!(!request.contains("x-api-key") && !request.contains("authorization"));
    }
}

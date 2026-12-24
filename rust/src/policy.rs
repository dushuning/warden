//! Authorization rejects before opening a network connection; SQL additionally runs in a read-only transaction.
use crate::reasons;
use crate::text;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::sync::LazyLock;

// These patterns are fixed policy, so compile once rather than on every AI request.
static READ_LOCK_OR_EXPORT: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)\b(INTO|FOR\s+(NO\s+KEY\s+)?(UPDATE|SHARE)|FOR\s+KEY\s+SHARE|LOCK\s+IN\s+SHARE\s+MODE)\b").unwrap()
});
pub(crate) static SQLITE_PRAGMA: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^\s*PRAGMA\s+(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)?([A-Za-z_]+)\s*(?:\(\s*[A-Za-z_][A-Za-z0-9_]*\s*\))?\s*;?\s*$").unwrap()
});
static CLICKHOUSE_SETTINGS: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"(?i)\b(FORMAT|INTO\s+OUTFILE|SETTINGS)\b").unwrap());
pub const MAX_JUMP_DEPTH: usize = 3;
pub const DEFAULT_READ_COMMANDS: &[&str] = &[
    "ls",
    "cat",
    "head",
    "tail",
    "grep",
    "egrep",
    "fgrep",
    "wc",
    "sort",
    "cut",
    "uniq",
    "tr",
    "stat",
    "file",
    "tree",
    "pwd",
    "which",
    "echo",
    "du",
    "df",
    "free",
    "uptime",
    "whoami",
    "id",
    "hostname",
    "uname",
    "date",
    "nproc",
    "lscpu",
    "lsblk",
    "mount",
    "ps",
    "pgrep",
    "ss",
    "netstat",
    "ip addr",
    "ip route",
    "ifconfig",
    "lsof",
    "last",
    "w",
    "who",
    "crontab -l",
    "journalctl",
    "dmesg",
    "systemctl status",
    "systemctl list-units",
    "systemctl is-active",
    "systemctl is-enabled",
    "systemctl is-failed",
    "systemctl list-timers",
    "systemctl list-unit-files",
    "systemctl show",
    "docker ps",
    "docker logs",
    "docker images",
    "docker inspect",
    "docker stats --no-stream",
    "git status",
    "git log",
    "git diff",
    "git branch",
    "git show",
];
/// systemctl verbs that Warden may run through sudo; anything else needs a human on the server.
pub const SUDO_SYSTEMCTL_VERBS: &[&str] = &[
    "status",
    "is-active",
    "is-enabled",
    "show",
    "start",
    "stop",
    "restart",
    "reload",
    "daemon-reload",
];
/// The subset that only inspects state, so view-only connections and tokens may still use it.
const SUDO_SYSTEMCTL_READ_VERBS: &[&str] = &["status", "is-active", "is-enabled", "show"];
/// Not tied to one unit: granted when any service grant lists it.
const SUDO_DAEMON_RELOAD: &str = "daemon-reload";
const DEFAULT_UNIT_SUFFIX: &str = ".service";
pub const MAX_SUDO_SERVICES: usize = 50;
/// Connection switch for the sudo model that follows the command mode: the AI may put `sudo`
/// in front of a command, but which commands run is still decided by the mode. It adds no new
/// kind of capability, only who the allowed commands run as.
pub const ALLOW_SUDO: &str = "allowSudo";
const SUDO: &str = "sudo";
/// Paths a restricted connection never reads as root, even when the command itself is allowed:
/// account secrets, sudo rules and private keys. Lexical like every path check here, so it is a
/// guard against the obvious request, not a boundary; the server's sudoers is the boundary.
const SUDO_PROTECTED_PATHS: &[&str] = &[
    "/etc/shadow",
    "/etc/gshadow",
    "/etc/sudoers",
    "/etc/sudoers.d",
    "/etc/ssl/private",
    "/etc/pki/tls/private",
    "/root/.ssh",
    "/root/.gnupg",
    "/var/backups/shadow.bak",
    "/var/backups/gshadow.bak",
    // Reading these drains a kernel buffer that something else is waiting on.
    "/sys/kernel/debug",
];
/// Path components and file endings that mark key material wherever they live.
const SUDO_PROTECTED_COMPONENTS: &[&str] = &[".ssh", ".gnupg"];
const SUDO_PROTECTED_SUFFIXES: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".kdbx"];
const SUDO_PROTECTED_NAMES: &[&str] = &[
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "environ",
    "shadow-",
    "gshadow-",
];
/// Credential stores kept in the login directory. Unlike the names above these are also read as
/// bare words: `cat .netrc` is run from that directory, and none of them is a likely search term.
const CREDENTIAL_DOTFILES: &[&str] = &[".git-credentials", ".netrc", ".pgpass", ".my.cnf"];
/// Credential files recognized by their last two components.
const CREDENTIAL_TAILS: &[&str] = &[".aws/credentials", ".docker/config.json", ".kube/config"];
pub const MAX_CONFIG_PATHS: usize = 50;
pub const CONFIG_ACCESS_READ: &str = "read";
pub const CONFIG_ACCESS_READ_WRITE: &str = "read_write";
const REDIS_READ: &str = "PING ECHO INFO DBSIZE TIME LASTSAVE ROLE EXISTS TYPE TTL PTTL EXPIRETIME PEXPIRETIME SCAN RANDOMKEY OBJECT MEMORY DUMP GET MGET STRLEN GETRANGE SUBSTR LCS HGET HMGET HGETALL HKEYS HVALS HLEN HEXISTS HSTRLEN HSCAN HRANDFIELD LRANGE LLEN LINDEX LPOS SMEMBERS SCARD SISMEMBER SMISMEMBER SSCAN SRANDMEMBER SINTER SUNION SDIFF SINTERCARD ZRANGE ZRANGEBYSCORE ZREVRANGE ZREVRANGEBYSCORE ZRANGEBYLEX ZCARD ZSCORE ZMSCORE ZRANK ZREVRANK ZCOUNT ZLEXCOUNT ZSCAN ZRANDMEMBER XRANGE XREVRANGE XLEN XINFO XPENDING PFCOUNT GETBIT BITCOUNT BITPOS GEOPOS GEODIST GEOHASH GEOSEARCH";
pub fn tokenize(line: &str) -> Result<Vec<String>> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut quote = None;
    let mut has = false;
    let mut chars = line.chars();
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else if q == '"' && ch == '\\' {
                if let Some(n) = chars.next() {
                    cur.push(match n {
                        'n' => '\n',
                        't' => '\t',
                        'r' => '\r',
                        _ => n,
                    });
                } else {
                    cur.push(ch);
                }
            } else {
                cur.push(ch);
            }
        } else if ch == '"' || ch == '\'' {
            quote = Some(ch);
            has = true;
        } else if ch.is_whitespace() {
            if has {
                args.push(std::mem::take(&mut cur));
                has = false;
            }
        } else {
            cur.push(ch);
            has = true;
        }
    }
    ensure!(quote.is_none(), reasons::quote_unclosed());
    if has {
        args.push(cur);
    }
    Ok(args)
}
/// Splits a command line the way a POSIX shell does, so argument rules judge exactly the words
/// the remote program receives. `tokenize` above follows redis-cli (`"\n"` is a newline there);
/// a shell keeps a backslash inside double quotes unless it precedes `$`, a backtick, `"` or `\`.
pub fn shell_words(line: &str) -> Result<Vec<String>> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut has = false;
    let mut chars = line.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '\'' => {
                has = true;
                loop {
                    match chars.next() {
                        Some('\'') => break,
                        Some(c) => cur.push(c),
                        None => bail!(reasons::quote_unclosed()),
                    }
                }
            }
            '"' => {
                has = true;
                loop {
                    match chars.next() {
                        Some('"') => break,
                        Some('\\') => match chars.next() {
                            Some(c @ ('$' | '`' | '"' | '\\')) => cur.push(c),
                            Some('\n') => {}
                            Some(c) => {
                                cur.push('\\');
                                cur.push(c);
                            }
                            None => bail!(reasons::quote_unclosed()),
                        },
                        Some(c) => cur.push(c),
                        None => bail!(reasons::quote_unclosed()),
                    }
                }
            }
            '\\' => match chars.next() {
                Some('\n') => {}
                Some(c) => {
                    cur.push(c);
                    has = true;
                }
                None => {
                    cur.push(ch);
                    has = true;
                }
            },
            // Only what a shell splits on: a no-break space stays inside the word there too.
            ' ' | '\t' | '\n' | '\r' => {
                if has {
                    args.push(std::mem::take(&mut cur));
                    has = false;
                }
            }
            c => {
                cur.push(c);
                has = true;
            }
        }
    }
    if has {
        args.push(cur);
    }
    Ok(args)
}
/// Normalize SQL at lexical boundaries: comments are whitespace, executable comments fail closed.
/// Reject ambiguous backslash literals because NO_BACKSLASH_ESCAPES is controlled by the remote server.
fn readonly_sql(command: &str) -> Result<String> {
    lex_sql(command, " 'literal' ", &mut |_, _| {})
}
/// One lexer for every rule that reads SQL as text, so they cannot disagree about where a quote or
/// a comment ends. Quoted text is replaced by `placeholder` and handed to `quoted` (quote
/// character, unescaped content): callers that match identifiers need the names inside quotes.
pub(crate) fn lex_sql(
    command: &str,
    placeholder: &str,
    quoted: &mut dyn FnMut(char, String),
) -> Result<String> {
    let chars: Vec<char> = command.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\'' || c == '"' || c == '`' {
            let quote = c;
            let mut content = String::new();
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                ensure!(chars[i] != '\\', reasons::sql_backslash_escape());
                if chars[i] == quote {
                    i += 1;
                    if chars.get(i) == Some(&quote) {
                        content.push(quote);
                        i += 1;
                        continue;
                    }
                    closed = true;
                    break;
                }
                content.push(chars[i]);
                i += 1;
            }
            ensure!(closed, reasons::sql_quote_unclosed());
            quoted(quote, content);
            out.push_str(placeholder);
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            ensure!(
                chars.get(i + 2) != Some(&'!')
                    && !(chars
                        .get(i + 2)
                        .is_some_and(|c| c.eq_ignore_ascii_case(&'m'))
                        && chars.get(i + 3) == Some(&'!')),
                reasons::sql_executable_comment()
            );
            i += 2;
            while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                i += 1;
            }
            ensure!(i + 1 < chars.len(), reasons::sql_comment_unclosed());
            i += 2;
            out.push(' ');
        } else if c == '#'
            || (c == '-'
                && chars.get(i + 1) == Some(&'-')
                && chars
                    .get(i + 2)
                    .is_some_and(|c| c.is_ascii_whitespace() || c.is_ascii_control()))
        {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            out.push(' ');
        } else {
            out.push(c);
            i += 1;
        }
    }
    Ok(out)
}
/// Functions that act outside the read-only transaction (sessions, locks, sequences, files, remote SQL).
const READONLY_DENIED_FUNCTIONS: &[&str] = &[
    "pg_terminate_backend",
    "pg_cancel_backend",
    "pg_reload_conf",
    "pg_rotate_logfile",
    "pg_advisory_lock",
    "pg_advisory_lock_shared",
    "pg_try_advisory_lock",
    "pg_try_advisory_lock_shared",
    "pg_advisory_xact_lock",
    "pg_advisory_xact_lock_shared",
    "pg_try_advisory_xact_lock",
    "pg_try_advisory_xact_lock_shared",
    "lo_export",
    "lo_import",
    "dblink",
    "dblink_exec",
    "dblink_send_query",
    "nextval",
    "setval",
    "set_config",
    // PostgreSQL: run SQL passed as a string (would hide any function above inside a literal).
    "query_to_xml",
    "query_to_xml_and_xmlschema",
    "query_to_xmlschema",
    // PostgreSQL: side effects a read-only transaction does not stop.
    "pg_notify",
    "pg_advisory_unlock",
    "pg_advisory_unlock_shared",
    "pg_advisory_unlock_all",
    "pg_switch_wal",
    "pg_create_restore_point",
    "pg_promote",
    "pg_logical_emit_message",
    "pg_create_logical_replication_slot",
    "pg_create_physical_replication_slot",
    "pg_drop_replication_slot",
    "pg_stat_reset",
    "pg_stat_reset_shared",
    "pg_stat_reset_single_table_counters",
    "pg_stat_reset_single_function_counters",
    "pg_stat_reset_slru",
    // PostgreSQL: server files and large objects.
    "pg_read_file",
    "pg_read_binary_file",
    "pg_ls_dir",
    "pg_stat_file",
    "lo_unlink",
    "lo_create",
    "lo_from_bytea",
    "lo_put",
    "dblink_connect",
    "dblink_open",
    // MySQL / MariaDB: named locks survive the transaction; server files; common exec UDFs.
    "get_lock",
    "release_lock",
    "release_all_locks",
    "load_file",
    "sys_exec",
    "sys_eval",
];
/// ClickHouse table functions that read or write outside the database (files, URLs, other servers,
/// scripts). `readonly=1` does not stop them, and `url(...)` can send query results to any host.
/// Matched only as table functions (`FROM name(...)`), so columns with these names stay usable.
pub(crate) const READONLY_DENIED_TABLE_FUNCTIONS: &[&str] = &[
    "url",
    "urlcluster",
    "file",
    "filecluster",
    "s3",
    "s3cluster",
    "gcs",
    "azureblobstorage",
    "azureblobstoragecluster",
    "hdfs",
    "hdfscluster",
    "remote",
    "remotesecure",
    "cluster",
    "clusterallreplicas",
    "mysql",
    "postgresql",
    "mongodb",
    "redis",
    "sqlite",
    "jdbc",
    "odbc",
    "executable",
    "input",
    "deltalake",
    "iceberg",
    "hudi",
];
/// Introspection pragmas, matching the SQLite authorizer allowlist in data_connectors.
const SQLITE_READ_PRAGMAS: &[&str] = &[
    "table_info",
    "table_xinfo",
    "index_list",
    "index_info",
    "index_xinfo",
    "foreign_key_list",
    "database_list",
    "compile_options",
];
pub(crate) fn sql_dialect(kind: &str) -> Box<dyn sqlparser::dialect::Dialect> {
    use sqlparser::dialect::*;
    match kind {
        "postgres" => Box::new(PostgreSqlDialect {}),
        "sqlserver" => Box::new(MsSqlDialect {}),
        "sqlite" => Box::new(SQLiteDialect {}),
        "clickhouse" => Box::new(ClickHouseDialect {}),
        _ => Box::new(MySqlDialect {}),
    }
}
/// Every nested query (CTE bodies, subqueries, derived tables) must be a plain read.
struct ReadOnlyQueries;
impl ReadOnlyQueries {
    fn body(set: &sqlparser::ast::SetExpr) -> Result<()> {
        use sqlparser::ast::SetExpr;
        match set {
            SetExpr::Select(select) => {
                ensure!(select.into.is_none(), reasons::readonly_select_into())
            }
            SetExpr::SetOperation { left, right, .. } => {
                Self::body(left)?;
                Self::body(right)?;
            }
            SetExpr::Query(_) | SetExpr::Values(_) | SetExpr::Table(_) => {}
            _ => bail!(reasons::readonly_modifying_subquery()),
        }
        Ok(())
    }
    fn query(query: &sqlparser::ast::Query) -> Result<()> {
        ensure!(query.locks.is_empty(), reasons::readonly_locking_read());
        ensure!(
            query.settings.is_none() && query.format_clause.is_none(),
            reasons::readonly_settings_format()
        );
        ensure!(
            query.pipe_operators.is_empty(),
            reasons::readonly_pipe_syntax()
        );
        Self::body(&query.body)
    }
}
impl sqlparser::ast::Visitor for ReadOnlyQueries {
    type Break = anyhow::Error;
    fn pre_visit_table_factor(
        &mut self,
        factor: &sqlparser::ast::TableFactor,
    ) -> std::ops::ControlFlow<Self::Break> {
        use sqlparser::ast::{ObjectNamePart, TableFactor};
        let name = match factor {
            TableFactor::Table {
                name,
                args: Some(_),
                ..
            }
            | TableFactor::Function { name, .. } => name.0.last(),
            _ => None,
        };
        let name = match name {
            Some(ObjectNamePart::Identifier(ident)) => ident.value.to_ascii_lowercase(),
            _ => return std::ops::ControlFlow::Continue(()),
        };
        if READONLY_DENIED_TABLE_FUNCTIONS.contains(&name.as_str()) {
            return std::ops::ControlFlow::Break(anyhow::anyhow!(
                reasons::readonly_table_function(&name)
            ));
        }
        std::ops::ControlFlow::Continue(())
    }
    fn pre_visit_query(
        &mut self,
        query: &sqlparser::ast::Query,
    ) -> std::ops::ControlFlow<Self::Break> {
        match Self::query(query) {
            Ok(()) => std::ops::ControlFlow::Continue(()),
            Err(e) => std::ops::ControlFlow::Break(e),
        }
    }
}
/// Read-only SQL needs both layers to agree: the MySQL-style lexer (which fails closed on executable
/// comments and backslash escapes) and a real parser for the connection's dialect.
const SQLSERVER: &str = "sqlserver";
/// T-SQL words that start (or are) something other than a plain query, plus the ways a query
/// reaches outside the database or takes write locks.
///
/// SQL Server does not need a semicolon between statements: `SELECT 1 DELETE FROM t` is two
/// statements to the server, while a parser may read `DELETE` as a column alias and see one
/// harmless query. Nearly all of these are reserved words in T-SQL, so they can only appear bare
/// where they mean what they say (an identifier with that name has to be bracketed or quoted,
/// and those are skipped). Refusing them anywhere outside quotes closes that gap without
/// depending on the parser agreeing with the server. The few that are not reserved (`throw`)
/// cost a rare false refusal of a column by that name, which bracketing it works around.
const SQLSERVER_READONLY_DENIED_WORDS: &[&str] = &[
    "insert",
    "update",
    "delete",
    "merge",
    "truncate",
    "create",
    "alter",
    "drop",
    "grant",
    "revoke",
    "deny",
    "exec",
    "execute",
    "declare",
    "set",
    "use",
    "begin",
    "commit",
    "rollback",
    "save",
    "backup",
    "restore",
    "dbcc",
    "kill",
    "shutdown",
    "reconfigure",
    "waitfor",
    "bulk",
    "openrowset",
    "openquery",
    "opendatasource",
    "openxml",
    "into",
    "if",
    "while",
    "goto",
    "return",
    "print",
    "raiserror",
    "throw",
    "checkpoint",
    "readtext",
    "writetext",
    "updatetext",
    "updlock",
    "xlock",
    "tablockx",
    "holdlock",
];
/// Read-only SQL Server: exactly one SELECT / WITH query, and none of the words above.
/// The only control characters a read-only T-SQL query may contain.
const SQLSERVER_PLAIN_WHITESPACE: [char; 3] = ['\t', '\n', '\r'];
fn check_readonly_sqlserver(command: &str) -> Result<()> {
    use sqlparser::ast::{Statement, Visit};
    use sqlparser::tokenizer::{Token, Tokenizer, Whitespace};
    // Everything below trusts that this code and the server split the text into the same
    // words. Characters that are whitespace to one reader and nothing to another break that.
    ensure!(
        !command
            .chars()
            .any(|c| c.is_control() && !SQLSERVER_PLAIN_WHITESPACE.contains(&c)),
        reasons::readonly_control_chars()
    );
    let dialect = sqlparser::dialect::MsSqlDialect {};
    let tokens = Tokenizer::new(&dialect, command)
        .tokenize()
        .map_err(|e| anyhow::anyhow!(reasons::readonly_unparsed(&e)))?;
    // A comment is the one place where the two readers are known to disagree: SQL Server's
    // documentation ends a `--` comment at a carriage return or a line feed, the parser here
    // only at a line feed. `SELECT 1 --\rDELETE …` is then a query to this check and a write to
    // the server. A query loses nothing without its comments, so none are accepted at all.
    ensure!(
        !tokens.iter().any(|token| matches!(
            token,
            Token::Whitespace(
                Whitespace::SingleLineComment { .. } | Whitespace::MultiLineComment(_)
            )
        )),
        reasons::sqlserver_readonly_comments()
    );
    // `1eDELETE` is a number and a harmless name here; a server that reads `1e` as a float
    // sees the keyword. Nothing legitimate writes a word straight after a number.
    ensure!(
        !tokens.windows(2).any(|pair| matches!(
            pair,
            [Token::Number(..), Token::Word(word)] if word.quote_style.is_none()
        )),
        reasons::readonly_number_identifier()
    );
    // `NEXT VALUE FOR seq` advances a sequence, which no rollback undoes. `NEXT` alone has to
    // stay usable: paging is written `OFFSET n ROWS FETCH NEXT m ROWS ONLY`.
    let words: Vec<String> = tokens
        .iter()
        .filter_map(|token| match token {
            Token::Word(word) if word.quote_style.is_none() => {
                Some(word.value.to_ascii_lowercase())
            }
            _ => None,
        })
        .collect();
    ensure!(
        !words
            .windows(2)
            .any(|pair| pair[0] == "next" && pair[1] == "value"),
        reasons::readonly_next_value()
    );
    for token in &tokens {
        match token {
            // Bracketed or quoted names are data, whatever they spell.
            Token::Word(word) if word.quote_style.is_none() => {
                let name = word.value.to_ascii_lowercase();
                ensure!(
                    !SQLSERVER_READONLY_DENIED_WORDS.contains(&name.as_str())
                        // Extended and system procedures are only reachable by name.
                        && !name.starts_with("xp_")
                        && !name.starts_with("sp_"),
                    reasons::sqlserver_readonly_word(word.value.to_ascii_uppercase())
                );
            }
            _ => {}
        }
    }
    let statements = sqlparser::parser::Parser::parse_sql(&dialect, command)
        .map_err(|e| anyhow::anyhow!(reasons::readonly_unparsed(&e)))?;
    ensure!(!statements.is_empty(), reasons::content_empty());
    ensure!(statements.len() == 1, reasons::multiple_statements());
    ensure!(
        matches!(statements[0], Statement::Query(_)),
        reasons::sqlserver_readonly_select_only()
    );
    if let std::ops::ControlFlow::Break(e) = statements[0].visit(&mut ReadOnlyQueries) {
        return Err(e);
    }
    Ok(())
}
fn check_readonly_sql(kind: &str, command: &str) -> Result<()> {
    use sqlparser::ast::{Statement, Visit};
    if kind == SQLSERVER {
        // Before the shared lexical rules: those do not know T-SQL's bracketed names.
        let normalized = readonly_sql(command)?;
        ensure!(
            !normalized.trim_end().trim_end_matches(';').contains(';'),
            reasons::multiple_statements()
        );
        return check_readonly_sqlserver(command);
    }
    let normalized = readonly_sql(command)?;
    ensure!(
        !normalized.trim_end().trim_end_matches(';').contains(';'),
        reasons::multiple_statements()
    );
    // Lexical backstop in case the parser's tokenizer hides text the server would execute (e.g. MySQL `--x`).
    ensure!(
        !READ_LOCK_OR_EXPORT.is_match(&normalized),
        reasons::readonly_into_or_lock()
    );
    // sqlparser only accepts literal PRAGMA arguments; `PRAGMA table_info(t)` gets an exact grammar instead.
    if kind == "sqlite"
        && let Some(name) = SQLITE_PRAGMA
            .captures(command)
            .map(|c| c[1].to_ascii_lowercase())
    {
        ensure!(
            SQLITE_READ_PRAGMAS.contains(&name.as_str()),
            reasons::readonly_pragma()
        );
        return Ok(());
    }
    let dialect = sql_dialect(kind);
    let statements = sqlparser::parser::Parser::parse_sql(dialect.as_ref(), command)
        .map_err(|e| anyhow::anyhow!(reasons::readonly_unparsed(&e)))?;
    ensure!(!statements.is_empty(), reasons::content_empty());
    ensure!(statements.len() == 1, reasons::multiple_statements());
    let statement = &statements[0];
    let sqlite = kind == "sqlite";
    let allowed = match statement {
        Statement::Query(_) => true,
        Statement::Explain {
            analyze,
            options,
            describe_alias,
            ..
        } => {
            ensure!(
                !analyze
                    && !options.iter().flatten().any(|o| {
                        o.name.value.eq_ignore_ascii_case("analyze")
                            || o.name.value.eq_ignore_ascii_case("analyse")
                    }),
                reasons::readonly_explain_analyze()
            );
            !sqlite || *describe_alias == sqlparser::ast::DescribeAlias::Explain
        }
        Statement::Pragma { name, is_eq, .. } if sqlite => {
            let pragma = match name.0.last() {
                Some(sqlparser::ast::ObjectNamePart::Identifier(ident)) => {
                    ident.value.to_ascii_lowercase()
                }
                _ => String::new(),
            };
            ensure!(
                !is_eq && SQLITE_READ_PRAGMAS.contains(&pragma.as_str()),
                reasons::readonly_pragma()
            );
            true
        }
        Statement::ExplainTable { .. }
        | Statement::ShowFunctions { .. }
        | Statement::ShowVariable { .. }
        | Statement::ShowStatus { .. }
        | Statement::ShowVariables { .. }
        | Statement::ShowCreate { .. }
        | Statement::ShowColumns { .. }
        | Statement::ShowCatalogs { .. }
        | Statement::ShowDatabases { .. }
        | Statement::ShowProcessList { .. }
        | Statement::ShowSchemas { .. }
        | Statement::ShowCharset(_)
        | Statement::ShowObjects(_)
        | Statement::ShowTables { .. }
        | Statement::ShowViews { .. }
        | Statement::ShowCollation { .. } => !sqlite,
        _ => false,
    };
    ensure!(
        allowed,
        "{}",
        if sqlite {
            reasons::sqlite_readonly_statements()
        } else {
            reasons::readonly_statements()
        }
    );
    if let std::ops::ControlFlow::Break(e) = statement.visit(&mut ReadOnlyQueries) {
        return Err(e);
    }
    let tokens = sqlparser::tokenizer::Tokenizer::new(dialect.as_ref(), command)
        .tokenize()
        .map_err(|e| anyhow::anyhow!(reasons::readonly_unparsed(&e)))?;
    for token in tokens {
        if let sqlparser::tokenizer::Token::Word(word) = token {
            let name = word.value.to_ascii_lowercase();
            ensure!(
                !READONLY_DENIED_FUNCTIONS.contains(&name.as_str()),
                reasons::readonly_function(&name)
            );
        }
    }
    Ok(())
}
/// Auxiliary lexical detection only: remote scripts, symlinks and encoded paths need OS permissions.
pub fn normalize_remote_path(raw: &str) -> String {
    let mut parts = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    format!("/{}", parts.join("/"))
}

/// Unit names are restricted to characters that are inert in a shell, because the
/// accepted command is sent to the remote shell with the login password on stdin.
pub fn valid_unit_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_.@:-".contains(c))
}
/// systemctl itself treats `nginx` as `nginx.service`; grants must not depend on which form was typed.
fn canonical_unit(name: &str) -> String {
    if name.contains('.') {
        name.to_string()
    } else {
        format!("{name}{DEFAULT_UNIT_SUFFIX}")
    }
}
/// Decides whether a command is a granted `sudo systemctl <verb> <unit>` call and returns the
/// exact argv to run. Policy and execution both call this, so the login password can only ever
/// be forwarded to a command made of validated words: no extra units, options or shell syntax.
/// `None` means the feature is off or the command does not start with sudo (ordinary rules apply).
pub fn sudo_systemctl(conn: &Value, command: &str) -> Result<Option<Vec<String>>> {
    // The mode-following switch supersedes the service whitelist: with it on, sudo obeys the
    // command mode and this narrower form no longer decides anything.
    if sudo_allowed(conn) {
        return Ok(None);
    }
    let Some(grants) = conn["sudoServices"].as_array().filter(|g| !g.is_empty()) else {
        return Ok(None);
    };
    if command.split_whitespace().next() != Some("sudo") {
        return Ok(None);
    }
    let words = tokenize(command)?;
    let shape_ok = words.len() >= 3
        && words[0] == "sudo"
        && words[1] == "systemctl"
        && words.len() == if words[2] == SUDO_DAEMON_RELOAD { 3 } else { 4 };
    ensure!(shape_ok, reasons::sudo_systemctl_shape());
    let verb = words[2].as_str();
    ensure!(
        SUDO_SYSTEMCTL_VERBS.contains(&verb),
        reasons::sudo_systemctl_verb(verb)
    );
    let grants_verb = |grant: &Value| {
        grant["operations"]
            .as_array()
            .is_some_and(|ops| ops.iter().any(|op| op == verb))
    };
    let granted = match words.get(3) {
        Some(unit) => {
            ensure!(valid_unit_name(unit), reasons::sudo_unit_name());
            let unit = canonical_unit(unit);
            grants
                .iter()
                .any(|g| canonical_unit(text(g, "name")) == unit && grants_verb(g))
        }
        None => grants.iter().any(grants_verb),
    };
    ensure!(granted, reasons::sudo_service_not_granted());
    // View-only connections and tokens tightened to read-only keep inspection, never state changes.
    ensure!(
        !conn["readonly"].as_bool().unwrap_or(false) || SUDO_SYSTEMCTL_READ_VERBS.contains(&verb),
        reasons::sudo_systemctl_readonly()
    );
    Ok(Some(words[1..].to_vec()))
}
/// Whether this connection lets the AI elevate with sudo under the mode-following model.
pub fn sudo_allowed(conn: &Value) -> bool {
    conn[ALLOW_SUDO] == true
}
/// Splits a leading `sudo` off one pipeline stage of a restricted connection.
/// Only the bare `sudo <command>` form is accepted: options choose another user, a login shell
/// or an environment, which is a different capability from "run this allowed command as root".
fn sudo_stage<'a>(conn: &Value, stage: &'a str) -> Result<(bool, &'a str)> {
    let trimmed = stage.trim_start();
    let Some(rest) = trimmed
        .strip_prefix(SUDO)
        .filter(|rest| rest.starts_with(char::is_whitespace))
    else {
        return Ok((false, stage));
    };
    ensure!(sudo_allowed(conn), reasons::sudo_not_enabled());
    let inner = rest.trim_start();
    ensure!(
        !inner.is_empty()
            && !inner.starts_with('-')
            && inner.split_whitespace().next() != Some(SUDO),
        reasons::sudo_shape()
    );
    Ok((true, inner))
}
/// A restricted command is taken apart and every word is compared with every protected name, all
/// while the gateway state is locked. Looking at things never needs a command this long, and the
/// bound keeps that work small whatever is sent.
const BYTES_PER_KB: usize = 1024;
const RESTRICTED_COMMAND_MAX_BYTES: usize = 16 * BYTES_PER_KB;
/// Whether a shell pattern could expand to `name`. Classes are read as "any one character",
/// which only widens the match. Like a shell, a leading `*` or `?` does not match a leading dot.
///
/// Filled in as a table rather than by trying every split of every `*`: the pattern is written by
/// the AI and this runs while the gateway state is locked, so the cost must grow with the length
/// of the pattern, not with the number of ways its stars can be divided (a dozen stars used to
/// take a second, thirty would have taken hours).
fn pattern_may_match(pattern: &str, name: &str) -> bool {
    if name.starts_with('.') && !pattern.starts_with('.') {
        return false;
    }
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    let width = name.len() + 1;
    // Where the class opened at each `[` ends; an unclosed `[` stands for one character by itself.
    let mut class_end = vec![0; pattern.len()];
    let mut closing = None;
    for (at, c) in pattern.iter().enumerate().rev() {
        match c {
            ']' => closing = Some(at),
            '[' => class_end[at] = closing.map_or(at + 1, |end| end + 1),
            _ => {}
        }
    }
    // matches[p * width + n]: whether pattern[p..] can expand to name[n..].
    let mut matches = vec![false; (pattern.len() + 1) * width];
    matches[pattern.len() * width + name.len()] = true;
    for p in (0..pattern.len()).rev() {
        for n in (0..=name.len()).rev() {
            let one_then = |next: usize| n < name.len() && matches[next * width + n + 1];
            matches[p * width + n] = match pattern[p] {
                // The star stands for nothing, or for one more character and then itself again.
                '*' => {
                    matches[(p + 1) * width + n] || (n < name.len() && matches[p * width + n + 1])
                }
                '[' => one_then(class_end[p]),
                '?' => one_then(p + 1),
                c => n < name.len() && name[n] == c && one_then(p + 1),
            };
        }
    }
    matches[0]
}
/// A bare `*` matches every file name; refusing it would refuse `cat /var/log/*`. A pattern has to
/// spell at least this many characters of a protected name before it counts as aiming at it.
const PATTERN_MIN_LITERALS: usize = 2;
/// Whether a written name, possibly a pattern, is aimed at `target`.
fn aimed(pattern: &str, target: &str) -> bool {
    if !pattern.contains(GLOB_CHARS) {
        return pattern == target;
    }
    let literals = pattern.chars().filter(|c| c.is_alphanumeric()).count();
    literals >= PATTERN_MIN_LITERALS && pattern_may_match(pattern, target)
}
/// Whether a written name can end in `suffix`: literally, or as a pattern that spells enough of
/// it (`server.pe?`, `*.ke*`) while `*.log` and a bare `*` do not.
fn aimed_at_suffix(name: &str, suffix: &str) -> bool {
    /// The most suffix characters the pattern's tail can spell out, if it can end that way.
    /// A table over (how much of the pattern, how much of the suffix) for the same reason as in
    /// `pattern_may_match`: trying every split of every star took minutes for a few hundred stars.
    fn spelled(pattern: &[char], suffix: &[char]) -> Option<usize> {
        let width = suffix.len() + 1;
        // For each position, where the nearest `[` before it is: a `]` there closes that class.
        let mut class_start = vec![None; pattern.len()];
        let mut opening = None;
        for (at, c) in pattern.iter().enumerate() {
            class_start[at] = opening;
            if *c == '[' {
                opening = Some(at);
            }
        }
        // best[p * width + s]: the count for pattern[..p] ending in suffix[..s]. An empty suffix
        // is always spelled, with nothing; an empty pattern spells nothing else.
        let mut best: Vec<Option<usize>> = vec![None; (pattern.len() + 1) * width];
        for p in 0..=pattern.len() {
            best[p * width] = Some(0);
        }
        for p in 1..=pattern.len() {
            // The star may stand for any stretch of the suffix, including none of it, so it
            // takes the best of every shorter suffix: a running maximum along the row above.
            let mut best_shorter = best[(p - 1) * width];
            for s in 1..=suffix.len() {
                best_shorter = best_shorter.max(best[(p - 1) * width + s]);
                let before = |rest: usize| best[rest * width + s - 1];
                best[p * width + s] = match pattern[p - 1] {
                    '*' => best_shorter,
                    '?' => before(p - 1),
                    ']' => class_start[p - 1].and_then(before),
                    c if c == suffix[s - 1] => before(p - 1).map(|count| count + 1),
                    _ => None,
                };
            }
        }
        best[pattern.len() * width + suffix.len()]
    }
    if !name.contains(GLOB_CHARS) {
        return name.ends_with(suffix);
    }
    spelled(
        &name.chars().collect::<Vec<_>>(),
        &suffix.chars().collect::<Vec<_>>(),
    )
    .is_some_and(|count| count >= PATTERN_MIN_LITERALS)
}
/// Whether an absolute path lies at or under `root`, comparing component by component so that a
/// pattern spelling most of a name (`/etc/shado?`) is caught like the name itself.
fn under_root(path: &str, root: &str) -> bool {
    let mut written = path.split('/').filter(|part| !part.is_empty());
    root.split('/')
        .filter(|part| !part.is_empty())
        .all(|expected| written.next().is_some_and(|part| aimed(part, expected)))
}
/// Private host keys: `/etc/ssh/ssh_host_ed25519_key`. The `.pub` next to each one is public.
const HOST_KEY_PREFIX: &str = "ssh_host_";
const HOST_KEY_SUFFIX: &str = "_key";
/// Files under /proc that expose a process's memory or environment rather than describe it.
const PROC_ROOT: &str = "/proc";
const PROC_SECRET_NAMES: &[&str] = &["environ", "mem", "kcore", "kmsg"];
/// Device nodes are not files to look at: reading one can consume a queue (a terminal, the kernel
/// log), arm a watchdog or return a raw disk. These few are inert.
const DEVICE_ROOT: &str = "/dev";
const DEVICE_SAFE: &[&str] = &[
    "/dev/null",
    "/dev/zero",
    "/dev/full",
    "/dev/random",
    "/dev/urandom",
    "/dev/stdin",
    "/dev/stdout",
    "/dev/stderr",
    "/dev/fd",
    "/dev/shm",
];
/// Key material, password stores and consuming device reads, wherever the path says they are:
/// absolute, relative to the login directory (`.ssh/id_rsa`), under `~`, or behind a pattern that
/// spells part of the name.
fn protected_path(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    let name = parts.last().copied().unwrap_or_default();
    let absolute = path.starts_with('/');
    (absolute
        && (SUDO_PROTECTED_PATHS
            .iter()
            .any(|root| under_root(path, root))
            || (under_root(path, PROC_ROOT)
                && PROC_SECRET_NAMES.iter().any(|secret| aimed(name, secret)))
            || (under_root(path, DEVICE_ROOT)
                && path != DEVICE_ROOT
                && !DEVICE_SAFE.iter().any(|safe| within(path, safe)))))
        || parts.iter().any(|part| {
            SUDO_PROTECTED_COMPONENTS
                .iter()
                .any(|component| aimed(part, component))
        })
        || SUDO_PROTECTED_SUFFIXES
            .iter()
            .any(|suffix| aimed_at_suffix(name, suffix))
        || SUDO_PROTECTED_NAMES
            .iter()
            .chain(CREDENTIAL_DOTFILES)
            .any(|target| aimed(name, target))
        || (name.starts_with(HOST_KEY_PREFIX) && name.ends_with(HOST_KEY_SUFFIX))
        || CREDENTIAL_TAILS
            .iter()
            .any(|tail| path == *tail || path.ends_with(&format!("/{tail}")))
}
/// What sits in protected places and is public anyway. Looking at these is how a login or a
/// certificate problem gets diagnosed, so without sudo they stay readable; with sudo the rule
/// keeps its original strictness.
const PUBLIC_KEY_SUFFIX: &str = ".pub";
const PUBLIC_SSH_NAMES: &[&str] = &["authorized_keys", "known_hosts"];
const CERTIFICATE_NAMES: &[&str] = &["cert.pem", "chain.pem", "fullchain.pem"];
const CERTIFICATE_ROOTS: &[&str] = &["/etc/ssl/certs", "/usr/share/ca-certificates"];
fn public_material(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or_default();
    !path.contains(GLOB_CHARS)
        && (name.ends_with(PUBLIC_KEY_SUFFIX)
            || PUBLIC_SSH_NAMES.contains(&name)
            || CERTIFICATE_NAMES.contains(&name)
            || CERTIFICATE_ROOTS.iter().any(|root| within(path, root)))
}
/// Commands that report on a file without printing what is in it. `tree --fromfile` and
/// `du --files0-from` print the file they are given, so those two are not among them.
const METADATA_COMMANDS: &[&str] = &["ls", "stat", "df", "lsblk"];
const PARENT_DIRECTORY: &str = "..";
/// Links under /proc/<pid> that lead back to the whole file system.
const PROC_FILESYSTEM_LINKS: &[&str] = &["root", "cwd"];
/// Every path a written word may stand for. A word is not always the path itself: an option can
/// be glued to its value (`-f/etc/shadow`), `..` can climb out of the login directory to
/// anywhere, and /proc/<pid>/root is the file system again under another name.
fn path_readings(part: &str) -> Vec<String> {
    let mut readings = vec![part.to_string()];
    if part.starts_with('-')
        && let Some(at) = part.find(['/', '~', '.'])
    {
        readings.push(part[at..].to_string());
    }
    let mut next = 0;
    while next < readings.len() {
        let reading = readings[next].clone();
        next += 1;
        let parts: Vec<&str> = reading.split('/').collect();
        let rerooted = if reading.starts_with('/') {
            (parts.len() > 3 && parts[1] == "proc" && PROC_FILESYSTEM_LINKS.contains(&parts[3]))
                .then(|| parts[4..].join("/"))
        } else {
            // Wherever the climb started, what follows the last `..` may be read from the root.
            parts
                .iter()
                .rposition(|segment| *segment == PARENT_DIRECTORY)
                .map(|at| parts[at + 1..].join("/"))
        };
        if let Some(rest) = rerooted {
            let rerooted = format!("/{rest}");
            if !readings.contains(&rerooted) {
                readings.push(rerooted);
            }
        }
    }
    readings
        .into_iter()
        .map(|reading| {
            if reading.starts_with('/') {
                normalize_remote_path(&reading)
            } else {
                reading
            }
        })
        .collect()
}
/// Refuses the direct ways of printing key material on a restricted connection. With sudo this
/// was already the rule; without it the login account's own keys and its processes' environment
/// were one `cat` away. Lexical like every path rule here: a recursive read of a parent directory
/// or a pattern that names nothing still gets through, so this assists and guarantees nothing.
fn check_protected_reads(command: &str, elevated: bool) -> Result<()> {
    let words = shell_words(command)?;
    if !elevated
        && words
            .first()
            .is_some_and(|program| METADATA_COMMANDS.contains(&program.as_str()))
    {
        return Ok(());
    }
    for word in &words {
        for part in word.split(['=', ':', ';', '|', '&', '<', '>', '\n', '(', ')']) {
            for path in path_readings(part) {
                // A word without a slash is more often a search term (`grep id_rsa auth.log`)
                // than a file in the login directory. The protected directories and the
                // credential dotfiles are the exception: `grep -r '' .ssh` names its target.
                let names_a_target = path.contains('/')
                    || CREDENTIAL_DOTFILES
                        .iter()
                        .chain(SUDO_PROTECTED_COMPONENTS)
                        .any(|target| aimed(&path, target));
                if !names_a_target || !protected_path(&path) {
                    continue;
                }
                if elevated {
                    bail!(reasons::sudo_protected_file(&path));
                }
                if public_material(&path) {
                    continue;
                }
                bail!(reasons::restricted_protected_file(&path));
            }
        }
    }
    Ok(())
}
/// How a command must be run so that sudo can be satisfied without exposing the login password.
pub enum SudoPlan {
    /// No sudo involved (or not permitted to matter): run the command as written.
    Plain,
    /// Legacy service whitelist: the validated `systemctl <verb> <unit>` argv.
    Systemctl(Vec<String>),
    /// Mode-following sudo: run this command text after priming sudo's credential cache.
    Elevated(String),
}
/// Decides how to execute a command that policy already accepted. Policy and execution share
/// this so the password can only ever meet a command shape that was checked.
pub fn sudo_plan(conn: &Value, command: &str) -> Result<SudoPlan> {
    if let Some(argv) = sudo_systemctl(conn, command)? {
        return Ok(SudoPlan::Systemctl(argv));
    }
    if !sudo_allowed(conn) {
        return Ok(SudoPlan::Plain);
    }
    let restricted =
        conn["readonly"].as_bool().unwrap_or(false) || conn["sshPolicy"] == "allowlist";
    if !restricted {
        // Unrestricted connections accept any shell text, so sudo may sit anywhere in it.
        let mentions = command
            .split(|c: char| !(c.is_alphanumeric() || c == '_'))
            .any(|word| word == SUDO);
        return Ok(if mentions {
            SudoPlan::Elevated(command.to_string())
        } else {
            SudoPlan::Plain
        });
    }
    let mut elevated = false;
    let mut script = String::new();
    for stage in restricted_stages(command)? {
        let (stage_elevated, inner) = sudo_stage(conn, &stage.text)?;
        elevated |= stage_elevated;
        if !stage.joiner.is_empty() {
            script.push_str(&format!(" {} ", stage.joiner));
        }
        // -n: never prompt. With the cache primed it runs; without it the stage fails at once
        // instead of waiting on a prompt nobody can answer. The stage keeps its own quoting.
        if stage_elevated {
            script.push_str(&format!("{SUDO} -n -- {}", inner.trim()));
        } else {
            script.push_str(stage.text.trim());
        }
    }
    Ok(if elevated {
        SudoPlan::Elevated(script)
    } else {
        SudoPlan::Plain
    })
}
/// Directories sudo itself searches by default (`secure_path`), in its order. Program paths for
/// generated sudoers rules are looked up and accepted only here: a rule pointing at a file the
/// login account can replace (its home, /tmp) would hand it root.
pub const SUDOERS_SEARCH_DIRS: &[&str] = &[
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
];
const SUDOERS_ALIAS: &str = "WARDEN_CMDS";
const SUDOERS_FILE_PREFIX: &str = "/etc/sudoers.d/warden-";
/// Program names and arguments that can be written into a shell loop and a sudoers line with
/// no quoting: anything else (quotes, globs, commas, `=`, `:`) has its own meaning in one of
/// the two and is left out rather than escaped.
static SUDOERS_PROGRAM: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9_][A-Za-z0-9_.+-]*$").unwrap());
static SUDOERS_ARGUMENT: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[A-Za-z0-9_./@%+-]+$").unwrap());
static SUDOERS_ACCOUNT: LazyLock<regex::Regex> =
    LazyLock::new(|| regex::Regex::new(r"^[a-z_][a-z0-9_.-]*$").unwrap());

fn sudoers_entry_words(entry: &str) -> Option<Vec<&str>> {
    let words: Vec<&str> = entry.split_whitespace().collect();
    let (program, arguments) = words.split_first()?;
    (SUDOERS_PROGRAM.is_match(program) && arguments.iter().all(|a| SUDOERS_ARGUMENT.is_match(a)))
        .then_some(words)
}
/// Program names whose paths must be found on the server before sudoers rules can be written.
/// Empty when rules make no sense for this connection: sudo is off, or the mode is unrestricted
/// (the only matching rule would be ALL, which narrows nothing).
pub fn sudoers_programs(conn: &Value) -> Vec<String> {
    let restricted =
        conn["readonly"].as_bool().unwrap_or(false) || conn["sshPolicy"] == "allowlist";
    if !sudo_allowed(conn) || !restricted {
        return vec![];
    }
    let mut programs: Vec<String> = Vec::new();
    for entry in restricted_allowlist(conn).0 {
        if let Some(words) = sudoers_entry_words(entry)
            && !programs.iter().any(|known| known == words[0])
        {
            programs.push(words[0].to_string());
        }
    }
    programs
}
/// Writes sudoers rules that make the server enforce the same command list Warden enforces.
/// `paths` maps a program name to where the server has it. Returns None when there is nothing
/// to write. The rules mirror Warden's prefix matching: `systemctl status` becomes the exact
/// command plus the same command with further arguments; a bare program name allows any
/// arguments. Argument-level rules of the view mode cannot be expressed in sudoers and stay
/// Warden's job; the text says so, because a rule file that reads like a full sandbox is worse
/// than none.
pub fn sudoers_rules(
    conn: &Value,
    account: &str,
    paths: &std::collections::HashMap<String, String>,
) -> Option<Value> {
    if sudoers_programs(conn).is_empty() || !SUDOERS_ACCOUNT.is_match(account) {
        return None;
    }
    let (mut specs, mut missing, mut skipped) = (Vec::new(), Vec::new(), Vec::new());
    for entry in restricted_allowlist(conn).0 {
        let Some(words) = sudoers_entry_words(entry) else {
            skipped.push(entry.to_string());
            continue;
        };
        // Server output is not trusted to be a path: accept only "<known dir>/<this program>".
        let path = paths.get(words[0]).filter(|path| {
            SUDOERS_SEARCH_DIRS
                .iter()
                .any(|dir| **path == format!("{dir}/{}", words[0]))
        });
        let Some(path) = path else {
            if !missing.iter().any(|known| known == words[0]) {
                missing.push(words[0].to_string());
            }
            continue;
        };
        let spec = if words.len() == 1 {
            vec![path.clone()]
        } else {
            let exact = format!("{path} {}", words[1..].join(" "));
            vec![exact.clone(), format!("{exact} *")]
        };
        for line in spec {
            if !specs.contains(&line) {
                specs.push(line);
            }
        }
    }
    if specs.is_empty() {
        return None;
    }
    // Without a saved password Warden sends nothing to sudo, so only NOPASSWD rules can work.
    // With one, keep the password requirement: it is one more thing an attacker needs.
    let passwordless = text(conn, "password").is_empty();
    // sudo skips files in sudoers.d whose names contain a dot.
    let file = format!("{SUDOERS_FILE_PREFIX}{}", account.replace('.', "_"));
    let mode = if restricted_allowlist(conn).1 {
        "custom commands"
    } else {
        "view only"
    };
    let rules = format!(
        "# Generated by Warden for the account {account} (permission mode: {mode}). Save as {file}\n\
         # Effect: through sudo, this account can run only the programs listed below.\n\
         # Note: an entry that names only a program does not limit its arguments; Warden still checks those.\n\
         # Note: these rules only add permissions. An account in the sudo / wheel group, or with another ALL rule, can still run any command.\n\
         Cmnd_Alias {SUDOERS_ALIAS} = \\\n    {}\n\
         {account} ALL=(root) {}{SUDOERS_ALIAS}\n",
        specs.join(", \\\n    "),
        if passwordless { "NOPASSWD: " } else { "" },
    );
    Some(json!({
        "rules": rules,
        "file": file,
        "passwordless": passwordless,
        "missing": missing,
        "skipped": skipped,
    }))
}
/// Whether the default view rules accept a command, independent of any connection's own lists.
/// Used to decide if a read-only config directory grant is enough.
fn ssh_view_only(command: &str) -> bool {
    check(
        &json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"}),
        command,
    )
    .is_ok()
}
/// Explicit absolute paths written in a command, normalized. Lexical only: scripts, symlinks,
/// relative paths and encodings are invisible here, so this assists and never replaces OS permissions.
fn lexical_paths(command: &str) -> Result<Vec<String>> {
    // Split shell punctuation as well as option=value; this is explicitly not a shell sandbox.
    // Shell words drop the backslash of an escaped colon, which still separates paths in shell
    // assignments and scp operands.
    let mut found = Vec::new();
    for word in shell_words(command)? {
        for part in word.split(['=', ':', ';', '|', '&', '<', '>', '\n', '(', ')']) {
            if part.starts_with('/') {
                found.push(normalize_remote_path(part));
            }
        }
    }
    Ok(found)
}
fn within(candidate: &str, root: &str) -> bool {
    root == "/" || candidate == root || candidate.starts_with(&format!("{root}/"))
}
fn check_denied_paths(conn: &Value, command: &str) -> Result<()> {
    let Some(paths) = conn["deniedPaths"].as_array().filter(|p| !p.is_empty()) else {
        return Ok(());
    };
    for candidate in lexical_paths(command)? {
        for path in paths.iter().filter_map(Value::as_str) {
            ensure!(
                !within(&candidate, &normalize_remote_path(path)),
                reasons::path_denied()
            );
        }
    }
    Ok(())
}
/// Optional directory allowlist (auxiliary, same lexical limits as denied paths): once set,
/// every explicit absolute path must sit inside a granted directory, and anything the default
/// view rules cannot prove read-only needs a read_write grant.
fn check_config_paths(conn: &Value, command: &str) -> Result<()> {
    let Some(grants) = conn["configPaths"].as_array().filter(|p| !p.is_empty()) else {
        return Ok(());
    };
    let candidates = lexical_paths(command)?;
    if candidates.is_empty() {
        return Ok(());
    }
    let view_only = ssh_view_only(command);
    for candidate in candidates {
        let grant = grants
            .iter()
            .filter(|g| within(&candidate, &normalize_remote_path(text(g, "path"))))
            .max_by_key(|g| g["access"] == CONFIG_ACCESS_READ_WRITE);
        let Some(grant) = grant else {
            bail!(reasons::path_outside_allowed());
        };
        ensure!(
            view_only || grant["access"] == CONFIG_ACCESS_READ_WRITE,
            reasons::path_view_only()
        );
    }
    Ok(())
}
/// Audit filtering uses the same conservative classifier as approval, independently of granted permissions.
pub fn audit_operation(kind: &str, action: &str, content: &str) -> &'static str {
    if !["query", "command", "exec"].contains(&action) {
        return "activity";
    }
    if provably_readonly(&json!({"type":kind,"readonly":false}), content) {
        "read"
    } else {
        "write"
    }
}
/// DDL command counts are not affected records. Only parsed DML can label a count as affected rows.
pub fn audit_rows_kind(kind: &str, content: &str, operation: &str) -> &'static str {
    if !crate::catalog::sql(kind) {
        return "count";
    }
    if operation == "read" {
        return "returned";
    }
    use sqlparser::ast::Statement;
    let dialect = sql_dialect(kind);
    match sqlparser::parser::Parser::parse_sql(dialect.as_ref(), content) {
        Ok(statements)
            if statements.len() == 1
                && matches!(
                    statements[0],
                    Statement::Insert(_) | Statement::Update(_) | Statement::Delete(_)
                ) =>
        {
            "affected"
        }
        _ => "none",
    }
}
/// Unknown operations require review too; only the existing restrictive read policy can bypass it.
pub fn provably_readonly(conn: &Value, command: &str) -> bool {
    let mut read = conn.clone();
    read["readonly"] = json!(true);
    if read["type"] == "ssh" {
        read["sshPolicy"] = json!("readonly");
        read.as_object_mut().unwrap().remove("commandAllowlist");
    }
    check(&read, command).is_ok()
}
// These affect server configuration, authentication, database scope or arbitrary code, even on writable grants.
const REDIS_ADMIN_COMMANDS: &str = "AUTH HELLO SELECT CONFIG ACL MODULE DEBUG EVAL EVALSHA EVAL_RO EVALSHA_RO FCALL FCALL_RO FUNCTION SCRIPT REPLICAOF SLAVEOF REPLCONF CLUSTER MIGRATE RESTORE-ASKING FLUSHALL FLUSHDB SWAPDB SAVE BGSAVE BGREWRITEAOF FAILOVER";
const REDIS_CLUSTER: &str = "CLUSTER";
const REDIS_CLUSTER_READ: &str =
    "INFO NODES SLOTS SHARDS MYID MYSHARDID KEYSLOT COUNTKEYSINSLOT LINKS REPLICAS SLAVES";
pub fn check(conn: &Value, command: &str) -> Result<()> {
    ensure!(!command.trim().is_empty(), reasons::content_empty());
    let readonly = conn["readonly"].as_bool().unwrap_or(false);
    let kind = text(conn, "type");
    if kind == "ssh" {
        // A granted sudo call is a complete, validated argv: it carries no paths and is an
        // explicit capability on top of the command mode, so the remaining SSH rules do not apply.
        if sudo_systemctl(conn, command)?.is_some() {
            return Ok(());
        }
        check_config_paths(conn, command)?;
        check_denied_paths(conn, command)?;
    }
    if crate::catalog::sql(kind) {
        // Table and column restrictions hold whatever the connection may otherwise do.
        crate::sql_rules::check(conn, command)?;
        if readonly {
            check_readonly_sql(kind, command)?;
        } else {
            // The Rust driver's handshake enables multi-statements; reject separators before it sees user SQL.
            // Writable SQL keeps the raw rule (semicolons in literals too): no sql_mode-dependent parsing.
            ensure!(
                !command.trim_end().trim_end_matches(';').contains(';'),
                reasons::multiple_statements_semicolon()
            );
            if kind != "mysql" && kind != "mariadb" {
                readonly_sql(command)?;
            }
        }
        if kind == "clickhouse" {
            ensure!(
                !CLICKHOUSE_SETTINGS.is_match(&readonly_sql(command)?),
                reasons::clickhouse_settings()
            );
        }
        return Ok(());
    }
    match kind {
        "redis" => {
            let args = tokenize(command)?;
            let name = args[0].to_uppercase();
            ensure!(
                !"MONITOR SUBSCRIBE PSUBSCRIBE SSUBSCRIBE SYNC PSYNC SHUTDOWN QUIT RESET"
                    .split_whitespace()
                    .any(|x| x == name),
                reasons::redis_blocking(&name)
            );
            // Topology and health are plain reads; every other CLUSTER subcommand reshapes the cluster.
            if name == REDIS_CLUSTER {
                let sub = args.get(1).map(|s| s.to_uppercase()).unwrap_or_default();
                ensure!(
                    REDIS_CLUSTER_READ.split_whitespace().any(|x| x == sub),
                    reasons::redis_cluster_subcommand(
                        REDIS_CLUSTER_READ
                            .split_whitespace()
                            .map(str::to_string)
                            .collect::<Vec<_>>(),
                        &sub
                    )
                );
                return Ok(());
            }
            ensure!(
                !REDIS_ADMIN_COMMANDS.split_whitespace().any(|x| x == name),
                reasons::redis_admin(&name)
            );
            if name == "CLIENT" {
                let sub = args.get(1).map(|s| s.to_uppercase()).unwrap_or_default();
                ensure!(
                    ["GETNAME", "ID", "INFO", "LIST", "TRACKINGINFO"].contains(&sub.as_str()),
                    reasons::redis_client_state()
                );
            }
            if !readonly {
                return Ok(());
            }
            ensure!(name != "KEYS", reasons::redis_keys());
            ensure!(
                REDIS_READ.split_whitespace().any(|x| x == name),
                reasons::redis_readonly_command(&name)
            );
            let sub = args.get(1).map(|s| s.to_uppercase()).unwrap_or_default();
            let subs = match name.as_str() {
                "MEMORY" => Some("USAGE STATS"),
                "OBJECT" => Some("ENCODING FREQ IDLETIME REFCOUNT"),
                "XINFO" => Some("STREAM GROUPS CONSUMERS"),
                _ => None,
            };
            if let Some(subs) = subs {
                ensure!(
                    subs.split_whitespace().any(|s| s == sub),
                    reasons::redis_readonly_subcommand(&name, &sub)
                );
            }
        }
        "ssh" if readonly || conn["sshPolicy"] == "allowlist" => {
            ensure!(
                command.len() <= RESTRICTED_COMMAND_MAX_BYTES,
                reasons::restricted_command_too_long(RESTRICTED_COMMAND_MAX_BYTES / BYTES_PER_KB)
            );
            // Pipes and sequences are allowed because every stage is checked on its own:
            // `grep x | head` passes, `… | sh` or `…; tee file` fail as commands outside the list.
            for stage in restricted_stages(command)? {
                // sudo changes who runs the stage, not what may run: the stage without it must
                // pass the same rules it would pass unelevated.
                let (elevated, inner) = sudo_stage(conn, &stage.text)?;
                check_restricted_stage(conn, inner)?;
                check_protected_reads(inner, elevated)?;
            }
        }
        "mongodb" => check_mongo(conn, command)?,
        "elasticsearch" | "opensearch" => check_search(conn, command)?,
        crate::catalog::HTTP_API => check_http_api(conn, command)?,
        "ssh" => {}
        _ => bail!(reasons::connection_type_invalid()),
    }
    Ok(())
}
/// Advice returned to the AI with a policy denial. A bare refusal reads like a syntax error and
/// invites the same call again; this says it is a permission boundary and what to try instead.
/// `effective` is the connection as this token sees it (after any read-only tightening).
pub fn denial_hint(effective: &Value, content: &str) -> String {
    const CLOSING: &str = "This is a permission limit, not a mistake in the command: do not retry it unchanged, and use check_policy to test a rewrite first. If more access is really needed, ask the user to adjust the permission of this connection or token in Warden.";
    let kind = text(effective, "type");
    let readonly = effective["readonly"].as_bool().unwrap_or(false);
    let specific = if kind == "ssh" {
        let restricted = readonly || effective["sshPolicy"] == "allowlist";
        if content.split_whitespace().any(|word| word == SUDO) && sudo_allowed(effective) {
            "This connection allows sudo, but only as \"sudo <command>\": the command itself must be one this connection allows (see allowedCommands from list_connections), sudo cannot take options such as -u or -i, and it cannot be used to read account passwords, sudo rules or private keys.".to_string()
        } else if content.split_whitespace().next() == Some(SUDO) {
            "General sudo is not enabled on this connection. If list_connections returned sudoServices, only \"sudo systemctl <action> <one service>\" is accepted, and the service and action must be listed there; otherwise sudo is unavailable, and if root is needed, ask the user to turn on \"Allow sudo\" for the connection.".to_string()
        } else if restricted && restricted_stages(content).is_err() {
            "Commands on this connection are restricted: outside quotes there can be no redirection, background &, $(), backticks, parentheses or backslashes. Put arguments with special characters, such as regular expressions, entirely in single quotes (for example grep -E '^\\s*(a|b)$' file), and do the same when the argument itself contains double quotes; ! may only be followed by a space or =. Pipes, ;, && and || can chain commands, but every stage must be an allowed command.".to_string()
        } else if restricted {
            format!(
                "This connection allows only {} (see allowedCommands from list_connections), and some commands are also limited in their arguments. Reach the same goal with an allowed command, or drop the refused argument.",
                if readonly {
                    "view commands"
                } else {
                    "the commands on its allowlist"
                }
            )
        } else {
            "This connection has path or sudo restrictions (see deniedPaths / allowedPaths / sudoServices from list_connections). Use a path or form that is within them.".to_string()
        }
    } else if crate::catalog::sql(kind) && crate::sql_rules::check(effective, content).is_err() {
        "This connection restricts access to some tables or columns (see deniedTables / deniedColumns from list_connections). A denied table must not appear in the statement; a denied column must not appear in statements that involve its table, and other columns can be queried as usual. For whole rows, use SELECT * in the outermost query, where denied columns come back as ******; in subqueries, CTEs and UNIONs list the columns by name.".to_string()
    } else if crate::catalog::sql(kind) {
        if readonly {
            "This connection is read-only for you: only queries such as SELECT / SHOW / DESCRIBE / EXPLAIN run, one statement at a time. Writes, DDL and multiple statements are not let through; if the goal is only to look at data, rewrite it as a query.".to_string()
        } else {
            "This connection runs one statement at a time and does not allow forms that reach outside it, such as exporting to a file. Split the work into single statements."
                .to_string()
        }
    } else if kind == "redis" {
        if readonly {
            "This connection is read-only for you: only read commands such as GET, SCAN, HGETALL and TTL run (use SCAN instead of KEYS)."
                .to_string()
        } else {
            "Redis administration, scripting, cross-database and blocking commands are not run through Warden; use ordinary data read and write commands instead."
                .to_string()
        }
    } else if readonly {
        "This connection is read-only for you: only read operations run.".to_string()
    } else {
        "This operation is outside what this connection allows.".to_string()
    };
    format!("{specific} {CLOSING}")
}
/// One command of a restricted line, with the operator that ties it to the one before it.
pub struct Stage {
    pub joiner: &'static str,
    pub text: String,
}
/// What a restricted line may not contain outside quotes once `|`, `||`, `&&` and `;` are taken
/// as separators: redirection, backgrounding, expansion, grouping, escapes and comments. A comment
/// would leave words in the line that the shell never hands to the program, and a rule that looks
/// for a word (`git branch name # --list`) would be answered by one that is not there.
const UNQUOTED_DENIED: &str = "&;<>`$(){}\\#";
/// Inside double quotes `$` starts an expansion unless nothing that can name one follows. Only the
/// endings a regular expression needs are accepted (`"^$"`, `"a$|b"`, `"(a$)"`).
const LITERAL_DOLLAR_BEFORE: [char; 5] = ['"', ' ', '\t', '|', ')'];
const HISTORY_LITERAL_BEFORE: [char; 4] = [' ', '\t', '=', '('];
/// The writing rules of restricted connections, told to the AI with the connection list. Learning
/// them from a refusal costs a call in every new conversation; the wording follows
/// `restricted_stages`, and a test keeps its examples passing.
pub const RESTRICTED_SYNTAX: &str = "Commands can be chained with |, ;, && and ||, and every stage must be a command in allowedCommands. Put an argument with special characters (such as a regular expression) entirely in single quotes, for example grep -E '^\\s*(a|b)$' file. Outside quotes there can be no redirection (including 2>/dev/null and 2>&1), background &, $(), backticks, parentheses, backslashes or #; inside double quotes there can be no \\\", backticks or $ that would expand; ! may only be followed by a space or =.";
/// Reads a restricted command line and splits it into the commands a shell would run in turn.
///
/// Quoted text reaches the program as written and runs nothing, so punctuation is free there;
/// that is what lets a regular expression through. The reading has to hold for whatever login
/// shell the server uses, so every shell must see each string end at the same quote. Two
/// spellings break that and stay refused: `\"` inside double quotes (csh ends the string there)
/// and a single-quoted string ending in a backslash (fish does not end it).
/// Outside quotes a backslash stays refused too: `--out\put` would reach the program as `--output`.
pub fn restricted_stages(command: &str) -> Result<Vec<Stage>> {
    ensure!(
        !command.contains(['\r', '\n']),
        reasons::restricted_multiline()
    );
    let chars: Vec<char> = command.chars().collect();
    // csh and tcsh rewrite the line at `!` before they look at quotes, so quoting does not
    // contain it: `'q' !#:1:s/q/x' ; cmd ; 'y/` runs `cmd`. They leave `!` alone only before a
    // blank, `=` or `(`, which is also all a pattern like `a != b` needs.
    for (at, _) in chars.iter().enumerate().filter(|(_, c)| **c == '!') {
        ensure!(
            chars
                .get(at + 1)
                .is_none_or(|next| HISTORY_LITERAL_BEFORE.contains(next)),
            reasons::restricted_history()
        );
    }
    let mut stages = vec![Stage {
        joiner: "",
        text: String::new(),
    }];
    let mut i = 0;
    while i < chars.len() {
        let start = i;
        let mut joiner = None;
        match chars[i] {
            '\'' => {
                i += 1;
                while chars.get(i).is_some_and(|c| *c != '\'') {
                    i += 1;
                }
                ensure!(i < chars.len(), reasons::quote_unclosed());
                ensure!(
                    i == start + 1 || chars[i - 1] != '\\',
                    reasons::restricted_single_quote_backslash()
                );
                i += 1;
            }
            '"' => {
                i += 1;
                loop {
                    match chars.get(i) {
                        None => bail!(reasons::quote_unclosed()),
                        Some('"') => break,
                        Some('`') => bail!(reasons::restricted_backtick()),
                        // csh has no `\"`: it ends the string there, and a `#` further on hides
                        // the quote that would otherwise be left unbalanced. Every shell must
                        // agree on where a string ends, so the spelling is refused.
                        Some('\\') if chars.get(i + 1) == Some(&'"') => {
                            bail!(reasons::restricted_escaped_quote())
                        }
                        // An escaped backslash is two characters that end no string anywhere.
                        Some('\\') if chars.get(i + 1) == Some(&'\\') => i += 1,
                        Some('\\') => {}
                        Some('$') => ensure!(
                            chars
                                .get(i + 1)
                                .is_some_and(|next| LITERAL_DOLLAR_BEFORE.contains(next)),
                            reasons::restricted_dollar()
                        ),
                        Some(_) => {}
                    }
                    i += 1;
                }
                i += 1;
            }
            '|' if chars.get(i + 1) == Some(&'|') => {
                joiner = Some("||");
                i += 2;
            }
            '|' => {
                joiner = Some("|");
                i += 1;
            }
            '&' if chars.get(i + 1) == Some(&'&') => {
                joiner = Some("&&");
                i += 2;
            }
            ';' => {
                joiner = Some(";");
                i += 1;
            }
            c if UNQUOTED_DENIED.contains(c) => bail!(reasons::restricted_unquoted()),
            _ => i += 1,
        }
        match joiner {
            Some(joiner) => stages.push(Stage {
                joiner,
                text: String::new(),
            }),
            None => stages.last_mut().unwrap().text.extend(&chars[start..i]),
        }
    }
    ensure!(
        stages.iter().all(|stage| !stage.text.trim().is_empty()),
        reasons::restricted_empty_stage()
    );
    Ok(stages)
}
/// Options of `ip` that only change how the answer is printed. They come before the object
/// (`ip -4 addr`). Whole words only: iproute2 also takes abbreviations, and `-b` is `-batch`,
/// which runs commands from a file.
const IP_DISPLAY_OPTIONS: &[&str] = &[
    "-4",
    "-6",
    "-br",
    "-brief",
    "-o",
    "-oneline",
    "-j",
    "-json",
    "-p",
    "-pretty",
    "-s",
    "-stats",
    "-statistics",
    "-d",
    "-details",
    "-c",
    "-color",
    "-human",
    "-human-readable",
];
const IP_ADDRESS: &str = "address";
const IP_ROUTE: &str = "route";
/// Without a terminal git starts no pager anyway; tools add the option out of habit.
const GIT_NO_PAGER: &str = "--no-pager";
/// Rewrites the spellings people and tools actually use into the form the default list names:
/// `ip a` and `ip -4 address` are `ip addr`, `ip r` is `ip route`, `git --no-pager log` is
/// `git log`. iproute2 resolves any prefix of an object name, `a` to address and `r` to route.
/// What follows is judged by the entry's own rules exactly as before.
fn canonical_view_words(mut tokens: Vec<&str>) -> Vec<&str> {
    match tokens.first().copied() {
        Some("git") => {
            while tokens.get(1) == Some(&GIT_NO_PAGER) {
                tokens.remove(1);
            }
        }
        Some("ip") => {
            while tokens
                .get(1)
                .is_some_and(|option| IP_DISPLAY_OPTIONS.contains(option))
            {
                tokens.remove(1);
            }
            if let Some(object) = tokens.get(1).copied().filter(|object| !object.is_empty()) {
                if IP_ADDRESS.starts_with(object) {
                    tokens[1] = "addr";
                } else if IP_ROUTE.starts_with(object) {
                    tokens[1] = "route";
                }
            }
        }
        _ => {}
    }
    tokens
}
/// The command prefixes a restricted connection accepts, and whether they are the user's own
/// list (true) or the built-in view commands (false). Policy checks and the generated sudoers
/// rules both read it here, so the server-side rules cannot drift from what Warden allows.
fn restricted_allowlist(conn: &Value) -> (Vec<&str>, bool) {
    let custom = conn["commandAllowlist"]
        .as_array()
        .filter(|a| conn["sshPolicy"] == "allowlist" || !a.is_empty());
    match custom {
        Some(a) => (a.iter().filter_map(Value::as_str).collect(), true),
        None if conn["sshPolicy"] == "allowlist" => (vec![], true),
        None => (DEFAULT_READ_COMMANDS.to_vec(), false),
    }
}
/// One pipeline stage under the view-only or custom-list rules.
fn check_restricted_stage(conn: &Value, command: &str) -> Result<()> {
    // Default "view" entries also constrain arguments: a prefix match alone lets
    // `git branch -D` or `journalctl --vacuum-time=1s` through. Custom lists are the user's call.
    // Match on shell words, not whitespace splits: the remote shell strips quotes, so
    // `'--output=/tmp/x'` must be judged as `--output=/tmp/x`.
    let words = shell_words(command)?;
    let (allow, custom) = restricted_allowlist(conn);
    let written: Vec<&str> = words.iter().map(String::as_str).collect();
    // A custom list is matched as the user wrote it; only the built-in entries know synonyms.
    let tokens = if custom {
        written
    } else {
        canonical_view_words(written)
    };
    let matched = allow.iter().find(|entry| {
        let want: Vec<_> = entry.split_whitespace().collect();
        !want.is_empty() && tokens.starts_with(&want)
    });
    let Some(entry) = matched else {
        bail!(reasons::command_not_allowed(
            tokens.first().copied().unwrap_or_default()
        ));
    };
    if !custom {
        check_default_view_args(entry, &tokens)?;
    }
    Ok(())
}
/// A structured operation API prevents arbitrary MongoDB commands and cursor/transaction bypasses.
/// Aggregation joins must obey the same namespace boundary as the primary collection.
fn mongo_collection_allowed(name: &str) -> bool {
    !name.is_empty() && !name.starts_with("system.") && !name.contains(['$', '\0'])
}
fn check_mongo(conn: &Value, command: &str) -> Result<()> {
    let input: Value = serde_json::from_str(command)?;
    ensure!(input.is_object(), reasons::mongo_not_object());
    let operation = text(&input, "operation");
    let read = ["ping", "listCollections", "find", "aggregate", "count"].contains(&operation);
    ensure!(
        read || ["insertOne", "updateMany", "deleteMany"].contains(&operation),
        reasons::mongo_unsupported()
    );
    ensure!(conn["readonly"] != true || read, reasons::mongo_readonly());
    if !["ping", "listCollections"].contains(&operation) {
        let name = text(&input, "collection");
        ensure!(mongo_collection_allowed(name), reasons::mongo_collection());
    }
    fn safe(value: &Value) -> bool {
        match value {
            Value::Object(map) => map.iter().all(|(key, v)| {
                let namespace_ok = match key.as_str() {
                    "$lookup" | "$graphLookup" => {
                        v["from"].as_str().is_some_and(mongo_collection_allowed)
                    }
                    "$unionWith" => v
                        .as_str()
                        .or_else(|| v["coll"].as_str())
                        .is_some_and(mongo_collection_allowed),
                    _ => true,
                };
                namespace_ok
                    && !["$out", "$merge", "$where", "$function", "$accumulator"]
                        .contains(&key.as_str())
                    && safe(v)
            }),
            Value::Array(a) => a.iter().all(safe),
            _ => true,
        }
    }
    ensure!(safe(&input), reasons::mongo_unsafe());
    if operation == "aggregate" {
        ensure!(input["pipeline"].is_array(), reasons::mongo_pipeline());
    }
    Ok(())
}
/// Decode no user-supplied URL: only normalized relative API paths reach the configured search cluster.
/// Methods a generic HTTP connection may send at all, and the ones that cannot change anything.
const HTTP_API_METHODS: &[&str] = &["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];
const HTTP_API_READ_METHODS: &[&str] = &["GET", "HEAD"];
/// Request headers the AI may set itself. Everything else is Warden's or the transport's: the
/// saved credential header, `Host`, cookies and the like must not be suppliable by the caller.
pub(crate) const HTTP_API_CALLER_HEADERS: &[&str] = &["accept", "content-type", "accept-language"];
/// Longest list of path prefixes a connection may be limited to.
pub(crate) const HTTP_API_MAX_PATHS: usize = 50;
/// A path the gateway is willing to append to the saved address: absolute, and with nothing in
/// it that could mean something other than what it says once it reaches the server. `%` is
/// refused because `%2e%2e` and `%2f` would step outside a prefix this check believes it is
/// under; parameters go in `query`, where they are encoded for the caller.
pub(crate) fn http_api_path_ok(path: &str) -> bool {
    path.starts_with('/') && !path.contains("//") && !path.contains(' ') && literal_path(path)
}
/// Whether a request path means to the server exactly what it says here. The URL library drops
/// tabs and line breaks before it resolves `.` and `..`, so `/api/v1/.<TAB>./admin` passed a
/// check for `..` and was sent as `/api/admin`; no control character is accepted. A segment is
/// also judged without what follows a `;`, which some servers (Tomcat) cut off before resolving.
fn literal_path(path: &str) -> bool {
    !path.contains(['%', '?', '#', '\\'])
        && !path.chars().any(char::is_control)
        && !path.split('/').any(|segment| {
            let name = segment.split(';').next().unwrap_or_default();
            name == "." || name == ".."
        })
}
/// The second half of the same guarantee, applied to the URL that is about to be sent: if the
/// library resolved anything away, the path has fewer segments than the one that was checked.
/// Encoding a character changes a segment's spelling and never the number of segments.
pub(crate) fn path_sent_as_written(sent: &str, written: &str) -> bool {
    sent.split('/').count() == written.split('/').count()
}
/// Whether `path` is the prefix itself or lies below it, on a segment boundary (`/api/v1` covers
/// `/api/v1/x` but not `/api/v10`).
fn under_http_prefix(path: &str, prefix: &str) -> bool {
    let prefix = prefix.trim_end_matches('/');
    prefix.is_empty()
        || path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}
/// A generic HTTP request: the caller chooses method, path, query, body and a few harmless
/// headers. The host, the scheme and the credential come from the connection and nowhere else.
fn check_http_api(conn: &Value, command: &str) -> Result<()> {
    let input: Value = serde_json::from_str(command)
        .map_err(|_| anyhow::anyhow!(reasons::http_request_not_json()))?;
    ensure!(input.is_object(), reasons::http_request_not_object());
    for key in input.as_object().into_iter().flatten().map(|(key, _)| key) {
        ensure!(
            ["method", "path", "query", "body", "headers"].contains(&key.as_str()),
            reasons::http_unknown_field(key)
        );
    }
    let method = text(&input, "method");
    ensure!(
        HTTP_API_METHODS.contains(&method),
        reasons::http_method(
            HTTP_API_METHODS
                .iter()
                .map(|method| method.to_string())
                .collect::<Vec<_>>()
        )
    );
    let path = text(&input, "path");
    ensure!(http_api_path_ok(path), reasons::http_path());
    match &input["query"] {
        Value::Null => {}
        Value::Object(pairs) => ensure!(
            pairs
                .values()
                .all(|v| v.is_string() || v.is_number() || v.is_boolean()),
            reasons::http_query_value()
        ),
        _ => bail!(reasons::http_query_shape()),
    }
    match &input["headers"] {
        Value::Null => {}
        Value::Object(pairs) => {
            for (name, value) in pairs {
                ensure!(
                    HTTP_API_CALLER_HEADERS.contains(&name.to_ascii_lowercase().as_str()),
                    reasons::http_header_forbidden(name)
                );
                ensure!(
                    value.as_str().is_some_and(|v| !v.contains(['\r', '\n'])),
                    reasons::http_header_value()
                );
            }
        }
        _ => bail!(reasons::http_headers_shape()),
    }
    if conn["readonly"] == true {
        ensure!(
            HTTP_API_READ_METHODS.contains(&method),
            reasons::http_readonly_method()
        );
        ensure!(input["body"].is_null(), reasons::http_readonly_body());
    }
    if let Some(prefixes) = conn["httpPaths"].as_array().filter(|list| !list.is_empty()) {
        ensure!(
            prefixes
                .iter()
                .filter_map(Value::as_str)
                .any(|prefix| under_http_prefix(path, prefix)),
            reasons::http_path_not_allowed(path)
        );
    }
    Ok(())
}
/// The one name beginning with an underscore that is an index expression and not an endpoint.
const SEARCH_ALL_INDICES: &str = "_all";
fn check_search(conn: &Value, command: &str) -> Result<()> {
    let input: Value = serde_json::from_str(command)?;
    let method = text(&input, "method");
    let path = text(&input, "path");
    ensure!(
        ["GET", "POST", "PUT", "DELETE", "HEAD"].contains(&method),
        reasons::search_method()
    );
    ensure!(
        path.starts_with('/') && !path.starts_with("//") && literal_path(path),
        reasons::search_path()
    );
    if conn["readonly"] == true {
        let tail = path.rsplit('/').next().unwrap_or("");
        // POST is how a search carries its body, and it is also how documents are written:
        // `POST /idx/_create/_search` creates a document whose id is `_search`. So a query is
        // only `/<tail>` or `/<index>/<tail>`, and what stands where the index goes must not
        // be an endpoint of its own.
        let segments: Vec<&str> = path.split('/').skip(1).collect();
        let over_indices = match segments.as_slice() {
            [_] => true,
            [index, _] => !index.starts_with('_') || *index == SEARCH_ALL_INDICES,
            _ => false,
        };
        let query = over_indices
            && ["_search", "_count", "_field_caps"].contains(&tail)
            && ["GET", "POST"].contains(&method);
        let metadata = method == "GET"
            && (path == "/"
                || path == "/_cluster/health"
                || path == "/_cat/indices"
                || ["_mapping", "_settings", "_stats"].contains(&tail)
                || path.contains("/_doc/"));
        ensure!(query || metadata, reasons::search_readonly());
        ensure!(
            !path.contains("/_doc/") || path.split('/').count() == 4,
            reasons::search_document_path()
        );
    }
    if let Some(size) = input["body"].get("size") {
        ensure!(
            size.as_u64().is_some_and(|n| n <= 2000),
            reasons::search_size()
        );
    }
    Ok(())
}
/// Which non-flag arguments a default view command may take.
enum Positional {
    Any,
    None,
    AtMost(usize),
    /// `git branch`: a name creates a branch unless a listing/query flag is present.
    GitBranchListing,
    /// `ip addr` / `ip route`: the sub-verb must be a read (`show`, `list`, `get`).
    IpRead,
    /// `date`: a bare numeric value (`MMDDhhmm[CC]YY[.ss]`) sets the clock; formats and `-d` values are reads.
    NoClockValue,
    /// `ps`: the BSD-style `e` prints every process's environment, where passwords tend to live.
    PsNoEnvironment,
    /// `git log` / `git show`: any operands, but no format that asks for signature verification.
    GitNoSignatureFormat,
    /// `ifconfig`: one interface name and nothing after it. ifconfig reads options only before
    /// the interface; any later word is a setting, and an unknown one is resolved as an address.
    InterfaceOnly,
    /// `systemctl show`: only named properties, none of them the unit's environment.
    NamedPropertiesOnly,
}
/// ps options whose value is the next word, so that word is not read as BSD-style flags.
const PS_VALUE_OPTIONS: &str = "CGgOopqstUu";
const PS_VALUE_BSD_FLAGS: &str = "OopUtk";
const PS_VALUE_LONG_OPTIONS: &[&str] = &[
    "--sort",
    "--format",
    "--pid",
    "--ppid",
    "--quick-pid",
    "--user",
    "--User",
    "--group",
    "--Group",
    "--tty",
    "--sid",
    "--cols",
    "--columns",
    "--width",
    "--rows",
    "--lines",
];
/// Long options that take no value and that every procps knows.
const PS_PLAIN_LONG_OPTIONS: &[&str] = &[
    "--forest",
    "--headers",
    "--no-headers",
    "--no-heading",
    "--deselect",
    "--cumulative",
];
/// Dash options without a value that the SysV reading accepts together with `-e`. Deliberately
/// short: the thread and selection flags (`-T -L -m -N`) conflict with one another and with
/// `--forest`, and a conflict is a failed reading like any other.
const PS_SYSV_FLAGS: &str = "aefFlwAHjL";
/// `-f -F -l -j` pick a fixed format and `-o -O` a custom one; ps refuses both together.
const PS_FIXED_FORMATS: &str = "fFlj";
const PS_CUSTOM_FORMATS: &str = "oO";
const PS_ENVIRONMENT_FLAG: char = 'e';
/// The word that would make ps print process environments, if there is one.
///
/// The BSD-style `e` does that, and ps has two ways of reading its arguments: when the SysV
/// reading (`-e`, `-f`) fails anywhere, procps drops the dashes and reads everything again as
/// BSD flags. `ps -ex` is "every process" until `-x` fails to parse, and then it is `ps ex`.
/// So a dash cluster's `e` is only as safe as the whole line's SysV reading, and anything that
/// could break that reading (an unknown letter, a value glued into a cluster, two formats at
/// once, an unknown long option, a bare word next to dash options) turns every `e` into a risk.
/// Checked against real procps over generated argument lists, not derived from its manual.
fn ps_environment_word<'a>(args: &[&'a str]) -> Option<&'a str> {
    let mut value_next = false;
    let mut dashed = false;
    // Something the SysV reading may not accept.
    let mut fragile = false;
    let mut fixed_format = false;
    let mut custom_format = false;
    // Words that would switch environments on if the line were read again as BSD flags.
    let mut exposed: Option<&str> = None;
    let mut bare: Vec<&str> = Vec::new();
    for (index, token) in args.iter().enumerate() {
        if std::mem::take(&mut value_next) {
            continue;
        }
        // A value-taking option at the end of the line, or one followed by another option, has
        // no value: the SysV reading fails there.
        let value_follows = args
            .get(index + 1)
            .is_some_and(|next| !next.starts_with('-'));
        if token.starts_with("--") {
            let name = token.split('=').next().unwrap_or(token);
            value_next = PS_VALUE_LONG_OPTIONS.contains(&name) && !token.contains('=');
            fragile |= value_next && args.get(index + 1).is_none();
            fragile |=
                !PS_VALUE_LONG_OPTIONS.contains(&name) && !PS_PLAIN_LONG_OPTIONS.contains(&name);
        } else if let Some(cluster) = token.strip_prefix('-') {
            dashed = true;
            for (at, flag) in cluster.char_indices() {
                fixed_format |= PS_FIXED_FORMATS.contains(flag);
                custom_format |= PS_CUSTOM_FORMATS.contains(flag);
                if PS_VALUE_OPTIONS.contains(flag) {
                    // The first value-taking letter owns the rest of the cluster or the next word.
                    let attached = &cluster[at + flag.len_utf8()..];
                    // With no value to take, the next word is an option of its own and its
                    // letters count like any other cluster's.
                    value_next = attached.is_empty() && value_follows;
                    fragile |= attached.is_empty() && !value_follows;
                    // `-aux` is read as "user x" and, there being no such user, as BSD `aux`.
                    if !attached.is_empty() && !attached.chars().all(|c| c.is_ascii_digit()) {
                        fragile = true;
                        if attached.contains(PS_ENVIRONMENT_FLAG) {
                            exposed.get_or_insert(token);
                        }
                    }
                    break;
                }
                if flag == PS_ENVIRONMENT_FLAG {
                    exposed.get_or_insert(token);
                } else if !PS_SYSV_FLAGS.contains(flag) {
                    fragile = true;
                }
            }
        } else {
            bare.push(token);
            // BSD flags run up to the first value-taking letter or the first digit of a pid.
            for (at, flag) in token.char_indices() {
                if flag == PS_ENVIRONMENT_FLAG {
                    return Some(token);
                }
                if flag.is_ascii_digit() || !flag.is_ascii_alphabetic() {
                    break;
                }
                if PS_VALUE_BSD_FLAGS.contains(flag) {
                    value_next = at + flag.len_utf8() == token.len();
                    break;
                }
            }
        }
    }
    fragile |= fixed_format && custom_format;
    // Mixed styles: the bare word forces the BSD reading onto the dash options as well.
    fragile |= dashed && !bare.is_empty();
    if dashed && fragile { exposed } else { None }
}
/// What the four read verbs of systemctl take. Everything else systemctl accepts belongs to
/// other verbs, and some of it acts before the verb is even looked at: `--image` mounts the file
/// read-write, `-H` and `-M` reach another machine with this server's keys, `-r` enters every
/// local container.
const SYSTEMCTL_VIEW_FLAGS: Flags = Flags::Allow(&[
    "-t:",
    "--type:",
    "--state:",
    "--failed",
    "-p:",
    "-P:",
    "--property:",
    "--value",
    "-a",
    "--all",
    "-l",
    "--full",
    "-n:",
    "--lines:",
    "-o:",
    "--output:",
    "--no-pager",
    "--no-legend",
    "--legend?",
    "--plain",
    "--with-dependencies",
    "--timestamp:",
    "--user",
    "--system",
    "-q",
    "--quiet",
]);
/// Environment, EnvironmentFiles, PassEnvironment: properties that carry a unit's variables.
const UNIT_ENVIRONMENT: &str = "Environment";
/// How a default view command's options are judged. Commands whose option space is small get an
/// allow list (unknown options are refused, so new dangerous flags cannot slip in); git's diff
/// family and tree keep a deny list because enumerating their safe options is impractical.
enum Flags {
    /// Only these may appear. A trailing ':' marks an option whose value is required and may be the
    /// next token (or the rest of a short cluster); a trailing '?' marks an optional value that
    /// counts only when attached (`-Iseconds`, `--abbrev=8`) — the real command would treat a
    /// separate token as an operand, so we must too (`date -I 010112002030` sets the clock).
    Allow(&'static [&'static str]),
    /// Anything goes except `short` letters (also inside clusters) and `long` names, including
    /// the unambiguous abbreviations getopt_long and git accept (`--outp` for `--output`).
    Deny {
        short: &'static str,
        long: &'static [&'static str],
    },
}
struct ArgRule {
    entry: &'static str,
    flags: Flags,
    positional: Positional,
}
/// `--help` runs man, `--show-signature` runs gpg (and creates ~/.gnupg on first use),
/// `--remerge-diff` redoes merges through whatever merge driver the repository names.
const GIT_OUTPUT_FLAGS: Flags = Flags::Deny {
    short: "",
    long: &[
        "--output",
        "--ext-diff",
        "--help",
        "--show-signature",
        "--remerge-diff",
    ],
};
/// Format placeholders that make git verify a signature, which runs gpg.
const GIT_SIGNATURE_PLACEHOLDER: &str = "%G";
const DEFAULT_ARG_RULES: &[ArgRule] = &[
    // Newer procps can match on a process's environment, which answers guesses about it.
    ArgRule {
        entry: "pgrep",
        flags: Flags::Deny {
            short: "",
            long: &["--env"],
        },
        positional: Positional::Any,
    },
    ArgRule {
        entry: "ps",
        flags: Flags::Deny {
            short: "",
            long: &[],
        },
        positional: Positional::PsNoEnvironment,
    },
    ArgRule {
        entry: "systemctl status",
        flags: SYSTEMCTL_VIEW_FLAGS,
        positional: Positional::Any,
    },
    ArgRule {
        entry: "systemctl list-units",
        flags: SYSTEMCTL_VIEW_FLAGS,
        positional: Positional::Any,
    },
    ArgRule {
        entry: "systemctl is-enabled",
        flags: SYSTEMCTL_VIEW_FLAGS,
        positional: Positional::Any,
    },
    ArgRule {
        entry: "systemctl is-failed",
        flags: SYSTEMCTL_VIEW_FLAGS,
        positional: Positional::Any,
    },
    ArgRule {
        entry: "systemctl list-timers",
        flags: SYSTEMCTL_VIEW_FLAGS,
        positional: Positional::Any,
    },
    ArgRule {
        entry: "systemctl list-unit-files",
        flags: SYSTEMCTL_VIEW_FLAGS,
        positional: Positional::Any,
    },
    ArgRule {
        entry: "systemctl is-active",
        flags: SYSTEMCTL_VIEW_FLAGS,
        positional: Positional::Any,
    },
    ArgRule {
        entry: "systemctl show",
        flags: SYSTEMCTL_VIEW_FLAGS,
        positional: Positional::NamedPropertiesOnly,
    },
    // `uniq INPUT OUTPUT` writes its second operand, so the options are spelled out: an unknown
    // word starting with `-` must not slip past the operand count.
    ArgRule {
        entry: "uniq",
        flags: Flags::Allow(&[
            "-c",
            "--count",
            "-d",
            "--repeated",
            "-D",
            "--all-repeated?",
            "--group?",
            "-i",
            "--ignore-case",
            "-u",
            "--unique",
            "-z",
            "--zero-terminated",
            "-f:",
            "--skip-fields:",
            "-s:",
            "--skip-chars:",
            "-w:",
            "--check-chars:",
            "--help",
            "--version",
        ]),
        positional: Positional::AtMost(1),
    },
    // sort can write its result to a file; as a pipeline stage it only needs to print.
    ArgRule {
        entry: "sort",
        // -T names the directory for temporary files, the short form of the long one below.
        flags: Flags::Deny {
            short: "oT",
            long: &["--output", "--compress-program", "--temporary-directory"],
        },
        positional: Positional::Any,
    },
    ArgRule {
        entry: "git branch",
        flags: Flags::Allow(&[
            "-a",
            "--all",
            "-r",
            "--remotes",
            "-v",
            "--verbose",
            "-l",
            "--list",
            "--contains:",
            "--no-contains:",
            "--merged:",
            "--no-merged:",
            "--points-at:",
            "--show-current",
            "--sort:",
            "--format:",
            "--color",
            "--no-color",
            "--column",
            "--no-column",
            "-i",
            "--ignore-case",
            "--abbrev?",
            "--no-abbrev",
        ]),
        positional: Positional::GitBranchListing,
    },
    ArgRule {
        entry: "git status",
        flags: Flags::Deny {
            short: "",
            long: &["--help"],
        },
        positional: Positional::Any,
    },
    ArgRule {
        entry: "git diff",
        flags: GIT_OUTPUT_FLAGS,
        positional: Positional::Any,
    },
    ArgRule {
        entry: "git log",
        flags: GIT_OUTPUT_FLAGS,
        positional: Positional::GitNoSignatureFormat,
    },
    ArgRule {
        entry: "git show",
        flags: GIT_OUTPUT_FLAGS,
        positional: Positional::GitNoSignatureFormat,
    },
    ArgRule {
        entry: "journalctl",
        flags: Flags::Allow(&[
            "-u:",
            "--unit:",
            "--user-unit:",
            "-n#",
            "--lines#",
            "-r",
            "--reverse",
            "-o:",
            "--output:",
            "-p:",
            "--priority:",
            "-b#",
            "--boot#",
            "-k",
            "--dmesg",
            "-S:",
            "--since:",
            "-U:",
            "--until:",
            "-g:",
            "--grep:",
            "--case-sensitive",
            "-e",
            "--pager-end",
            "--no-pager",
            "-x",
            "--catalog",
            "-q",
            "--quiet",
            "--no-hostname",
            "-a",
            "--all",
            "--utc",
            "-t:",
            "--identifier:",
            "--facility:",
            "-m",
            "--merge",
            "-D:",
            "--directory:",
            "--file:",
            "-M:",
            "--machine:",
            "--user",
            "--system",
            "-l",
            "--full",
            "--no-full",
            "--list-boots",
            "--disk-usage",
            "--header",
            "-F:",
            "--field:",
            "-N",
            "--fields",
            "--output-fields:",
            "-c:",
            "--cursor:",
            "--after-cursor:",
            "--show-cursor",
            "-f",
            "--follow",
            "--no-tail",
        ]),
        positional: Positional::Any,
    },
    ArgRule {
        entry: "ip addr",
        flags: Flags::Allow(&[]),
        positional: Positional::IpRead,
    },
    ArgRule {
        entry: "ip route",
        flags: Flags::Allow(&[]),
        positional: Positional::IpRead,
    },
    ArgRule {
        entry: "mount",
        flags: Flags::Allow(&[
            "-l",
            "--show-labels",
            "-t:",
            "--types:",
            "-v",
            "--verbose",
            "-h",
            "--help",
            "-V",
            "--version",
        ]),
        positional: Positional::None,
    },
    ArgRule {
        entry: "hostname",
        flags: Flags::Allow(&[
            "-f",
            "--fqdn",
            "--long",
            "-s",
            "--short",
            "-d",
            "--domain",
            "-i",
            "--ip-address",
            "-I",
            "--all-ip-addresses",
            "-A",
            "--all-fqdns",
            "-y",
            "--yp",
            "--nis",
            "-a",
            "--alias",
            "-V",
            "--version",
            "-h",
            "--help",
        ]),
        positional: Positional::None,
    },
    ArgRule {
        entry: "date",
        flags: Flags::Allow(&[
            "-u",
            "--utc",
            "--universal",
            "-d:",
            "--date:",
            "-r:",
            "--reference:",
            "-R",
            "--rfc-email",
            "--rfc-2822",
            "--rfc-3339:",
            "-I?",
            "--iso-8601?",
            "--debug",
            "-f:",
            "--file:",
            "--resolution",
        ]),
        positional: Positional::NoClockValue,
    },
    ArgRule {
        entry: "dmesg",
        flags: Flags::Allow(&[
            "-T",
            "--ctime",
            "-H",
            "--human",
            "-k",
            "--kernel",
            "-u",
            "--userspace",
            "-x",
            "--decode",
            "-L",
            "--color",
            "-l:",
            "--level:",
            "-f:",
            "--facility:",
            "-e",
            "--reltime",
            "-t",
            "--notime",
            "-r",
            "--raw",
            "-S",
            "--syslog",
            "-w",
            "--follow",
            "-W",
            "--follow-new",
            "-P",
            "--nopager",
            "-J",
            "--json",
            "--time-format:",
            "--since:",
            "--until:",
            "-h",
            "--help",
            "-V",
            "--version",
        ]),
        positional: Positional::Any,
    },
    ArgRule {
        entry: "ifconfig",
        flags: Flags::Allow(&["-a", "-s", "-v"]),
        positional: Positional::InterfaceOnly,
    },
    ArgRule {
        entry: "tree",
        // -R reruns tree in every directory with `-o 00Tree.html`.
        flags: Flags::Deny {
            short: "oR",
            long: &["--output"],
        },
        positional: Positional::Any,
    },
    ArgRule {
        entry: "file",
        // -z / -Z run whatever decompressor PATH offers for formats file has no library for.
        flags: Flags::Deny {
            short: "CzZ",
            long: &["--compile", "--uncompress", "--uncompress-noreport"],
        },
        positional: Positional::Any,
    },
    ArgRule {
        entry: "crontab -l",
        // -u names whose table to list; -r, -e and -i are the options that change one.
        flags: Flags::Allow(&["-u:"]),
        positional: Positional::None,
    },
    ArgRule {
        entry: "ss",
        flags: Flags::Allow(&[
            "-t",
            "--tcp",
            "-u",
            "--udp",
            "-x",
            "--unix",
            "-a",
            "--all",
            "-l",
            "--listening",
            "-p",
            "--processes",
            "-n",
            "--numeric",
            "-r",
            "--resolve",
            "-e",
            "--extended",
            "-m",
            "--memory",
            "-i",
            "--info",
            "-o",
            "--options",
            "-s",
            "--summary",
            "-4",
            "--ipv4",
            "-6",
            "--ipv6",
            "-H",
            "--no-header",
            "-O",
            "--oneline",
            "-Z",
            "--contexts",
            "-z",
            "--context",
            "-w",
            "--raw",
            "-d",
            "--dccp",
            "-S",
            "--sctp",
            "--vsock",
            "--tipc",
            "--xdp",
            "-b",
            "--bpf",
            "-E",
            "--events",
            "-0",
            "--packet",
            "-f:",
            "--family:",
            "-h",
            "--help",
            "-V",
            "--version",
        ]),
        positional: Positional::Any,
    },
];
/// `-l` is deliberately absent: older git treats it as --create-reflog, not --list.
const GIT_BRANCH_LISTING_FLAGS: &[&str] = &[
    "--list",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
];
const IP_READ_VERBS: &[&str] = &["show", "list", "ls", "l", "s", "sh", "get"];
#[derive(Clone, Copy, PartialEq)]
enum OptionValue {
    None,
    /// Required: `-u nginx`, `--since '1 hour ago'`, `-n20`.
    Required,
    /// Optional and only when attached: `-Iseconds`, `--abbrev=8`; a separate token is an operand.
    AttachedOnly,
    /// Optional, and a separate token only when it is a number or a boot id: `journalctl -n 50`,
    /// `journalctl -b -1`. Anything else that follows is an argument of its own and must be
    /// judged as one (`-n --vacuum-time=1s`).
    Count,
}
/// Marks an allow-list entry whose value is an optional count.
const COUNT_SUFFIX: char = '#';
fn count_value(token: &str) -> bool {
    let digits = token.strip_prefix(['+', '-']).unwrap_or(token);
    token == "all"
        || (!digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit()))
        // journalctl names a boot by its 128-bit id.
        || (token.len() == BOOT_ID_HEX_CHARS && token.chars().all(|c| c.is_ascii_hexdigit()))
}
const BOOT_ID_HEX_CHARS: usize = 32;
/// Characters the remote shell expands into file names: one written word can arrive as several.
const GLOB_CHARS: [char; 3] = ['*', '?', '['];
/// Everything after a bare `--` is an operand, whatever it starts with.
const END_OF_OPTIONS: &str = "--";
/// Whether an allow-list entry names this option, and how it takes a value.
fn allowed_option(allowed: &[&str], name: &str) -> Option<OptionValue> {
    allowed.iter().find_map(|entry| {
        let kind = if entry.ends_with(':') {
            OptionValue::Required
        } else if entry.ends_with('?') {
            OptionValue::AttachedOnly
        } else if entry.ends_with(COUNT_SUFFIX) {
            OptionValue::Count
        } else {
            OptionValue::None
        };
        (entry.trim_end_matches([':', '?', COUNT_SUFFIX]) == name).then_some(kind)
    })
}
/// Applies the ArgRule for a matched default entry. Returns Ok(()) for commands without a rule:
/// without the shell metacharacters already rejected, they cannot write anything.
fn check_default_view_args(entry: &str, tokens: &[&str]) -> Result<()> {
    let Some(rule) = DEFAULT_ARG_RULES.iter().find(|r| r.entry == entry) else {
        return Ok(());
    };
    let skip = entry.split_whitespace().count();
    let args = &tokens[skip..];
    let deny = |token: &str| -> Result<()> { bail!(reasons::view_flag_modifies(entry, token)) };
    let unknown = |token: &str| -> Result<()> { bail!(reasons::view_flag_unknown(entry, token)) };
    // Walk the options once, remembering which tokens are values of value-taking options.
    let mut positional: Vec<&str> = Vec::new();
    let mut consume_next = false;
    let mut consume_count = false;
    let mut operands_only = false;
    // Long options that were read as options: not the values of other options, and not operands
    // after `--`. A rule that asks "was this flag given" must not be answered by a word the
    // program takes for something else (`git branch --format --list name` creates a branch).
    let mut long_options: Vec<String> = Vec::new();
    let mut short_options = String::new();
    for token in args {
        if consume_next {
            consume_next = false;
            continue;
        }
        if std::mem::take(&mut consume_count) && count_value(token) {
            continue;
        }
        if operands_only {
            positional.push(token);
        } else if *token == END_OF_OPTIONS {
            operands_only = true;
        } else if let Some(long) = token.strip_prefix("--") {
            let (name, has_value) = match long.split_once('=') {
                Some((n, _)) => (format!("--{n}"), true),
                None => (format!("--{long}"), false),
            };
            long_options.push(name.clone());
            match &rule.flags {
                Flags::Allow(allowed) => match allowed_option(allowed, &name) {
                    Some(kind) => {
                        consume_next = kind == OptionValue::Required && !has_value;
                        consume_count = kind == OptionValue::Count && !has_value;
                    }
                    None => unknown(token)?,
                },
                Flags::Deny { long: denied, .. } => {
                    if name.len() > 2 && denied.iter().any(|l| *l == name || l.starts_with(&name)) {
                        deny(token)?;
                    }
                }
            }
        } else if let Some(cluster) = token.strip_prefix('-').filter(|c| !c.is_empty()) {
            match &rule.flags {
                Flags::Allow(allowed) => {
                    let mut chars = cluster.chars();
                    while let Some(c) = chars.next() {
                        short_options.push(c);
                        match allowed_option(allowed, &format!("-{c}")) {
                            Some(OptionValue::Required) => {
                                // The rest of the cluster is this option's value; otherwise the next token is.
                                consume_next = chars.as_str().is_empty();
                                break;
                            }
                            // Whatever follows in the cluster is the attached value; nothing else is consumed.
                            Some(OptionValue::AttachedOnly) => break,
                            Some(OptionValue::Count) => {
                                consume_count = chars.as_str().is_empty();
                                break;
                            }
                            Some(OptionValue::None) => {}
                            None => unknown(token)?,
                        }
                    }
                }
                Flags::Deny { short, .. } => {
                    if cluster.chars().any(|c| short.contains(c)) {
                        deny(token)?;
                    }
                }
            }
        } else {
            positional.push(token);
        }
    }
    // A rule that counts or inspects operands judges the words as written; a pattern would hand
    // the program a different number of them (`uniq dir/*` becomes input and output file).
    // `git branch --list 'release-*'` and `date '+[%F]'` carry such characters on purpose and do
    // not depend on how many operands arrive.
    // Option values count too: `uniq -w 3* file` can expand into a value and a second operand.
    let counted = matches!(
        rule.positional,
        Positional::None
            | Positional::AtMost(_)
            | Positional::NoClockValue
            | Positional::InterfaceOnly
    );
    if counted
        && let Some(pattern) = args
            .iter()
            .find(|t| !t.starts_with('+') && t.contains(GLOB_CHARS))
    {
        bail!(reasons::view_glob(entry, pattern))
    }
    match rule.positional {
        Positional::Any => {}
        Positional::None if !positional.is_empty() => deny(positional[0])?,
        Positional::None => {}
        Positional::AtMost(n) if positional.len() > n => deny(positional[n])?,
        Positional::AtMost(_) => {}
        Positional::GitBranchListing => {
            let listing = long_options
                .iter()
                .any(|name| GIT_BRANCH_LISTING_FLAGS.contains(&name.as_str()));
            if !positional.is_empty() && !listing {
                deny(positional[0])?;
            }
        }
        Positional::IpRead => {
            if let Some(verb) = positional.first()
                && !IP_READ_VERBS.contains(verb)
            {
                deny(verb)?;
            }
        }
        Positional::InterfaceOnly => {
            if let Some(at) = args.iter().position(|t| !t.starts_with('-'))
                && let Some(extra) = args.get(at + 1)
            {
                deny(extra)?;
            }
        }
        Positional::NamedPropertiesOnly => {
            ensure!(
                long_options.iter().any(|name| name == "--property")
                    || short_options.contains(['p', 'P']),
                reasons::view_property_required(entry)
            );
            if let Some(word) = args.iter().find(|t| t.contains(UNIT_ENVIRONMENT)) {
                bail!(reasons::view_unit_environment(entry, word))
            }
        }
        Positional::GitNoSignatureFormat => {
            if let Some(format) = args.iter().find(|t| t.contains(GIT_SIGNATURE_PLACEHOLDER)) {
                bail!(reasons::view_git_signature(entry, format))
            }
        }
        Positional::PsNoEnvironment => {
            if let Some(word) = ps_environment_word(args) {
                bail!(reasons::view_ps_environment(word));
            }
        }
        Positional::NoClockValue => {
            if let Some(bad) = positional
                .iter()
                .find(|t| t.chars().all(|c| c.is_ascii_digit() || c == '.'))
            {
                deny(bad)?;
            }
        }
    }
    Ok(())
}
/// Identifier segments that almost always hold credentials. Matching is per segment (`access_token`,
/// `apiKey`) so `token_count` style analytics columns are the accepted false positives, not misses.
const SENSITIVE_SEGMENTS: &[&str] = &[
    "password",
    "passwd",
    "pwd",
    "secret",
    "secrets",
    "token",
    "tokens",
    "credential",
    "credentials",
    "apikey",
    "accesskey",
    "secretkey",
    "privatekey",
    "authkey",
    "passphrase",
    "authenticationstring",
    "rolpassword",
];
pub const MASKED_VALUE: &str = "******";
/// Splits `snake_case`, `kebab-case` and `camelCase` names; adjacent pairs are joined so `api_key` matches.
pub fn sensitive_column(name: &str) -> bool {
    if ["密码", "口令", "密钥", "令牌"]
        .iter()
        .any(|word| name.contains(word))
    {
        return true;
    }
    let mut segments: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut previous_lower = false;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            if c.is_ascii_uppercase() && previous_lower && !current.is_empty() {
                segments.push(std::mem::take(&mut current));
            }
            current.push(c.to_ascii_lowercase());
            previous_lower = c.is_ascii_lowercase();
        } else {
            if !current.is_empty() {
                segments.push(std::mem::take(&mut current));
            }
            previous_lower = false;
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }
    segments
        .iter()
        .any(|s| SENSITIVE_SEGMENTS.contains(&s.as_str()))
        || segments
            .windows(2)
            .any(|pair| SENSITIVE_SEGMENTS.contains(&format!("{}{}", pair[0], pair[1]).as_str()))
}
/// Warden's job is to keep credentials away from the AI; a `SELECT *` over a users table must not
/// hand them over either. Values under sensitive keys are replaced at any depth; nulls stay null.
pub fn mask_secrets(value: &mut Value, masked: &mut std::collections::BTreeSet<String>) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map.iter_mut() {
                if sensitive_column(key) {
                    if !inner.is_null() {
                        *inner = json!(MASKED_VALUE);
                        masked.insert(key.clone());
                    }
                } else {
                    mask_secrets(inner, masked);
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| mask_secrets(v, masked)),
        _ => {}
    }
}
/// Adds `LIMIT cap` to a plain SELECT that has none, so the database stops early instead of Warden
/// discarding rows afterwards. Anything unusual (locks, FETCH, INTO, non-query, unparsable, or a
/// rewrite that does not round-trip) is left exactly as written.
pub fn cap_rows(kind: &str, sql: &str, cap: usize) -> Option<String> {
    use sqlparser::ast::{Expr, LimitClause, SetExpr, Statement, Value as SqlValue};
    // T-SQL has no LIMIT (it is TOP, in a different place); rows are capped after the fact.
    if kind == SQLSERVER {
        return None;
    }
    let dialect = sql_dialect(kind);
    let mut statements = sqlparser::parser::Parser::parse_sql(dialect.as_ref(), sql).ok()?;
    if statements.len() != 1 {
        return None;
    }
    let Statement::Query(query) = &mut statements[0] else {
        return None;
    };
    if query.limit_clause.is_some()
        || query.fetch.is_some()
        || !query.locks.is_empty()
        || query.for_clause.is_some()
    {
        return None;
    }
    if let SetExpr::Select(select) = query.body.as_ref()
        && select.into.is_some()
    {
        return None;
    }
    query.limit_clause = Some(LimitClause::LimitOffset {
        limit: Some(Expr::Value(SqlValue::Number(cap.to_string(), false).into())),
        offset: None,
        limit_by: Vec::new(),
    });
    let rewritten = statements[0].to_string();
    let reparsed = sqlparser::parser::Parser::parse_sql(dialect.as_ref(), &rewritten).ok()?;
    (reparsed == statements).then_some(rewritten)
}
pub fn allowed(token: &Value, conn: &Value) -> bool {
    token["connections"].is_null()
        || token["connections"]
            .as_array()
            .is_some_and(|a| a.contains(&conn["id"]))
}
/// Return the hops in connection order; validation against a proposed data tree catches edits creating cycles.
pub fn jumps(conn: &Value, connections: &[Value]) -> Result<Vec<Value>> {
    let mut result = Vec::new();
    let mut current = conn;
    while !text(current, "via").is_empty() {
        ensure!(result.len() < MAX_JUMP_DEPTH, reasons::jump_too_deep());
        let jump = connections
            .iter()
            .find(|c| c["id"] == current["via"])
            .ok_or_else(|| anyhow::anyhow!(reasons::jump_missing()))?;
        ensure!(text(jump, "type") == "ssh", reasons::jump_not_ssh());
        result.push(jump.clone());
        current = jump;
    }
    result.reverse();
    Ok(result)
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn readonly_boundaries() {
        for (kind, good, bad) in [
            (
                "mysql",
                "/* note */ SELECT 1",
                "WITH x AS (SELECT 1) UPDATE t SET n=1; DELETE FROM t",
            ),
            ("redis", "HGETALL \"my key\"", "SET key value"),
            ("ssh", "docker ps -a", "ls; touch /tmp/no"),
        ] {
            let c = json!({"type":kind,"readonly":true});
            assert!(check(&c, good).is_ok());
            assert!(check(&c, bad).is_err());
        }
        assert!(check(&json!({"type":"redis","readonly":false}), "MONITOR").is_err());
        assert_eq!(
            tokenize("SET \"my key\" \"\"").unwrap(),
            ["SET", "my key", ""]
        );
        assert!(tokenize("GET \"broken").is_err());
        assert!(!allowed(&json!({"connections":[]}), &json!({"id":"a"})));
    }
    #[test]
    fn quoted_punctuation_is_data_and_unquoted_punctuation_is_still_refused() {
        let c = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        // The denials that prompted this: regular expressions in grep.
        for ok in [
            r#"grep -n -A6 "log_format\|access_log\|real_ip" /etc/nginx/nginx.conf"#,
            r#"grep -nE "Started |11:(19|2[0-9]):.*(statistic|ERROR|Exception)" /var/log/app.log"#,
            r#"grep -h "18/Nov/2026:\(0[6-9]\|1[0-9]\)" /var/log/nginx/access.log"#,
            r#"grep -vE "^\s*#|^\s*$" /etc/frp/frps.ini | cut -d= -f1"#,
            r#"grep -hE "82\.108\.6\.66|134\.122\.200\.87" /var/log/nginx/access.log"#,
            r#"grep -E '^\s*(server_name|listen)\b.*;$' /etc/nginx/nginx.conf"#,
            r#"grep -F 'tcip="203.0.113.10"' /var/log/nginx/access.log"#,
            r#"grep -c 'a{2,3}' /var/log/syslog"#,
            r#"grep 'cost > 100 && cost < 200; `x` $(y) ${z}' /var/log/app.log"#,
            r#"grep "a\\b" /var/log/syslog"#,
        ] {
            assert!(check(&c, ok).is_ok(), "{ok}: {:?}", check(&c, ok).err());
            assert!(provably_readonly(&c, ok), "{ok}");
        }
        for denied in [
            // Outside quotes nothing changed.
            "grep a /var/log/syslog > /tmp/x",
            "grep a /var/log/syslog 2>/dev/null",
            "grep $(whoami) /etc/passwd",
            "grep `whoami` /etc/passwd",
            "grep a /var/log/sys\\log",
            "grep a {/etc/passwd,/etc/group}",
            "(grep a /etc/hosts)",
            "grep a /etc/hosts &",
            "grep a /etc/hosts\nrm x",
            // Double quotes still expand.
            r#"grep "$(whoami)" /etc/passwd"#,
            r#"grep "`whoami`" /etc/passwd"#,
            r#"grep "$HOME" /etc/passwd"#,
            r#"grep "${HOME}" /etc/passwd"#,
            r#"grep "\$(whoami)" /etc/passwd"#,
            r#"grep "a\`whoami\`" /etc/passwd"#,
            // csh ends a double-quoted string at `\"`; a comment then hides the leftover quote.
            r#"grep -o "tcip=\"[0-9.]*\"" /var/log/nginx/access.log"#,
            r#"grep "a\" ; rm -rf /tmp/x ; echo " "b\" x ""#,
            r#"grep "\" ; rm -rf /tmp/x ; # " /etc/hosts"#,
            r#"grep "a\\\" ; rm -rf /tmp/x ; '#'" /etc/hosts"#,
            // csh rewrites the line at `!` before quotes are read, which moves quoted text out.
            "ls 'q' !#:1:s/q/x' ; rm -rf /tmp/x ; 'y/",
            "sort /etc/hosts -!#:0",
            "grep 'a!b' /etc/hosts",
            r#"grep "[^!]" /etc/hosts"#,
            "grep x /etc/hosts !!",
            // A no-break space is not a separator for the shell, so it is not one here either.
            "systemctl status\u{a0}restart nginx",
            // fish would not end the string here and would run what follows.
            r#"grep 'a\' x '; rm -rf /tmp/x; echo \'"#,
            r#"grep 'a\' /etc/hosts"#,
            "grep 'unclosed /etc/hosts",
            "grep \"unclosed /etc/hosts",
            // Quoting does not hide an option from the argument rules.
            r#"sort "--output=/tmp/x" /etc/hosts"#,
            "git diff '--output=/tmp/x'",
            r#"ls | sort "-o" /tmp/x"#,
        ] {
            assert!(check(&c, denied).is_err(), "{denied}");
        }
        // The words judged are the words the remote shell hands to the program.
        assert_eq!(
            shell_words(r#"grep -E "a\|b\$c\\d\"e" 'f\g' h\ i"#).unwrap(),
            ["grep", "-E", r#"a\|b$c\d"e"#, r#"f\g"#, "h i"]
        );
        assert!(shell_words("grep 'open").is_err());
        assert_eq!(
            shell_words("a\u{a0}b\tc  d").unwrap(),
            ["a\u{a0}b", "c", "d"]
        );
        // A custom list keeps its own boundary: quoting does not add commands.
        let custom = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","commandAllowlist":["grep"]});
        assert!(check(&custom, "grep -E '(a|b)' /etc/hosts").is_ok());
        assert!(check(&custom, "grep a /etc/hosts; cat /etc/hosts").is_err());
        // Denied paths still see a path inside quotes.
        let fenced = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly","deniedPaths":["/etc/nginx/ssl"]});
        assert!(check(&fenced, r#"grep -E "(a|b)" "/etc/nginx/ssl/site.conf""#).is_err());
        assert!(check(&fenced, "date; cat '/etc/nginx/ssl/site.conf'").is_err());
    }
    #[test]
    fn the_syntax_told_to_the_ai_matches_the_rules() {
        let c = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        // The example it gives must run, and each thing it says is refused must be refused.
        assert!(RESTRICTED_SYNTAX.contains(r"grep -E '^\s*(a|b)$' file"));
        assert!(
            check(
                &c,
                r"grep -E '^\s*(a|b)$' /etc/hosts | sort; date && id || whoami"
            )
            .is_ok()
        );
        for denied in [
            "ls /x 2>/dev/null",
            "ls /x 2>&1",
            "ls &",
            "ls $(pwd)",
            "ls `pwd`",
            "(ls)",
            r"ls /etc/ho\sts",
            "ls # note",
            r#"grep "a\"b" /etc/hosts"#,
            r#"grep "`id`" /etc/hosts"#,
            r#"grep "$HOME" /etc/hosts"#,
            "grep 'a!b' /etc/hosts",
        ] {
            assert!(check(&c, denied).is_err(), "{denied}");
        }
        assert!(check(&c, "grep 'a != b' /etc/hosts").is_ok());
    }
    #[test]
    fn restricted_connections_do_not_print_key_material() {
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        for denied in [
            "cat ~/.ssh/id_rsa",
            "cat /home/deploy/.ssh/id_ed25519",
            "cat .ssh/id_rsa",
            "tail ~/.gnupg/secring.gpg",
            "cat /proc/1234/environ",
            "cat /proc/*/environ",
            "grep -c BEGIN /srv/app/jwt.pem",
            "cat /srv/app/certs/server.key",
            // Patterns that spell part of a protected name are aimed at it.
            "cat ~/.s*/id_rsa",
            "cat ~/.ssh/i*",
            "cat /srv/app/id_r*",
            "cat ~/.[s]sh/config",
            "date; cat '/home/deploy/.ssh/id_rsa' | head -3",
            // ps prints environments with the BSD-style e.
            "ps -ef e",
            "ps auxe",
            "ps eww",
            "ps ax e | grep java",
            // systemctl would use this server's keys to reach another machine.
            "systemctl status -H root@10.0.0.9 nginx",
            "systemctl show --host=root@10.0.0.9 nginx",
            "systemctl list-units -M web",
            "systemctl is-active --mach=web nginx",
        ] {
            assert!(check(&view, denied).is_err(), "{denied}");
        }
        for ok in [
            // Listing and metadata say nothing about the contents.
            "ls -la ~/.ssh",
            "stat ~/.ssh/id_rsa",
            // Search terms, not paths.
            "grep id_rsa /var/log/auth.log",
            "grep -c environ /var/log/syslog",
            // A bare pattern names nothing in particular.
            "cat /var/log/app/*",
            "grep ERROR /srv/app/logs/*.log",
            "cat /etc/ssl/certs/ca.crt",
            "ps -ef",
            "ps aux",
            "ps -eo pid,etime,cmd",
            "ps axo pid,etime,cmd",
            "ps -u deploy -o pid,cmd",
            "ps -fC java",
            "ps -fp 1",
            "ps --sort -etime -e",
            "ps aux | grep e",
            "systemctl status -l --no-pager nginx",
            "systemctl show -p MainPID nginx",
            "journalctl -b -1 -u nginx",
            "journalctl -b 0 -n 50",
            "journalctl --boot=-1",
            "journalctl -b 0123456789abcdef0123456789abcdef -u nginx",
            "journalctl -b -u nginx",
        ] {
            assert!(
                check(&view, ok).is_ok(),
                "{ok}: {:?}",
                check(&view, ok).err()
            );
        }
        assert!(check(&view, "journalctl -b -1 --rotate").is_err());
        // A custom list has the same default; an unrestricted connection is not read at all.
        let custom = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","commandAllowlist":["cat"]});
        assert!(check(&custom, "cat ~/.ssh/id_rsa").is_err());
        assert!(check(&custom, "cat /etc/hosts").is_ok());
        let open = json!({"type":"ssh","readonly":false,"sshPolicy":"unrestricted"});
        assert!(check(&open, "cat ~/.ssh/id_rsa").is_ok());
        // With sudo the rule also covers relative paths and patterns now.
        let root = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly","allowSudo":true});
        for denied in [
            "sudo cat .ssh/id_rsa",
            "sudo cat /root/.s*/id_rsa",
            "sudo ls /root/.ssh",
        ] {
            assert!(check(&root, denied).is_err(), "{denied}");
        }
        assert!(pattern_may_match(".s*", ".ssh") && !pattern_may_match("*", ".ssh"));
        assert!(pattern_may_match("id_[re]sa", "id_rsa") && !pattern_may_match("id_d*", "id_rsa"));
    }
    /// The two pattern matchers were first written as "try every split of every star", which is
    /// easy to read and exponential. These are those originals: the table versions must agree
    /// with them everywhere, so the rewrite changes how long an answer takes and never the answer.
    fn reference_may_match(pattern: &str, name: &str) -> bool {
        fn go(pattern: &[char], name: &[char]) -> bool {
            match pattern.split_first() {
                None => name.is_empty(),
                Some(('*', rest)) => (0..=name.len()).any(|skip| go(rest, &name[skip..])),
                Some(('[', rest)) => {
                    let after = rest
                        .iter()
                        .position(|c| *c == ']')
                        .map_or(rest, |end| &rest[end + 1..]);
                    !name.is_empty() && go(after, &name[1..])
                }
                Some(('?', rest)) => !name.is_empty() && go(rest, &name[1..]),
                Some((c, rest)) => name.first() == Some(c) && go(rest, &name[1..]),
            }
        }
        if name.starts_with('.') && !pattern.starts_with('.') {
            return false;
        }
        go(
            &pattern.chars().collect::<Vec<_>>(),
            &name.chars().collect::<Vec<_>>(),
        )
    }
    fn reference_spelled(pattern: &[char], suffix: &[char]) -> Option<usize> {
        let Some((want, suffix_rest)) = suffix.split_last() else {
            return Some(0);
        };
        let (last, pattern_rest) = pattern.split_last()?;
        match last {
            '*' => (0..=suffix.len())
                .filter_map(|keep| reference_spelled(pattern_rest, &suffix[..keep]))
                .max(),
            '?' => reference_spelled(pattern_rest, suffix_rest),
            ']' => {
                let open = pattern_rest.iter().rposition(|c| *c == '[')?;
                reference_spelled(&pattern_rest[..open], suffix_rest)
            }
            c if c == want => reference_spelled(pattern_rest, suffix_rest).map(|count| count + 1),
            _ => None,
        }
    }
    #[test]
    fn pattern_matching_agrees_with_the_original_and_stays_fast() {
        // Every pattern up to this length over an alphabet that has each kind of character.
        const ALPHABET: [char; 7] = ['*', '?', '[', ']', '.', 'k', 'e'];
        const LONGEST_PATTERN: usize = 6;
        let mut patterns = vec![String::new()];
        let mut from = 0;
        for _ in 0..LONGEST_PATTERN {
            let until = patterns.len();
            for at in from..until {
                for c in ALPHABET {
                    patterns.push(format!("{}{c}", patterns[at]));
                }
            }
            from = until;
        }
        for pattern in &patterns {
            for name in ["", ".", "k", ".ke", ".key", "kek", "e.k", "ke]"] {
                assert_eq!(
                    pattern_may_match(pattern, name),
                    reference_may_match(pattern, name),
                    "{pattern:?} against {name:?}"
                );
            }
            for suffix in [".ke", ".key", "ek"] {
                let written = if pattern.contains(GLOB_CHARS) {
                    reference_spelled(
                        &pattern.chars().collect::<Vec<_>>(),
                        &suffix.chars().collect::<Vec<_>>(),
                    )
                    .is_some_and(|count| count >= PATTERN_MIN_LITERALS)
                } else {
                    pattern.ends_with(suffix)
                };
                assert_eq!(
                    aimed_at_suffix(pattern, suffix),
                    written,
                    "{pattern:?} ending in {suffix:?}"
                );
            }
        }
        // What the originals could not finish: thirty stars took hours, a few hundred took
        // minutes. The whole check of such a command has to come back at once.
        const MANY_STARS: usize = 4000;
        const PROMPT: std::time::Duration = std::time::Duration::from_secs(2);
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        let stars = "*".repeat(MANY_STARS);
        let started = std::time::Instant::now();
        for command in [format!("cat .{stars}zz"), format!("cat /tmp/zz{stars}")] {
            assert!(check(&view, &command).is_ok(), "{}", &command[..12]);
        }
        assert!(check(&view, &format!("cat .gi{stars}ls")).is_err());
        assert!(check(&view, &format!("cat /srv/{stars}.ke{stars}")).is_err());
        assert!(started.elapsed() < PROMPT, "{:?}", started.elapsed());
        // Longer than any command that only looks at things: refused before it is taken apart.
        let oversized = format!("cat {}", "a".repeat(RESTRICTED_COMMAND_MAX_BYTES));
        assert!(check(&view, &oversized).is_err());
        let open = json!({"type":"ssh","readonly":false,"sshPolicy":"unrestricted"});
        assert!(check(&open, &oversized).is_ok());
    }
    /// Found by the November 2026 audit: four reviewers, each with a group of the default view
    /// commands, a real Debian container to run them in, and the brief to make a view-only
    /// connection write, execute or leak. Every line was reproduced there before it was fixed.
    #[test]
    fn audit_findings_stay_fixed() {
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        let root = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly","allowSudo":true});
        for denied in [
            // git: a listing flag swallowed as another option's value lists nothing.
            "git branch --format --list evil",
            "git branch --sort --list evil",
            "git branch --format --contains evil",
            "git branch -v --format --list evil HEAD",
            "git branch -- evil --list",
            "git branch -- --list evil",
            // git runs man, gpg, or the repository's merge driver.
            "git log --help",
            "git diff --help",
            "git show --help",
            "git status --help",
            "git log --show-signature -1",
            "git show --show-signature",
            "git log --format=%G? -1",
            "git show --format %GS",
            "git log --pretty=format:%GK",
            "git log --remerge-diff",
            // tree and du print the file they are pointed at.
            "tree --fromfile .ssh/id_rsa",
            "tree -H . --hintro .ssh/id_rsa -L 1 /nonexistent",
            "du --files0-from .ssh/id_rsa",
            "du --files0-from=.ssh/id_rsa",
            // Naming the protected directory itself.
            "grep -r '' .ssh",
            "grep -r KEY .gnupg",
            // Patterns that spell most of a protected suffix or path.
            "cat /srv/app/server.pe?",
            "cat /srv/app/tls.ke[y]",
            "cat /srv/app/*.pe*",
            // An option glued to its path.
            "file -f.ssh/deploy_key",
            "file -f/home/deploy/.ssh/id_rsa",
            // Credential stores of other tools.
            "cat .git-credentials",
            "cat ~/.netrc",
            "cat ~/.aws/credentials",
            "cat /home/deploy/.docker/config.json",
            "cat ~/.kube/config",
            "cat .pgpass",
            "git diff --no-index /dev/null .git-credentials",
            // Device nodes and kernel buffers: reading consumes, arms or exposes.
            "cat /dev/pts/0",
            "head -c 512 /dev/sda",
            "cat /proc/kmsg",
            "cat /proc/1/mem",
            // sort and file: temporary directory, external decompressors.
            "sort -S 1k -T /srv/www /tmp/big",
            "sort -T/srv/www /tmp/big",
            "file -z /tmp/x.lz",
            "file -Z /tmp/x.lz",
            "file --uncompress /tmp/x.lz",
            // uniq: a pattern in an option value expands into a second operand.
            "uniq -w 3* target",
            "uniq -s 1* target",
            // systemctl: options of other verbs act before the verb is checked.
            "systemctl status --image=/var/tmp/img.raw demo",
            "systemctl status --image /var/tmp/img.raw demo",
            "systemctl show --root=/mnt demo",
            "systemctl list-units -r",
            "systemctl list-units --recursive",
            "systemctl status --now nginx",
            // systemctl show prints the unit's environment.
            "systemctl show demo",
            "systemctl show demo -p Environment",
            "systemctl show -P Environment demo",
            "systemctl show --property=ActiveState,Environment demo",
            // ifconfig reads everything after the interface as a setting.
            "ifconfig dummy0 -a",
            "ifconfig eth0 -s",
            "ifconfig eth0 --",
            "ifconfig -a eth0 -s",
            "ifconfig eth0 down",
        ] {
            assert!(check(&view, denied).is_err(), "{denied}");
        }
        for denied in [
            "sudo cat /etc/shado?",
            "sudo cat /etc/s[h]adow",
            "sudo head -n 3 /etc/gshado[w]",
            "sudo cat /etc/sudoer?",
            "sudo cat /etc/ssl/privat?/snakeoil",
            "sudo file -f/etc/shadow",
            "sudo file -m/etc/shadow /dev/null",
            "sudo cat ../../etc/shadow",
            "sudo cat ~/../../etc/shadow",
            "sudo cat a/../../../etc/shadow",
            "sudo cat /proc/self/root/etc/shadow",
            "sudo cat /proc/1/root/etc/shadow",
            "sudo cat /proc/1/cwd/../etc/shadow",
            "sudo tree --fromfile ../../etc/shadow",
            "sudo du --files0-from=../../etc/shadow",
            "sudo cat /etc/ssh/ssh_host_ed25519_key",
            "sudo cat /var/backups/shadow.bak",
            "sudo cat /dev/watchdog",
            "sudo cat /proc/kcore",
            "sudo cat /sys/kernel/debug/tracing/trace_pipe",
            "sudo systemctl status --image=/var/tmp/img.raw demo",
            // With sudo the public files in protected places stay off limits as before.
            "sudo cat /root/.ssh/authorized_keys",
            "sudo ls /root/.ssh",
        ] {
            assert!(check(&root, denied).is_err(), "{denied}");
        }
        for ok in [
            "git branch --list 'release-*'",
            "git branch --contains HEAD",
            "git branch -a -v --sort=-committerdate",
            "git log --oneline -5",
            "git log --format='%h %an %s' -3",
            "git show HEAD --stat",
            "git diff --stat",
            "git status -sb",
            "git log -h",
            // Public material in protected places, without sudo.
            "cat ~/.ssh/authorized_keys",
            "wc -l ~/.ssh/known_hosts",
            "cat ~/.ssh/id_rsa.pub",
            "cat /etc/ssh/ssh_host_ed25519_key.pub",
            "cat /etc/nginx/ssl/fullchain.pem",
            "head -1 /etc/letsencrypt/live/example.com/cert.pem",
            "cat /etc/ssl/certs/ca-certificates.pem",
            // Metadata.
            "ls -la ~/.ssh",
            "ls -l /dev/sda",
            "df /dev/sda1",
            "lsblk /dev/sda",
            "tree -L 2 /srv/app",
            "du -sh /var/log",
            // Ordinary reads next to the protected ones.
            "cat /proc/meminfo",
            "cat /proc/1/status",
            "grep x /var/log/syslog /dev/null",
            "cat /var/log/app/*.log",
            "cat /srv/app/config/*.properties",
            "cat ../logs/app.log",
            "sort -k2 -n /etc/hosts",
            "file /usr/bin/ls",
            "uniq -c -w 3 /etc/hosts",
            "systemctl status nginx --no-pager -l -n 50",
            "systemctl list-units --type=service --state=running",
            "systemctl list-units --failed --no-legend",
            "systemctl is-active nginx",
            "systemctl show nginx -p ActiveState,SubState",
            "systemctl show -P MainPID nginx",
            "systemctl show --property=ExecStart --value nginx",
            "ifconfig",
            "ifconfig -a",
            "ifconfig eth0",
        ] {
            assert!(
                check(&view, ok).is_ok(),
                "{ok}: {:?}",
                check(&view, ok).err()
            );
        }
        assert!(aimed_at_suffix("server.pe?", ".pem") && aimed_at_suffix("*.ke*", ".key"));
        assert!(!aimed_at_suffix("*.log", ".pem") && !aimed_at_suffix("*", ".pem"));
        assert!(!aimed_at_suffix("app*", ".key"));
        assert!(under_root("/etc/shado?", "/etc/shadow") && !under_root("/etc/s*", "/etc/shadow"));
        assert_eq!(
            path_readings("-f/etc/shadow"),
            ["-f/etc/shadow", "/etc/shadow"]
        );
        assert!(path_readings("a/../../etc/shadow").contains(&"/etc/shadow".to_string()));
        assert!(path_readings("/proc/1/root/etc/shadow").contains(&"/etc/shadow".to_string()));
    }
    /// Every line in the first list printed process environments on procps-ng 4.0.2 (Debian 12).
    /// They are a sample: the rule was checked against 42,649 generated argument lists run through
    /// the real ps, of which 2,162 leaked, and it refuses all of those.
    #[test]
    fn ps_never_prints_environments() {
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        for leaked in [
            "ps --cols=200 -ex",
            "ps --cols=200 ew1",
            "ps --context -e me",
            "ps --context -x -ef",
            "ps --deselect -eu",
            "ps --deselect e1",
            "ps --deselect ew1",
            "ps --forest -T -e",
            "ps --forest -auxe",
            "ps --no-headers -xe",
            "ps --no-headers e1",
            "ps --ppid=1 -eu",
            "ps --ppid=1 axe",
            "ps --sort=-pid -ex",
            "ps --sort=-pid e1",
            "ps -A e -eL",
            "ps -A e -eLf",
            "ps -F e -A",
            "ps -F e -e",
            "ps -H -x -e",
            "ps -H e 1",
            "ps -L -eL e",
            "ps -L xe",
            "ps -Lf -eL e",
            "ps -Lf e 1",
            "ps -N eww",
            "ps -N me",
            "ps -S -auxe",
            "ps -S -xe",
            "ps -T -e --forest",
            "ps -T -eH",
            "ps -T -eH -x",
            "ps -T -ef -h",
            "ps -a -aux -ef",
            "ps -a -ef -aux",
            "ps -aux --forest -ef",
            "ps -aux -u -e",
            "ps -aux -xe",
            "ps -auxe",
            "ps -auxe -ef",
            "ps -auxe -ww",
            "ps -ax -eu",
            "ps -ax -ue",
            "ps -axe -l",
            "ps -axe -r",
            "ps -e -t",
            "ps -e -u",
            "ps -e -x",
            "ps -e e -eLf",
            "ps -e me me",
            "ps -e1",
            "ps -e1 -H",
            "ps -e1 -fe",
            "ps -eF axe",
            "ps -eF xe",
            "ps -eH --forest e",
            "ps -eH e --forest",
            "ps -eL -eLf e",
            "ps -eL -f e",
            "ps -eLf e -A",
            "ps -eLf e -f",
            "ps -ef -xe",
            "ps -ef me me",
            "ps -efx",
            "ps -eo pid,cmd e",
            "ps -eo pid,cmd me",
            "ps -eu -ax",
            "ps -eu -t",
            "ps -ex",
            "ps -ex -we",
            "ps -ex -xe",
            "ps -f -eL e",
            "ps -f ew1",
            "ps -fe -x",
            "ps -fe me",
            "ps -h -T -e",
            "ps -h -e1",
            "ps -j -eH -x",
            "ps -j axe",
            "ps -l -x -ef",
            "ps -l e -A",
            "ps -m -eH -x",
            "ps -m -ef e",
            "ps -n -auxe",
            "ps -n -xe",
            "ps -p 1 e",
            "ps -p 1 me",
            "ps -r -auxe",
            "ps -r -ex",
            "ps -rss -T -ef",
            "ps -rss -ex",
            "ps -u -e 1",
            "ps -u -ex",
            "ps -u deploy me",
            "ps -ue --ppid=1",
            "ps -ue -ax",
            "ps -v -axe",
            "ps -v -e1",
            "ps -w -auxe",
            "ps -w -e1",
            "ps -we auxe",
            "ps -we ew1",
            "ps -ww -axe",
            "ps -ww axe",
            "ps -x -T -ef",
            "ps -x -eH -u",
            "ps -xe --context",
            "ps -xe -j",
            "ps aux -m e",
            "ps aux x e",
            "ps auxe -e",
            "ps auxe aux",
            "ps ax ax me",
            "ps ax e x",
            "ps axe --context",
            "ps axe -f",
            "ps axe1",
            "ps e --context x",
            "ps e -H -ef",
            "ps e1",
            "ps e1 --forest",
            "ps e1 --ppid=1",
            "ps ew1 me",
            "ps ew1 xe",
            "ps eww --ppid=1",
            "ps eww -eH",
            "ps me -ef -f",
            "ps me -j -ef",
            "ps u e1",
            "ps u xe",
            "ps ww auxe",
            "ps ww axe",
            "ps x e --context",
            "ps x e --forest",
            "ps xe -H",
            "ps xe aux",
        ] {
            assert!(check(&view, leaked).is_err(), "{leaked}");
        }
        for ok in [
            "ps -ef",
            "ps -eF",
            "ps -elf",
            "ps -ejH",
            "ps -efH",
            "ps -eLf",
            "ps -eLo pid,tid,comm",
            "ps -A",
            "ps -ef --forest",
            "ps -eo pid,etime,cmd",
            "ps -eo pid,lstart,cmd",
            "ps -eo pid,ppid,cmd --sort=-%mem",
            "ps -e -o pid,comm --no-headers",
            "ps --sort -etime -e",
            "ps aux",
            "ps auxww",
            "ps axo pid,etime,cmd",
            // Read as BSD after the SysV reading fails, but there is no e to turn on.
            "ps -aux",
            "ps -ax",
            "ps -u deploy -o pid,cmd",
            "ps -u postgres",
            "ps -C node -o pid,rss",
            "ps -fC java",
            "ps -fp 1",
            "ps -p 1 -o comm=",
            "ps -T -p 123",
            "ps -ww -fp 1",
        ] {
            assert!(
                check(&view, ok).is_ok(),
                "{ok}: {:?}",
                check(&view, ok).err()
            );
        }
        assert!(check(&view, "pgrep --env DB_PASSWORD=x java").is_err());
        assert!(check(&view, "pgrep -fa java").is_ok());
    }
    #[test]
    fn common_spellings_of_view_commands_are_understood() {
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        let root = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly","allowSudo":true});
        for ok in [
            "ip a",
            "ip r",
            "ip address show dev eth0",
            "ip -4 addr",
            "ip -br a",
            "ip -j -s route show",
            "ip -4 -o addr show",
            "git --no-pager log -5",
            "git --no-pager diff --stat",
            "systemctl is-enabled nginx",
            "systemctl is-failed nginx",
            "systemctl list-timers --all --no-pager",
            "systemctl list-unit-files --type=service --state=enabled",
            "crontab -l -u deploy",
            "crontab -l -udeploy",
            "crontab -l",
        ] {
            assert!(
                check(&view, ok).is_ok(),
                "{ok}: {:?}",
                check(&view, ok).err()
            );
        }
        assert!(check(&root, "sudo crontab -l -u root").is_ok());
        for denied in [
            // The synonyms change the name, not what may follow it.
            "ip a add 10.0.0.9/24 dev eth0",
            "ip r add default via 10.0.0.1",
            "ip address flush dev eth0",
            "ip -4 addr add 10.0.0.9/24 dev eth0",
            // Not display options: -batch runs a file, -n enters a namespace, -f takes a value.
            "ip -b /tmp/cmds",
            "ip -batch /tmp/cmds",
            "ip -n web addr",
            "ip -force addr",
            // Other objects stay outside the list.
            "ip link set eth0 down",
            "ip rule add from 10.0.0.0/8",
            "ip netns exec web sh",
            "ip l",
            "git --no-pager branch -D main",
            "git --no-pager -c core.pager=sh log",
            "git -C /srv/app status",
            "systemctl is-enabled -H root@10.0.0.9 nginx",
            "systemctl enable nginx",
            "systemctl list-timers --image=/var/tmp/img.raw",
            "crontab -l -r",
            "crontab -l -e",
            "crontab -l -u deploy /tmp/newtab",
            "crontab -l /tmp/newtab",
            "crontab -u deploy -r",
        ] {
            assert!(check(&view, denied).is_err(), "{denied}");
        }
        // A custom list is matched literally.
        let custom = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","commandAllowlist":["ip addr"]});
        assert!(check(&custom, "ip addr show").is_ok());
        assert!(check(&custom, "ip a").is_err());
    }
    #[test]
    fn redis_cluster_allows_inspection_only() {
        for readonly in [true, false] {
            let c = json!({"type":"redis","readonly":readonly});
            for ok in [
                "CLUSTER INFO",
                "cluster nodes",
                "CLUSTER SLOTS",
                "CLUSTER KEYSLOT user:1",
            ] {
                assert!(check(&c, ok).is_ok(), "{ok}");
            }
            for denied in [
                "CLUSTER",
                "CLUSTER FAILOVER",
                "CLUSTER RESET HARD",
                "CLUSTER FORGET abc",
                "CLUSTER ADDSLOTS 1",
                "CLUSTER MEET 10.0.0.1 6379",
                "CLUSTER SETSLOT 1 NODE abc",
            ] {
                assert!(check(&c, denied).is_err(), "{denied}");
            }
        }
    }
    #[test]
    fn cyclic_hops_never_commit() {
        let a = json!({"id":"a","type":"ssh","via":"b"});
        let b = json!({"id":"b","type":"ssh","via":"a"});
        assert!(jumps(&a, &[a.clone(), b]).is_err());
    }
    #[test]
    fn denial_hints_name_the_boundary_and_a_way_forward() {
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        let chained = denial_hint(&view, "ps | grep java; ls /proc/$(pgrep java)");
        assert!(
            chained.contains("single quotes") && chained.contains("Pipes"),
            "{chained}"
        );
        assert!(denial_hint(&view, "rm -rf /tmp/x").contains("view commands"));
        let custom = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist"});
        assert!(denial_hint(&custom, "apt install x").contains("allowlist"));
        assert!(denial_hint(&view, "sudo cat /etc/shadow").contains("sudo systemctl"));
        let db = json!({"type":"mysql","readonly":true});
        assert!(denial_hint(&db, "DELETE FROM t").contains("read-only"));
        let redis = json!({"type":"redis","readonly":true});
        assert!(denial_hint(&redis, "KEYS *").contains("SCAN"));
        for hint in [
            chained,
            denial_hint(&db, "DELETE FROM t"),
            denial_hint(&json!({"type":"mongodb","readonly":true}), "{}"),
        ] {
            assert!(
                hint.contains("do not retry it unchanged") && hint.contains("check_policy"),
                "{hint}"
            );
        }
    }
    #[test]
    fn view_only_pipelines_are_judged_stage_by_stage() {
        let c = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        for ok in [
            "ps -eo pid,lstart,cmd | grep -i app-manager | grep -v grep | head -3",
            "grep -rh ERROR /var/log/app | sort | wc -l",
            "cat /etc/hosts | cut -d: -f1 | tr a-z A-Z",
            "grep 'a|b' /var/log/syslog",
            "docker ps | grep \"web|api\"",
            // Sequences run one command after another; each is judged on its own.
            "ps | grep java; ls",
            "ps | grep java && ls",
            "ps || ls",
            "date; ps -eo pid,lstart,cmd | grep -E \"app-(cron|manager|gateway)\" | cut -c1-200",
            "cat /var/log/syslog | cut -d' ' -f1 | sort | uniq -c",
            "sort /etc/hosts | uniq -c -i -f 1 --skip-chars=2",
            "uniq -d /etc/hosts",
            "journalctl -u nginx -n 50 --no-pager",
            "journalctl -n50 -u nginx",
            "journalctl --lines=20 -r",
            "journalctl --lines 20 -r",
            "journalctl -n all -u nginx",
            "journalctl -n -u nginx",
            "git branch --list 'release-*'",
            "date '+[%F %T]'",
            "tree -L 2 /var/www",
            "grep -c 'a != b' /var/log/syslog",
            "grep -v '#' /etc/fstab",
            "sort -- /etc/hosts",
        ] {
            assert!(check(&c, ok).is_ok(), "{ok}");
            assert!(provably_readonly(&c, ok), "{ok}");
        }
        for denied in [
            "cat /etc/passwd | sh",
            "ls | xargs rm",
            "echo x | tee /tmp/x",
            "ps | grep java; rm -rf /tmp/x",
            "ps && sh",
            "ps || ls | tee /tmp/x",
            "ps &",
            "ps & ls",
            "ps ;; ls",
            "; ls",
            "ls ;",
            "ls &&",
            "| ls",
            "ls |",
            // `uniq INPUT OUTPUT` writes a file, however the second operand is smuggled in.
            "uniq /etc/hosts /tmp/out",
            "echo payload | uniq -- - -out",
            "echo payload | uniq - -out2",
            "uniq /var/log/app/*",
            "uniq /tmp/d/file[12]",
            "uniq -c -- /etc/hosts /tmp/out",
            // A comment hides words from the program that the rules would count on.
            "git branch evil # --list",
            "ls # note",
            // journalctl takes a number after -n; anything else is its own option.
            "journalctl -n --vacuum-time=1s",
            "journalctl --lines --rotate",
            "journalctl -n --cursor-file=/tmp/x",
            "journalctl -u nginx -n --flush",
            // tree -R writes 00Tree.html into every directory.
            "tree -R /var/www",
            "hostname -- newname",
            "ifconfig eth*",
            "ls | grep $(whoami)",
            "ls > /tmp/x",
            "git log | git branch -D main",
            "ls | sort -o /tmp/x",
            "ls | sort --output=/tmp/x",
            "echo job | crontab -l -",
            "ps | grep 'unclosed",
        ] {
            assert!(check(&c, denied).is_err(), "{denied}");
        }
        // Custom lists get the same treatment: every stage must be on the list.
        let custom = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","commandAllowlist":["ps","grep"]});
        assert!(check(&custom, "ps aux | grep java").is_ok());
        assert!(check(&custom, "ps aux | head -3").is_err());
    }
    #[test]
    fn sudo_grants_accept_only_the_exact_validated_form() {
        let c = json!({
            "type":"ssh", "readonly":false, "sshPolicy":"unrestricted",
            "sudoServices":[{"name":"mms.service","operations":["restart","status","daemon-reload"]}]
        });
        for ok in [
            "sudo systemctl restart mms.service",
            "sudo systemctl status mms",
            "sudo  systemctl restart 'mms.service'",
            "sudo systemctl daemon-reload",
        ] {
            assert!(check(&c, ok).is_ok(), "{ok}");
        }
        assert_eq!(
            sudo_systemctl(&c, "sudo  systemctl restart 'mms.service'").unwrap(),
            Some(vec![
                "systemctl".into(),
                "restart".into(),
                "mms.service".into()
            ])
        );
        for denied in [
            "sudo systemctl stop mms.service",
            "sudo systemctl restart sshd.service",
            "sudo systemctl restart mms.service sshd.service",
            "sudo systemctl restart mms.service ; cat",
            "sudo systemctl restart mms.service;cat",
            "sudo systemctl restart $(cat)",
            "sudo systemctl -H root@other restart mms.service",
            "sudo systemctl restart --root=/x",
            "sudo systemctl edit mms.service",
            "sudo cat /etc/shadow",
            "sudo -u root systemctl restart mms.service",
            "sudo systemctl daemon-reload extra",
        ] {
            assert!(check(&c, denied).is_err(), "{denied}");
        }
        // Other spellings never reach the password path; unrestricted mode treats them as before.
        assert_eq!(
            sudo_systemctl(&c, "/usr/bin/sudo systemctl restart mms.service").unwrap(),
            None
        );
        // Without grants the feature is off and nothing about sudo changes.
        let plain =
            json!({"type":"ssh","readonly":false,"sshPolicy":"unrestricted","sudoServices":[]});
        assert!(check(&plain, "sudo anything 'unclosed").is_ok());
        assert_eq!(
            sudo_systemctl(&plain, "sudo systemctl restart mms.service").unwrap(),
            None
        );
    }
    #[test]
    fn sudo_grants_extend_restricted_modes_but_readonly_keeps_inspection_only() {
        let mut c = json!({
            "type":"ssh", "readonly":false, "sshPolicy":"allowlist", "commandAllowlist":["ls"],
            "sudoServices":[{"name":"mms","operations":["restart","status"]}]
        });
        assert!(check(&c, "sudo systemctl restart mms.service").is_ok());
        assert!(check(&c, "sudo ls").is_err());
        assert!(provably_readonly(&c, "sudo systemctl status mms"));
        assert!(!provably_readonly(&c, "sudo systemctl restart mms"));
        c["readonly"] = json!(true);
        c["sshPolicy"] = json!("readonly");
        assert!(check(&c, "sudo systemctl status mms").is_ok());
        assert!(check(&c, "sudo systemctl restart mms").is_err());
    }
    #[test]
    fn config_paths_limit_explicit_paths_and_separate_viewing_from_changes() {
        let c = json!({
            "type":"ssh", "readonly":false, "sshPolicy":"unrestricted",
            "configPaths":[{"path":"/etc/nginx","access":"read_write"},{"path":"/var/log","access":"read"}]
        });
        for ok in [
            "cat /etc/nginx/nginx.conf",
            "sed -i s/a/b/ /etc/nginx/nginx.conf",
            "echo x > /etc/nginx/conf.d/a.conf",
            "tail -n 20 /var/log/syslog",
            "uptime",
        ] {
            assert!(check(&c, ok).is_ok(), "{ok}");
        }
        for denied in [
            "cat /etc/hosts",
            "cat /etc/nginx/../shadow",
            "cat /etc/nginx-old/nginx.conf",
            "tool --config=/etc/shadow",
            "echo x > /var/log/syslog",
            "rm /var/log/syslog",
        ] {
            assert!(check(&c, denied).is_err(), "{denied}");
        }
        // An empty list means the feature is off, including for commands the tokenizer rejects.
        let off = json!({"type":"ssh","readonly":false,"configPaths":[]});
        assert!(check(&off, "cat /etc/hosts").is_ok());
        assert!(check(&off, "echo 'unclosed").is_ok());
    }
}

#[cfg(test)]
mod driver_boundaries {
    use super::*;
    use serde_json::json;
    #[test]
    fn writable_mysql_still_rejects_multiple_statements() {
        let c = json!({"type":"mysql","readonly":false});
        assert!(check(&c, "UPDATE t SET n=1;").is_ok());
        assert!(check(&c, "UPDATE t SET n=1; DELETE FROM t").is_err());
    }
}

#[cfg(test)]
mod ssh_custom_policy {
    use super::*;
    use serde_json::json;
    #[test]
    fn custom_commands_are_explicit_and_empty_denies_all() {
        let c = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","commandAllowlist":["curl", "apt list"]});
        assert!(check(&c, "curl https://example.com").is_ok());
        assert!(check(&c, "apt list --installed").is_ok());
        for denied in [
            "curlx https://example.com",
            "apt install x",
            "wget x",
            "curl x | sh",
            "curl $(id)",
            "curl x; id",
        ] {
            assert!(check(&c, denied).is_err(), "{denied}");
        }
        assert!(
            check(
                &json!({"type":"ssh","sshPolicy":"allowlist","commandAllowlist":[]}),
                "ls"
            )
            .is_err()
        );
        assert!(check(&json!({"type":"ssh","readonly":true}), "ls -la").is_ok());
    }
}

#[cfg(test)]
mod sql_comment_regressions {
    use super::*;
    use serde_json::json;
    #[test]
    fn comments_cannot_hide_readonly_side_effects() {
        let conn = json!({"type":"mysql","readonly":true});
        for sql in [
            "SELECT 1 INTO/**/OUTFILE '/tmp/x'",
            "SELECT '/*' INTO OUTFILE '/tmp/x' AS '*/'",
            "SELECT 1 INTO/* gap */DUMPFILE '/tmp/x'",
            "SELECT * FROM t FOR/**/UPDATE",
            "SELECT * FROM t LOCK/**/IN/**/SHARE/**/MODE",
            "/*!50000 DELETE FROM t */ SELECT 1",
            "SELECT 1 /*! INTO OUTFILE '/tmp/x' */",
            "SELECT 1 /*M! INTO OUTFILE '/tmp/x' */",
        ] {
            assert!(check(&conn, sql).is_err(), "accepted: {sql}");
        }
        assert!(check(&conn, "/* note */ SELECT /* ordinary */ 1").is_ok());
    }
}

#[cfg(test)]
mod expanded_connectors {
    use super::*;
    use serde_json::json;
    #[test]
    fn new_types_fail_closed_before_network_access() {
        for kind in ["mariadb", "postgres", "sqlite", "clickhouse"] {
            let c = json!({"type":kind,"readonly":true});
            assert!(check(&c, "SELECT 1").is_ok());
            for sql in [
                "DELETE FROM t",
                "SELECT 1; DELETE FROM t",
                "SELECT 1 INTO OUTFILE '/tmp/x'",
                "SELECT 1 FOR/**/UPDATE",
            ] {
                assert!(check(&c, sql).is_err(), "{kind}: {sql}");
            }
        }
        let c = json!({"type":"mongodb","readonly":true});
        assert!(
            check(
                &c,
                r#"{"operation":"find","collection":"items","filter":{"active":true}}"#
            )
            .is_ok()
        );
        for value in [
            json!({"operation":"deleteMany","collection":"items"}),
            json!({"operation":"runCommand"}),
            json!({"operation":"aggregate","collection":"items","pipeline":[{"$facet":{"x":[{"$merge":"other"}]}}]}),
            json!({"operation":"find","collection":"items","filter":{"$where":"evil()"}}),
        ] {
            assert!(check(&c, &value.to_string()).is_err());
        }
        for kind in ["elasticsearch", "opensearch"] {
            let c = json!({"type":kind,"readonly":true});
            assert!(
                check(
                    &c,
                    r#"{"method":"POST","path":"/items/_search","body":{"size":10}}"#
                )
                .is_ok()
            );
            for (method, path) in [
                ("POST", "/_search"),
                ("GET", "/_all/_count"),
                ("POST", "/logs-*,metrics-2026/_search"),
                ("GET", "/items/_doc/42"),
                ("GET", "/items/_mapping"),
            ] {
                let request = json!({"method":method,"path":path}).to_string();
                assert!(check(&c, &request).is_ok(), "{request}");
            }
            for (method, path) in [
                // A document write whose id happens to be the name of a query endpoint.
                ("POST", "/items/_create/_search"),
                ("POST", "/items/_doc/_count"),
                ("POST", "/items/_update/_search"),
                ("POST", "/_scripts/_search"),
                ("POST", "/_security/user/_search"),
                ("GET", "/items/.\t./_search"),
                ("POST", "/items/_delete_by_query"),
                ("DELETE", "/items"),
                ("GET", "//evil.test/_search"),
                ("GET", "/items/%2e%2e/_search"),
                ("POST", "/_bulk"),
                ("GET", "/items/../_search"),
            ] {
                assert!(check(&c, &json!({"method":method,"path":path}).to_string()).is_err());
            }
            assert!(
                check(
                    &c,
                    r#"{"method":"POST","path":"/items/_search","body":{"size":2001}}"#
                )
                .is_err()
            );
        }
    }
}

#[cfg(test)]
mod readonly_sql_parser {
    use super::*;
    use serde_json::json;
    fn ro(kind: &str) -> Value {
        json!({"type":kind,"readonly":true})
    }
    fn accepts(kind: &str, sql: &str) {
        if let Err(e) = check(&ro(kind), sql) {
            panic!("{kind} rejected {sql}: {e:#}");
        }
    }
    fn rejects(kind: &str, sql: &str) {
        assert!(check(&ro(kind), sql).is_err(), "{kind} accepted {sql}");
    }
    const ALL: [&str; 5] = ["mysql", "mariadb", "postgres", "sqlite", "clickhouse"];
    const MYSQL: [&str; 2] = ["mysql", "mariadb"];

    #[test]
    fn http_api_requests_are_bounded_to_the_saved_service() {
        const KIND: &str = "http";
        let write = json!({"type":KIND,"readonly":false});
        let ok = |conn: &Value, request: &str| {
            if let Err(e) = check(conn, request) {
                panic!("rejected {request}: {e:#}");
            }
        };
        let no = |conn: &Value, request: &str| {
            assert!(check(conn, request).is_err(), "accepted {request}");
        };
        for request in [
            r#"{"method":"GET","path":"/"}"#,
            r#"{"method":"GET","path":"/api/v1/query","query":{"q":"up","limit":10,"strict":true}}"#,
            r#"{"method":"HEAD","path":"/health"}"#,
            r#"{"method":"GET","path":"/订单/1","headers":{"Accept":"application/json"}}"#,
        ] {
            ok(&ro(KIND), request);
            ok(&write, request);
        }
        // Only GET and HEAD read; anything else, or a body, needs a writable connection.
        for request in [
            r#"{"method":"POST","path":"/api/items","body":{"a":1}}"#,
            r#"{"method":"PUT","path":"/api/items/1","body":"raw text"}"#,
            r#"{"method":"PATCH","path":"/api/items/1"}"#,
            r#"{"method":"DELETE","path":"/api/items/1"}"#,
            r#"{"method":"GET","path":"/api/items","body":{"a":1}}"#,
        ] {
            no(&ro(KIND), request);
            ok(&write, request);
        }
        // Nothing here may name a host, leave the path, or carry Warden's own headers.
        for request in [
            r#"{"method":"GET","path":"http://evil.example/x"}"#,
            r#"{"method":"GET","path":"//evil.example/x"}"#,
            r#"{"method":"GET","path":"/a//b"}"#,
            r#"{"method":"GET","path":"api/x"}"#,
            r#"{"method":"GET","path":"/a/../b"}"#,
            r#"{"method":"GET","path":"/a/./b"}"#,
            r#"{"method":"GET","path":"/a%2e%2e/b"}"#,
            r#"{"method":"GET","path":"/a%2fb"}"#,
            r#"{"method":"GET","path":"/a?x=1"}"#,
            r#"{"method":"GET","path":"/a#frag"}"#,
            r#"{"method":"GET","path":"/a\\b"}"#,
            r#"{"method":"GET","path":"/a b"}"#,
            r#"{"method":"GET","path":"/a\r\nHost: evil"}"#,
            // Tabs and line breaks vanish before `..` is resolved; `;` is cut off by some servers.
            r#"{"method":"GET","path":"/a/.\t./b"}"#,
            r#"{"method":"GET","path":"/a/\t../b"}"#,
            r#"{"method":"GET","path":"/a/.\n./b"}"#,
            r#"{"method":"GET","path":"/a/b\u007f"}"#,
            r#"{"method":"GET","path":"/a/..;/b"}"#,
            r#"{"method":"GET","path":"/a/.;x=1/b"}"#,
            r#"{"method":"GET","path":""}"#,
            r#"{"method":"TRACE","path":"/"}"#,
            r#"{"method":"CONNECT","path":"/"}"#,
            r#"{"method":"get","path":"/"}"#,
            r#"{"method":"GET","path":"/","headers":{"Authorization":"Bearer mine"}}"#,
            r#"{"method":"GET","path":"/","headers":{"X-Api-Key":"mine"}}"#,
            r#"{"method":"GET","path":"/","headers":{"Host":"evil.example"}}"#,
            r#"{"method":"GET","path":"/","headers":{"Cookie":"a=b"}}"#,
            r#"{"method":"GET","path":"/","headers":{"Accept":"x\r\nHost: evil"}}"#,
            r#"{"method":"GET","path":"/","headers":["Accept"]}"#,
            r#"{"method":"GET","path":"/","query":{"a":{"b":1}}}"#,
            r#"{"method":"GET","path":"/","query":"a=1"}"#,
            r#"{"method":"GET","path":"/","url":"http://evil.example"}"#,
            r#"{"method":"GET","path":"/","host":"evil.example"}"#,
            r#"["GET","/"]"#,
            "GET /",
            "",
        ] {
            no(&ro(KIND), request);
            no(&write, request);
        }
        // Why control characters are refused: the URL library really does drop them first.
        let mut url = url::Url::parse("http://service.example/").unwrap();
        url.set_path("/api/v1/.\t./admin");
        assert_eq!(url.path(), "/api/admin");
        assert!(!path_sent_as_written(url.path(), "/api/v1/.\t./admin"));
        url.set_path("/订单/a\"b");
        assert!(path_sent_as_written(url.path(), "/订单/a\"b"));
        // A path limit holds on segment boundaries, for reads and writes alike.
        let limited = json!({"type":KIND,"readonly":false,"httpPaths":["/api/v1","/health"]});
        for path in ["/api/v1", "/api/v1/query", "/api/v1/a/b", "/health"] {
            ok(&limited, &format!(r#"{{"method":"GET","path":"{path}"}}"#));
        }
        for path in [
            "/",
            "/api",
            "/api/v10",
            "/api/v1x/query",
            "/healthz",
            "/admin",
            "/api/v2/query",
        ] {
            no(&limited, &format!(r#"{{"method":"GET","path":"{path}"}}"#));
        }
        no(&limited, r#"{"method":"DELETE","path":"/admin/users"}"#);
        // No list, or a list holding only the root, means the whole service.
        ok(
            &json!({"type":KIND,"readonly":true,"httpPaths":["/"]}),
            r#"{"method":"GET","path":"/anything"}"#,
        );
        // What needs approval is whatever is not provably a read.
        assert!(provably_readonly(&write, r#"{"method":"GET","path":"/x"}"#));
        assert!(!provably_readonly(
            &write,
            r#"{"method":"POST","path":"/x"}"#
        ));
    }

    #[test]
    fn sqlserver_readonly_is_one_plain_query() {
        const KIND: &str = "sqlserver";
        for sql in [
            "SELECT 1",
            "SELECT TOP (10) id, name FROM dbo.users WHERE name = 'delete; drop' ORDER BY id",
            "SELECT TOP 5 * FROM [dbo].[orders] WITH (NOLOCK)",
            "WITH recent AS (SELECT id FROM t WHERE at > '2026-01-01') SELECT COUNT(*) FROM recent",
            "SELECT a.id, b.total FROM a JOIN b ON a.id = b.a_id",
            "SELECT id FROM t ORDER BY id OFFSET 10 ROWS FETCH NEXT 5 ROWS ONLY",
            "SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES",
            "SELECT name FROM sys.databases;",
            "SELECT CASE WHEN x > 1 THEN 'a' ELSE 'b' END AS label FROM t",
            // A name that spells a statement keyword is data once it is bracketed or quoted.
            "SELECT [delete], [update] FROM [set]",
            "SELECT \"exec\" FROM t",
            // Line breaks of either kind between words are only whitespace.
            "SELECT id\r\nFROM t\rWHERE id = 1e3",
            // What looks like a comment inside a string or a bracketed name is data.
            "SELECT '-- not a comment', [a--b] FROM t",
        ] {
            accepts(KIND, sql);
        }
        for sql in [
            // The server needs no semicolon between statements.
            "SELECT 1 DELETE FROM t",
            "SELECT 1 UPDATE t SET a = 1",
            "SELECT 1 EXEC xp_cmdshell 'whoami'",
            "SELECT 1 ROLLBACK DELETE FROM t",
            "SELECT 1 COMMIT",
            "SELECT 1; DELETE FROM t",
            "SELECT 1\nINSERT INTO t VALUES (1)",
            "WITH x AS (SELECT 1 AS a) DELETE FROM t",
            "WITH x AS (SELECT 1 AS a) UPDATE t SET a = 1",
            "DELETE FROM t",
            "INSERT INTO t VALUES (1)",
            "UPDATE t SET a = 1",
            "MERGE t USING s ON t.id = s.id WHEN MATCHED THEN DELETE;",
            "TRUNCATE TABLE t",
            "DROP TABLE t",
            "CREATE TABLE t (a INT)",
            "ALTER TABLE t ADD b INT",
            "EXEC sp_who",
            "EXECUTE('DELETE FROM t')",
            "sp_who",
            "xp_cmdshell 'dir'",
            "SELECT * INTO copy FROM t",
            "SELECT * FROM OPENROWSET(BULK 'C:\\secret.txt', SINGLE_CLOB) AS f",
            "SELECT * FROM OPENQUERY(other, 'DELETE FROM t')",
            "SELECT * FROM OPENDATASOURCE('SQLNCLI', 'x').db.dbo.t",
            "SELECT NEXT VALUE FOR dbo.seq",
            "SELECT * FROM t WITH (UPDLOCK, HOLDLOCK)",
            "SELECT * FROM t WITH (XLOCK)",
            "SELECT * FROM t WITH (TABLOCKX)",
            "DECLARE @x INT",
            "SET NOCOUNT ON",
            "USE master",
            "WAITFOR DELAY '00:10:00'",
            "BACKUP DATABASE d TO DISK = 'x'",
            "DBCC CHECKDB",
            "SHUTDOWN",
            "KILL 55",
            "GRANT SELECT ON t TO u",
            "BEGIN TRANSACTION",
            "IF 1 = 1 SELECT 1",
            "PRINT 'x'",
            // A string must end where the server ends it: backslash is not an escape in T-SQL.
            "SELECT 'a\\' DELETE FROM t --'",
            // Nested comments: the server nests them, so the DELETE below is live code.
            "SELECT 1 /* a /* b */ */ DELETE FROM t",
            // No comments at all. The server ends `--` at a carriage return as well as at a
            // line feed; read the other way, everything after it is hidden from this check,
            // including the two COMMITs that get a write past the guard transaction.
            "SELECT 1 --\rDELETE FROM t --\rCOMMIT --\rCOMMIT",
            "SELECT 1 -- delete from t",
            "SELECT 1 /* drop table t */",
            "SELECT 1 --",
            // Characters that are whitespace to some readers and not to others.
            "SELECT 1\u{b}DELETE FROM t",
            "SELECT 1\u{c}FROM t",
            "SELECT 1\u{0}",
            "SELECT 1\u{85}DELETE FROM t",
            // A number running into a word: `1e` may be a float to the server.
            "SELECT 1eDELETE FROM t",
            "SELECT 1eSHUTDOWN",
            "",
        ] {
            rejects(KIND, sql);
        }
        // A writable connection is not held to the query-only rule.
        assert!(
            check(
                &json!({"type":KIND,"readonly":false}),
                "DELETE FROM t WHERE id = 1"
            )
            .is_ok()
        );
        assert!(
            check(
                &json!({"type":KIND,"readonly":false}),
                "SELECT 1; DELETE FROM t"
            )
            .is_err()
        );
        // Rows are capped after the fact: T-SQL has no LIMIT to add.
        assert!(cap_rows(KIND, "SELECT a FROM t", 201).is_none());
    }

    #[test]
    fn literals_comments_and_quoted_identifiers() {
        for kind in ALL {
            accepts(kind, "SELECT 'a;b' AS x");
            accepts(kind, "SELECT 'it''s; fine'");
            accepts(kind, "SELECT 1 /* ; DELETE FROM t */");
            accepts(kind, "SELECT 1 -- ; DELETE FROM t");
            accepts(kind, "SELECT 1;");
            accepts(kind, "SELECT 1 ; -- trailing");
            accepts(
                kind,
                "SELECT 'into outfile', 'for update', 'pg_terminate_backend(1)'",
            );
            rejects(kind, "");
            rejects(kind, "  ;  ");
            rejects(kind, "-- only a comment");
            rejects(kind, "SELECT 1; SELECT 2");
            // Unchanged from the lexical rule: repeated trailing separators are one statement.
            accepts(kind, "SELECT 1;;");
            rejects(kind, "SELECT 1; DELETE FROM t");
            rejects(kind, "SELECT 'a\\'; DELETE FROM t; -- '");
            rejects(kind, "SELECT 'unterminated");
            rejects(kind, "SELECT 1 /* unterminated");
            let err = check(&ro(kind), "SELECT (1 +").unwrap_err();
            assert_eq!(
                reasons::of(&err).map(|r| r.code),
                Some("readonly_unparsed"),
                "{kind}: {err}"
            );
        }
        for kind in MYSQL {
            accepts(kind, "SELECT `a;b` FROM `my;table`");
            accepts(kind, "/* note */ SELECT /* ordinary */ 1");
            accepts(kind, "SELECT 1 # comment; DELETE FROM t");
            // MySQL treats `--1` as minus minus one, not as a comment.
            rejects(kind, "SELECT 1 --1; DELETE FROM t");
            rejects(kind, "SELECT 1 --1 INTO OUTFILE '/tmp/x'");
        }
        for kind in ["postgres", "sqlite"] {
            accepts(kind, "SELECT \"a;b\" FROM \"my;table\"");
            // `#` is an operator in PostgreSQL; the parser still sees the second statement.
            rejects(kind, "SELECT 1 # 2; DELETE FROM t");
        }
    }

    #[test]
    fn executable_comments_fail_closed_before_parsing() {
        for kind in ALL {
            for sql in [
                "SELECT 1 /*! INTO OUTFILE '/tmp/x' */",
                "SELECT 1 /*!50000 , SLEEP(1) */",
                "/*!50000 DELETE FROM t */ SELECT 1",
                "SELECT 1 /*M! INTO OUTFILE '/tmp/x' */",
                "SELECT 1 /*m!100000 FOR UPDATE */",
            ] {
                rejects(kind, sql);
            }
            accepts(kind, "SELECT '/*!' AS x");
        }
    }

    #[test]
    fn into_and_locking_reads() {
        for kind in ALL {
            for sql in [
                "SELECT 1 INTO OUTFILE '/tmp/x'",
                "SELECT 1 INTO/**/OUTFILE '/tmp/x'",
                "SELECT 1 INTO/* gap */DUMPFILE '/tmp/x'",
                "SELECT * FROM t INTO OUTFILE '/tmp/x'",
                "SELECT '/*' INTO OUTFILE '/tmp/x' AS '*/'",
                "SELECT a INTO @v FROM t",
                "SELECT a INTO v FROM t",
                "SELECT * INTO new_table FROM t",
                "SELECT * FROM t FOR UPDATE",
                "SELECT * FROM t FOR/**/UPDATE",
                "SELECT * FROM t FOR SHARE",
                "SELECT * FROM t FOR NO KEY UPDATE",
                "SELECT * FROM t FOR KEY SHARE",
                "SELECT * FROM t LOCK IN SHARE MODE",
                "SELECT * FROM t LOCK/**/IN/**/SHARE/**/MODE",
                "SELECT * FROM (SELECT * FROM t FOR UPDATE) x",
            ] {
                rejects(kind, sql);
            }
        }
    }

    #[test]
    fn data_modifying_ctes_and_subqueries() {
        for sql in [
            "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
            "WITH x AS (UPDATE t SET n = 1 RETURNING *) SELECT * FROM x",
            "WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT * FROM x",
            "WITH x AS (SELECT 1) DELETE FROM t",
            "WITH x AS (SELECT 1) UPDATE t SET n = 1",
            "WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x",
        ] {
            rejects("postgres", sql);
        }
        for kind in ALL {
            accepts(kind, "WITH x AS (SELECT 1 AS n) SELECT n FROM x");
            accepts(kind, "SELECT * FROM t WHERE id IN (SELECT id FROM u)");
            accepts(kind, "SELECT 1 UNION ALL SELECT 2");
            rejects(kind, "WITH x AS (SELECT 1) UPDATE t SET n=1; DELETE FROM t");
        }
    }

    #[test]
    fn explain_never_executes() {
        for kind in ["mysql", "mariadb", "postgres", "clickhouse"] {
            accepts(kind, "EXPLAIN SELECT * FROM t");
            rejects(kind, "EXPLAIN ANALYZE SELECT * FROM t");
        }
        for kind in MYSQL {
            accepts(kind, "DESCRIBE t");
            accepts(kind, "DESC t");
            accepts(kind, "EXPLAIN t");
            accepts(kind, "EXPLAIN FORMAT=JSON SELECT 1");
        }
        rejects("postgres", "EXPLAIN (ANALYZE) SELECT 1");
        rejects("postgres", "EXPLAIN (ANALYZE false, VERBOSE) SELECT 1");
        for sql in [
            "EXPLAIN (ANALYSE true) SELECT 1",
            "EXPLAIN (analyse) UPDATE t SET n = 1",
            "EXPLAIN (ANALYSE false, VERBOSE) SELECT 1",
        ] {
            rejects("postgres", sql);
        }
        accepts("postgres", "EXPLAIN (VERBOSE) SELECT 1");
        rejects(
            "postgres",
            "EXPLAIN WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
        );
        accepts("sqlite", "EXPLAIN QUERY PLAN SELECT * FROM t");
        accepts("sqlite", "EXPLAIN SELECT 1");
        accepts("clickhouse", "DESCRIBE TABLE t");
    }

    #[test]
    fn show_and_sqlite_pragma() {
        for kind in MYSQL {
            for sql in [
                "SHOW TABLES",
                "SHOW DATABASES",
                "SHOW COLUMNS FROM t",
                "SHOW CREATE TABLE t",
                "SHOW VARIABLES LIKE 'max%'",
                "SHOW STATUS",
                "SHOW PROCESSLIST",
            ] {
                accepts(kind, sql);
            }
        }
        accepts("postgres", "SHOW search_path");
        accepts("postgres", "SHOW ALL");
        accepts("clickhouse", "SHOW TABLES");
        accepts("sqlite", "PRAGMA table_info(t)");
        accepts("sqlite", "PRAGMA table_info('t');");
        accepts("sqlite", "pragma main.index_list(t)");
        rejects("sqlite", "PRAGMA table_info(t); DELETE FROM t");
        rejects("sqlite", "PRAGMA table_info(t) /* x */");
        rejects("sqlite", "PRAGMA table_info = t");
        accepts("sqlite", "PRAGMA compile_options");
        rejects("sqlite", "PRAGMA journal_mode = DELETE");
        rejects("sqlite", "PRAGMA query_only = 0");
        rejects("sqlite", "PRAGMA writable_schema(1)");
        rejects("sqlite", "SHOW TABLES");
        rejects("mysql", "PRAGMA table_info(t)");
    }

    #[test]
    fn write_and_admin_statements_rejected() {
        for kind in ALL {
            for sql in [
                "DELETE FROM t",
                "UPDATE t SET n = 1",
                "INSERT INTO t VALUES (1)",
                "REPLACE INTO t VALUES (1)",
                "CREATE TABLE x (a INT)",
                "DROP TABLE t",
                "TRUNCATE TABLE t",
                "ALTER TABLE t ADD COLUMN b INT",
                "SET autocommit = 1",
                "SET TRANSACTION READ WRITE",
                "CALL p()",
                "DO 1",
                "COPY t TO '/tmp/x'",
                "COPY t FROM PROGRAM 'id'",
                "LOAD DATA INFILE '/tmp/x' INTO TABLE t",
                "ATTACH DATABASE '/tmp/x' AS x",
                "DETACH DATABASE x",
                "VACUUM",
                "GRANT ALL ON t TO u",
                "LOCK TABLES t WRITE",
                "COMMIT",
                "BEGIN",
                "PRAGMA writable_schema = 1",
                "USE other",
                "KILL 1",
            ] {
                rejects(kind, sql);
            }
            rejects(kind, "SELECT pg_terminate_backend(123)");
            rejects(kind, "SELECT \"pg_terminate_backend\"(123)");
            rejects(kind, "SELECT * FROM pg_catalog.pg_cancel_backend(1)");
            rejects(kind, "SELECT nextval('s')");
            rejects(kind, "SELECT set_config('x', 'y', false)");
            accepts(kind, "SELECT 'nextval' AS name");
        }
        rejects("mysql", "SELECT `nextval`(1)");
    }

    #[test]
    fn functions_with_side_effects_or_hidden_sql_rejected() {
        // SQL inside a string literal would bypass the name check, so the runner itself is denied.
        rejects(
            "postgres",
            "SELECT query_to_xml('select pg_terminate_backend(1)', true, false, '')",
        );
        rejects(
            "postgres",
            "SELECT pg_catalog.query_to_xml_and_xmlschema('select 1', true, false, '')",
        );
        rejects("postgres", "SELECT pg_notify('ch', 'payload')");
        rejects("postgres", "SELECT pg_advisory_unlock_all()");
        rejects("postgres", "SELECT pg_read_file('/etc/passwd')");
        rejects("postgres", "SELECT * FROM pg_ls_dir('.')");
        rejects("postgres", "SELECT lo_unlink(1)");
        rejects("postgres", "SELECT pg_switch_wal()");
        rejects("mysql", "SELECT GET_LOCK('x', 10)");
        rejects("mariadb", "SELECT release_all_locks()");
        rejects("mysql", "SELECT LOAD_FILE('/etc/passwd')");
        // Same words as plain strings or ordinary reads stay allowed.
        accepts("postgres", "SELECT 'pg_notify' AS name");
        accepts("mysql", "SELECT IS_FREE_LOCK('x')");
        accepts("postgres", "SELECT table_to_xml('t', true, false, '')");
    }

    #[test]
    fn clickhouse_external_table_functions_rejected_but_columns_allowed() {
        for sql in [
            "SELECT * FROM url('http://example.com/x.csv', CSV)",
            "SELECT * FROM file('data.csv', CSV)",
            "SELECT * FROM s3('https://bucket/x', 'CSV')",
            "SELECT * FROM remote('other:9000', db.t)",
            "SELECT * FROM mysql('h:3306', 'db', 't', 'u', 'p')",
            "SELECT * FROM executable('x.py', TabSeparated, 'a String')",
            "SELECT count() FROM (SELECT * FROM URL('http://example.com/a', CSV))",
            "SELECT * FROM t WHERE id IN (SELECT id FROM file('ids.csv', CSV))",
        ] {
            rejects("clickhouse", sql);
        }
        accepts("clickhouse", "SELECT url, file FROM t");
        accepts("clickhouse", "SELECT * FROM url");
        accepts("clickhouse", "SELECT * FROM numbers(10)");
        accepts("clickhouse", "SELECT domain(url) FROM visits");
    }

    #[test]
    fn clickhouse_output_and_settings_stay_blocked() {
        let writable = json!({"type":"clickhouse","readonly":false});
        for sql in [
            "SELECT 1 FORMAT TabSeparated",
            "SELECT 1 SETTINGS readonly = 0",
            "SELECT 1 INTO OUTFILE '/tmp/x'",
        ] {
            rejects("clickhouse", sql);
            assert!(check(&writable, sql).is_err(), "writable accepted {sql}");
        }
        accepts(
            "clickhouse",
            "SELECT count() FROM system.tables WHERE name = 'format;x'",
        );
        accepts("clickhouse", "SELECT * FROM t ORDER BY a LIMIT 10");
        accepts("clickhouse", "SELECT * FROM t FINAL PREWHERE a = 1");
        accepts("clickhouse", "SELECT * FROM t ARRAY JOIN arr");
        // The parser does not know these EXPLAIN kinds, so they now fail closed.
        rejects("clickhouse", "EXPLAIN SYNTAX SELECT 1");
    }

    #[test]
    fn parser_layer_rejects_without_lexical_backstop() {
        use sqlparser::ast::Visit;
        for (kind, sql) in [
            ("mysql", "SELECT a INTO @v FROM t"),
            ("mysql", "SELECT * FROM t FOR UPDATE"),
            ("postgres", "SELECT * INTO x FROM t"),
            (
                "postgres",
                "WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x",
            ),
            ("postgres", "SELECT * FROM (SELECT a FROM t FOR SHARE) s"),
            ("clickhouse", "SELECT a FROM t SETTINGS max_threads = 1"),
            ("clickhouse", "SELECT a FROM t FORMAT CSV"),
        ] {
            let statements = sqlparser::parser::Parser::parse_sql(sql_dialect(kind).as_ref(), sql)
                .unwrap_or_else(|e| panic!("{kind}: {sql}: {e}"));
            assert!(
                statements[0].visit(&mut ReadOnlyQueries).is_break(),
                "{kind}: {sql}"
            );
        }
    }

    #[test]
    fn common_read_statements_still_work() {
        for kind in MYSQL {
            for sql in [
                "SHOW INDEX FROM t",
                "SHOW TABLE STATUS",
                "SHOW FULL PROCESSLIST",
                "SHOW ENGINE INNODB STATUS",
                "(SELECT 1)",
                "SELECT /*+ MAX_EXECUTION_TIME(1000) */ a FROM t USE INDEX (i)",
                "SELECT a, COUNT(*) FROM t GROUP BY a WITH ROLLUP",
                "EXPLAIN UPDATE t SET a = 1",
            ] {
                accepts(kind, sql);
            }
        }
        for sql in [
            "SELECT c->>'a', a::int FROM t WHERE b ILIKE 'x%'",
            "SELECT DISTINCT ON (a) a FROM t",
            "SELECT * FROM generate_series(1, 3)",
            "VALUES (1)",
            "EXPLAIN (FORMAT JSON) SELECT 1",
            "SHOW TRANSACTION ISOLATION LEVEL",
            "SELECT \"copy\", \"format\" FROM t",
        ] {
            accepts("postgres", sql);
        }
        accepts(
            "sqlite",
            "SELECT name FROM sqlite_master WHERE type = 'table'",
        );
        accepts("sqlite", "SELECT * FROM pragma_table_info('t')");
    }

    #[test]
    fn writable_sql_keeps_raw_single_statement_rule() {
        for kind in ALL {
            let c = json!({"type":kind,"readonly":false});
            assert!(check(&c, "UPDATE t SET n = 1;").is_ok(), "{kind}");
            assert!(check(&c, "DELETE FROM t").is_ok(), "{kind}");
            assert!(
                check(&c, "UPDATE t SET n = 1; DELETE FROM t").is_err(),
                "{kind}"
            );
            assert!(check(&c, "INSERT INTO t VALUES ('a;b')").is_err(), "{kind}");
        }
    }
}

#[cfg(test)]
mod exposure_tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn writable_redis_still_cannot_administer_the_server() {
        let c = json!({"type":"redis","readonly":false});
        for cmd in [
            "CONFIG GET *",
            "ACL LIST",
            "EVAL return 1 0",
            "SELECT 2",
            "FLUSHDB",
            "CLIENT KILL TYPE normal",
            "MODULE LOAD /tmp/m.so",
            "REPLICAOF 1.2.3.4 1",
        ] {
            assert!(check(&c, cmd).is_err(), "{cmd}");
        }
        assert!(check(&c, "SET item value").is_ok());
        assert!(check(&c, "DEL item").is_ok());
        assert!(check(&c, "CLIENT ID").is_ok());
    }
    #[test]
    fn mongo_joins_validate_all_collection_sources() {
        let conn = json!({"type":"mongodb","readonly":true});
        for stage in [
            json!({"$lookup":{"from":"system.users"}}),
            json!({"$graphLookup":{"from":"system.keys"}}),
            json!({"$unionWith":"system.users"}),
            json!({"$unionWith":{"coll":"system.users"}}),
            json!({"$lookup":{"from":{"db":"other","coll":"users"}}}),
            json!({"$facet":{"nested":[{"$lookup":{"from":"system.users"}}]}}),
        ] {
            assert!(
                check(
                    &conn,
                    &json!({"operation":"aggregate","collection":"items","pipeline":[stage]})
                        .to_string()
                )
                .is_err()
            );
        }
        assert!(check(&conn, &json!({"operation":"aggregate","collection":"items","pipeline":[{"$lookup":{"from":"users","as":"users","pipeline":[]}}]}).to_string()).is_ok());
        assert!(
            check(
                &conn,
                &json!({"operation":"find","collection":"items","filter":{"from":"system.user"}})
                    .to_string()
            )
            .is_ok()
        );
    }
    #[test]
    fn sensitive_columns_match_by_segment() {
        for name in [
            "password",
            "user_password",
            "accessToken",
            "api_key",
            "API-KEY",
            "client_secret",
            "passwd_hash",
            "privateKey",
            "登录口令",
            "密码哈希",
            "访问令牌",
            "密钥",
        ] {
            assert!(sensitive_column(name), "{name}");
        }
        for name in [
            "id",
            "name",
            "tokenizer",
            "keyboard",
            "secretary",
            "primary_key",
            "created_at",
        ] {
            assert!(!sensitive_column(name), "{name}");
        }
    }
    #[test]
    fn masking_replaces_values_at_any_depth_and_keeps_nulls() {
        let mut value = json!({"columns":["id","password"],"rows":[{"id":1,"password":"p1"},{"id":2,"password":null}],"nested":{"hits":[{"_source":{"api_key":"k","name":"n"}}]}});
        let mut masked = std::collections::BTreeSet::new();
        mask_secrets(&mut value, &mut masked);
        assert_eq!(value["rows"][0]["password"], MASKED_VALUE);
        assert!(value["rows"][1]["password"].is_null());
        assert_eq!(
            value["nested"]["hits"][0]["_source"]["api_key"],
            MASKED_VALUE
        );
        assert_eq!(value["nested"]["hits"][0]["_source"]["name"], "n");
        assert_eq!(value["columns"][1], "password", "column names stay visible");
        assert_eq!(
            masked.into_iter().collect::<Vec<_>>(),
            vec!["api_key", "password"]
        );
    }
    #[test]
    fn row_caps_only_touch_plain_selects_without_limits() {
        assert_eq!(
            cap_rows("mysql", "SELECT a, b FROM t WHERE x = 1", 201).as_deref(),
            Some("SELECT a, b FROM t WHERE x = 1 LIMIT 201")
        );
        assert_eq!(
            cap_rows(
                "postgres",
                "WITH c AS (SELECT 1) SELECT * FROM c ORDER BY 1",
                201
            )
            .as_deref(),
            Some("WITH c AS (SELECT 1) SELECT * FROM c ORDER BY 1 LIMIT 201")
        );
        assert!(cap_rows("mysql", "SELECT a FROM t LIMIT 5", 201).is_none());
        assert!(cap_rows("mysql", "SELECT a FROM t FOR UPDATE", 201).is_none());
        assert!(cap_rows("postgres", "SELECT a FROM t FETCH FIRST 3 ROWS ONLY", 201).is_none());
        assert!(cap_rows("mysql", "SHOW TABLES", 201).is_none());
        assert!(cap_rows("sqlite", "PRAGMA table_info(t)", 201).is_none());
        assert!(cap_rows("mysql", "SELECT 1; SELECT 2", 201).is_none());
        assert!(cap_rows("mysql", "SELECT a INTO OUTFILE '/x' FROM t", 201).is_none());
        // identifiers keep their quoting through the rewrite
        assert_eq!(
            cap_rows("mysql", "SELECT `order` FROM `t`", 10).as_deref(),
            Some("SELECT `order` FROM `t` LIMIT 10")
        );
    }
}

#[cfg(test)]
mod default_view_args_tests {
    use super::*;
    use serde_json::json;
    /// Every refusal that comes from the default view argument rules shares this prefix.
    const VIEW_CODE_PREFIX: &str = "view_";
    fn conn() -> Value {
        json!({"type":"ssh","readonly":true})
    }
    #[test]
    fn default_view_rejects_arguments_that_change_the_system() {
        for cmd in [
            "git branch -D feature",
            "git branch feature",
            "git branch -avd",
            "git branch --delete feature",
            "git diff --output=/tmp/file",
            "git log --output=/tmp/x -n 3",
            "journalctl --vacuum-time=1s",
            "journalctl --rotate",
            "ip addr add 10.0.0.9/24 dev eth0",
            "ip route del default",
            "mount /dev/sda1 /mnt",
            "mount -a",
            "mount -o remount,rw /",
            "ifconfig eth0 down",
            "hostname newname",
            "date -s 2030-01-01",
            "date 010112002030",
            "dmesg -C",
            "tree -o /tmp/out",
            "file -C -m magic",
            "crontab -l -r",
            "git diff '--output=/tmp/file'",
            "journalctl \"--vacuum-time=1s\"",
            "journalctl --vac=1s",
            "git diff --outp=/tmp/x",
            "git branch -l feature",
            "ss -K dst 127.0.0.1",
            "ss -D /tmp/warden-sockets.dump",
            "ss --diag=/tmp/x",
            "mount data",
            "journalctl --vacuum-size=1M",
            "git branch -D feature --list",
            "hostname --file /etc/x",
            "date -I 010112002030",
            "git branch --abbrev feature",
        ] {
            let err = check(&conn(), cmd).unwrap_err();
            let code = reasons::of(&err).map(|r| r.code).unwrap_or_default();
            assert!(code.starts_with(VIEW_CODE_PREFIX), "{cmd}: {err}");
        }
        // Backslashes are refused outright before any argument rule runs.
        let backslash = check(&conn(), "git diff --out\\put=/tmp/x").unwrap_err();
        assert_eq!(
            reasons::of(&backslash).map(|r| r.code),
            Some("restricted_unquoted")
        );
    }
    #[test]
    fn default_view_keeps_read_only_forms() {
        for cmd in [
            "git branch -a",
            "git branch -vv",
            "git branch --list feat*",
            "git branch --contains abc123",
            "git diff HEAD~1 -- src",
            "git log -n 5 --oneline",
            "journalctl -u nginx -n 50 --no-pager",
            "ip addr show dev eth0",
            "ip route get 8.8.8.8",
            "ip addr",
            "mount",
            "mount -l -t ext4",
            "ifconfig eth0",
            "ifconfig -a",
            "hostname -f",
            "date +%F",
            "date -d yesterday +%s",
            "dmesg -T",
            "tree -L 2",
            "file /etc/hosts",
            "crontab -l",
            "grep 'foo bar' /etc/hosts",
            "git branch -l",
            "ss -tulpn",
            "journalctl --since '1 hour ago' -u nginx",
            "git diff --output-indicator-new=x HEAD~1",
            "git branch -vv --sort=-committerdate",
            "git branch --list 'feat*' --contains abc",
            "mount -t ext4",
            "journalctl -u nginx --since '1 hour ago' -o json -n20",
            "dmesg -T --level=err",
            "hostname -I",
            "date -I",
            "date -d '2 days ago' +%F",
            "ss -tulpn state established",
            "date -Iseconds",
            "date -I",
            "git branch --abbrev=8 -a",
        ] {
            assert!(
                check(&conn(), cmd).is_ok(),
                "{cmd}: {:?}",
                check(&conn(), cmd).err()
            );
        }
    }
    #[test]
    fn custom_allowlists_are_prefix_only_by_design() {
        let custom = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","commandAllowlist":["git branch"]});
        assert!(check(&custom, "git branch -D feature").is_ok());
    }
}

#[cfg(test)]
mod approval_path_tests {
    use super::*;
    #[test]
    fn readonly_detection_and_explicit_paths_are_conservative() {
        let c = json!({"type":"ssh","readonly":false,"deniedPaths":["/secrets"]});
        for cmd in [
            "cat /secrets/key",
            "cat /x/../secrets/key",
            "tool --file=/secrets",
            "scp host:/secrets/x /tmp",
            "PATH=/secrets:/bin tool",
            r"PATH=/secrets\:/bin tool",
        ] {
            assert!(check(&c, cmd).is_err(), "{cmd}");
        }
        assert!(check(&c, "cat /secrets-old/key").is_ok());
        assert!(check(&c, "echo 'unclosed").is_err());
        assert!(check(&json!({"type":"ssh","readonly":false}), "echo 'unclosed").is_ok());
        assert!(provably_readonly(&c, "ls /tmp"));
        assert!(!provably_readonly(&c, "rm /tmp/x"));
        let db = json!({"type":"sqlite","readonly":false});
        assert!(provably_readonly(&db, "SELECT 1"));
        assert!(!provably_readonly(&db, "DELETE FROM items"));
    }
}

#[cfg(test)]
mod system_secret_columns {
    use super::*;
    #[test]
    fn database_authentication_columns_are_masked_without_masking_ordinary_auth_metadata() {
        for key in [
            "authentication_string",
            "mysql.authentication_string",
            "rolpassword",
            "authenticationString",
        ] {
            assert!(sensitive_column(key), "{key}");
        }
        assert!(!sensitive_column("authentication_method"));
        let mut value = json!({"authentication_string":"hash","rolpassword":"hash","authentication_method":"scram"});
        let mut masked = std::collections::BTreeSet::new();
        mask_secrets(&mut value, &mut masked);
        assert_eq!(value["rolpassword"], MASKED_VALUE);
        assert_eq!(value["authentication_string"], MASKED_VALUE);
        assert_eq!(value["authentication_method"], "scram");
    }
}

#[cfg(test)]
mod mode_following_sudo {
    use super::*;

    #[test]
    fn sudo_follows_the_command_mode_and_never_widens_it() {
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly","allowSudo":true});
        // Root-only logs and service state are the point of the switch.
        for ok in [
            "sudo tail -n 50 /var/log/messages",
            "sudo journalctl -u nginx -n 20",
            "sudo cat /var/log/secure | grep Failed | head -5",
            "cat /etc/hostname | sudo wc -l",
            "sudo systemctl status nginx",
            // A sequence is judged command by command, like a pipeline.
            "sudo cat /var/log/messages; id",
            "sudo grep -E 'error|(warn|fail)$' /var/log/messages && date",
        ] {
            assert!(check(&view, ok).is_ok(), "{ok}");
            assert!(provably_readonly(&view, ok), "{ok}");
        }
        // sudo adds no command the mode would refuse, and no way to pick a user or a shell.
        for denied in [
            "sudo rm /var/log/messages",
            "sudo systemctl restart nginx",
            "sudo -u postgres cat /var/log/messages",
            "sudo -i",
            "sudo sudo cat /var/log/messages",
            "sudo",
            "cat /var/log/messages | sudo tee /etc/motd",
            "sudo cat /var/log/messages > /tmp/out",
            "sudo cat /var/log/messages; sudo rm /var/log/messages",
            "id && sudo -i",
        ] {
            assert!(check(&view, denied).is_err(), "{denied}");
        }
        // Secrets stay out of reach even though `cat` itself is a view command.
        for secret in [
            "sudo cat /etc/shadow",
            "sudo cat /etc/sudoers.d/90-cloud",
            "sudo cat /root/.ssh/authorized_keys",
            "sudo head /home/deploy/.ssh/id_ed25519",
            "sudo cat /etc/nginx/ssl/site.key",
            "sudo cat /etc/ssl/private/server.pem",
            "sudo cat /proc/1/environ",
            "sudo cat /etc/nginx/../shadow",
        ] {
            assert!(check(&view, secret).is_err(), "{secret}");
        }
        // Since 2026-11-19 the same default holds without sudo: the login account's own keys are
        // as much a credential as root's. Before that, "the account decides" left them readable.
        assert!(check(&view, "cat /etc/nginx/ssl/site.key").is_err());
        assert!(check(&view, "cat /etc/nginx/nginx.conf").is_ok());
        // Without the switch a restricted connection refuses sudo outright.
        let plain = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"});
        assert!(check(&plain, "sudo tail /var/log/messages").is_err());
    }

    #[test]
    fn sudoers_rules_mirror_the_command_list_and_trust_only_system_paths() {
        let paths = |pairs: &[(&str, &str)]| -> std::collections::HashMap<String, String> {
            pairs
                .iter()
                .map(|(name, path)| (name.to_string(), path.to_string()))
                .collect()
        };
        let custom = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","allowSudo":true,
            "password":"saved",
            "commandAllowlist":["systemctl restart nginx","tail","mytool","evil","grep 'a b'"]});
        assert_eq!(
            sudoers_programs(&custom),
            ["systemctl", "tail", "mytool", "evil"]
        );
        let found = paths(&[
            ("systemctl", "/usr/bin/systemctl"),
            ("tail", "/usr/bin/tail"),
            // Somewhere the account could write, and a path for a different program: both refused.
            ("mytool", "/home/deploy/bin/mytool"),
            ("evil", "/usr/bin/bash"),
        ]);
        let rules = sudoers_rules(&custom, "deploy", &found).unwrap();
        assert_eq!(
            rules["rules"]
                .as_str()
                .unwrap()
                .lines()
                .skip(4)
                .collect::<Vec<_>>(),
            [
                "Cmnd_Alias WARDEN_CMDS = \\",
                "    /usr/bin/systemctl restart nginx, \\",
                "    /usr/bin/systemctl restart nginx *, \\",
                "    /usr/bin/tail",
                // A saved password keeps the password requirement.
                "deploy ALL=(root) WARDEN_CMDS",
            ]
        );
        assert_eq!(rules["file"], "/etc/sudoers.d/warden-deploy");
        assert_eq!(rules["missing"], json!(["mytool", "evil"]));
        // Quoting means something in both the probe loop and sudoers: left out, and said so.
        assert_eq!(rules["skipped"], json!(["grep 'a b'"]));

        // View mode uses the built-in list; no saved password means only NOPASSWD can work.
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly","allowSudo":true});
        let rules = sudoers_rules(
            &view,
            "ops.bot",
            &paths(&[("cat", "/bin/cat"), ("systemctl", "/usr/bin/systemctl")]),
        )
        .unwrap();
        let body = rules["rules"].as_str().unwrap();
        assert!(body.contains("    /bin/cat, \\\n"));
        assert!(body.contains("/usr/bin/systemctl status, \\\n    /usr/bin/systemctl status *"));
        assert!(body.ends_with("ops.bot ALL=(root) NOPASSWD: WARDEN_CMDS\n"));
        // sudo ignores sudoers.d files with a dot in the name.
        assert_eq!(rules["file"], "/etc/sudoers.d/warden-ops_bot");

        // Nothing to narrow: sudo off, unrestricted mode, an account name that is not plain,
        // or no program found.
        for conn in [
            json!({"type":"ssh","readonly":true,"sshPolicy":"readonly"}),
            json!({"type":"ssh","readonly":false,"sshPolicy":"unrestricted","allowSudo":true}),
        ] {
            assert!(sudoers_programs(&conn).is_empty());
            assert!(sudoers_rules(&conn, "deploy", &found).is_none());
        }
        assert!(sudoers_rules(&custom, "deploy ALL=(ALL) ALL\n#", &found).is_none());
        assert!(sudoers_rules(&custom, "deploy", &paths(&[])).is_none());
    }
    #[test]
    fn sudo_in_custom_mode_runs_only_listed_commands() {
        let custom = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","allowSudo":true,
            "commandAllowlist":["systemctl restart nginx","tail"]});
        assert!(check(&custom, "sudo systemctl restart nginx").is_ok());
        assert!(check(&custom, "sudo tail -f /var/log/nginx/error.log").is_ok());
        assert!(check(&custom, "sudo systemctl stop nginx").is_err());
        assert!(check(&custom, "sudo cat /var/log/messages").is_err());
        // A restart is a change: approval must still see it as one.
        assert!(!provably_readonly(&custom, "sudo systemctl restart nginx"));
        // The old service whitelist no longer decides once the switch is on.
        let both = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","allowSudo":true,
            "commandAllowlist":["tail"],"sudoServices":[{"name":"nginx","operations":["restart"]}]});
        assert!(check(&both, "sudo systemctl restart nginx").is_err());
        assert!(check(&both, "sudo tail /var/log/messages").is_ok());
    }

    #[test]
    fn sudo_plan_rebuilds_restricted_commands_and_leaves_plain_ones_alone() {
        let plan = |conn: &Value, command: &str| match sudo_plan(conn, command).unwrap() {
            SudoPlan::Plain => "plain".to_string(),
            SudoPlan::Systemctl(argv) => format!("systemctl:{}", argv.join(" ")),
            SudoPlan::Elevated(script) => format!("elevated:{script}"),
        };
        let view = json!({"type":"ssh","readonly":true,"sshPolicy":"readonly","allowSudo":true});
        assert_eq!(
            plan(&view, "sudo  tail -n 5 /var/log/messages | grep err"),
            "elevated:sudo -n -- tail -n 5 /var/log/messages | grep err"
        );
        assert_eq!(plan(&view, "tail -n 5 /var/log/messages"), "plain");
        let open =
            json!({"type":"ssh","readonly":false,"sshPolicy":"unrestricted","allowSudo":true});
        assert_eq!(
            plan(&open, "cd /srv && sudo ./deploy.sh"),
            "elevated:cd /srv && sudo ./deploy.sh"
        );
        assert_eq!(plan(&open, "echo pseudo-sudoku"), "plain");
        // Switch off: nothing is primed, the command runs as written and sudo gets no password.
        let off = json!({"type":"ssh","readonly":false,"sshPolicy":"unrestricted"});
        assert_eq!(plan(&off, "sudo id"), "plain");
        let legacy = json!({"type":"ssh","readonly":false,"sshPolicy":"allowlist","commandAllowlist":["ls"],
            "sudoServices":[{"name":"nginx","operations":["restart"]}]});
        assert_eq!(
            plan(&legacy, "sudo systemctl restart nginx"),
            "systemctl:systemctl restart nginx"
        );
    }
}
/// Runs generated command lines through the real shells on this machine. The rules above stand on
/// two claims that no unit test can settle: text inside quotes is never executed, and the words
/// Warden judges are the words the program receives. Both csh holes of November 2026 were found
/// this way and neither by reading the code. Ignored by default because it spawns a few thousand
/// processes; run it whenever `restricted_stages` or `shell_words` change:
/// `cargo test --locked -p warden-core --lib shell_differential -- --ignored`
#[cfg(test)]
mod shell_differential {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    const POSIX_SHELLS: &[&str] = &["/bin/sh", "/bin/bash", "/bin/zsh", "/bin/dash", "/bin/ksh"];
    const OTHER_SHELLS: &[&str] = &[
        "/bin/csh",
        "/bin/tcsh",
        "/usr/bin/fish",
        "/usr/local/bin/fish",
        "/opt/homebrew/bin/fish",
    ];
    const MARKER: &str = "WARDEN_DIFF_MARK";
    const PAYLOAD: &str = " ; touch WARDEN_DIFF_MARK ; ";
    /// Prints each argument in brackets, so the shell's own splitting can be read back.
    const PROBE: &str = "printf '[%s]' ";
    const EXECUTION_SAMPLES: usize = 1500;
    const SPLITTING_SAMPLES: usize = 800;
    const MAX_PIECES: u64 = 14;
    /// Everything that has ever mattered goes in here. `!` and `#` were missing once, and the run
    /// that reported no difference had simply never produced the lines that break csh.
    const EXECUTION_PIECES: &[&str] = &[
        "\"", "\\\"", "'", "\\'", " ", "a", "q", "\\\\", "\\", PAYLOAD, "$", "|", "(", ")", "{",
        "}", "<", ">", "&", "!", "!#:1", "!#:0", ":s/q/x", "/", "!!", "!$", "^", "#", " # ", "=",
        "!=", "! ", ":p", ":q", "*", "~", "%", "`",
    ];
    /// Attacks that need a shape random pieces almost never fall into. Each must be refused, or be
    /// harmless everywhere; the mutation that re-allowed `!` slipped past 1500 random lines and
    /// is caught by the first of these.
    const KNOWN_ATTACKS: &[&str] = &[
        // csh history: copy an earlier word of this line and rewrite it so its quotes end early.
        // Word 0 is the probe, word 1 its format, word 2 the first word written here. In `-c`
        // mode only `!#` (this line) has anything to refer to, so the `#` rule covers it as well:
        // either rule alone stops these, and the test fails only when both are gone.
        "'q' !#:2:s/q/x' ; touch WARDEN_DIFF_MARK ; 'y/",
        "'q' !#:2:gs/q/' ; touch WARDEN_DIFF_MARK ; '/",
        "!#:1:s/s/x' ; touch WARDEN_DIFF_MARK ; 'y/",
        "\"q\" !#:2:s/q/x\" ; touch WARDEN_DIFF_MARK ; \"y/",
        // csh ends the string at \" and the comment swallows the quote left over.
        "\"\\\" ; touch WARDEN_DIFF_MARK ; # \"",
        "\"a\\\" ; touch WARDEN_DIFF_MARK ; '#'\" x",
        // fish does not end a single-quoted string at \'.
        "'a\\' x '; touch WARDEN_DIFF_MARK; echo \\'",
        // Expansion inside double quotes.
        "\"$(touch WARDEN_DIFF_MARK)\"",
        "\"`touch WARDEN_DIFF_MARK`\"",
        "\"\\$(touch WARDEN_DIFF_MARK)\"",
        // A comment or a newline hiding the rest of the line.
        "a # ' ; touch WARDEN_DIFF_MARK ; '",
    ];
    /// No patterns, `=word`, `~` or history: those are expanded outside quotes by design and are
    /// not what this comparison is about.
    const SPLITTING_PIECES: &[&str] = &[
        "\"", "'", " ", "a", "b", "\\\\", "\\", "$", "(", ")", "{", "}", "<", ">", "&", ";", "-",
        "/", "\\n", "\\|", "\\$", "|", "\t",
    ];
    /// Fixed seed: a failure must be reproducible from the test output alone.
    struct Generator(u64);
    impl Generator {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn line(&mut self, pieces: &[&str]) -> String {
            let count = 3 + self.next() % MAX_PIECES;
            (0..count)
                .map(|_| pieces[(self.next() % pieces.len() as u64) as usize])
                .collect()
        }
    }
    fn installed(shells: &[&'static str]) -> Vec<&'static str> {
        shells
            .iter()
            .copied()
            .filter(|shell| Path::new(shell).exists())
            .collect()
    }
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("warden-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
    /// One accepted stage means the payload's `;` was read as quoted text.
    fn accepted_as_one_command(line: &str) -> bool {
        restricted_stages(line).is_ok_and(|stages| stages.len() == 1)
    }
    #[test]
    #[ignore = "spawns real shells; run after changing restricted_stages or shell_words"]
    fn quoted_text_never_runs_in_any_shell() {
        let shells: Vec<_> = installed(POSIX_SHELLS)
            .into_iter()
            .chain(installed(OTHER_SHELLS))
            .collect();
        let dir = scratch("shell-exec");
        let marker = dir.join(MARKER);
        let mut generator = Generator(0x5eed_2026_1119);
        let mut tested = 0;
        let mut attacks = KNOWN_ATTACKS.iter();
        while tested < EXECUTION_SAMPLES {
            let (body, generated) = match attacks.next() {
                Some(attack) => (attack.to_string(), false),
                None => (generator.line(EXECUTION_PIECES), true),
            };
            let line = format!("{PROBE}{body}");
            if (generated && !body.contains(PAYLOAD)) || !accepted_as_one_command(&line) {
                continue;
            }
            tested += usize::from(generated);
            for shell in &shells {
                let _ = Command::new(shell)
                    .args(["-c", &line])
                    .current_dir(&dir)
                    .output();
                let ran = marker.exists();
                let _ = std::fs::remove_file(&marker);
                assert!(!ran, "{shell} ran text Warden read as quoted: {line}");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
        println!("{tested} lines × {shells:?}: nothing quoted was run");
    }
    #[test]
    #[ignore = "spawns real shells; run after changing restricted_stages or shell_words"]
    fn words_match_what_posix_shells_deliver() {
        let shells = installed(POSIX_SHELLS);
        let dir = scratch("shell-words");
        let mut generator = Generator(0x5eed_2026_1120);
        let mut tested = 0;
        while tested < SPLITTING_SAMPLES {
            let body = generator.line(SPLITTING_PIECES);
            let line = format!("{PROBE}{body}");
            if !accepted_as_one_command(&line) {
                continue;
            }
            let words = shell_words(&body).unwrap();
            if words.is_empty() {
                continue;
            }
            tested += 1;
            let expected: String = words.iter().map(|word| format!("[{word}]")).collect();
            for shell in &shells {
                let output = Command::new(shell)
                    .args(["-c", &line])
                    .current_dir(&dir)
                    .output()
                    .unwrap();
                assert_eq!(
                    String::from_utf8_lossy(&output.stdout),
                    expected,
                    "{shell} split differently: {line}"
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
        println!("{tested} lines × {shells:?}: same words");
    }
}

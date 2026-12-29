//! SQL primitives shared by read-only checks and table/column rules.
use crate::reasons;
use anyhow::{Result, ensure};
use std::sync::LazyLock;
pub(crate) static SQLITE_PRAGMA: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i)^\s*PRAGMA\s+(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)?([A-Za-z_]+)\s*(?:\(\s*[A-Za-z_][A-Za-z0-9_]*\s*\))?\s*;?\s*$").unwrap()
});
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

//! One catalog keeps desktop discovery, MCP names and CLI dispatch consistent as connectors grow.
use serde_json::{Value, json};
/// Shared classification prevents audit filtering and MCP recording from drifting apart.
pub const CONNECTION_ACTIVITY_METHODS: &[&str] = &["initialize", "tools/list"];
pub fn is_connection_activity(action: &str) -> bool {
    CONNECTION_ACTIVITY_METHODS.contains(&action)
}
pub const KINDS: &[&str] = &[
    "mysql",
    "mariadb",
    "postgres",
    "sqlserver",
    "sqlite",
    "mongodb",
    "redis",
    "clickhouse",
    "elasticsearch",
    "opensearch",
    "http",
    "ssh",
];
/// A generic HTTP API whose credential (one request header) Warden keeps.
pub const HTTP_API: &str = "http";
/// CLI and MCP must resolve connector names through the same catalog.
pub fn tool_name(kind: &str) -> String {
    format!(
        "{kind}_{}",
        match kind {
            "ssh" => "exec",
            "redis" | "mongodb" => "command",
            "elasticsearch" | "opensearch" | HTTP_API => "request",
            _ => "query",
        }
    )
}
pub fn sql(kind: &str) -> bool {
    [
        "mysql",
        "mariadb",
        "postgres",
        "sqlserver",
        "sqlite",
        "clickhouse",
    ]
    .contains(&kind)
}
pub fn command_field(kind: &str) -> &'static str {
    if sql(kind) { "sql" } else { "command" }
}
pub fn default_port(kind: &str) -> u16 {
    match kind {
        "mysql" | "mariadb" => 3306,
        "postgres" => 5432,
        "sqlserver" => 1433,
        "mongodb" => 27017,
        "redis" => 6379,
        "clickhouse" => 8123,
        "elasticsearch" | "opensearch" => 9200,
        "sqlite" => 0,
        _ => 22,
    }
}
/// ClickHouse uses a separate conventional HTTPS port; explicit administrator ports always win.
pub fn connection_port(c: &Value) -> u16 {
    if crate::text(c, "type") == "clickhouse" && c["tls"] == true {
        8443
    } else if crate::text(c, "type") == HTTP_API {
        // The scheme's own default, as a browser would pick.
        if c["tls"] == true { 443 } else { 80 }
    } else {
        default_port(crate::text(c, "type"))
    }
}
pub fn types() -> Value {
    json!(KINDS.iter().map(|kind| {
        let (label, category, category_label) = match *kind {
            "mysql" => ("MySQL", "database", "数据库"),
            "mariadb" => ("MariaDB", "database", "数据库"),
            "postgres" => ("PostgreSQL", "database", "数据库"),
            "sqlserver" => ("SQL Server", "database", "数据库"),
            "sqlite" => ("SQLite", "database", "本机数据库"),
            "mongodb" => ("MongoDB", "database", "文档数据库"),
            "redis" => ("Redis", "cache", "缓存 / 消息"),
            "clickhouse" => ("ClickHouse", "database", "分析数据库"),
            "elasticsearch" => ("Elasticsearch", "search", "搜索引擎"),
            "opensearch" => ("OpenSearch", "search", "搜索引擎"),
            HTTP_API => ("HTTP 接口", "api", "接口"),
            _ => ("Linux（SSH）", "server", "服务器"),
        };
        let mut item = json!({"value":kind,"label":label,"category":category,"categoryLabel":category_label,"defaultPort":default_port(kind),"supportsJump":!["sqlite","mongodb"].contains(kind)});
        if *kind == "ssh" { item["defaultCommands"] = json!(crate::policy::DEFAULT_READ_COMMANDS); }
        item
    }).collect::<Vec<_>>())
}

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
        let (label, category, group, group_label) = match *kind {
            "mysql" => ("MySQL", "database", "database", "Database"),
            "mariadb" => ("MariaDB", "database", "database", "Database"),
            "postgres" => ("PostgreSQL", "database", "database", "Database"),
            "sqlserver" => ("SQL Server", "database", "database", "Database"),
            "sqlite" => ("SQLite", "database", "local_database", "Local database"),
            "mongodb" => ("MongoDB", "database", "document_database", "Document database"),
            "redis" => ("Redis", "cache", "cache", "Cache / messaging"),
            "clickhouse" => ("ClickHouse", "database", "analytics_database", "Analytics database"),
            "elasticsearch" => ("Elasticsearch", "search", "search", "Search engine"),
            "opensearch" => ("OpenSearch", "search", "search", "Search engine"),
            HTTP_API => ("HTTP API", "api", "api", "API"),
            _ => ("Linux (SSH)", "server", "server", "Server"),
        };
        let mut item = json!({"value":kind,"label":label,"category":category,"group":group,"categoryLabel":group_label,"defaultPort":default_port(kind),"supportsJump":!["sqlite","mongodb"].contains(kind)});
        if *kind == "ssh" { item["defaultCommands"] = json!(DEFAULT_READ_COMMANDS); }
        item
    }).collect::<Vec<_>>())
}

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
pub const MASKED_VALUE: &str = "******";

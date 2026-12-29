use super::*;

pub(super) fn rpc_error(id: Value, code: i64, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}
/// Protocol-level failures retain the same domain codes as tool failures for all clients.
pub(super) fn rpc_failure(id: Value, number: i64, e: &anyhow::Error) -> Value {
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
pub(super) fn tools() -> Value {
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
pub(super) fn observe_token(shared: &Shared, token: &Value, via: &str) {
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
pub(super) fn resources(shared: &Shared, token: &Value) -> Result<Vec<Value>> {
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
pub(super) fn mcp_while_locked(body: &Value, locked: &anyhow::Error) -> Option<(u16, Value)> {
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
pub(super) fn mcp(shared: &Shared, token: &Value, body: &Value, via: &str) -> (u16, Value) {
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

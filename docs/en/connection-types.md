# Warden connection types

[中文](../连接类型说明.md) | **English**

The credentials of every connection are stored in the existing encrypted vault. AI calls a connection by its name. The token decides which connections can be used, and the connection decides whether writes are allowed. Successes, refusals and failures are all written to the audit log. A new connection is read-only by default. Every type can turn on TLS (SQLite is a local file, and SSH is an encrypted connection in itself): when on, the server certificate and host name are verified, only certificates in the system trust store are trusted, and there is no option to skip verification; if the other side does not support TLS the connection fails, and it does not quietly fall back to plaintext. For databases whose certificates are issued by a cloud vendor's own CA, install the vendor's CA certificate into the system trust store first. MySQL and MariaDB cannot use TLS and an SSH jump host at the same time (inside the tunnel the driver cannot verify the server certificate); Redis and PostgreSQL can. Without TLS, a direct connection is not encrypted in transit, so use a trusted network or an SSH jump host; a jump host encrypts only the part from this machine to the jump host, and the part from the jump host to the target still needs a trusted network. SSH is an encrypted connection in itself. Existing tokens limited to specific connections do not get new connections automatically; "all connections" tokens include new connections.

## Relational and analytical databases

The default port is 3306 for MySQL and MariaDB, 5432 for PostgreSQL, and 8123 (HTTP) or 8443 (HTTPS) for ClickHouse. For SQLite, choose a database file that already exists on the computer running Warden; no host, port or account is needed, and remote files and SSH jump hosts are not supported.

The matching MCP tools are `mysql_query`, `mariadb_query`, `postgres_query`, `sqlite_query` and `clickhouse_query`. The parameters are the same for all: `connection` (the connection name) and `sql` (a single SQL statement). The original CLI `sql` still maps to MySQL; other types use a subcommand of the same name. In the examples below, `warden` stands for the path of the gateway program (`$WARDEN_BIN`) given in "Setup guide › Command line" in the app; the installer does not provide a global `warden` command:

```sh
warden postgres '业务数据库' 'SELECT current_database()'
warden mariadb '旧系统库' 'SHOW TABLES'
warden sqlite '本机报表' 'SELECT name FROM sqlite_master'
warden clickhouse '分析库' 'SELECT version()'
```

### Grouping by task (applies to all tools)

Every MCP tool accepts two optional parameters: `task_id` (a task id that the AI generates itself, such as `t_` plus a random suffix) and `task` (one sentence summarising the user's overall goal this time, within 60 characters; roughly accurate is enough). All calls made for the same goal reuse the same `task_id`, and a new one is created when working on another goal. When the AI's understanding of the goal changes, it can keep the id and update only `task`; the audit page shows the latest description. The instructions returned by the MCP handshake also state this rule. The exact boundaries are:

- Group by the goal the user wants to reach. Connection discovery, queries across connections or tools, diagnosis, changes, retries, changes of approach and verification of results all reuse the same ID; follow-up questions on the same goal do not start a new ID either.
- Create a new ID only for a new goal that can be delivered on its own, or for independent work started separately after the original work has ended. Different goals should be kept apart even when they use the same connection or similar SQL.
- Parallel goals each keep their own ID, and the original ID is reused when work on the original goal resumes. Time gaps, changes of wording and similarity of operations cannot decide the grouping on their own; nor can the whole conversation window be treated as one goal.
- The title describes the goal, for example "Find out why orders are duplicated", not "Query the orders table". Checking MySQL, Redis and SSH logs for this goal, then fixing and verifying, all belong to one group; separately working out this month's sales starts a new group. The title can be updated as understanding changes, and it does not mean the goal has been completed.

These rules are given to the AI through the handshake and the parameter descriptions of every tool. They are behavioural guidance, not a semantic decision enforced by the gateway; existing records are not regrouped. With only `task`, identical descriptions from the same token within 24 hours are grouped into the same task; with only `task_id`, the title is taken from the most recent record of that task.

On the command line, the environment variables `WARDEN_TASK_ID` / `WARDEN_TASK` set the task id and the task description.

These two fields are the AI's own account. They are used only for grouping and reading and take no part in any permission decision. A `task_id` is meaningful only within the same token, and an invalid id (containing spaces or longer than 64 characters) is ignored rather than causing the request to be refused.

### Pre-checks, error codes and result protection (applies to all tools)

- **`check_policy`**: pass `connection` and either `sql` or `command`. It only makes the permission decision and does not execute, returning `{"allowed":true,"readonly":…, "requiresApproval":true|false}` or `{"allowed":false,"code":"…","reason":"…"}`. It does not count toward the rate limit and is not audited. allowed only means the policy allows it; requiresApproval says whether execution needs a person to confirm. Use it first when unsure whether something will be refused.
- **CLI pre-check**: `WARDEN_TOKEN=<token> warden-gateway check '<connection name>' '<SQL or command>'` reuses `check_policy`, and standard output is the same JSON. `allowed: true` does not mean no confirmation is needed; check `requiresApproval` as well. The pre-check does not execute the statement, does not enter the approval queue, does not count toward the rate limit, does not record an execution audit entry, and does not reserve permission for a later execution. A policy refusal is expressed through `allowed: false` and a reason code, and the command still exits normally; authentication, communication and argument errors exit with a non-zero status. The actual execution checks the permission and approval settings again.
- **Error codes**: MCP tool refusals and failures carry a `code` field in `structuredContent`; protocol-level errors carry it in `error.data`, and the CLI shows the error description and exits with a non-zero status. Common ones: `locked` (Warden is locked), `token_missing` / `token_invalid` / `token_expired`, `connection_not_found`, `out_of_scope` (the token has no access), `policy_denied` (refused by read-only or by the command list), `readonly_violation` (stopped by the database's read-only transaction), `rate_limited`, `network_unreachable` (cannot connect, usually the VPN), `execution_failed`, `approval_denied` (a person refused, the approval timed out, the reviewer went offline, or the authorisation state changed; see the returned description and the audit log for the specific reason), `approval_unavailable` (the reviewer is unavailable, for example the desktop app is not open or not unlocked).
- **Desktop confirmation**: when a new request arrives, the window comes to the front and an alert sound plays; the app must stay open and unlocked. Esc refuses, Return does not allow, and you must explicitly click "Allow once". When locked, it does not unlock or approve automatically; after unlocking, the refusal reason can be checked on the audit page.
- **Approval by a person**: it can be turned on for all connections in "Settings", or on a single connection only (edit the connection → "Require approval for writes"; read-only connections do not have this switch). If either one is on, writes on that connection need confirmation; such connections carry `writesNeedApproval: true` in `list_connections`, and `requiresApproval` in `check_policy` follows the same rule. Once enabled, writes and operations that cannot be confirmed as read-only wait up to 30 seconds. Tell the user first that confirmation is needed; do not retry the approval errors above automatically. After a client timeout or disconnect, check the audit log first to avoid running something twice.
- **Rate limit**: a 429 response carries the standard `Retry-After` header (seconds); wait that long before retrying.
- **Automatic LIMIT**: an ordinary SELECT written without LIMIT (including WITH and UNION) gets `LIMIT cap+1` added on the database side, so the database does less useless work; statements with LIMIT / FETCH / FOR UPDATE, and SHOW / EXPLAIN / PRAGMA and the like, are left alone. The audit log still records what the AI originally wrote.
- **Masking of sensitive columns**: values of columns whose names contain password, passwd, pwd, secret, token, credential, api_key, access_key, private_key, passphrase, authentication_string, rolpassword, or fragments such as "密码", "口令", "密钥" and "令牌" (Chinese for password, passphrase, key and token), are replaced with `******` in the result. The column names stay visible, and the result gains a `maskedColumns` field listing the masked columns. It can be turned off per connection ("Mask sensitive columns" in the connection form; not applicable to SSH); the `maskSecrets` field of `list_connections` tells the AI whether the current connection is masked. Statistics columns such as `token_count` get caught by mistake; turn off masking for that connection when needed.

- **Table and column restrictions** (optional, SQL connections: MySQL, MariaDB, PostgreSQL, SQLite, ClickHouse): in "Table and column restrictions" in the connection form, fill in "Denied tables" (one table name per line) and "Unreadable columns" (one `table.column` per line). Leaving them empty turns this off, and behaviour is exactly as before.
  - **Denied tables**: as soon as the name appears in a statement, it is refused before execution (`policy_denied`); queries, writes and viewing structure are all treated the same.
  - **Denied columns**: a statement that involves the table and also contains this column name is refused, whether the name is in the select list, a condition, an ordering or a function argument, and whatever alias it is given. So this column can be neither read nor written; other columns of the same table are used as usual.
  - **`SELECT *`**: usable only in the column list of the outermost query. Denied columns return `******` (a null stays null) and are listed in `maskedColumns`; this masking is not affected by the "Mask sensitive columns" switch. `*` in subqueries, CTEs, UNION and write statements, as well as passing `*` to a function other than `count(*)`, referring to a table name or alias as a whole row, giving a table column aliases, `NATURAL JOIN`, ordering or grouping by column position, and `INTO` in a query, are all refused: these forms can carry a denied column out under another name or to another place.
  - **A table with column restrictions** can only be queried or have its data inserted, deleted or updated; its structure cannot be changed, views cannot be created on it, and it cannot be copied elsewhere.
  - **A connection with any restriction set** additionally refuses: statements that cannot be parsed, prepared statements, calling or creating stored procedures / functions / triggers, functions that execute SQL from a string or export a whole table (such as `query_to_xml`, `table_to_xml`, `dblink`), system views that read column statistics (such as `pg_stats`), table functions that select tables by string (such as ClickHouse `merge`), executable comments, backslashes inside quotes, and names with diacritics or full-width letters; MySQL / MariaDB also require a space after `--`.
  - Matching is by name, ignoring database names and case, and it matches the words in the statement rather than the syntax structure, so it occasionally refuses by mistake: when an alias or a column of another table happens to have the same name as a denied one, write it another way. Content inside double quotes counts too (MySQL treats it as a name under ANSI_QUOTES); use single quotes for strings.
  - **What cannot be guaranteed**: if views, stored procedures or PostgreSQL partition child tables that already exist in the database read this data themselves, Warden cannot see their definitions; add them here as well, or take the privileges away from the database account. **On a writable connection the restrictions can only play a supporting role**: the AI can create its own table, write guessed values into it and join against it to probe. To protect data reliably, use a read-only connection.
  - `list_connections` and `describe_connection` return `deniedTables`, `deniedColumns` (`table.column`) and `accessRuleUsage`. The table structure still lists the names of these tables and columns (names are not secrets, and once the AI knows them it will not try in vain).
  - **A token can add a layer of its own**: when issuing a token or editing its scope, "Extra table and column restrictions for this token" takes another list per connection, in the same format and with the same checks as the connection's. It applies to that token only and adds to the connection's list: what either side denies, the token cannot read, and other tokens on the same connection are not affected. A token can only deny more; what the connection denies cannot be lifted on a token. A refusal says whether "this connection" or "this token" denies the name, and `list_connections` shows the AI one merged list. The list is removed when the connection is deleted or leaves the token's scope, and changing it leaves its own line in the audit log.
- **Timeout**: each connection can set 5 to 600 seconds in "More options › Query timeout", default 60; `timeoutSecs` in `list_connections` tells the AI the current budget.
- **Structured results and resources**: tool results give both text and `structuredContent`. The two kinds of resource, `warden://connections` and `warden://connections/<connection name>`, can be referenced directly with `@` in clients that support it; the latter includes the table structure for SQL / MongoDB connections.

SQL does not support batches of multiple statements, and semicolons inside strings are conservatively refused. PostgreSQL results keep precision by being stored as text; SQLite integers use strings, and binary data uses base64 objects. At most 2000 rows are returned, marked truncated when there are more. Adding an explicit LIMIT to queries is recommended.

PostgreSQL executes inside a transaction with statement_timeout / lock_timeout enabled; a read-only transaction refuses writing CTEs. SQLite is opened natively read-only with query_only enabled, and whether or not writes are allowed, ATTACH / DETACH, loading extensions, file functions, creating virtual tables and dangerous PRAGMAs are forbidden. ClickHouse read-only requests use the server's readonly=1, and SQL is not allowed to override the output format, runtime settings or export to a file.

## SQL Server

Default port 1433, login by account and password (Windows integrated authentication is not supported), an optional default database, and it can go through an SSH jump host. The tool name is `sqlserver_query`, one T-SQL statement at a time. T-SQL has no `LIMIT`; limit the number of rows with `SELECT TOP (n)` or `OFFSET … FETCH NEXT …`. Warden still truncates the returned rows at the cap.

**Read-only is one notch weaker than on MySQL / PostgreSQL; please see it for what it is.** SQL Server has no read-only transactions, and the database itself does not refuse writes. Warden does two layers:

1. Statement check: only a single `SELECT` / `WITH` query is allowed. SQL Server does not need semicolons between statements (`SELECT 1 DELETE FROM t` is two statements), so besides parsing the syntax, anything where words such as `INSERT`, `UPDATE`, `DELETE`, `EXEC`, `INTO`, `COMMIT`, `ROLLBACK`, `OPENROWSET`, or names starting with `xp_` or `sp_`, appear outside quotes and square brackets is refused without exception. When a column name happens to be one of these words, wrap it in square brackets. **A read-only connection does not accept SQL with comments** (`--` and `/* */`): in SQL Server's documentation a `--` comment ends at a lone carriage return, while the parser Warden uses only recognises a line feed. When the two sides read "where the comment ends" differently, Warden cannot see what follows the comment, but the server will execute it. Queries do not need comments, so they are all refused; control characters other than line breaks, and a number followed directly by an identifier (`1eDELETE`), are refused too.
2. Protective transaction: a statement that passes the check runs inside a transaction that is always rolled back, so a write that slipped through is undone. It cannot stop consecutive `COMMIT`s in a statement (which is why the first layer refuses this word), and it cannot undo operations that are not governed by transactions in the first place (extended stored procedures, sequences, access to other servers).

There is only one reliable kind of read-only: give this connection a database account that has only read privileges.

**TLS**: when on, everything is encrypted and the certificate and host name are verified. The self-signed certificate that SQL Server ships with by default does not pass verification; configure a trusted certificate on the server first. When off, the login process is still encrypted if the server supports it (otherwise the password is sent with only simple obfuscation), but the server's identity is not checked, so this only protects against passive eavesdropping.

**Table and column restrictions are not supported for now**: each database has different ways of writing things that get around name matching, and SQL Server's (square brackets, three-part and four-part names, `FOR JSON`, system views) have not yet been reviewed one by one, so the feature is not offered, rather than offering an unverified one. "Mask sensitive columns" works by column name and can be used.

## MongoDB

Default port 27017, default data database test, authentication database admin (change it to the database the account actually belongs to). Direct connection to specified nodes, password authentication / SCRAM and TLS are supported; SRV, automatic discovery of replica set nodes and SSH jump hosts are not supported at present. TLS verifies standard trusted certificates; custom certificate files and skipping verification are not supported.

The MCP tool is `mongodb_command`, with the parameters `connection` and `command` (a JSON string). It provides the following operations:

- `ping`, `listCollections`: no collection name needed.
- `find`: collection, filter, optional projection, sort, limit (default 100, at most 2000).
- `aggregate`: collection, pipeline, optional limit (cap on what is returned).
- `count`: collection, filter.
- `insertOne`: collection, document; needs a read-write connection.
- `updateMany`: collection, filter, update; needs a read-write connection; no automatic upsert.
- `deleteMany`: collection, filter; needs a read-write connection.

```sh
warden mongodb '业务文档库' '{"operation":"find","collection":"orders","filter":{"status":"pending"},"limit":20}'
warden mongodb '业务文档库' '{"operation":"aggregate","collection":"orders","pipeline":[{"$group":{"_id":"$status","n":{"$sum":1}}}],"limit":20}'
```

BSON Extended JSON (such as `$oid`) is supported. Arbitrary runCommand, server-side JavaScript and $out / $merge aggregation output are not provided, and system collections are not opened either. Results do not expose cursor handles to the AI. Operations time out after 60 seconds, and at most 16 MB of data is returned.

## Elasticsearch / OpenSearch

Default port 9200; TLS and Basic Auth can be configured. Enter only a domain name or IP as the host, not a URL; enter the HTTPS port according to the cluster's actual configuration.

The MCP tools are `elasticsearch_request` / `opensearch_request`, with the parameters `connection` and `command` (a JSON string containing method, path and an optional body).

```sh
warden elasticsearch '日志搜索' '{"method":"POST","path":"/logs-*/_search","body":{"query":{"match_all":{}},"size":20}}'
warden opensearch '检索集群' '{"method":"GET","path":"/_cluster/health"}'
```

Read-only allows `_search`, `_count`, `_field_caps`, document reads, and specified metadata endpoints such as root info, the index list, mappings, settings, statistics and cluster health. Query endpoints accept only the two path forms `/<endpoint>` and `/<index>/<endpoint>`, and the index segment cannot start with `_` (except `_all`): although the last segment of `POST /idx/_create/_search` is `_search`, it actually writes a document whose id is `_search`. bulk, delete_by_query, script management and index writes are not opened. A read-write connection can run the common PUT / POST / DELETE data operations. path does not allow external URLs, encoded paths or query parameters; the client does not use the system proxy and does not follow redirects. Search size is at most 2000; a response is at most 16 MB. API Key, cloud vendor request signing and client certificate authentication are not supported at present.

## HTTP API

For the APIs of internal systems (services with an API key, such as monitoring, CI and ticketing): Warden keeps one authentication header, and the AI only says "which method to use to request which path". The tool name is `http_request`.

The connection stores: host and port, whether to use HTTPS (on by default for a new connection), an optional base path (such as `/api`), and the name (`Authorization` if left empty) and value of the authentication header. Write the value in full as the API documentation says, for example `Bearer xxxxxx`; like a password it is stored encrypted and is write-only.

The request the AI sends is a piece of JSON: `{"method":"GET","path":"/v1/query","query":{"limit":10}}`, with an optional `body` (JSON or a string) and `headers` (only `Accept`, `Content-Type` and `Accept-Language` can be set). It returns `status`, `headers` (only `content-type` and `location`) and `body`. When the service returns 4xx / 5xx, the response content is still given to the AI so that it can correct the request.

**Guaranteed**

- The authentication header is sent only to the host saved in the connection. The AI can only give a path: it cannot write a host name, and the path cannot contain `..` (including forms such as `..;`), `%` escapes, `?` (parameters go in `query` and are encoded by Warden), or control characters such as tabs and line breaks. After the address is assembled it is checked once more, and if the path actually to be sent is not the same as the one that was checked, it is not sent. The system proxy is not used. **Redirects are not followed** (a 3xx is returned as is, and `Location` is shown to the AI, but Warden will not request it carrying the authentication header).
- The AI cannot get the value of the authentication header: it does not appear in the connection list, the audit log or the logs; the AI cannot set or override this header itself; if the value appears verbatim in a response (some APIs echo request headers), it is replaced with `******` before being returned.
- A read-only connection allows only `GET` and `HEAD`, and they cannot carry a request body; other methods need write permission and are subject to "Require approval for writes".
- Once "Allowed paths" is filled in, the AI can only request paths under these prefixes, matched by path segment (`/api/v1` includes `/api/v1/x` and does not include `/api/v10`); both reads and writes are limited by it. Paths are appended after the base path. "Test connection" is not subject to this limit: it always requests the root path, read-only.

**Not guaranteed**

- "Read-only" is decided by HTTP method. Some APIs change data even with `GET`, and Warden cannot tell; use "Allowed paths" to exclude such endpoints.
- Secret replacement in responses only recognises the value as it appears verbatim (and the part left after removing a prefix such as `Bearer `). It is done once each in the raw response text, in the parsed JSON (JSON escapes such as the server writing `/` as `\/` are undone at this step) and in the returned response headers. Forms that the server has Base64-encoded, URL-encoded, hashed or truncated are not recognised. Values shorter than 6 characters are not replaced.
- Without HTTPS the authentication header is transmitted in plaintext.

"Test connection" counts as connected as soon as any HTTP reply is received, and reports the status code; on 401 / 403 it suggests checking the authentication header. It can go through an SSH jump host; on Windows, when accessing HTTPS through a jump host, the host must be a domain name rather than an IP (the same as ClickHouse and Elasticsearch). The response must be text, and binary content is not returned. An array longer than the row cap is truncated and marked. When the whole response (including JSON in object form such as `{"data":[…]}`) exceeds 256 KB it is truncated as text and marked; `body` is then the truncated raw text rather than parsed JSON, and the request should be made again with parameters that narrow the range.

## Redis and Linux (SSH)

The original features are unchanged: Redis uses `redis_command`, and SSH uses `ssh_exec`. MariaDB, PostgreSQL, ClickHouse, Elasticsearch and OpenSearch can use an existing SSH connection as a jump host, up to three hops, reusing the server fingerprint trust. No TCP forwarding listener that other processes on this machine could seize is opened.

A read-only policy should be used together with a low-privilege account on the server. Database extensions, user-defined functions and execution privileges on the remote server are controlled by the server; Warden does not turn a high-privilege account into a system sandbox.

## Kafka

Kafka is a separate message queue protocol, not another way of using SSH. SSH can look at its processes, configuration or logs; native Kafka access would need separate tools for topic metadata, consuming, producing and so on, and would need to distinguish the permissions to read messages, send messages and administer. Kafka has not been added in this round.

### What AI tools can do while locked

While the vault is locked, AI tools can still complete the MCP handshake with Warden and get the tool list. These two steps do not verify the token (the token's check value is inside the locked vault, so it cannot be verified). This way an AI tool that starts before unlocking can still connect and is usable right after unlocking, without reconnecting by hand.

The handshake and the tool list contain nothing that needs protecting: the protocol version, and a tool description that is the same for all tokens and contains no connection names or addresses. Everything else still requires "unlocked and a valid token" as before: calling any tool gets an ordinary failure result, "Warden is locked", and the connection list and resource reads are refused. Handshakes during lock are not audited and do not record token activity (there is no identity to attribute them to, and an unverified caller must not be allowed to write into it).

The cost: during lock, an AI tool configured with a wrong token also shows "connected", and reports the token as invalid only at the first call after unlocking. When not locked, a wrong token is still refused at the handshake stage.

### Administrative commands and the trust boundary

Even when writes are allowed, Redis refuses commands for authentication / switching databases, server configuration, ACL, modules, script / function execution, replication / cluster management, migration, flushing databases, swapping databases and persistence control. CLIENT opens only GETNAME, ID, INFO, LIST and TRACKINGINFO; CLUSTER opens only the subcommands that view topology and state (INFO, NODES, SLOTS, SHARDS, MYID, MYSHARDID, KEYSLOT, COUNTKEYSINSLOT, LINKS, REPLICAS, SLAVES), the same for read-only and writable connections; ordinary business writes such as SET and DEL still follow the connection and token permissions. The AUTH and SELECT needed to establish the connection are run by the gateway using the configuration, and the AI is not allowed to override them.

`$lookup.from`, `$graphLookup.from` and `$unionWith` in MongoDB aggregations reuse the main collection check: only ordinary collection names are accepted, and system., the $ prefix and cross-database object forms are forbidden; nested pipelines are checked in the same way.

The first SSH connection keeps using TOFU (the fingerprint is recorded on first use), and access is refused if the fingerprint changes later. Recording it the first time does not mean the server's identity has been verified through an outside channel; verifying the server's identity and using a low-privilege account are recommended. It has not been changed so that the first connection must be approved by a person.

The gateway admits at most 4 MCP requests at the same time (including those waiting for approval by a person), leaving HTTP worker threads for administrative requests; when the cap is reached it returns 429 / rate_limited. Keychain unlock refuses repeated unlocks, parallel unlocks and attempts made during a ban, and consecutive attempts must be at least 30 seconds apart. When a Rust panic occurs in a request, the vault is locked, the admin session and pending approval requests are cleared, and the worker thread keeps serving; unlocking again is required. Side effects already produced on the remote side cannot be undone by this; when the result is unclear, check the audit log first.


### SSH query with no match

A plain, direct `grep`, `/bin/grep` or `/usr/bin/grep` that exits with code 1 and no stderr returns an additional `outcome: "no_match"`; the audit log and the CLI show "No match", and it is not counted as an execution failure. The original `code`, `stdout` and `stderr` are unchanged. This inference is not made for requests containing shell composition, expansion or error output; grep exit code 2 and non-zero exits of other commands are still recorded as failures. Old audit records do not store the full error output, so historical states are not rewritten retroactively.


### Work review on the desktop

"Work review" on the audit page supports choosing a start and end date (both days inclusive) and a token / connection range, and copying Markdown. It summarises the AI execution records in the audit data currently retained, excluding setup and administrative operations; it is not affected by list paging or the other list filters. The same task_id under the same token counts as one goal, and operations without an ID are listed separately; the statistics and titles correspond only to the records within the range. Success means the operation succeeded, not that the whole goal was completed. Goal titles and grouping are still provided by the AI; no extra model is called to analyse the records, and they are not sent out.


### Which commands SSH can run

How much a Linux connection hands to the AI comes down to two questions: **which commands it can run**, and **whether it can use root** (sudo, in the next section).

Which commands it can run is set under "AI access" in the connection form:

| Setting | What the AI can run |
|---|---|
| Nothing filled in (the default): **read-only** | The built-in view commands (`ls`, `cat`, `grep`, `tail`, `ps`, `systemctl status`, `git log` and so on; the form can show the whole list), with limits on their arguments: `git branch` runs, `git branch -D` does not; `sort` runs, `sort -o file` does not |
| **Extra commands** filled in | The view commands as before (argument limits unchanged), plus the commands listed. One per line, matched by how they start and without checking arguments: `systemctl restart nginx` allows that command and any further arguments; `git branch` also allows `git branch -D` |
| **Unrestricted commands** turned on | Any command |

"Read-only" means "no extra commands, and unrestricted is off", the same thing it means for a database connection: approval for writes, tightening by a token and the tag in the list all go by it. Below, a connection that does not have "Unrestricted commands" on is called a **restricted connection**.

Extra commands are added **on top of** the view commands; they do not replace them. Earlier versions had a "custom allowlist" mode whose list replaced the view commands altogether and was matched only by how each entry started: to allow one more restart command, the argument limits of every view command went away with it. That no longer happens.

A token can tighten a connection to read-only: only the view commands are left, and none of the extra commands can be used.

For a restricted connection, `list_connections` returns `allowedCommands` (view commands first, then the extra ones) and `commandSyntax`.

**Upgrading from an earlier version.** At the first unlock, the old settings are turned into the current form by the rules below. Each connection that changes gets an audit record and a "Permissions adjusted" tag in the connection list, and opening it for editing shows what changed:

| Before | After the upgrade |
|---|---|
| View only | Read-only (unchanged) |
| Unrestricted | Unrestricted (unchanged) |
| Custom allowlist | Read-only. The old list is kept but no longer applies, and one click in the form puts it into "Extra commands". Note that view commands the old list did not include can now be used |
| Custom allowlist, empty (it meant "refuse everything") | Read-only, and **disabled** |
| Services granted under "sudo management of systemd services" | No longer apply; kept for reference. If needed, add the commands (such as `systemctl restart nginx`) as extra commands and turn on sudo |
| "Allowed directories" configured | The feature has been removed. Dropping it widens access, so the connection is **disabled**; enable it again in the list once you have checked it. Places to keep out of can go into the denied paths |

### Using sudo over SSH

The "Allow sudo" switch in "AI access" in the connection form is off by default. When it is on, the AI can put `sudo` in front of a command, **but which commands can run is still decided by the settings in the previous section**. sudo does not add things that can be done; it only makes the same commands run as root:

| Commands that can run | With sudo on |
|---|---|
| Read-only | View commands can take sudo: `sudo tail /var/log/messages`, `sudo journalctl -u nginx`, `sudo systemctl status nginx` |
| Read-only plus extra commands | View commands and extra commands can take sudo. To let the AI restart a service, add a line `systemctl restart nginx` to the extra commands |
| Unrestricted | sudo with any command, which amounts to handing root to the AI (confirmation is required before saving when it is newly turned on) |

On a restricted connection only the single form `sudo <command>` is accepted: options such as `-u`, `-i` and `-s` are not allowed. Each stage of a pipeline is judged on its own, and sudo can be added to only one of the stages. When a token narrows the connection to read-only, sudo can still be used, but only view commands remain. When approval for writes is on, whether a command needs approval is judged from the command with sudo removed.

**Command length.** On a restricted connection a single command is at most 16 KB, and anything longer is refused outright (view commands never need to be this long; a connection with unrestricted commands is not affected).

**Paths refused by default.** On a restricted connection (the same with or without sudo, and for extra commands too), reading these is refused:

- Passwords and sudo rules: `/etc/shadow`, `/etc/gshadow`, `/etc/sudoers` and `/etc/sudoers.d`, `/var/backups/shadow.bak`.
- Private keys: `/etc/ssl/private`, `/etc/pki/tls/private`, `/root/.ssh`, `/root/.gnupg`, files under any `.ssh` / `.gnupg` directory, private key file names such as `id_rsa`, `/etc/ssh/ssh_host_*_key`, and files ending in `.pem`, `.key`, `.p12`, `.pfx` or `.kdbx`.
- Files where other tools store credentials: `.git-credentials`, `.netrc`, `.pgpass`, `.my.cnf`, `.aws/credentials`, `.docker/config.json`, `.kube/config`.
- Process environment variables and memory: `/proc/*/environ`, `/proc/*/mem`, `/proc/kcore`.
- Device files and kernel buffers: paths under `/dev` other than `null`, `zero`, `full`, `random`, `urandom`, `stdin`, `stdout`, `stderr`, `fd` and `shm`, plus `/proc/kmsg` and `/sys/kernel/debug`. Reading these is not "having a look": reading a terminal takes away someone else's input, reading the kernel log takes the messages away, reading a watchdog device starts it, and reading a disk device gives the whole raw disk.

The cases in which a word is checked as a path: absolute paths, relative paths (`.ssh/id_rsa`, `../../etc/shadow`), paths starting with `~`, paths stuck onto an option (`-f/etc/shadow`), and paths after `/proc/<pid>/root/`. A wildcard also counts as soon as it spells out part of a protected name (`~/.s*/id_rsa`, `server.pe?`, `/etc/shado?`). Only words containing `/` are treated as paths, so a search term as in `grep id_rsa logfile` is not affected; the exceptions are `.ssh`, `.gnupg` and the credential file names above, which count even when they appear alone.

Without sudo, two kinds of things are let through: commands that only look at file information, such as `ls`, `stat`, `df` and `lsblk`; and content that sits in a protected location but is public anyway (`authorized_keys`, `known_hosts`, public keys ending in `.pub`, `cert.pem` / `chain.pem` / `fullchain.pem`, and certificates under `/etc/ssl/certs`). With sudo, neither of these is let through.

Likewise, to keep credentials from being read back:

- `ps` cannot be run in a way that shows environment variables. `ps` has two ways of reading its arguments: `-e` is "all processes", and `e` without a dash is "show environment variables". When one reading fails it drops the dash and re-reads the arguments the other way, so `ps -ex`, `ps -e -x`, `ps -auxe` and `ps e <pid>` all show environment variables. The rule lets a form containing `e` through only when the whole line is certain to succeed under the first reading: the common forms `ps -ef`, `ps -eo <columns>`, `ps -eLf`, `ps aux` and `ps -aux` are not affected.
- `systemctl show` must use `-p` to specify the properties to view, and they cannot include `Environment` (the full output contains the unit's environment variables).
- `systemctl status / show / list-units / is-active` accept only options used for viewing. `-H`, `-M` and `-r` would connect to other hosts or containers; `--image` would mount a file read-write before the verb is even checked.
- `pgrep` cannot take `--env`.

All of these are best-effort checks made on the text of the command, **not a hard boundary**: symlinks, scripts, recursively reading a parent directory (`grep -r … ~`), wildcards that do not contain a protected name (`cat dir/*`), environment variables in the output of `docker inspect`, and passwords in application configuration files are not stopped; reading a named pipe (FIFO) takes away the messages in it, and this cannot be seen from the text either. When a hard limit is needed, use a low-privilege account on the server and give it only the necessary commands in sudoers; for application configuration directories, use the connection's "Denied paths". A connection with unrestricted commands does not make this check.

**Common equivalent forms**: the default view commands recognise a few equivalent ways of writing things, and what may follow is still judged by the rules of the original entry. `ip a`, `ip address`, `ip -4 addr` and `ip -br a` are equivalent to `ip addr`, and `ip r` is equivalent to `ip route` (before the object, only options that change how things are displayed are accepted, such as `-4 -6 -br -o -j -s -d -c -p`; `-batch`, `-n` and `-force` are not); `git --no-pager log` is equivalent to `git log`. A custom allowlist does not do this conversion and matches exactly what the user wrote. The viewing verbs of `systemctl` are `status`, `show`, `list-units`, `list-unit-files`, `list-timers`, `is-active`, `is-enabled` and `is-failed`; `crontab -l` can take `-u <user>`.

**git view commands** (`git status / log / diff / show / branch`): they cannot take `--help` (it runs man), `--show-signature` or `%G` in a format (they run gpg), `--remerge-diff`, `--output` or `--ext-diff`. Limits that still exist: if the repository or user configuration already has an external diff tool, a textconv filter, hooks or `core.fsmonitor` set, `git diff` and `git status` will execute them; a partially cloned repository automatically fetches data from the remote during `git log -p`. In View only mode the AI cannot change these configurations, and cannot use `-C` to switch to another repository, so to exploit this, the repository containing the login directory would have to be configured this way already.

**Generating sudo rules for the server.** For a restricted connection with sudo turned on, "sudoers rules…" appears next to the result after "Test login" succeeds. Opening it shows a set of rules that can be installed on the server directly (`/etc/sudoers.d/warden-<account>`), whose content corresponds one to one with the commands this connection can run (the view commands plus the extra ones): an entry with only a program name (such as `tail`) is written as the program's full path, and an entry with a subcommand (such as `systemctl status`) is written as two rules, "this command itself" and "this command followed by further arguments". Once installed, this account can run through sudo only the programs on the list, enforced by the server, without relying on Warden's checks.

- The program paths are the ones found on this server during the test: they are looked up only in the system directories that sudo itself searches (`/usr/local/sbin`, `/usr/local/bin`, `/usr/sbin`, `/usr/bin`, `/sbin`, `/bin`), and only paths under these directories are accepted. If a rule pointed to a file the account itself can rewrite, that would amount to handing over root. Programs that are not found are left out of the rules and listed in the window.
- When the connection has no saved sudo password the rules are written as passwordless (`NOPASSWD`); otherwise the requirement to enter a password is kept.
- Warden only generates the text and does not install it for you; install it with `visudo -f`, and a mistake will not take effect.
- **What it cannot do**: entries with only a program name do not restrict arguments. Warden's restrictions on the arguments of view commands (such as `sort` not being allowed to output to a file, or `journalctl` not being allowed to clean up logs) cannot be expressed in sudoers and are still checked by Warden. Rules only add permissions; if the account is still in the `sudo` / `wheel` group or has another `ALL` rule, that must be removed first for the rules to restrict anything. Entries in the list with quotes or other special syntax are left out of the rules.
- A connection with unrestricted commands does not have this entry point: the matching rule could only be `ALL`, which restricts nothing.

**How the password is passed.** The gateway does not hand the login password to the command the AI wants to run. Execution has two steps: first it runs `sudo -S -p '' -v`, which only verifies the password and does not execute any command; then it connects the shell's standard input to the null device (`exec </dev/null`) and runs the real command. So commands that read standard input, such as `cat` and `grep`, cannot read the password. The command is also followed by `exit $?`: most shells replace themselves directly with the last command in a sequence instead of starting another process, and in that case the real sudo and the sudo that verified the password would not be under the same parent process, sudo's credential cache would not match, and it would ask for the password again. In the restricted modes each stage is rewritten as `sudo -n -- <command>`, which never prompts; when the server has turned off sudo's credential cache it fails immediately instead of hanging. When the connection has no saved password, nothing is sent, and it works only if the server has configured passwordless sudo for this account. The command runs in the remote login shell, which is required to be a POSIX-style shell (bash, zsh, sh).

`list_connections` returns `sudo: true` to the AI along with a `sudoUsage` sentence describing the forms that can be used; a connection with sudo carries "· sudo" after its permission tag in the list.


### Pipelines on a restricted connection

A restricted connection allows several commands to be chained: the line is split into stages at `|`, `;`, `&&` and `||` outside quotes, and each stage is checked separately; every one must be a view command (and pass its argument rules) or one of the extra commands. So `ps -ef | grep java | head -3` and `date; ps -ef | grep java` can run, while `… | sh`, `… | xargs rm`, `… | tee file`, `…; rm file` and `… | sort -o file` are refused. To go with pipelines, the default view commands include `sort` (the arguments that output to a file are forbidden), `cut`, `tr` and `uniq` (only viewing arguments are allowed, with at most one file argument and no wildcards: the second file is the output file).

**Content inside quotes is passed to the command as is and is not executed as a command**, so regular expressions can be written as usual:

- Inside single quotes: any character is fine, including `( ) { } ; & < > | $ \` and backticks. The only exception is that the content cannot end with a backslash.
- Inside double quotes: `( ) { } ; & < > |` and backslashes can be used (`\|`, `\s` and `\.` all work); backticks cannot; `\"` cannot (when the argument itself contains double quotes, wrap the whole argument in single quotes); `$` can only be used at the end of a regular expression (followed directly by a quote, a space, `|` or `)`), and in other positions it would be treated as a variable or a subcommand. For arguments containing `$`, using single quotes directly is recommended.
- Outside quotes: redirection, a single `&` (background), `$`, backticks, parentheses, braces, backslashes, `#` (comments) and line breaks are still not allowed.
- `!`, whether inside or outside quotes, can only be followed by a space, `=` or `(` (so `!=` can be used). csh treats other forms as history substitution before it processes quotes, and quotes cannot stop that.

Warden splits out the arguments by the rules of a POSIX shell before judging (`'--output=/tmp/x'` and `"--output=/tmp/x"` are both judged as `--output=/tmp/x`, and denied paths can see paths inside quotes too); every word after `--` counts as a file argument; commands with a limit on the number of file arguments (such as `uniq`, `ifconfig`, `hostname`, `mount`) cannot take wildcards, because the remote shell would expand one wildcard into several files.

For restricted connections, `list_connections` returns `commandSyntax`, which tells the AI the syntax rules above in advance.

The rules rest on "every shell agrees that each string ends at the same quote". sh, bash, dash, zsh and ksh read quotes the same way; csh / tcsh do not recognise `\"` and process `!` before quotes; in fish, `\'` inside single quotes is an escape. The `\"`, `!` and "ending with a backslash inside single quotes" refused above are exactly these three disagreements. A login shell of any other kind is outside the guarantee. zsh reports an error directly for a wildcard with no match and for `=word` outside quotes, and the command does not run.

A note on extra commands: if they include programs that can execute other commands, such as `find`, `awk`, `sed`, `xargs` or `perl`, the AI can execute commands that are not listed through them (such as `find … -exec`, `awk 'BEGIN{system(…)}'`). Before the characters inside quotes were opened up, these forms happened to be stopped because they contain braces and parentheses; now they are no longer stopped. The default view commands contain no such programs.

### Exit codes of SSH commands

When a remote command returns a non-zero exit code, the result status is still recorded as a failure (filters and statistics count it as before), and it is also marked `outcome: "exit_nonzero"`: the audit page shows it as "Non-zero exit" (in the warning colour), and the command line shows "Non-zero exit", which sets it apart from failures where "nothing got executed", such as being unable to connect or failing authentication. In this case the output has already been returned to the AI, and it is often a partial success (for example, one of the paths given to grep does not exist). A plain grep with no match is still handled as "No match".

### SSH login test and first trust

The test button of a Linux connection is called "Test login". After completing the connection and authentication, it runs one fixed `id` command to tell the user who the login account is, which groups it belongs to, and whether it can read the system logs directly (whether it is in groups such as `adm` or `systemd-journal`). When the connection has "Allow sudo" turned on, it also probes whether sudo is usable: it first tries passwordless (`sudo -n true`), and if that fails and a password is saved it verifies the password with `sudo -v`. The result is one of "passwordless sudo works / works (password verified) / needs a password but none is saved / the password was not accepted or the account is not in sudoers". It probes only when sudo is turned on, so as not to leave unrelated sudo failure records on the server. None of these probes modifies anything; the API also returns `capabilities`. The test does not verify whether specific commands, services or directories are usable.

If a server fingerprint (including that of a jump host) is recorded for the first time during the test, the success message lists the host and fingerprint directly; check them on the spot against the fingerprint provided by the server administrator. They can be managed afterwards in "Settings › SSH server fingerprints". The API also returns `enrolledHosts` and `enrolledFingerprints`.

### Quick fill when adding a Linux connection

When adding a Linux connection, you can paste an ssh command at the top of the form (such as `ssh -p 2222 -i ~/.ssh/id_ed25519 -J bastion deploy@10.0.1.30`), or pick a host from the local `~/.ssh/config`, and the host, port, user name and private key path are filled in automatically. If the jump host in the command can be matched to an existing Linux connection by name or address, it is selected automatically; otherwise you are prompted to create it in place. Reading the ssh configuration is done by the gateway (`GET /api/admin/ssh-config`), which extracts only names, addresses and file paths and does not open any private key; `Match` blocks and `Include` are not processed.

The "Via jump host" dropdown has "New jump host…": choosing it first opens a blank Linux form, and after saving it returns to the original form with this jump host selected automatically; cancelling returns to the original form as it was.

### Removing saved credentials

When saving a connection, leaving the password, private key or private key passphrase empty means no change. To remove one, include `clearSecrets` in the request (only `password`, `privateKey` and `passphrase` are accepted); if a new value is also given in the same request, the new value wins. The desktop form uses it through "Sign-in method": switching from private key login to password login removes the saved private key and passphrase.

### Keeping saved credentials when changing the address

When editing a connection, leaving the password or private key empty means keeping the saved one. Saved credentials are sent only to the address they were entered for: after changing the host, port, jump host, TLS or type, you must either enter the credentials again or verify the master password to keep using them (the interface shows a master password prompt); this applies to both "save" and "test connection". A save made after verification records an audit entry, "Changed the address or jump host and kept the saved credentials".

A connection that other connections use as a jump host is held to a stricter rule: changing its address requires verifying the master password, and entering its own password again is not enough, because the connections forwarded through it would hand their own credentials to the machine at the new address.

Writing the same address another way (the port as a string, the default port omitted, a different case in the host name) does not count as a change; changing only other fields such as the name, description or permission is not affected either.

### Auditing of administrative operations

Besides every access by the AI, the audit log also holds these things done by the administrator: adding / deleting a connection, changing a connection's access rules, quick permission changes, disabling / enabling, changing the address and keeping the credentials, viewing a saved password, issuing / renewing / renaming / changing the scope of / revoking a token, viewing a token, trusting or removing an SSH fingerprint, exporting the audit log, changing the master password, turning "approval for writes" on or off, and changing auto-lock. A record only says "which items were changed" and the name; it contains no credentials and no content of the command list.

The "approval for writes" switch (the global switch in Settings, and the one on each connection) is stored in the encrypted vault and can only be changed from the unlocked interface; changing the one on a connection counts as changing the access rules and is likewise recorded in the audit log. `settings.json` in the data directory is a plaintext file that any program on this machine (including the AI's own terminal) can rewrite. If, at unlock, the value in the file is found to differ from the one in the vault, the vault wins, the file is changed back, and an audit entry is recorded: "The approval-for-writes setting in settings.json differs from the one saved in the vault; the vault value was used". The audit retention period and auto-lock are still stored only in this file (it has to be read while locked too), and they are not covered by this protection; a program on this machine could delete `audit.db` directly anyway.

### Next-step hints returned to the AI on refusal

Policy refusals (`policy_denied`) and token scope refusals (`out_of_scope`) return, besides the reason `error` and the reason code `code`, a `hint`: it explains that this is a permission limit and not a mistake in the command, and gives workable options depending on the case. When redirection, `$()`, parentheses and similar forms are used outside quotes in restricted SSH, it suggests putting arguments with special characters in single quotes and explains that pipes, `;` and `&&` can be used; when a command is neither a view command nor one of the extra commands, it suggests looking at `allowedCommands` and switching to an allowed command; for read-only SQL / Redis it suggests using query statements instead; for sudo it gives the only accepted form; when the token scope is exceeded, it suggests asking the user to grant access in "AI Tokens". Every hint ends with "do not retry it unchanged, and use check_policy to test a rewrite first. If more access is really needed, ask the user to adjust the permission".

`hint` appears at the same time in the text block of the MCP tool result (most clients hand only the text block to the model), in `structuredContent`, in the return value of `check_policy` and in the error output of the command line. Audit records still store only the reason, without the hint. A sentence was also added to the MCP handshake instructions: on a refusal, read `hint` and try another way, and do not retry unchanged.

### Temporarily disabling connections and tokens

Both connections and tokens can be disabled temporarily and restored at any time; the configuration, credentials and authorised scope all stay the same.

**Disabling a connection** (the row menu on the Connections page, or in bulk after selecting several)

- The AI's `list_connections` no longer lists it; access by name returns `connection_disabled` (HTTP 403), and the `hint` states that this is a temporary disabling by the administrator and that it should neither be retried nor worked around. The `check_policy` pre-check gives the same conclusion.
- A disabled jump host also blocks every connection that goes through it: reaching those connections would still pass through the machine the administrator has told the AI not to touch. In the interface these connections say "Jump host disabled; AI cannot access".
- The disabled check comes after the token scope check: a token with no access to this connection still sees `out_of_scope` and cannot tell whether it is disabled.
- The administrator can still test and edit a disabled connection.
- A request that has passed the pre-check but has not yet executed is refused in the re-check before execution; a request that is already executing is not interrupted (the same as when a permission is changed).

**Disabling a token** (the row menu on the Tokens page)

- It is refused at authentication, returning `token_disabled` (HTTP 401). After it is enabled again, the original token text keeps working, and nothing needs to be reconfigured on the AI tool side.
- The difference from revoking: revoking cannot be undone; a revoked token can no longer be enabled or disabled.

Disabling and enabling connections and tokens, as well as renaming a token, each leave an administrator record in the audit log.

### Environment tags in audit records

Every access (including refused ones) is recorded in the audit log together with the connection's environment tag at that time; if the tag of the connection is changed later, old records do not change. The audit page can filter by environment. Old records from before this column was added have no environment tag and do not appear when filtering by environment.

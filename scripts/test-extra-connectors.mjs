import {
  callMcpTool,
  printGatewayLogTail,
  timedFetch,
} from "./mcp-test-client.mjs";
// Isolated protocol fixtures exercise the entire token -> policy -> connector -> audit path.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import ssh2 from "ssh2";
const PORT = 7799,
  BASE = `http://127.0.0.1:${PORT}`,
  master = "extra-connectors-test-master";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "warden-extra-"));
const sockets = new Set(),
  servers = [];
let child,
  session,
  token,
  logs = "";
const track = (s) => {
  sockets.add(s);
  s.on("close", () => sockets.delete(s));
  s.on("error", () => {});
  return s;
};
const listen = async (s) => {
  servers.push(s);
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return s.address().port;
};
const pgSeen = [],
  httpSeen = [];
const i16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeInt16BE(n);
  return b;
};
const i32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(n);
  return b;
};
const pgPacket = (type, data) =>
  Buffer.concat([Buffer.from(type), i32(data.length + 4), data]);
const pg = net.createServer((socket) => {
  track(socket);
  let buffer = Buffer.alloc(0),
    stage = "startup",
    readonly = false;
  const send = (t, d) =>
    socket.write(pgPacket(t, Buffer.isBuffer(d) ? d : Buffer.from(d)));
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (stage === "startup") {
        if (buffer.length < 4) return;
        const n = buffer.readInt32BE();
        if (buffer.length < n) return;
        const packet = buffer.subarray(0, n);
        buffer = buffer.subarray(n);
        if (n === 8 && packet.readInt32BE(4) === 80877103) {
          socket.write("N");
          continue;
        }
        stage = "password";
        send("R", i32(3));
        continue;
      }
      if (buffer.length < 5) return;
      const type = String.fromCharCode(buffer[0]),
        n = buffer.readInt32BE(1);
      if (buffer.length < n + 1) return;
      const data = buffer.subarray(5, n + 1);
      buffer = buffer.subarray(n + 1);
      if (type === "p") {
        assert.equal(data.toString(), "secret\0");
        stage = "query";
        send("R", i32(0));
        send("S", "server_version\0" + "16.0\0");
        send("S", "client_encoding\0UTF8\0");
        send("K", Buffer.concat([i32(1), i32(2)]));
        send("Z", "I");
        continue;
      }
      if (type === "X") {
        socket.end();
        return;
      }
      if (type !== "Q") continue;
      const sql = data.toString().replace(/\0$/, "");
      pgSeen.push(sql);
      if (/^BEGIN/.test(sql)) {
        readonly = sql.includes("READ ONLY");
        send("C", "BEGIN\0");
      } else if (/^SET LOCAL/.test(sql)) send("C", "SET\0");
      else if (/^ROLLBACK|^COMMIT/.test(sql)) {
        readonly = false;
        send("C", "ROLLBACK\0");
      } else if (sql.includes("forced_write") && readonly)
        send(
          "E",
          "SERROR\0VERROR\0C25006\0Mcannot execute in a read-only transaction\0\0",
        );
      else {
        send(
          "T",
          Buffer.concat([
            i16(1),
            Buffer.from("answer\0"),
            i32(0),
            i16(0),
            i32(23),
            i16(4),
            i32(-1),
            i16(0),
          ]),
        );
        send("D", Buffer.concat([i16(1), i32(1), Buffer.from("1")]));
        send("C", "SELECT 1\0");
      }
      send("Z", readonly ? "T" : "I");
    }
  });
});
const remote = http.createServer(async (req, res) => {
  track(req.socket);
  let body = "";
  for await (const chunk of req) body += chunk;
  const url = new URL(req.url, "http://fixture");
  httpSeen.push({
    url,
    body,
    auth: req.headers.authorization,
    method: req.method,
  });
  assert.equal(
    req.headers.authorization,
    "Basic " + Buffer.from("reader:secret").toString("base64"),
  );
  if (url.searchParams.has("default_format")) {
    assert.equal(url.searchParams.get("database"), "analytics");
    if (body.startsWith("SELECT"))
      assert.equal(url.searchParams.get("readonly"), "1");
    res.setHeader("Content-Type", "application/json");
    res.end(
      body.startsWith("SELECT")
        ? JSON.stringify({
            meta: [{ name: "answer", type: "UInt64" }],
            data: [{ answer: "1" }],
            rows: 1,
          })
        : "",
    );
  } else {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify(
        req.url.includes("_search")
          ? { hits: { hits: [{ _source: { answer: 1 } }] } }
          : { name: "search-fixture" },
      ),
    );
  }
});
const key = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const ssh = new ssh2.Server({ hostKeys: [key] }, (client) => {
  client.on("error", () => {});
  client.on("authentication", (ctx) =>
    ctx.method === "password" && ctx.password === "secret"
      ? ctx.accept()
      : ctx.reject(),
  );
  client.on("ready", () =>
    client.on("tcpip", (accept, _reject, info) => {
      const channel = accept(),
        socket = track(net.connect(info.destPort, info.destIP));
      socket.on("error", () => channel.destroy());
      channel.on("error", () => socket.destroy());
      channel.pipe(socket).pipe(channel);
    }),
  );
});
const request = async (route, body, status = 200) => {
  const verb = body === undefined ? "GET" : "POST";
  const r = await timedFetch(
    BASE + route,
    {
      method: verb,
      headers: {
        "Content-Type": "application/json",
        ...(session ? { "X-Warden-Session": session } : {}),
        ...(token ? { Authorization: "Bearer " + token } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    `${verb} ${route}`,
  );
  const v = await r.json();
  assert.equal(r.status, status, `${route}: ${JSON.stringify(v)}\n${logs}`);
  return v;
};
const ai = (name, args = {}, expectedCode = null) =>
  callMcpTool(BASE, token, name, args, expectedCode);
const save = (type, extra = {}) =>
  request("/api/admin/connections", {
    name: type,
    type,
    host: "127.0.0.1",
    username: type === "postgres" ? "postgres" : "reader",
    password: "secret",
    readonly: true,
    ...extra,
  });
try {
  assert.equal(
    await fetch(BASE + "/api/admin/status")
      .then(() => true)
      .catch(() => false),
    false,
    "7799 occupied",
  );
  const pgPort = await listen(pg),
    httpPort = await listen(remote),
    sshPort = await listen(ssh);
  child = spawn(
    path.resolve("target/release/warden-gateway"),
    ["serve", String(PORT)],
    {
      env: {
        ...process.env,
        WARDEN_HOME: dir,
        WARDEN_KEYCHAIN_MODE: "disabled",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stderr.on("data", (d) => (logs += d));
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(BASE + "/api/admin/status");
      if (r.ok) break;
    } catch {}
    await delay(100);
  }
  session = (await request("/api/admin/setup", { password: master })).session;
  token = (
    await request("/api/admin/tokens", { name: "fixture", connections: null })
  ).token;
  const catalog = await request("/api/admin/types");
  assert.equal(catalog.length, 12);
  const jump = await save("ssh", { name: "jump", port: sshPort });
  const pgConn = await save("postgres", { port: pgPort });
  assert.equal(
    (await ai("postgres_query", { connection: "postgres", sql: "SELECT 1" }))
      .rows[0].answer,
    "1",
  );
  assert(pgSeen.includes("BEGIN READ ONLY"));
  await ai(
    "postgres_query",
    { connection: "postgres", sql: "DELETE FROM items" },
    "policy_denied",
  );
  await ai(
    "postgres_query",
    {
      connection: "postgres",
      sql: "WITH forced_write AS (DELETE FROM items RETURNING *) SELECT * FROM forced_write",
    },
    "policy_denied",
  );
  await save("postgres", { ...pgConn, name: "postgres", via: jump.id });
  assert.equal(
    (await ai("postgres_query", { connection: "postgres", sql: "SELECT 1" }))
      .rows[0].answer,
    "1",
  );
  const tls = await save("postgres", {
    name: "postgres-tls",
    port: pgPort,
    tls: true,
  });
  await request("/api/admin/connections/" + tls.id + "/test", {}, 400);
  const dbPath = path.join(dir, "fixture.db");
  // Node's built-in SQLite builds the fixture, so the suite needs no python3 (absent on Windows).
  const { DatabaseSync } = await import("node:sqlite");
  const fixture = new DatabaseSync(dbPath);
  fixture.exec(
    "CREATE TABLE items(name TEXT); CREATE TABLE accounts(login TEXT, password TEXT, api_key TEXT, note TEXT); INSERT INTO accounts VALUES('amy','pw-1','key-1','plain'); INSERT INTO items VALUES('fixture');",
  );
  fixture.close();
  const sqlite = await save("sqlite", { host: "", port: 0, filePath: dbPath });
  assert.equal(
    (
      await ai("sqlite_query", {
        connection: "sqlite",
        sql: "SELECT * FROM items",
      })
    ).rows[0].name,
    "fixture",
  );
  await ai(
    "sqlite_query",
    { connection: "sqlite", sql: "DELETE FROM items" },
    "policy_denied",
  );
  // Credential-looking columns are masked by default; the switch is per connection.
  const masked = await ai("sqlite_query", {
    connection: "sqlite",
    sql: "SELECT * FROM accounts",
  });
  assert.equal(masked.rows[0].password, "******");
  assert.equal(masked.rows[0].api_key, "******");
  assert.equal(masked.rows[0].note, "plain");
  assert.deepEqual(masked.maskedColumns, ["api_key", "password"]);
  await save("sqlite", { ...sqlite, name: "sqlite", maskSecrets: false });
  assert.equal(
    (
      await ai("sqlite_query", {
        connection: "sqlite",
        sql: "SELECT password FROM accounts",
      })
    ).rows[0].password,
    "pw-1",
  );
  await request(
    "/api/admin/connections",
    { ...sqlite, name: "sqlite", maskSecrets: "yes" },
    400,
  );
  // Table and column restrictions: refused before execution whatever the alias or nesting, and a
  // wildcard returns the denied column masked even with the generic masking switch off.
  await save("sqlite", {
    ...sqlite,
    name: "sqlite",
    deniedTables: ["items"],
    deniedColumns: [{ table: "accounts", columns: ["note"] }],
  });
  for (const sql of [
    "SELECT * FROM items",
    "SELECT count(*) FROM main.items",
    "SELECT note AS n FROM accounts",
    "SELECT login FROM accounts WHERE note LIKE 'p%'",
    "SELECT * FROM (SELECT * FROM accounts)",
    "PRAGMA table_info(items)",
  ])
    await ai("sqlite_query", { connection: "sqlite", sql }, "policy_denied");
  const dryRun = await ai("check_policy", {
    connection: "sqlite",
    sql: "SELECT note FROM accounts",
  });
  assert.equal(dryRun.allowed, false, JSON.stringify(dryRun));
  const ruleMasked = await ai("sqlite_query", {
    connection: "sqlite",
    sql: "SELECT * FROM accounts",
  });
  assert.equal(ruleMasked.rows[0].note, "******");
  assert.equal(ruleMasked.rows[0].login, "amy");
  assert.equal(ruleMasked.rows[0].password, "pw-1");
  assert.deepEqual(ruleMasked.maskedColumns, ["note"]);
  assert.equal(
    (
      await ai("sqlite_query", {
        connection: "sqlite",
        sql: "SELECT login FROM accounts",
      })
    ).rows[0].login,
    "amy",
  );
  const ruled = (await ai("list_connections")).find((c) => c.name === "sqlite");
  assert.deepEqual(ruled.deniedTables, ["items"]);
  assert.deepEqual(ruled.deniedColumns, ["accounts.note"]);
  assert.deepEqual(
    (await ai("describe_connection", { connection: "sqlite" })).deniedColumns,
    ["accounts.note"],
  );
  for (const bad of [
    { deniedTables: ["main.items"] },
    { deniedTables: ["my items"] },
    { deniedColumns: [{ table: "accounts", columns: [] }] },
  ])
    await request(
      "/api/admin/connections",
      { ...sqlite, name: "sqlite", ...bad },
      400,
    );
  // Clearing the rules restores the previous behaviour.
  await save("sqlite", {
    ...sqlite,
    name: "sqlite",
    deniedTables: [],
    deniedColumns: [],
  });
  assert.equal(
    (await ai("list_connections")).find((c) => c.name === "sqlite")
      .deniedTables,
    undefined,
  );
  assert.equal(
    (
      await ai("sqlite_query", {
        connection: "sqlite",
        sql: "SELECT note FROM accounts",
      })
    ).rows[0].note,
    "plain",
  );
  // Per-connection timeout: form text normalizes, range is enforced, and the AI can see the budget.
  for (const bad of [4, 601, "abc"])
    await request(
      "/api/admin/connections",
      { ...sqlite, name: "sqlite", timeoutSecs: bad },
      400,
    );
  await save("sqlite", { ...sqlite, name: "sqlite", timeoutSecs: "120" });
  assert.equal(
    (await ai("list_connections")).find((c) => c.name === "sqlite").timeoutSecs,
    120,
  );
  await save("sqlite", { ...sqlite, name: "sqlite", timeoutSecs: "" });
  assert.equal(
    (await ai("list_connections")).find((c) => c.name === "sqlite").timeoutSecs,
    60,
  );
  await save("sqlite", { ...sqlite, name: "sqlite", readonly: false });
  assert.equal(
    (
      await ai("sqlite_query", {
        connection: "sqlite",
        sql: "INSERT INTO items VALUES('write')",
      })
    ).affectedRows,
    1,
  );
  // Explicit protocol expectations catch accidental public tool renames without duplicating catalog naming logic.
  for (const [type, tool] of [
    ["clickhouse", "clickhouse_query"],
    ["elasticsearch", "elasticsearch_request"],
    ["opensearch", "opensearch_request"],
  ]) {
    const conn = await save(type, {
      port: httpPort,
      database: type === "clickhouse" ? "analytics" : "",
      via: jump.id,
    });
    const body =
      type === "clickhouse"
        ? { sql: "SELECT 1" }
        : {
            command: JSON.stringify({
              method: "POST",
              path: "/items/_search",
              body: { size: 10 },
            }),
          };
    const result = await ai(tool, { connection: type, ...body });
    assert(
      type === "clickhouse"
        ? result.rows[0].answer === "1"
        : result.hits.hits[0]._source.answer === 1,
    );
    await ai(
      tool,
      {
        connection: type,
        ...(type === "clickhouse"
          ? { sql: "INSERT INTO items VALUES(1)" }
          : { command: '{"method":"DELETE","path":"/items"}' }),
      },
      "policy_denied",
    );
    await save(type, { ...conn, readonly: false });
    await ai(tool, {
      connection: type,
      ...(type === "clickhouse"
        ? { sql: "INSERT INTO items VALUES(1)" }
        : {
            command:
              '{"method":"PUT","path":"/items/_doc/1","body":{"answer":1}}',
          }),
    });
    await request("/api/admin/connections/" + conn.id + "/test", {});
  }
  const restricted = await request("/api/admin/tokens", {
    name: "restricted",
    connections: [sqlite.id],
  });
  const full = token;
  token = restricted.token;
  await ai(
    "postgres_query",
    { connection: "postgres", sql: "SELECT 1" },
    "out_of_scope",
  );
  token = full;
  const mcp = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "postgres_query",
        arguments: { connection: "postgres", sql: "SELECT 1" },
      },
    }),
  });
  const mcpResult = await mcp.json();
  assert(!mcpResult.result.isError, JSON.stringify(mcpResult));
  const cli = JSON.parse(
    execFileSync(
      "target/release/warden-gateway",
      ["sqlite", "sqlite", "SELECT count(*) AS n FROM items"],
      {
        env: { ...process.env, WARDEN_PORT: String(PORT), WARDEN_TOKEN: token },
        encoding: "utf8",
      },
    ),
  );
  assert.equal(cli.rows[0].n, "2");
  const largeCli = JSON.parse(
    execFileSync(
      "target/release/warden-gateway",
      ["sqlite", "sqlite", "SELECT printf('%100000s','x') AS payload"],
      {
        env: { ...process.env, WARDEN_PORT: String(PORT), WARDEN_TOKEN: token },
        encoding: "utf8",
      },
    ),
  );
  assert.equal(largeCli.rows[0].payload.length, 100000);
  // Token overrides must reach both policy checks and the database's read-only transaction.
  const narrow = await request("/api/admin/tokens", {
    name: "narrow",
    connections: [sqlite.id],
    connectionModes: { [sqlite.id]: "readonly" },
  });
  token = narrow.token;
  assert.equal((await ai("list_connections"))[0].readonly, true);
  await ai(
    "sqlite_query",
    { connection: "sqlite", sql: "INSERT INTO items VALUES('blocked')" },
    "policy_denied",
  );
  assert.equal(
    (
      await ai("sqlite_query", {
        connection: "sqlite",
        sql: "SELECT count(*) AS n FROM items",
      })
    ).rows[0].n,
    "2",
  );
  token = full;
  await request(
    "/api/admin/tokens/" + narrow.id + "/scope",
    { connections: [sqlite.id], connectionModes: { [sqlite.id]: "write" } },
    400,
  );
  await request("/api/admin/tokens/" + narrow.id + "/scope", {
    connections: [sqlite.id],
    connectionModes: {},
  });
  token = narrow.token;
  assert.equal((await ai("list_connections"))[0].readonly, false);
  await ai("sqlite_query", {
    connection: "sqlite",
    sql: "DELETE FROM items WHERE name='absent'",
  });
  token = full;
  // A token's own table and column restrictions: added to the connection's, visible to the AI,
  // named as the token's in the refusal, and gone again when the token drops them.
  await save("sqlite", {
    ...sqlite,
    name: "sqlite",
    deniedTables: ["items"],
  });
  await request("/api/admin/tokens/" + narrow.id + "/scope", {
    connections: [sqlite.id],
    connectionRules: {
      [sqlite.id]: {
        deniedTables: [],
        deniedColumns: [{ table: "accounts", columns: ["note"] }],
      },
      "no-such-connection": { deniedTables: ["x"] },
    },
  });
  const tokenRuled = (await request("/api/admin/tokens")).find(
    (t) => t.id === narrow.id,
  );
  assert.deepEqual(tokenRuled.connectionRules, {
    [sqlite.id]: {
      deniedTables: null,
      deniedColumns: [{ table: "accounts", columns: ["note"] }],
    },
  });
  token = narrow.token;
  const both = (await ai("list_connections"))[0];
  assert.deepEqual(both.deniedTables, ["items"]);
  assert.deepEqual(both.deniedColumns, ["accounts.note"]);
  const byToken = await ai(
    "sqlite_query",
    { connection: "sqlite", sql: "SELECT note FROM accounts" },
    "policy_denied",
  );
  assert.match(JSON.stringify(byToken), /This token is denied/);
  const byConnection = await ai(
    "sqlite_query",
    { connection: "sqlite", sql: "SELECT * FROM items" },
    "policy_denied",
  );
  assert.match(JSON.stringify(byConnection), /This connection denies/);
  assert.equal(
    (await ai("check_policy", { connection: "sqlite", sql: "SELECT note FROM accounts" }))
      .allowed,
    false,
  );
  const starred = await ai("sqlite_query", {
    connection: "sqlite",
    sql: "SELECT * FROM accounts",
  });
  assert.equal(starred.rows[0].note, "******");
  assert.deepEqual(starred.maskedColumns, ["note"]);
  // Another token on the same connection is held only to what the connection denies.
  token = full;
  assert.equal(
    (
      await ai("sqlite_query", {
        connection: "sqlite",
        sql: "SELECT note FROM accounts",
      })
    ).rows[0].note,
    "plain",
  );
  await ai(
    "sqlite_query",
    { connection: "sqlite", sql: "SELECT * FROM items" },
    "policy_denied",
  );
  for (const bad of [
    { [sqlite.id]: { deniedTables: ["main.items"] } },
    { [sqlite.id]: { deniedColumns: [{ table: "accounts", columns: [] }] } },
    { [sqlite.id]: ["items"] },
    ["items"],
  ])
    await request(
      "/api/admin/tokens/" + narrow.id + "/scope",
      { connections: [sqlite.id], connectionRules: bad },
      400,
    );
  await request("/api/admin/tokens/" + narrow.id + "/scope", {
    connections: [sqlite.id],
  });
  token = narrow.token;
  assert.equal(
    (
      await ai("sqlite_query", {
        connection: "sqlite",
        sql: "SELECT note FROM accounts",
      })
    ).rows[0].note,
    "plain",
  );
  // The connection's own restriction is not the token's to lift.
  await ai(
    "sqlite_query",
    { connection: "sqlite", sql: "SELECT * FROM items" },
    "policy_denied",
  );
  token = full;
  const ruleEvents = (
    await request("/api/admin/audit?limit=100&offset=0")
  ).items.filter((e) => e.action === "token_rules_changed");
  assert.equal(ruleEvents.length, 2);
  await save("sqlite", {
    ...sqlite,
    name: "sqlite",
    deniedTables: [],
  });
  // Response caps must not change the SQL itself or allow malformed-limit writes to execute.
  const many =
    "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<250) SELECT x FROM n";
  let capped = await ai("sqlite_query", { connection: "sqlite", sql: many });
  assert.equal(capped.rows.length, 200);
  assert.equal(capped.truncated, true);
  capped = await ai("sqlite_query", {
    connection: "sqlite",
    sql: many,
    limit: 250,
  });
  assert.equal(capped.rows.length, 250);
  assert.equal(capped.truncated, false);
  for (const limit of [0, 2001, 1.5, "20"])
    await ai(
      "sqlite_query",
      {
        connection: "sqlite",
        sql: "INSERT INTO items VALUES('invalid')",
        limit,
      },
      "bad_request",
    );
  const describe = await fetch(BASE + "/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + token,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "describe_connection",
        arguments: { connection: "sqlite" },
      },
    }),
  }).then((r) => r.json());
  assert(!describe.result.isError, JSON.stringify(describe));
  assert(
    JSON.parse(describe.result.content[0].text).rows.some(
      (r) => r.table_name === "items" && r.column_name === "name",
    ),
  );
  const prod = await save("sqlite", {
    name: "prod",
    filePath: dbPath,
    host: "",
    port: 0,
    environment: "production",
  });
  assert.equal(
    (await ai("list_connections")).find((c) => c.name === "prod").environment,
    "production",
  );
  // Each access is recorded with the environment label it had at the time, refusals included,
  // so the audit can be narrowed to what happened on production.
  await ai("sqlite_query", { connection: "prod", sql: "SELECT 1" });
  await ai(
    "sqlite_query",
    { connection: "prod", sql: "DELETE FROM items" },
    "policy_denied",
  );
  const allOnProduction = (
    await request("/api/admin/audit?limit=50&offset=0&environment=production")
  ).items;
  // The administrator creating the connection is on record too, under the same label.
  assert.deepEqual(
    allOnProduction.filter((e) => e.client === "Administrator").map((e) => e.action),
    ["connection_created"],
  );
  const onProduction = allOnProduction.filter((e) => e.client !== "Administrator");
  assert.deepEqual(
    onProduction.map((e) => e.status),
    ["denied", "ok"],
  );
  assert(onProduction.every((e) => e.connection === "prod"));
  assert(onProduction.every((e) => e.environment === "production"));

  // 通用 HTTP 接口：鉴权头由网关添加，AI 只给方法和路径。
  const API_KEY = "Bearer api-fixture-key-123456";
  const apiSeen = [];
  let elsewhereHits = 0;
  const elsewhere = http.createServer((req, res) => {
    elsewhereHits++;
    res.end("{}");
  });
  const elsewherePort = await listen(elsewhere);
  const api = http.createServer(async (req, res) => {
    track(req.socket);
    let body = "";
    for await (const chunk of req) body += chunk;
    apiSeen.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.setHeader("Content-Type", "application/json");
    if (req.url.startsWith("/svc/redirect")) {
      res.statusCode = 302;
      res.setHeader("Location", `http://127.0.0.1:${elsewherePort}/steal`);
      return res.end();
    }
    if (req.url.startsWith("/svc/echo"))
      return res.end(JSON.stringify({ sawKey: req.headers["x-api-key"] }));
    if (req.url.startsWith("/svc/missing")) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "no such item" }));
    }
    res.end(JSON.stringify({ ok: true, method: req.method }));
  });
  const apiPort = await listen(api);
  const apiBody = {
    name: "api",
    type: "http",
    host: "127.0.0.1",
    port: apiPort,
    tls: false,
    basePath: "/svc/",
    authHeader: "X-Api-Key",
    password: API_KEY,
    httpPaths: ["/items/", "/echo", "/redirect", "/missing"],
    readonly: true,
  };
  // 这三项只属于 HTTP 接口；头的名字、路径写法在保存时就校验。
  for (const bad of [
    { authHeader: "Host" },
    { authHeader: "X Api Key" },
    { basePath: "svc" },
    { basePath: "/a/../b" },
    { httpPaths: ["/a%2fb"] },
    { httpPaths: ["items"] },
  ])
    await request("/api/admin/connections", { ...apiBody, ...bad }, 400);
  await request(
    "/api/admin/connections",
    { name: "not-api", type: "redis", host: "127.0.0.1", httpPaths: ["/x"] },
    400,
  );
  const apiConn = await request("/api/admin/connections", apiBody);
  assert.equal(apiConn.basePath, "/svc");
  assert.deepEqual(apiConn.httpPaths, ["/items", "/echo", "/redirect", "/missing"]);
  assert.equal(apiConn.hasPassword, true);
  assert.doesNotMatch(JSON.stringify(apiConn), /api-fixture-key/);
  // AI 看得到怎么组织请求，看不到鉴权头。
  const apiListed = (await ai("list_connections")).find((c) => c.name === "api");
  assert.deepEqual(apiListed.allowedPaths, apiConn.httpPaths);
  assert.equal(apiListed.basePath, "/svc");
  assert.doesNotMatch(JSON.stringify(apiListed), /api-fixture-key|X-Api-Key/i);
  const call = (input, code = null) =>
    ai("http_request", { connection: "api", command: JSON.stringify(input) }, code);
  const got = await call({ method: "GET", path: "/items/1", query: { q: "a b", n: 2 } });
  assert.equal(got.status, 200);
  assert.equal(got.body.ok, true);
  const sent = apiSeen.at(-1);
  assert.equal(sent.url, "/svc/items/1?q=a+b&n=2");
  assert.equal(sent.headers["x-api-key"], API_KEY);
  // 服务把密钥回显出来，也到不了 AI 手里。
  const echoed = await call({ method: "GET", path: "/echo" });
  assert.doesNotMatch(JSON.stringify(echoed), /api-fixture-key/);
  // 服务自己的报错原样给 AI，方便它改请求。
  const missing = await call({ method: "GET", path: "/missing" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "no such item");
  // 重定向不跟随：另一台主机收不到请求，也就收不到密钥。
  const redirected = await call({ method: "GET", path: "/redirect" });
  assert.equal(redirected.status, 302);
  assert.equal(elsewhereHits, 0);
  // 只读、路径限制、自带鉴权头、换主机：都在发出请求之前被拒。
  const before = apiSeen.length;
  for (const input of [
    { method: "POST", path: "/items/1", body: { a: 1 } },
    { method: "DELETE", path: "/items/1" },
    { method: "GET", path: "/admin" },
    { method: "GET", path: "/itemsx" },
    { method: "GET", path: "/items/../admin" },
    { method: "GET", path: `http://127.0.0.1:${elsewherePort}/x` },
    { method: "GET", path: "/items/1", headers: { "X-Api-Key": "mine" } },
    { method: "GET", path: "/items/1", headers: { Host: "evil.example" } },
  ])
    await call(input, "policy_denied");
  assert.equal(apiSeen.length, before);
  assert.equal(elsewhereHits, 0);
  // 可写之后才能发 POST；路径限制对写同样有效。
  await request("/api/admin/connections", { ...apiBody, id: apiConn.id, readonly: false, password: "" });
  const posted = await call({ method: "POST", path: "/items/1", body: { a: 1 } });
  assert.equal(posted.body.method, "POST");
  assert.equal(apiSeen.at(-1).body, '{"a":1}');
  await call({ method: "POST", path: "/admin", body: {} }, "policy_denied");
  // 测试连接：任何 HTTP 回复都算连通，并报出状态码。
  const apiTest = await request("/api/admin/connections/" + apiConn.id + "/test", {});
  assert.equal(apiTest.message.code, "http_reachable");
  assert.equal(apiTest.message.params.status, 200);
  // 审计记下了方法和路径，没有密钥。
  const apiAudit = (
    await request("/api/admin/audit?limit=50&offset=0&connection=api")
  ).items;
  assert(apiAudit.some((e) => e.status === "denied" && e.content.includes("/admin")));
  assert(apiAudit.some((e) => e.status === "ok" && e.content.includes("/items/1")));
  assert.doesNotMatch(JSON.stringify(apiAudit), /api-fixture-key/);
  assert.doesNotMatch(logs, /api-fixture-key/);
  api.close();
  elsewhere.close();
  assert.equal(
    (await request("/api/admin/audit?limit=50&offset=0&environment=staging"))
      .total,
    0,
  );
  await request("/api/admin/tokens/" + narrow.id + "/scope", {
    connections: [prod.id],
    connectionModes: { [prod.id]: "readonly" },
    connectionRules: { [prod.id]: { deniedTables: ["payments"] } },
  });
  const deleted = await fetch(BASE + "/api/admin/connections/" + prod.id, {
    method: "DELETE",
    headers: {
      "X-Warden-Session": session,
      "Content-Type": "application/json",
    },
  });
  assert.equal(deleted.status, 200);
  const cleaned = (await request("/api/admin/tokens")).find(
    (t) => t.id === narrow.id,
  );
  assert.deepEqual(cleaned.connections, []);
  assert.deepEqual(cleaned.connectionModes, {});
  assert.deepEqual(cleaned.connectionRules, {});
  const audit = await request("/api/admin/audit?limit=100&offset=0");
  assert(
    audit.items.some(
      (e) => e.connection === "postgres" && e.status === "denied",
    ),
  );
  assert(httpSeen.length >= 6);
  // A separate token makes the fixed-window assertion independent of earlier fixture traffic.
  const limited = await request("/api/admin/tokens", {
    name: "rate-fixture",
    connections: [sqlite.id],
  });
  token = limited.token;
  for (let i = 0; i < 60; i++)
    await ai("sqlite_query", { connection: "sqlite", sql: "SELECT 1" });
  const throttled = await ai(
    "sqlite_query",
    { connection: "sqlite", sql: "SELECT 1" },
    "rate_limited",
  );
  assert.equal(throttled.reason, "token_rate_limited");
  assert.equal(throttled.code, "rate_limited");
  assert(Number(throttled.retryAfterSecs) >= 1, "MCP retry delay");
  token = full;
  const throttleAudit = await request("/api/admin/audit?tokenId=" + limited.id);
  assert(
    throttleAudit.items.some(
      (e) => e.status === "denied" && e.reason === "token_rate_limited",
    ),
  );
  console.log(
    JSON.stringify({
      event: "extra_connectors_verified",
      checks: [
        "connection-timeout",
        "error-codes-retry-after",
        "secret-masking","table-column-rules",
        "token-readonly-override",
        "scope-delete-cleanup",
        "default-and-explicit-row-caps",
        "schema-discovery",
        "production-environment",
        "token-mcp-rate-limit-audit",
        "catalog",
        "postgres-password",
        "postgres-readonly-transaction",
        "postgres-private-ssh",
        "postgres-tls-no-downgrade",
        "sqlite-native",
        "sqlite-writes",
        "http-basic-auth",
        "clickhouse-readonly-settings",
        "search-readonly-routes",
        "http-private-ssh",
        "token-scope",
        "mcp",
        "cli",
        "audit",
      ],
    }),
  );
} catch (error) {
  printGatewayLogTail(logs);
  throw error;
} finally {
  if (child?.exitCode === null) {
    const exit = once(child, "exit");
    child.kill();
    await exit;
  }
  for (const s of sockets) s.destroy();
  for (const s of servers) await new Promise((r) => s.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
}

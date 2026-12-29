import { promisify } from "node:util";
import {
  callMcpTool,
  mcpRequest,
  printGatewayLogTail,
  timedFetch,
} from "./mcp-test-client.mjs";
// End-to-end compatibility tests use an isolated vault and protocol fixtures, never ~/.warden.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import crypto from "node:crypto";
import { spawn, execFile, execFileSync } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2";
import ssh2 from "ssh2";
const { Server: SshServer } = ssh2;
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { writeLegacyVault, readLegacyVault } from "./legacy-vault.mjs";
const execFileAsync = promisify(execFile);
const PORT = 7799,
  BASE = `http://127.0.0.1:${PORT}`,
  MASTER = "rust-compat-master";
const WINDOWS = process.platform === "win32";
// macOS ships a sqlite3 command; Windows has none, so use the SQLite built into Node there.
const sqliteExec = async (file, statements) => {
  if (!WINDOWS) return execFileSync("/usr/bin/sqlite3", [file, statements]);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec(statements);
  } finally {
    db.close();
  }
};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "warden-rust-test-"));
const clientHome = path.join(dir, "ai-client-fixtures");
let child,
  session,
  replacementSsh,
  logs = "",
  token;
const sockets = new Set();
const track = (s) => {
  sockets.add(s);
  s.on("close", () => sockets.delete(s));
  s.on("error", () => {});
  return s;
};
// A saved connection as the edit form would resubmit it: secrets blank (meaning "keep").
const sudoOffBaseline = (connection) => ({
  ...connection,
  password: "",
  privateKey: "",
  passphrase: "",
});
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const req = async (route, body, auth = token, expected = 200, method) => {
  const verb = method || (body === undefined ? "GET" : "POST");
  const res = await timedFetch(
    BASE + route,
    {
      method: verb,
      headers: {
        "Content-Type": "application/json",
        ...(session ? { "X-Warden-Session": session } : {}),
        ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    `${verb} ${route}`,
  );
  const raw = await res.text();
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid response ${route}: ${raw}\n${logs}`);
  }
  assert.equal(
    res.status,
    expected,
    `${route}: ${JSON.stringify(value)}\n${logs}`,
  );
  return value;
};
const ai = (name, args = {}, auth = token, expectedCode = null) =>
  callMcpTool(BASE, auth, name, args, expectedCode);
const redisSeen = [];
const redis = net.createServer((socket) => {
  track(socket);
  let buffer = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const lines = buffer.toString().split("\r\n");
      if (lines.length < 2) return;
      const count = Number(lines[0].slice(1));
      if (lines.length < count * 2 + 2) return;
      const args = Array.from({ length: count }, (_, i) => lines[i * 2 + 2]);
      const length = Buffer.byteLength(
        lines.slice(0, count * 2 + 1).join("\r\n") + "\r\n",
      );
      buffer = buffer.subarray(length);
      redisSeen.push(args);
      const cmd = args[0].toUpperCase();
      socket.write(
        cmd === "GET"
          ? "$5\r\nhello\r\n"
          : cmd === "MGET"
            ? "*3\r\n$1\r\na\r\n$-1\r\n$1\r\nc\r\n"
            : "+OK\r\n",
      );
      if (!buffer.length) return;
    }
  });
});
const sqlSeen = [];
const sqlServer = mysql.createServer();
sqlServer.on("connection", (conn) => {
  track(conn.stream);
  conn.on("error", () => {});
  conn.serverHandshake({
    protocolVersion: 10,
    serverVersion: "8.0.0-warden-fixture",
    connectionId: 1,
    statusFlags: 2,
    characterSet: 45,
    capabilityFlags: 0x00088201,
    authCallback: (_info, done) => {
      done();
      conn.sequenceId = 0;
    },
  });
  conn.on("ping", () => {
    conn.sequenceId = 1;
    conn.writeOk();
  });
  conn.on("query", (sql) => {
    conn.sequenceId = 1;
    sqlSeen.push(sql);
    if (sql.includes("max_allowed_packet"))
      (conn.writeColumns([
        {
          catalog: "def",
          schema: "",
          table: "",
          orgTable: "",
          orgName: "",
          name: "max_allowed_packet",
          columnType: 3,
          characterSet: 45,
          columnLength: 20,
          flags: 0,
          decimals: 0,
        },
      ]),
        conn.writeTextRow(["16777216"]),
        conn.writeEof());
    else if (sql.includes("forced_write"))
      conn.writeError({
        code: 1792,
        message: "Cannot execute statement in a READ ONLY transaction",
      });
    else if (/^SELECT/i.test(sql))
      (conn.writeColumns([
        {
          catalog: "def",
          schema: "",
          table: "",
          orgTable: "",
          orgName: "",
          name: "answer",
          columnType: 3,
          characterSet: 45,
          columnLength: 20,
          flags: 0,
          decimals: 0,
        },
        {
          catalog: "def",
          schema: "",
          table: "",
          orgTable: "",
          orgName: "",
          name: "name",
          columnType: 253,
          characterSet: 45,
          columnLength: 100,
          flags: 0,
          decimals: 0,
        },
      ]),
        conn.writeTextRow(["1", "fixture"]),
        conn.writeEof());
    else conn.writeOk({ affectedRows: 0 });
    conn.sequenceId = 0;
  });
});
// libssh2 exercises a real SSH handshake, encrypted key auth, exec, and nested direct-tcpip tunnels.
const hostKey = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const encryptedKey = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: {
    type: "pkcs1",
    format: "pem",
    cipher: "aes-256-cbc",
    passphrase: "key-pass",
  },
  publicKeyEncoding: { type: "spki", format: "pem" },
}).privateKey;
const sudoSeen = [];
const pathProbes = [];
const ssh = new SshServer({ hostKeys: [hostKey] }, (client) => {
  client.on("error", () => {});
  client.on("authentication", (ctx) => {
    if (
      (ctx.method === "password" && ctx.password === "secret") ||
      ctx.method === "publickey"
    )
      ctx.accept();
    else ctx.reject();
  });
  client.on("ready", () => {
    client.on("session", (accept) => {
      const session = accept();
      session.on("exec", (accept, reject, info) => {
        const stream = accept();
        // Records what a sudo call received without echoing it back to the caller.
        if (info.command.startsWith("sudo -S")) {
          let stdin = "";
          stream.on("data", (chunk) => (stdin += chunk));
          stream.on("end", () => {
            sudoSeen.push({ command: info.command, stdin });
            stream.write("active\n");
            stream.exit(0);
            stream.end();
          });
          return;
        }
        // The login test's capability probes: who the account is, and whether sudo needs a password.
        if (info.command === "id -un; id -Gn") {
          stream.write("deploy\ndeploy adm\n");
          stream.exit(0);
          stream.end();
          return;
        }
        if (info.command === "sudo -n true") {
          stream.stderr.write("sudo: a password is required\n");
          stream.exit(1);
          stream.end();
          return;
        }
        // The path lookup behind the generated sudoers rules: this server has cat and
        // systemctl in system directories and nothing else.
        if (info.command.startsWith("for c in ")) {
          pathProbes.push(info.command);
          const names = info.command.slice("for c in ".length).split(";")[0].split(" ");
          const known = { cat: "/usr/bin/cat", systemctl: "/usr/bin/systemctl" };
          stream.write(names.map((name) => `${name}=${known[name] ?? ""}\n`).join(""));
          stream.exit(0);
          stream.end();
          return;
        }
        const noMatch = info.command === "grep -c ERROR /tmp/info.log";
        const grepError = info.command === "grep ERROR /tmp/missing.log";
        if (!noMatch) stream.stderr.write("fixture diagnostic\n");
        stream.write(noMatch ? "0\n" : `ran: ${info.command}\n`);
        stream.exit(
          grepError ? 2 : info.command === "false" || noMatch ? 1 : 0,
        );
        stream.end();
      });
    });
    client.on("tcpip", (accept, reject, info) => {
      const stream = accept();
      const socket = track(net.connect(info.destPort, info.destIP));
      stream.on("error", () => socket.destroy());
      socket.on("error", () => stream.destroy());
      stream.pipe(socket).pipe(stream);
    });
  });
  client.on("close", () => {});
});
const stop = async () => {
  if (child && child.exitCode === null) {
    const exited = once(child, "exit");
    child.kill("SIGTERM");
    await exited;
  }
  child = null;
};
const start = async () => {
  child = spawn(
    path.resolve("target/release/warden-gateway"),
    ["serve", String(PORT)],
    {
      env: {
        ...process.env,
        WARDEN_KEYCHAIN_MODE: "disabled",
        WARDEN_HOME: dir,
        WARDEN_CLIENT_HOME: clientHome,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stderr.on("data", (b) => (logs += b));
  child.stdout.on("data", (b) => (logs += b));
  for (let i = 0; i < 100; i++) {
    try {
      const s = await fetch(BASE + "/api/admin/status").then((r) => r.json());
      if (s.dataDir === dir) return;
    } catch {}
    await delay(100);
  }
  throw new Error("Rust gateway failed " + logs);
};
// 一批连接同时到达时，每一个都要有应答。
// tiny_http 的线程池原来会在这种时候漏掉连接：它以为还有空闲线程，把连接排进队列，其实已经没有线程可叫，
// 这个连接要等别的连接关闭才轮得到（修复和原因见 vendor/tiny_http/WARDEN.md）。CI 上表现为下面那段
// 并发压力测试偶发超时。这里把时机造出来而不是碰运气：先暂停网关进程，让连接在系统里排队，再恢复，
// 网关一醒来就要一口气接完这一批。只在线程池还是刚启动的状态时才测得出来，所以每次启动之后调用一次。
// 等应答的时间不能放宽：正常情况下恢复之后几毫秒就全部答完；被漏掉的连接也不是永远没人管，
// 别的连接一关（比如几秒后空闲断开的那条探测连接）它就会被捡起来，等久了就看不出问题。
const BURST_CONNECTIONS = 33,
  BURST_QUEUE_MS = 200,
  BURST_ANSWER_MS = 2000;
const simultaneousArrivals = async () => {
  // Windows 没有暂停进程的信号；线程池的代码各平台是同一份，在 macOS 和 Linux 上测到就够了。
  if (WINDOWS) return;
  const opened = [];
  const answered = (socket) =>
    new Promise((resolve) => {
      socket.on("connect", () =>
        // 连接保持不关，和真实的客户端一样：正是这一点让被漏掉的连接等不到线程。
        socket.write(
          `GET /api/admin/status HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nConnection: keep-alive\r\n\r\n`,
        ),
      );
      socket.once("data", () => resolve(true));
      socket.on("error", () => resolve(false));
      setTimeout(() => resolve(false), BURST_ANSWER_MS);
    });
  child.kill("SIGSTOP");
  try {
    for (let i = 0; i < BURST_CONNECTIONS; i++)
      opened.push(net.connect(PORT, "127.0.0.1"));
    const answers = opened.map(answered);
    await delay(BURST_QUEUE_MS);
    child.kill("SIGCONT");
    const unanswered = (await Promise.all(answers)).filter((ok) => !ok).length;
    assert.equal(
      unanswered,
      0,
      `${unanswered} of ${BURST_CONNECTIONS} simultaneous connections were never answered`,
    );
  } finally {
    child.kill("SIGCONT");
    for (const socket of opened) socket.destroy();
  }
};
try {
  assert.equal(
    await fetch(BASE + "/api/admin/status", {
      signal: AbortSignal.timeout(500),
    })
      .then(() => true)
      .catch(() => false),
    false,
    "7799 already in use",
  );
  const redisPort = await listen(redis),
    mysqlPort = await listen(sqlServer._server),
    sshPort = await listen(ssh);
  // Fresh installs must not accept a cross-site first-password setup either.
  await start();
  await simultaneousArrivals();
  for (const headers of [
    { Origin: "https://evil.example", "Content-Type": "text/plain" },
    { Origin: "https://evil.example", "Content-Type": "application/json" },
    { "Content-Type": "text/plain" },
  ]) {
    const response = await fetch(BASE + "/api/admin/setup", {
      method: "POST",
      headers,
      body: JSON.stringify({ password: "attacker-master" }),
    });
    assert.equal(response.status, headers.Origin ? 403 : 415);
    assert.equal((await req("/api/admin/status")).initialized, false);
  }
  await stop();
  // A vault in the retired Node gateway's v1 format. Rust must read it without any conversion or password reset.
  const vaultFile = path.join(dir, "vault.json");
  writeLegacyVault(vaultFile, MASTER, {
    connections: [
      {
        id: "legacy",
        name: "Legacy MySQL",
        type: "mysql",
        host: "127.0.0.1",
        port: mysqlPort,
        username: "root",
        password: "old-secret",
        readonly: true,
      },
      // Saved under the earlier SSH permission model: a custom command list, and allowed
      // directories on a connection that ran anything.
      {
        id: "legacy-ssh-custom",
        name: "Legacy SSH custom list",
        type: "ssh",
        host: "127.0.0.1",
        port: sshPort,
        username: "test",
        password: "secret",
        readonly: false,
        sshPolicy: "allowlist",
        commandAllowlist: ["rm", "tail"],
      },
      {
        id: "legacy-ssh-fenced",
        name: "Legacy SSH fenced",
        type: "ssh",
        host: "127.0.0.1",
        port: sshPort,
        username: "test",
        password: "secret",
        readonly: false,
        sshPolicy: "unrestricted",
        configPaths: [{ path: "/etc/nginx", access: "read_write" }],
      },
    ],
    tokens: [
      {
        id: "legacy-token",
        name: "Old token",
        hash: crypto
          .createHash("sha256")
          .update("wd_legacy_fixture")
          .digest("hex"),
        prefix: "wd_old",
        createdAt: new Date().toISOString(),
        revoked: false,
        connections: null,
      },
    ],
  });
  await start();
  await simultaneousArrivals();
  assert.equal((await req("/api/admin/status")).backend, "rust");
  // Service lifetime must advance without a UI session, and restart with the gateway.
  const firstUptime = (await req("/api/admin/status")).uptimeSeconds;
  assert(Number.isInteger(firstUptime) && firstUptime >= 0);
  await delay(1100);
  assert((await req("/api/admin/status")).uptimeSeconds > firstUptime);
  // Rejected before password verification: browser simple requests cannot unlock or consume throttle.
  for (const [origin, type, expected] of [
    ["https://evil.example", "text/plain", 403],
    ["null", "application/json", 403],
    ["https://evil.example", "application/json", 403],
    [undefined, "text/plain", 415],
    [undefined, "application/x-www-form-urlencoded", 415],
    [undefined, undefined, 415],
  ]) {
    const response = await fetch(BASE + "/api/admin/unlock", {
      method: "POST",
      headers: {
        ...(origin ? { Origin: origin } : {}),
        ...(type ? { "Content-Type": type } : {}),
      },
      body: JSON.stringify({ password: MASTER }),
    });
    assert.equal(response.status, expected);
    assert.equal((await req("/api/admin/status")).unlocked, false);
  }
  await req("/api/admin/connections", undefined, undefined, 401);
  await req("/api/admin/ai-clients", undefined, undefined, 401);
  await req("/api/admin/unlock", { password: "wrong" }, undefined, 400);
  session = (await req("/api/admin/unlock", { password: MASTER })).session;
  // The unlock rewrote the two old SSH connections. Nothing they could not do before is possible
  // now without a person looking first: the custom list is read-only, and the one that loses its
  // directory limit is disabled.
  const migrated = await req("/api/admin/connections");
  const oldCustom = migrated.find((c) => c.id === "legacy-ssh-custom");
  assert.equal(oldCustom.readonly, true);
  assert.equal(oldCustom.disabled ?? false, false);
  assert.deepEqual(oldCustom.sshRetired, { commands: ["rm", "tail"] });
  const oldFenced = migrated.find((c) => c.id === "legacy-ssh-fenced");
  assert.equal(oldFenced.sshUnrestricted, true);
  assert.equal(oldFenced.disabled, true);
  assert.deepEqual(oldFenced.sshRetired, {
    configPaths: [{ path: "/etc/nginx", access: "read_write" }],
  });
  for (const c of [oldCustom, oldFenced])
    for (const field of ["sshPolicy", "commandAllowlist", "sudoServices", "configPaths"])
      assert.equal(c[field] ?? null, null, `${c.id} ${field}`);
  const migrationRecords = (
    await req("/api/admin/audit?actor=admin&q=" + encodeURIComponent("no longer supported"))
  ).items.filter((r) => r.action === "connection_migrated");
  assert.equal(migrationRecords.length, 2);
  assert(migrationRecords.every((r) => r.status === "ok" && r.summary?.code));
  for (const c of [oldCustom, oldFenced])
    await req("/api/admin/connections/" + c.id, undefined, undefined, 200, "DELETE");
  const legacy = (await req("/api/admin/connections"))[0];
  assert.equal(legacy.hasPassword, true);
  assert.equal(legacy.password, undefined);
  const issued = await req("/api/admin/tokens", {
    name: "Test AI",
    connections: null,
  });
  token = issued.token;
  assert.equal((await ai("list_connections"))[0].name, "Legacy MySQL");
  assert.equal(issued.secret, undefined);
  assert.equal(issued.hash, undefined);
  assert.equal(issued.hasSecret, true);
  const listedTokens = await req("/api/admin/tokens");
  assert(
    listedTokens.every(
      (t) =>
        t.secret === undefined && t.hash === undefined && t.token === undefined,
    ),
  );
  assert.equal(
    listedTokens.find((t) => t.id === "legacy-token").hasSecret,
    false,
  );
  await req(
    "/api/admin/tokens/legacy-token/reveal",
    { password: MASTER },
    token,
    400,
  );
  await req(
    "/api/admin/tokens/" + issued.id + "/reveal",
    { password: "wrong" },
    token,
    400,
  );
  assert.equal(
    (
      await req("/api/admin/tokens/" + issued.id + "/reveal", {
        password: MASTER,
      })
    ).token,
    token,
  );
  // Every integration lives under a fixture home, never the caller's real ~/.claude/.cursor/.codex.
  // Cursor installs as Cursor.app on macOS and as a "cursor" folder under Programs on Windows.
  fs.mkdirSync(path.join(clientHome, "Applications", WINDOWS ? "cursor" : "Cursor.app"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(clientHome, ".cursor"), { recursive: true });
  const cursorOriginal = JSON.stringify({
    mcpServers: { other: { command: "keep-me" } },
    unrelated: true,
  });
  fs.writeFileSync(path.join(clientHome, ".cursor/mcp.json"), cursorOriginal);
  let aiClients = await req("/api/admin/ai-clients");
  assert.equal(aiClients.length, 4);
  assert(aiClients.every((c) => c.configPath.startsWith(clientHome)));
  assert.equal(aiClients.find((c) => c.id === "cursor").evidence, "app");
  assert(!JSON.stringify(aiClients).includes(token));
  for (const c of aiClients) {
    const result = await req("/api/admin/ai-clients/" + c.id + "/install", {
      tokenId: issued.id,
      revision: c.revision,
      replace: false,
    });
    assert.equal(result.ok, true);
    // Windows has no mode bits: the file inherits its directory's access control instead.
    if (!WINDOWS) assert.equal(fs.statSync(c.configPath).mode & 0o777, 0o600);
    const written = fs.readFileSync(c.configPath, "utf8");
    assert(written.includes(token));
    if (c.id === "codex") {
      assert(written.includes("[mcp_servers.warden.http_headers]"));
      assert(written.includes("127.0.0.1:7799/mcp"));
    } else {
      const config = JSON.parse(written),
        section = c.id === "vscode" ? "servers" : "mcpServers";
      assert.equal(
        config[section].warden.headers.Authorization,
        "Bearer " + token,
      );
      if (c.id === "cursor") {
        assert.equal(config.unrelated, true);
        assert.equal(config.mcpServers.other.command, "keep-me");
        assert.equal(
          fs.readFileSync(result.backupPath, "utf8"),
          cursorOriginal,
        );
      }
    }
    await req(
      "/api/admin/ai-clients/" + c.id + "/install",
      { tokenId: issued.id, revision: c.revision, replace: true },
      token,
      400,
    );
  }
  aiClients = await req("/api/admin/ai-clients");
  assert(aiClients.every((c) => c.configured));
  const cursorClient = aiClients.find((c) => c.id === "cursor");
  await req(
    "/api/admin/ai-clients/cursor/install",
    { tokenId: issued.id, revision: cursorClient.revision },
    token,
    400,
  );
  await req("/api/admin/ai-clients/cursor/install", {
    tokenId: issued.id,
    revision: cursorClient.revision,
    replace: true,
  });
  await req(
    "/api/admin/ai-clients/cursor/install",
    {
      tokenId: "does-not-exist",
      revision: cursorClient.revision,
      replace: true,
    },
    token,
    400,
  );
  const currentCursor = (await req("/api/admin/ai-clients")).find(
    (c) => c.id === "cursor",
  );
  await req(
    "/api/admin/ai-clients/cursor/install",
    {
      tokenId: "legacy-token",
      token: "wd_wrong",
      revision: currentCursor.revision,
      replace: true,
    },
    token,
    400,
  );
  await req("/api/admin/ai-clients/cursor/install", {
    tokenId: "legacy-token",
    token: "wd_legacy_fixture",
    revision: currentCursor.revision,
    replace: true,
  });
  assert.equal(
    JSON.parse(fs.readFileSync(currentCursor.configPath, "utf8")).mcpServers
      .warden.headers.Authorization,
    "Bearer wd_legacy_fixture",
  );

  assert.equal(
    (await req("/api/admin/connections/legacy/reveal", { password: MASTER }))
      .password,
    "old-secret",
  );
  const save = (b) => req("/api/admin/connections", b);

  // 钥匙串解锁会把管理会话交给调用方，所以只认界面壳转发的请求：独立运行的网关没有界面壳，
  // 本机进程直接请求一律拒绝（先于“此环境不支持钥匙串”的判断，证明拦在碰钥匙串之前）。
  const keychainRefused = await req(
    "/api/admin/unlock-keychain",
    {},
    null,
    403,
  );
  assert.equal(keychainRefused.reason, "keychain_shell_only");

  // 已保存的凭据只发往填写它时的地址：只凭会话把连接指到别处，网关不会带着旧密码连过去。
  let sinkConnections = 0;
  const sink = net.createServer((socket) => {
    sinkConnections++;
    track(socket);
    socket.on("error", () => {});
    socket.end();
  });
  const sinkPort = await listen(sink);
  const movable = await save({
    name: "Move fixture",
    type: "redis",
    host: "127.0.0.1",
    port: redisPort,
    username: "default",
    password: "redis-pass",
    readonly: true,
  });
  const moved = { ...movable, port: sinkPort, password: "" };
  for (const route of ["/api/admin/connections/test", "/api/admin/connections"]) {
    const refused = await req(route, moved, token, 403);
    assert.equal(refused.code, "master_required", route);
    const wrong = await req(
      route,
      { ...moved, masterPassword: "not-the-master" },
      token,
      403,
    );
    assert.equal(wrong.code, "master_rejected", route);
  }
  assert.equal(sinkConnections, 0, "被拦下的请求不应该连出去");
  assert.equal(
    (await req("/api/admin/connections")).find((c) => c.id === movable.id).port,
    redisPort,
  );
  // 同一个地址换种写法、只改别的字段，都不算搬家。
  await save({ ...movable, port: String(redisPort), description: "仍在原处", password: "" });
  // 重新填写凭据，或验证主密码，才放行；后者留下一条审计。
  await save({ ...moved, password: "typed-again" });
  await save({ ...movable, password: "redis-pass" });
  await save({ ...moved, masterPassword: MASTER });
  const movedAudit = (await req("/api/admin/audit?connection=" + encodeURIComponent("Move fixture"))).items
    .filter((item) => item.action === "connection_moved");
  assert.equal(movedAudit.length, 1);
  assert.doesNotMatch(JSON.stringify(movedAudit), /redis-pass|typed-again/);
  // 跳板机搬家会截走经它转发的连接的凭据：重填它自己的密码不够，必须验证主密码。
  const hop = await save({
    name: "Move jump fixture",
    type: "ssh",
    host: "127.0.0.1",
    port: sinkPort,
    username: "ops",
    password: "hop-pass",
  });
  await save({ ...movable, via: hop.id, masterPassword: MASTER, password: "" });
  const hopMoved = { ...hop, host: "localhost", password: "attacker-chosen" };
  assert.equal(
    (await req("/api/admin/connections", hopMoved, token, 403)).code,
    "master_required",
  );
  // 管理员改动访问规则、增删连接都要在审计页看得到（原来只进日志文件）。
  await save({ ...movable, via: hop.id, readonly: false, password: "" });
  await req("/api/admin/connections/" + movable.id, undefined, token, 200, "DELETE");
  await req("/api/admin/connections/" + hop.id, undefined, token, 200, "DELETE");
  const adminTrail = (
    await req("/api/admin/audit?connection=" + encodeURIComponent("Move fixture"))
  ).items
    .filter((item) => item.client === "Administrator")
    .map((item) => `${item.action}:${item.content}`)
    .reverse();
  assert.deepEqual(adminTrail, [
    "connection_created:Added a connection (read-only)",
    "connection_moved:Changed the address or jump host and kept the saved credentials",
    "connection_moved:Changed the address or jump host and kept the saved credentials",
    "connection_rules_changed:Changed the access rules: read-only",
    "connection_deleted:Deleted the connection",
  ]);
  assert.doesNotMatch(JSON.stringify(adminTrail), /redis-pass|typed-again|hop-pass/);
  sink.close();

  const maria = await save({
    name: "MariaDB fixture",
    type: "mariadb",
    host: "127.0.0.1",
    port: mysqlPort,
    username: "root",
    password: "secret",
    readonly: true,
  });
  assert.equal(
    (await ai("mariadb_query", { connection: maria.name, sql: "SELECT 1" }))
      .rows[0].name,
    "fixture",
  );
  await ai(
    "mariadb_query",
    { connection: maria.name, sql: "SELECT 1 INTO/**/OUTFILE '/tmp/blocked'" },
    token,
    "policy_denied",
  );
  // TLS 不降级：对方不支持 TLS 时连接失败，而不是悄悄改用明文；开 TLS 又走跳板的组合直接拒绝保存。
  const mariaTls = await save({
    name: "MariaDB TLS fixture",
    type: "mariadb",
    host: "127.0.0.1",
    port: mysqlPort,
    username: "root",
    password: "secret",
    readonly: true,
    tls: true,
  });
  const noTls = await req(
    "/api/admin/connections/" + mariaTls.id + "/test",
    {},
    token,
    400,
  );
  assert.doesNotMatch(noTls.error, /Connected successfully/);
  await ai(
    "mariadb_query",
    { connection: mariaTls.name, sql: "SELECT 1" },
    token,
    "execution_failed",
  );
  const tlsViaJump = await req(
    "/api/admin/connections",
    { ...mariaTls, name: "MariaDB TLS via jump", id: undefined, via: "legacy-ssh", password: "secret" },
    token,
    400,
  );
  assert.equal(tlsViaJump.reason, "mysql_tls_via_jump");
  await req("/api/admin/connections/" + mariaTls.id, undefined, token, 200, "DELETE");
  const r = await save({
    name: "Redis fixture",
    type: "redis",
    host: "127.0.0.1",
    port: redisPort,
    username: "default",
    password: "redis-pass",
    database: "2",
    readonly: true,
  });
  const s = await save({
    name: "SSH fixture",
    type: "ssh",
    host: "127.0.0.1",
    port: sshPort,
    username: "test",
    password: "secret",
    readonly: true,
  });
  const key = await save({
    name: "SSH encrypted key",
    type: "ssh",
    host: "127.0.0.1",
    port: sshPort,
    username: "test",
    privateKey: encryptedKey,
    passphrase: "key-pass",
    readonly: true,
  });
  // The login test reports what it checked, and says so when it silently pinned a new host key.
  const firstLogin = await req("/api/admin/connections/" + key.id + "/test", {});
  assert.equal(firstLogin.message.code, "ssh_login_ok");
  // The fingerprint is shown where the user is looking, not only on the settings page.
  assert.match(firstLogin.notes[0].message, /SHA256:/);
  assert.equal(firstLogin.enrolledFingerprints.length, 1);
  assert.equal(firstLogin.notes[0].code, "ssh_fingerprint_recorded");
  assert.deepEqual(firstLogin.enrolledHosts, [`127.0.0.1:${sshPort}`]);
  const secondLogin = await req(
    "/api/admin/connections/" + key.id + "/test",
    {},
  );
  assert.equal(secondLogin.enrolledHosts, undefined);
  assert.equal(secondLogin.notes, undefined);
  // A connection saved without a port stores the type's default, so the list can show it.
  const portless = await save({
    name: "Portless fixture",
    type: "postgres",
    host: "127.0.0.1",
    username: "reader",
    password: "secret",
    readonly: true,
  });
  assert.equal(portless.port, 5432);
  await req("/api/admin/connections/" + portless.id, undefined, token, 200, "DELETE");
  // The list order is the administrator's arrangement: an edit keeps its place, and a new order
  // is accepted only as a complete permutation of the saved connections.
  const listedIds = async () =>
    (await req("/api/admin/connections")).map((c) => c.id);
  const arranged = await listedIds();
  assert(arranged.length >= 3);
  const firstListed = (await req("/api/admin/connections"))[0];
  await save({ ...firstListed, description: "kept in place" });
  assert.deepEqual(await listedIds(), arranged);
  const reversed = [...arranged].reverse();
  await req("/api/admin/connections/order", { ids: reversed });
  assert.deepEqual(await listedIds(), reversed);
  for (const ids of [
    reversed.slice(1),
    [reversed[0], ...reversed.slice(0, -1)],
    [...reversed.slice(1), "missing"],
    "not-a-list",
  ]) {
    const refused = await req(
      "/api/admin/connections/order",
      { ids },
      token,
      409,
    );
    assert.equal(refused.code, "connections_changed");
  }
  assert.deepEqual(await listedIds(), reversed);
  await req("/api/admin/connections/order", { ids: arranged });
  await save({ ...firstListed, description: firstListed.description ?? "" });
  assert.deepEqual(await listedIds(), arranged);
  // Switching a connection off hides it from the AI and refuses it by name with a code the AI can
  // act on; its settings and grants stay, and switching it back on restores access.
  const legacyId = (await req("/api/admin/connections")).find(
    (c) => c.name === "Legacy MySQL",
  ).id;
  const switchedOff = await req(
    "/api/admin/connections/" + legacyId + "/enabled",
    { enabled: false },
  );
  assert.equal(switchedOff.disabled, true);
  assert.equal(switchedOff.password, undefined);
  assert(
    !(await ai("list_connections")).some((c) => c.name === "Legacy MySQL"),
  );
  const refusedDisabled = await ai(
    "mysql_query",
    { connection: "Legacy MySQL", sql: "SELECT 1" },
    token,
    "connection_disabled",
  );
  assert.match(refusedDisabled.hint, /Do not retry/);
  const dryRun = await ai("check_policy", {
    connection: "Legacy MySQL",
    sql: "SELECT 1",
  });
  assert.equal(dryRun.allowed, false);
  assert.equal(dryRun.code, "connection_disabled");
  // The administrator can still test a disabled connection before switching it back on.
  await req("/api/admin/connections/" + legacyId + "/test", {});
  await req(
    "/api/admin/connections/" + legacyId + "/enabled",
    { enabled: "yes" },
    token,
    400,
  );
  const switchedOn = await req(
    "/api/admin/connections/" + legacyId + "/enabled",
    { enabled: true },
  );
  assert.equal(switchedOn.disabled, undefined);
  assert(
    (await ai("list_connections")).some((c) => c.name === "Legacy MySQL"),
  );
  const switchAudit = (await req("/api/admin/audit?limit=20&offset=0")).items
    .filter((a) => /^connection_(dis|en)abled$/.test(a.action))
    .map((a) => a.action);
  assert.deepEqual(switchAudit, ["connection_enabled", "connection_disabled"]);
  // A disabled token is refused outright, can be switched back on, and keeps its id through a rename.
  const spare = await req("/api/admin/tokens", {
    name: "Spare fixture",
    connections: null,
  });
  assert((await ai("list_connections", undefined, spare.token)).length > 0);
  assert.equal(
    (await req("/api/admin/tokens/" + spare.id + "/enabled", { enabled: false }))
      .disabled,
    true,
  );
  await ai("list_connections", undefined, spare.token, "token_disabled");
  await req("/api/admin/tokens/" + spare.id + "/enabled", { enabled: true });
  assert((await ai("list_connections", undefined, spare.token)).length > 0);
  const renamed = await req("/api/admin/tokens/" + spare.id + "/name", {
    name: "  Renamed fixture  ",
  });
  assert.equal(renamed.name, "Renamed fixture");
  assert.equal(renamed.id, spare.id);
  assert.equal(renamed.token, undefined);
  assert.equal(renamed.hash, undefined);
  assert((await ai("list_connections", undefined, spare.token)).length > 0);
  for (const name of ["", "   ", "x".repeat(61)])
    await req("/api/admin/tokens/" + spare.id + "/name", { name }, token, 400);
  await req("/api/admin/tokens/" + spare.id + "/revoke", {});
  await req(
    "/api/admin/tokens/" + spare.id + "/enabled",
    { enabled: true },
    token,
    400,
  );
  assert.equal(
    (await ai("mysql_query", { connection: "Legacy MySQL", sql: "SELECT 1" }))
      .rows[0].name,
    "fixture",
  );
  assert(sqlSeen.includes("START TRANSACTION READ ONLY"));
  assert(sqlSeen.includes("ROLLBACK"));
  assert(
    sqlSeen.includes("SELECT 1 LIMIT 201"),
    "plain SELECT gets the row cap in the database: " +
      JSON.stringify(sqlSeen.slice(-5)),
  );
  await ai(
    "mysql_query",
    { connection: "Legacy MySQL", sql: "DELETE FROM t" },
    token,
    "policy_denied",
  );
  await ai("list_connections", {}, "wd_nope", "token_invalid");
  // Retired REST paths must not dispatch, even with a valid token.
  for (const [route, method] of [
    ["connections", "GET"],
    ["mysql", "POST"],
    ["check", "POST"],
  ]) {
    const response = await fetch(BASE + "/api/v1/" + route, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      ...(method === "POST"
        ? {
            body: JSON.stringify({
              connection: "Legacy MySQL",
              sql: "SELECT 1",
            }),
          }
        : {}),
    });
    assert.equal(response.status, 404);
  }
  await ai(
    "mysql_query",
    { connection: "Legacy MySQL", sql: "DELETE FROM t" },
    token,
    "policy_denied",
  );
  await ai(
    "mysql_query",
    { connection: "Legacy MySQL", sql: "SELECT forced_write()" },
    token,
    "readonly_violation",
  );
  assert.equal(
    (await ai("redis_command", { connection: r.name, command: 'GET "my key"' }))
      .result,
    "hello",
  );
  assert.deepEqual(
    (await ai("redis_command", { connection: r.name, command: "MGET a b c" }))
      .result,
    ["a", null, "c"],
  );
  assert(redisSeen.some((a) => a.join("|") === "AUTH|default|redis-pass"));
  assert(redisSeen.some((a) => a.join("|") === "SELECT|2"));
  await ai(
    "redis_command",
    { connection: r.name, command: "SET key value" },
    token,
    "policy_denied",
  );
  await ai(
    "redis_command",
    { connection: r.name, command: "MEMORY PURGE" },
    token,
    "policy_denied",
  );
  const blockedSsh = await save({
    name: "Path fixture",
    type: "ssh",
    host: "127.0.0.1",
    port: sshPort,
    username: "test",
    password: "secret",
    readonly: true,
    deniedPaths: ["/srv/private/../private", "/srv/private"],
  });
  assert.deepEqual(blockedSsh.deniedPaths, ["/srv/private"]);
  const describedPath = (await ai("list_connections")).find(
    (c) => c.name === blockedSsh.name,
  );
  assert.deepEqual(describedPath.deniedPaths, ["/srv/private"]);
  assert.equal(describedPath.pathRestrictionMode, "auxiliary");
  await ai(
    "ssh_exec",
    { connection: blockedSsh.name, command: "cat /srv/private/secret" },
    token,
    "policy_denied",
  );
  for (const deniedPaths of [["relative"], ["/"], [42], "bad"])
    await req(
      "/api/admin/connections",
      { ...blockedSsh, deniedPaths },
      token,
      400,
    );
  const sshResult = await ai("ssh_exec", {
    connection: s.name,
    command: "ls -la",
  });
  assert.equal(sshResult.code, 0);
  assert.match(sshResult.stdout, /ran: ls/);
  assert.match(sshResult.stderr, /diagnostic/);
  // A denial must tell the AI it hit a permission boundary and what to try instead.
  const deniedChain = await ai(
    "ssh_exec",
    { connection: s.name, command: "ls > /tmp/nope" },
    token,
    "policy_denied",
  );
  assert.match(deniedChain.hint, /single quotes/);
  assert.match(deniedChain.hint, /do not retry it unchanged/);
  assert(!deniedChain.error.includes("do not retry it unchanged"));
  const precheck = await ai("check_policy", {
    connection: s.name,
    command: "ls $(whoami)",
  });
  assert.equal(precheck.allowed, false);
  assert.match(precheck.hint, /single quotes/);
  // Dry runs do not count against the rate limit, so the remaining refusals are checked that way.
  const refused = async (command) =>
    assert.equal(
      (await ai("check_policy", { connection: s.name, command })).allowed,
      false,
      command,
    );
  // A sequence is judged command by command: the second one here is not a view command.
  await refused("ls; touch nope");
  // View-only pipelines and sequences pass when every stage is a view command, and fail on any
  // stage that is not.
  // Quoted punctuation is data for the program: the command reaches the server exactly as written.
  const quoted = String.raw`date; ps -eo pid,cmd | grep -E "app-(cron|manager)\b|^\s*$" | grep -v 'a;b && $(c)' | sort | uniq -c`;
  assert.equal(
    (await ai("ssh_exec", { connection: s.name, command: quoted })).stdout,
    `ran: ${quoted}\n`,
  );
  for (const command of [
    "ls | sh",
    "ls | tee /tmp/x",
    "ls | sort -o /tmp/x",
  ])
    await ai(
      "ssh_exec",
      { connection: s.name, command },
      token,
      "policy_denied",
    );

  for (const command of [
    'grep "$(whoami)" /etc/passwd',
    "grep a /etc/hosts 2>/dev/null",
    "ls | uniq /etc/hosts /tmp/x",
  ])
    await refused(command);

  // Extra commands are added on top of the view commands; they never replace them.
  const extra = await save({
    ...s,
    id: undefined,
    name: "SSH extra commands",
    password: "secret",
    extraCommands: ["curl", " apt list ", "curl"],
  });
  assert.deepEqual(extra.extraCommands, ["curl", "apt list"]);
  // Not a setting of its own for SSH: it follows from the access fields.
  assert.equal(extra.readonly, false);
  const describedExtra = (await ai("list_connections")).find(
    (c) => c.name === extra.name,
  );
  assert.equal(describedExtra.readonly, false);
  for (const listed of ["ls", "curl", "apt list"])
    assert(describedExtra.allowedCommands.includes(listed), listed);
  for (const command of ["curl https://example.com", "ls /etc/nginx"])
    assert.equal(
      (await ai("ssh_exec", { connection: extra.name, command })).code,
      0,
      command,
    );
  // A view command keeps its argument rules next to the extra ones.
  for (const command of ["apt install anything", "sort -o /tmp/out /etc/hosts"])
    await ai(
      "ssh_exec",
      { connection: extra.name, command },
      token,
      "policy_denied",
    );
  const viewOnly = await save({ ...extra, extraCommands: [] });
  assert.equal(viewOnly.readonly, true);
  assert.equal(viewOnly.extraCommands ?? null, null);
  await ai(
    "ssh_exec",
    { connection: extra.name, command: "curl https://example.com" },
    token,
    "policy_denied",
  );
  // Three hops test each connector against forwarding, then refuse a cycle before mutation.
  const hop2 = await save({
    ...s,
    id: undefined,
    name: "Hop 2",
    via: s.id,
    password: "secret",
  });
  const hop3 = await save({
    ...s,
    id: undefined,
    name: "Hop 3",
    via: hop2.id,
    password: "secret",
  });
  const tunneled = await save({
    ...r,
    id: undefined,
    name: "Redis tunneled",
    via: hop3.id,
    password: "redis-pass",
  });
  assert.equal(
    (await ai("redis_command", { connection: tunneled.name, command: "GET k" }))
      .result,
    "hello",
  );
  const tunneledSql = await save({
    ...legacy,
    id: undefined,
    name: "MySQL tunneled",
    via: hop3.id,
    password: "old-secret",
  });
  assert.equal(
    (await ai("mysql_query", { connection: tunneledSql.name, sql: "SELECT 1" }))
      .rows[0].name,
    "fixture",
  );
  const tunneledSsh = await save({
    ...s,
    id: undefined,
    name: "SSH tunneled",
    via: hop3.id,
    password: "secret",
  });
  assert.equal(
    (await ai("ssh_exec", { connection: tunneledSsh.name, command: "ls" }))
      .code,
    0,
  );
  // 改跳板要先过主密码确认；这里测的是确认之后的那道：不能把跳板链连成环。
  await req(
    "/api/admin/connections",
    { ...s, via: hop3.id, masterPassword: MASTER },
    token,
    400,
  );
  assert.equal(
    (await req("/api/admin/connections")).find((c) => c.id === s.id).via,
    null,
  );
  await req("/api/admin/connections/" + s.id, undefined, token, 400, "DELETE");
  const pins = await req("/api/admin/ssh-hostkeys");
  assert.match(pins[`127.0.0.1:${sshPort}`].fingerprint, /^SHA256:/);
  const nonzeroSsh = await save({
    ...s,
    id: undefined,
    name: "SSH nonzero fixture",
    sshUnrestricted: true,
    password: "secret",
  });
  assert.equal(
    (await ai("ssh_exec", { connection: nonzeroSsh.name, command: "false" }))
      .code,
    1,
  );
  const failedCommand = (
    await req(
      "/api/admin/audit?connection=" +
        encodeURIComponent(nonzeroSsh.name) +
        "&status=error",
    )
  ).items;
  assert(
    failedCommand.some(
      (row) =>
        row.content === "false" &&
        row.message.includes("1") &&
        row.outcome === "exit_nonzero",
    ),
  );
  const grepNoMatch = await ai("ssh_exec", {
    connection: nonzeroSsh.name,
    command: "grep -c ERROR /tmp/info.log",
  });
  assert.equal(grepNoMatch.code, 1);
  assert.equal(grepNoMatch.stdout, "0\n");
  assert.equal(grepNoMatch.outcome, "no_match");
  const grepError = await ai("ssh_exec", {
    connection: nonzeroSsh.name,
    command: "grep ERROR /tmp/missing.log",
  });
  assert.equal(grepError.code, 2);
  const grepAudit = (
    await req(
      "/api/admin/audit?connection=" + encodeURIComponent(nonzeroSsh.name),
    )
  ).items;
  assert(
    grepAudit.some(
      (row) =>
        row.content === "grep -c ERROR /tmp/info.log" &&
        row.status === "ok" &&
        row.outcome === "no_match" &&
        row.message.includes("1"),
    ),
  );
  assert(
    grepAudit.some(
      (row) =>
        row.content === "grep ERROR /tmp/missing.log" && row.status === "error",
    ),
  );
  const reviewQuery = new URLSearchParams({
    since: "2000-01-01T00:00:00Z",
    until: "2100-01-01T00:00:00Z",
    connection: nonzeroSsh.name,
  });
  const review = await req("/api/admin/audit-review?" + reviewQuery);
  assert.equal(review.totals.count, 3);
  assert.equal(review.totals.noMatch, 1);
  assert.equal(review.totals.errors, 2);
  assert.equal(review.groups.length, 1);
  assert.equal(review.taskCount, 0);
  assert.deepEqual(review.groups[0].connections, [nonzeroSsh.name]);
  await req(
    "/api/admin/audit-review?since=invalid&until=invalid",
    undefined,
    token,
    400,
  );
  // Fields of the earlier permission model are not taken back: a caller that still sends them
  // gets a read-only connection, not what the fields used to mean.
  const retiredFields = await save({
    ...s,
    id: undefined,
    name: "SSH retired fields",
    password: "secret",
    readonly: false,
    sshPolicy: "unrestricted",
    commandAllowlist: ["rm"],
    sudoServices: [{ name: "mms", operations: ["restart"] }],
    configPaths: [{ path: "/etc/nginx", access: "read_write" }],
  });
  assert.equal(retiredFields.readonly, true);
  for (const field of ["sshPolicy", "commandAllowlist", "sudoServices", "configPaths"])
    assert.equal(retiredFields[field] ?? null, null, field);
  for (const command of ["rm /tmp/x", "sudo systemctl restart mms.service"])
    await ai(
      "ssh_exec",
      { connection: retiredFields.name, command },
      token,
      "policy_denied",
    );
  assert.equal(sudoSeen.length, 0);
  for (const invalid of [
    { extraCommands: "rm" },
    { extraCommands: [1] },
    { extraCommands: ["a\nb"] },
    { sshUnrestricted: "yes" },
  ])
    await req(
      "/api/admin/connections",
      { ...retiredFields, ...invalid },
      token,
      400,
    );
  // sudo: the password meets only `sudo -v`; the allowed command runs after stdin
  // is pointed at /dev/null, so a command that reads stdin can never print the password back.
  const SUDO_PRIME = "sudo -S -p '' -v || exit 1; exec </dev/null; ";
  const rootView = await save({
    ...s,
    id: undefined,
    name: "SSH root view fixture",
    password: "secret",
    allowSudo: true,
  });
  assert.equal(rootView.allowSudo, true);
  const describedRoot = (await ai("list_connections")).find(
    (c) => c.name === rootView.name,
  );
  assert.equal(describedRoot.sudo, true);
  assert.match(describedRoot.sudoUsage, /sudo <command>/);
  // Restricted connections state their writing rules up front instead of teaching by refusal.
  assert.match(describedRoot.commandSyntax, /single quotes/);
  const seenBefore = sudoSeen.length;
  const rootResult = await ai("ssh_exec", {
    connection: rootView.name,
    command: "sudo  tail -n 5 /var/log/messages | grep err",
  });
  assert.equal(rootResult.code, 0);
  assert(!JSON.stringify(rootResult).includes("secret"));
  assert.deepEqual(sudoSeen.slice(seenBefore), [
    {
      // The trailing exit keeps the shell as sudo's parent, so the primed credential is found.
      command: `${SUDO_PRIME}sudo -n -- tail -n 5 /var/log/messages | grep err\nexit $?`,
      stdin: "secret\n",
    },
  ]);
  // sudo never widens the mode, cannot choose a user, and keeps away from key material.
  for (const command of [
    "sudo rm /var/log/messages",
    "sudo -u postgres cat /var/log/messages",
    "sudo cat /etc/shadow",
    "sudo cat /home/deploy/.ssh/id_ed25519",
    "sudo cat /var/log/messages; sudo rm /var/log/messages",
  ])
    await ai(
      "ssh_exec",
      { connection: rootView.name, command },
      token,
      "policy_denied",
    );
  // A command without sudo is not primed and receives nothing on stdin.
  const plainResult = await ai("ssh_exec", {
    connection: rootView.name,
    command: "tail -n 5 /var/log/messages",
  });
  assert.equal(plainResult.stdout, "ran: tail -n 5 /var/log/messages\n");
  assert.equal(sudoSeen.length, seenBefore + 1);
  // The login test tells the user what this account can do, including whether sudo will work.
  const rootLogin = await req(
    "/api/admin/connections/" + rootView.id + "/test",
    {},
  );
  // What the login can do comes back as data; the interface words it.
  assert.equal(rootLogin.message.code, "ssh_login_ok");
  assert.equal(rootLogin.capabilities.account, "deploy");
  assert.deepEqual(rootLogin.capabilities.groups, ["deploy", "adm"]);
  assert.equal(rootLogin.capabilities.sudo, "password");
  // With sudo on in a restricted mode, the test also returns sudoers rules built from where
  // this server keeps the allowed programs.
  const { sudoers, ...abilities } = rootLogin.capabilities;
  assert.deepEqual(abilities, {
    account: "deploy",
    groups: ["deploy", "adm"],
    readsSystemLogs: true,
    sudo: "password",
  });
  assert.equal(sudoers.file, "/etc/sudoers.d/warden-deploy");
  assert.equal(sudoers.passwordless, false);
  assert.match(sudoers.rules, /^Cmnd_Alias WARDEN_CMDS = \\\n {4}\/usr\/bin\/cat, \\\n/m);
  assert.match(sudoers.rules, /\/usr\/bin\/systemctl status, \\\n {4}\/usr\/bin\/systemctl status \*/);
  assert(sudoers.rules.endsWith("deploy ALL=(root) WARDEN_CMDS\n"));
  assert(sudoers.missing.includes("tail") && !sudoers.missing.includes("cat"));
  // The lookup is one fixed loop over plain program names in sudo's own search directories.
  assert.match(
    pathProbes.at(-1),
    /^for c in ls cat [a-z0-9 ]+; do p=; for d in \/usr\/local\/sbin \/usr\/local\/bin \/usr\/sbin \/usr\/bin \/sbin \/bin; do if /,
  );
  assert(!JSON.stringify(rootLogin).includes("secret"));
  assert.deepEqual(sudoSeen.at(-1), {
    command: "sudo -S -p '' -v",
    stdin: "secret\n",
  });
  // The form tests a draft before saving: turning sudo on in the form must be probed too,
  // even though the saved connection still has it off.
  const draftLogin = await req("/api/admin/connections/test", {
    ...sudoOffBaseline(rootView),
    allowSudo: true,
  });
  assert.equal(draftLogin.capabilities.sudo, "password");
  // The switch is a boolean and exists only on SSH connections.
  await req(
    "/api/admin/connections",
    { ...rootView, allowSudo: "yes" },
    token,
    400,
  );
  const sudoOff = await save({ ...rootView, allowSudo: false });
  assert.equal(sudoOff.allowSudo ?? null, null);
  await ai(
    "ssh_exec",
    { connection: rootView.name, command: "sudo tail -n 5 /var/log/messages" },
    token,
    "policy_denied",
  );
  // Switching a key login to a password login must drop the saved key explicitly:
  // an empty secret still means "keep", and a kept key would win over the new password.
  const switching = await save({
    ...s,
    id: undefined,
    name: "SSH switch auth fixture",
    readonly: true,
    privateKey: encryptedKey,
    passphrase: "key-pass",
    password: "",
  });
  assert.equal(switching.hasPrivateKey, true);
  const kept = await save({ ...switching, password: "secret" });
  assert.equal(kept.hasPrivateKey, true);
  const switched = await save({
    ...switching,
    password: "secret",
    clearSecrets: ["privateKey", "passphrase"],
  });
  assert.equal(switched.hasPrivateKey, false);
  assert.equal(switched.hasPassphrase, false);
  assert.equal(switched.hasPassword, true);
  assert.equal(
    (await req("/api/admin/connections/" + switched.id + "/test", {})).message
      .code,
    "ssh_login_ok",
  );
  await req(
    "/api/admin/connections",
    { ...switched, clearSecrets: ["host"] },
    token,
    400,
  );
  await new Promise((resolve) => ssh.close(resolve));
  let stolenCredentials = 0;
  const changedKey = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  }).privateKey;
  replacementSsh = new SshServer({ hostKeys: [changedKey] }, (c) => {
    c.on("error", () => {});
    c.on("authentication", (ctx) => {
      stolenCredentials++;
      ctx.reject();
    });
  });
  replacementSsh.listen(sshPort, "127.0.0.1");
  await once(replacementSsh, "listening");
  const mismatch = await ai(
    "ssh_exec",
    { connection: s.name, command: "ls" },
    token,
    "execution_failed",
  );
  assert.equal(mismatch.reason, "ssh_fingerprint_mismatch");
  assert.equal(stolenCredentials, 0);
  const pinsAfter = await req("/api/admin/ssh-hostkeys");
  assert.deepEqual(pinsAfter, pins);
  await req(
    "/api/admin/ssh-hostkeys/forget",
    {
      identity: `127.0.0.1:${sshPort}`,
      fingerprint: pins[`127.0.0.1:${sshPort}`].fingerprint,
      password: "wrong",
    },
    token,
    400,
  );
  assert.deepEqual(await req("/api/admin/ssh-hostkeys"), pins);
  for (const sql of [
    "SELECT 1 INTO/**/OUTFILE '/tmp/no'",
    "SELECT 1 INTO/**/DUMPFILE '/tmp/no'",
    "SELECT 1 FOR/**/UPDATE",
    "SELECT 1 /*! INTO OUTFILE '/tmp/no' */",
  ]) {
    const before = sqlSeen.length;
    await ai(
      "mysql_query",
      { connection: legacy.name, sql },
      token,
      "policy_denied",
    );
    assert.equal(sqlSeen.length, before);
  }
  const scoped = await req("/api/admin/tokens", {
    name: "Scoped",
    connections: [r.id],
  });
  assert.equal(
    (await ai("list_connections", undefined, scoped.token)).length,
    1,
  );
  await ai(
    "mysql_query",
    { connection: legacy.name, sql: "SELECT 1" },
    scoped.token,
    "out_of_scope",
  );
  await req("/api/admin/tokens/" + scoped.id + "/scope", { connections: [] });
  assert.deepEqual(await ai("list_connections", undefined, scoped.token), []);
  await req("/api/admin/tokens/" + scoped.id + "/revoke", {});
  await req(
    "/api/admin/tokens/" + scoped.id + "/reveal",
    { password: MASTER },
    token,
    400,
  );
  await req(
    "/api/admin/ai-clients/cursor/install",
    { tokenId: scoped.id, revision: "absent" },
    token,
    400,
  );
  await ai("list_connections", undefined, scoped.token, "token_invalid");
  // Use the official client, not a hand-crafted imitation of MCP.
  const client = new Client({ name: "warden-regression", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(BASE + "/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  assert.equal((await client.listTools()).tools.length, 15);
  const mcpList = await client.callTool({
    name: "list_connections",
    arguments: {},
  });
  assert(JSON.parse(mcpList.content[0].text).some((c) => c.name === r.name));
  const mcpDenied = await client.callTool({
    name: "redis_command",
    arguments: { connection: r.name, command: "SET k v" },
  });
  assert.equal(mcpDenied.isError, true);
  assert.equal(mcpDenied.structuredContent.code, "policy_denied");
  // Dry runs answer the same question without touching Redis, quota or the audit log.
  const auditBefore = (await req("/api/admin/audit?limit=1")).total;
  const dryDenied = JSON.parse(
    (
      await client.callTool({
        name: "check_policy",
        arguments: { connection: r.name, command: "SET k v" },
      })
    ).content[0].text,
  );
  assert.equal(dryDenied.allowed, false);
  assert.equal(dryDenied.code, "policy_denied");
  const dryOk = JSON.parse(
    (
      await client.callTool({
        name: "check_policy",
        arguments: { connection: r.name, command: "GET k" },
      })
    ).content[0].text,
  );
  assert.equal(dryOk.allowed, true);
  assert.equal(dryOk.readonly, true);
  const dryMissing = JSON.parse(
    (
      await client.callTool({
        name: "check_policy",
        arguments: { connection: "nope", command: "GET k" },
      })
    ).content[0].text,
  );
  assert.equal(dryMissing.code, "connection_not_found");
  assert.equal(
    (await req("/api/admin/audit?limit=1")).total,
    auditBefore,
    "check_policy must not be audited",
  );
  // Structured results and resources: clients can attach a connection with @ instead of a tool round-trip.
  const structuredOk = await client.callTool({
    name: "redis_command",
    arguments: { connection: r.name, command: "GET k" },
  });
  assert.equal(structuredOk.structuredContent.result, "hello");
  assert.deepEqual(JSON.parse(structuredOk.content[0].text).result, "hello");
  const resources = (await client.listResources()).resources;
  assert(resources.some((x) => x.uri === "warden://connections"));
  const redisResource = resources.find((x) => x.name === r.name);
  assert(redisResource, "per-connection resource");
  const readAll = await client.readResource({ uri: "warden://connections" });
  assert(JSON.parse(readAll.contents[0].text).some((c) => c.name === r.name));
  const readOne = await client.readResource({ uri: redisResource.uri });
  assert.equal(JSON.parse(readOne.contents[0].text).connection.name, r.name);
  await assert.rejects(
    client.readResource({ uri: "warden://connections/does-not-exist" }),
  );
  const mcpOk = await client.callTool({
    name: "redis_command",
    arguments: { connection: r.name, command: "GET k" },
  });
  assert.equal(JSON.parse(mcpOk.content[0].text).result, "hello");
  // Task labels: every tool advertises them, the handshake explains them, and audit rows carry the pair.
  assert(
    (await client.listTools()).tools.every(
      (t) =>
        t.inputSchema.properties.task &&
        t.inputSchema.properties.task_id &&
        !(t.inputSchema.required || []).includes("task"),
    ),
  );
  assert((client.getInstructions() || "").includes("task_id"));
  for (let i = 0; i < 2; i++)
    await client.callTool({
      name: "redis_command",
      arguments: {
        connection: r.name,
        command: "GET k",
        task_id: "t_demo",
        task: "核对订单",
      },
    });
  await client.callTool({
    name: "redis_command",
    arguments: { connection: r.name, command: "GET k", task_id: "t_demo" },
  });
  for (let i = 0; i < 2; i++)
    await client.callTool({
      name: "list_connections",
      arguments: { task: "只带标题" },
    });
  await client.callTool({
    name: "redis_command",
    arguments: {
      connection: r.name,
      command: "GET k",
      task_id: "has space",
      task: "坏 id",
    },
  });
  await client.close();
  const demo = await req("/api/admin/audit?taskId=t_demo&tokenId=" + issued.id);
  assert.equal(demo.total, 3);
  assert(
    demo.items.every((i) => i.taskTitle === "核对订单"),
    "id-only call borrows the title",
  );
  const taskSummary = await req(
    "/api/admin/audit-task?taskId=t_demo&tokenId=" + issued.id,
  );
  assert.equal(taskSummary.count, 3);
  assert.equal(taskSummary.title, "核对订单");
  assert(taskSummary.first <= taskSummary.last);
  await req("/api/admin/audit-task?taskId=t_demo", undefined, token, 400);
  const titled = (
    await req("/api/admin/audit?tokenId=" + issued.id + "&limit=10")
  ).items.filter((i) => i.taskTitle === "只带标题");
  assert.equal(titled.length, 2);
  assert(
    titled[0].taskId.startsWith("t_") && titled[0].taskId === titled[1].taskId,
    "title-only calls share one minted id",
  );
  const badId = (
    await req("/api/admin/audit?tokenId=" + issued.id + "&limit=10")
  ).items.find((i) => i.taskTitle === "坏 id");
  assert(
    badId && badId.taskId && badId.taskId !== "has space",
    "invalid id is replaced, not stored",
  );
  // Task metadata now has one JSON representation for all clients.
  await ai("redis_command", {
    connection: r.name,
    command: "GET k",
    task_id: "t_body",
    task: "正文任务",
  });
  assert.equal(
    (await req("/api/admin/audit?taskId=t_body&tokenId=" + issued.id)).items[0]
      .taskTitle,
    "正文任务",
  );
  // Another token reusing the same id must not borrow this token's title.
  const stranger = await req("/api/admin/tokens", {
    name: "Stranger",
    connections: null,
  });
  await ai(
    "redis_command",
    { connection: r.name, command: "GET k", task_id: "t_demo" },
    stranger.token,
  );
  assert.equal(
    (await req("/api/admin/audit?taskId=t_demo&tokenId=" + stranger.id))
      .items[0].taskTitle,
    null,
  );
  await req("/api/admin/tokens/" + stranger.id + "/revoke", {});
  const denied = await req("/api/admin/audit?status=denied");
  assert(denied.total >= 7);
  assert(denied.items.some((i) => i.via === "mcp"));
  const audit = await req("/api/admin/audit");
  assert(audit.items.some((i) => i.status === "ok"));
  const onlyAi = await req("/api/admin/audit?actor=ai");
  assert(onlyAi.items.length > 0);
  assert(
    onlyAi.items.every(
      (i) => i.tokenId || ["mcp", "http", "cli"].includes(i.via),
    ),
  );
  const onlyAdmin = await req("/api/admin/audit?actor=admin");
  assert(onlyAdmin.items.length > 0);
  assert(onlyAdmin.items.every((i) => i.via === "app"));
  // Export writes the current selection where the user chose; CSV opens in Excel, JSON for scripts.
  const exportCsv = path.join(dir, "audit.csv");
  const exported = await req("/api/admin/audit/export", {
    path: exportCsv,
    status: "denied",
  });
  assert.equal(exported.count, denied.total);
  const csvText = fs.readFileSync(exportCsv, "utf8");
  assert(csvText.startsWith("\ufeffid,ts,client"));
  assert.equal(csvText.trim().split("\n").length, denied.total + 1);
  const exportJson = path.join(dir, "audit.json");
  assert(
    (await req("/api/admin/audit/export", { path: exportJson, actor: "ai" }))
      .count > 0,
  );
  assert(Array.isArray(JSON.parse(fs.readFileSync(exportJson, "utf8"))));
  await req("/api/admin/audit/export", { path: "relative.csv" }, token, 400);
  await req(
    "/api/admin/audit/export",
    { path: path.join(dir, "audit.txt") },
    token,
    400,
  );
  assert(
    (await req("/api/admin/audit?actor=admin&limit=1")).items[0].action ===
      "export_audit",
  );
  const unread = await req("/api/admin/audit-denials?after=0");
  assert(unread.count > 0 && unread.latest > 0);
  assert.equal(
    (await req("/api/admin/audit-denials?after=" + unread.latest)).count,
    0,
  );
  // Change feed for followers: ascending revisions, paged by limit, scoped by actor.
  const feed = await req("/api/admin/audit-changes?after=0&limit=3&actor=ai");
  assert.equal(feed.items.length, 3);
  assert(
    feed.items[0].rev < feed.items[1].rev &&
      feed.items[1].rev < feed.items[2].rev,
  );
  assert(
    feed.items.every(
      (i) => i.tokenId || ["mcp", "http", "cli"].includes(i.via),
    ),
  );
  assert.equal(
    (await req("/api/admin/audit-changes?after=" + unread.latest)).items.length,
    0,
  );
  await req("/api/admin/audit-changes?after=-1", undefined, token, 400);
  await req("/api/admin/audit-denials?after=-1", undefined, token, 400);
  const badHost = await new Promise((resolve, reject) => {
    http
      .get(
        BASE + "/api/admin/status",
        { headers: { Host: "evil.example" } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      )
      .on("error", reject);
  });
  assert.equal(badHost, 403);
  execFileSync("target/release/warden-gateway", ["ls"], {
    env: {
      ...process.env,
      WARDEN_KEYCHAIN_MODE: "disabled",
      WARDEN_PORT: String(PORT),
      WARDEN_TOKEN: token,
    },
    stdio: "pipe",
  });
  execFileSync("target/release/warden-gateway", ["ls"], {
    env: {
      ...process.env,
      WARDEN_KEYCHAIN_MODE: "disabled",
      WARDEN_PORT: String(PORT),
      WARDEN_TOKEN: token,
      WARDEN_TASK_ID: "t_cli",
      WARDEN_TASK: "命令行\n任务",
    },
    stdio: "pipe",
  });
  const cliTask = await req(
    "/api/admin/audit?taskId=t_cli&tokenId=" + issued.id,
  );
  assert.equal(cliTask.total, 1);
  assert.equal(cliTask.items[0].via, "cli");
  assert.equal(cliTask.items[0].taskTitle, "命令行 任务");
  // All CLI connector output stays unwrapped, including Redis's own result field.
  const cliEnv = {
    ...process.env,
    WARDEN_PORT: String(PORT),
    WARDEN_TOKEN: token,
    HTTP_PROXY: "http://127.0.0.1:1",
    http_proxy: "http://127.0.0.1:1",
  };
  const runCli = (args, extra = {}) =>
    execFileAsync("target/release/warden-gateway", args, {
      env: { ...cliEnv, ...extra },
    });
  assert(Array.isArray(JSON.parse((await runCli(["ls"])).stdout)));
  // CLI checks share MCP policy verdicts without executing, auditing or enqueuing approval.
  const beforeCliCheck = (await req("/api/admin/audit?limit=1")).total;
  assert.equal(
    JSON.parse((await runCli(["check", "Legacy MySQL", "SELECT 1"])).stdout)
      .allowed,
    true,
  );
  const cliDenied = JSON.parse(
    (await runCli(["check", r.name, "SET k v"])).stdout,
  );
  assert.equal(cliDenied.allowed, false);
  assert.equal(cliDenied.code, "policy_denied");
  assert.equal(
    JSON.parse((await runCli(["check", r.name, "GET k"])).stdout)
      .requiresApproval,
    false,
  );
  const cliMissing = JSON.parse(
    (await runCli(["check", "missing-connection", "SELECT 1"])).stdout,
  );
  assert.equal(cliMissing.code, "connection_not_found");
  await assert.rejects(
    runCli(["check", "Legacy MySQL"]),
    (e) => e.code === 1 && e.stderr.includes("Usage"),
  );
  await assert.rejects(
    runCli(["check", "Legacy MySQL", "SELECT 1"], {
      WARDEN_TOKEN: "wd_invalid",
    }),
    (e) => e.code === 1 && e.stdout === "",
  );
  assert.equal((await req("/api/admin/audit?limit=1")).total, beforeCliCheck);

  assert.equal(
    JSON.parse((await runCli(["sql", "Legacy MySQL", "SELECT 1"])).stdout)
      .rows[0].name,
    "fixture",
  );
  assert.equal(
    JSON.parse(
      (
        await runCli(["redis", r.name, "GET k"], {
          WARDEN_TASK_ID: "t_cli_exec",
          WARDEN_TASK: "核对命令行结果",
        })
      ).stdout,
    ).result,
    "hello",
  );
  const cliExecution = await req(
    "/api/admin/audit?taskId=t_cli_exec&tokenId=" + issued.id,
  );
  assert(
    !(await req("/api/admin/audit?limit=500")).items.some(
      (row) =>
        row.via === "cli" && row.action === "initialize" && row.status === "ok",
    ),
  );
  assert.equal(cliExecution.total, 1);
  assert.equal(cliExecution.items[0].via, "cli");
  assert.equal(cliExecution.items[0].taskTitle, "核对命令行结果");
  await assert.rejects(
    runCli(["redis", r.name, "SET k v"]),
    (e) => e.code === 1 && e.stdout === "" && /read-only/.test(e.stderr),
  );
  await assert.rejects(
    runCli(["ls"], { WARDEN_TOKEN: "wd_invalid" }),
    (e) => e.code === 1 && e.stdout === "" && /token/.test(e.stderr),
  );
  await assert.rejects(
    runCli(["ls"], { WARDEN_TOKEN: "" }),
    (e) => e.code === 1 && e.stdout === "" && /WARDEN_TOKEN/.test(e.stderr),
  );
  // Terminal users get status without credentials and the audit log behind the master password.
  const cliStatus = execFileSync("target/release/warden-gateway", ["status"], {
    env: { ...process.env, WARDEN_PORT: String(PORT) },
    encoding: "utf8",
  });
  assert(cliStatus.includes("unlocked") && cliStatus.includes(dir));
  const cliAudit = execFileSync(
    "target/release/warden-gateway",
    ["audit", "--limit", "5"],
    {
      env: { ...process.env, WARDEN_PORT: String(PORT) },
      input: MASTER + "\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  assert(
    cliAudit.split("\n").filter(Boolean).length >= 1 &&
      /ok|denied|failed/.test(cliAudit),
  );
  assert.throws(() =>
    execFileSync("target/release/warden-gateway", ["audit"], {
      env: { ...process.env, WARDEN_PORT: String(PORT) },
      input: "wrong-password\n",
      stdio: ["pipe", "pipe", "pipe"],
    }),
  );
  await req("/api/admin/lock", {});
  await ai("list_connections", undefined, token, "locked");
  // AI 工具先于解锁启动：握手和工具清单照常完成（用官方客户端，和真实工具走同一套握手），
  // 这样它不会把 Warden 记成“连接失败”；但锁着的时候什么都做不了，连接列表也拿不到。
  const earlyClient = new Client({ name: "warden-early-bird", version: "1" });
  await earlyClient.connect(
    new StreamableHTTPClientTransport(new URL(BASE + "/mcp"), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const lockedTools = (await earlyClient.listTools()).tools;
  assert.equal(lockedTools.length, 15);
  // 工具清单是固定的一份：里面没有任何连接的名字或地址。
  assert.doesNotMatch(JSON.stringify(lockedTools), /Redis tunneled|MariaDB fixture|127\.0\.0\.1/);
  const whileLocked = await earlyClient.callTool({ name: "list_connections", arguments: {} });
  assert.equal(whileLocked.isError, true);
  assert.equal(whileLocked.structuredContent.code, "locked");
  await assert.rejects(earlyClient.listResources());
  // 握手不验令牌（校验值在锁着的保险箱里），所以令牌写错的工具此时也连得上……
  const wrongToken = new Client({ name: "warden-wrong-token", version: "1" });
  await wrongToken.connect(
    new StreamableHTTPClientTransport(new URL(BASE + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer wd_not_a_real_token" } },
    }),
  );
  assert.equal((await wrongToken.listTools()).tools.length, 15);
  // 解锁之后，同一个连接直接可用，不需要重连。
  session = (await req("/api/admin/unlock", { password: MASTER })).session;
  const afterUnlock = await earlyClient.callTool({ name: "list_connections", arguments: {} });
  assert.notEqual(afterUnlock.isError, true);
  assert(JSON.parse(afterUnlock.content[0].text).length > 0);
  // ……但它什么也做不了：令牌在第一次调用时照常被拒。
  const wrongTokenCall = await wrongToken.callTool({ name: "list_connections", arguments: {} }).catch((e) => e);
  assert(
    wrongTokenCall instanceof Error || wrongTokenCall.isError === true,
    JSON.stringify(wrongTokenCall),
  );
  assert.doesNotMatch(JSON.stringify(wrongTokenCall?.content ?? ""), /Redis tunneled/);
  await earlyClient.close();
  await wrongToken.close().catch(() => {});
  await req("/api/admin/lock", {});
  await ai("list_connections", undefined, token, "locked");
  await req("/api/admin/connections", undefined, token, 401);
  await stop();
  const reread = readLegacyVault(vaultFile, MASTER);
  assert(reread.connections.some((c) => c.name === "Redis tunneled"));
  assert(reread.tokens.some((t) => t.name === "Test AI"));
  await start();
  await simultaneousArrivals();
  assert.equal((await req("/api/admin/status")).unlocked, false);
  session = (await req("/api/admin/unlock", { password: MASTER })).session;
  assert((await req("/api/admin/connections")).length >= 8);
  assert.equal(
    (
      await req("/api/admin/tokens/" + issued.id + "/reveal", {
        password: MASTER,
      })
    ).token,
    token,
  );
  assert.deepEqual(
    await req("/api/admin/ssh-hostkeys"),
    pins,
    "host pins must survive encrypted-vault restart",
  );
  await req(
    "/api/admin/ssh-hostkeys/forget",
    {
      identity: `127.0.0.1:${sshPort}`,
      fingerprint: "stale-fingerprint",
      password: MASTER,
    },
    token,
    400,
  );
  assert.deepEqual(await req("/api/admin/ssh-hostkeys"), pins);
  await req("/api/admin/ssh-hostkeys/forget", {
    identity: `127.0.0.1:${sshPort}`,
    fingerprint: pins[`127.0.0.1:${sshPort}`].fingerprint,
    password: MASTER,
  });
  assert.equal(
    (await req("/api/admin/ssh-hostkeys"))[`127.0.0.1:${sshPort}`],
    undefined,
  );
  // 卡住之后探一下网关还答不答，等的时间要短：它如果活着，状态接口是毫秒级的。
  const STRESS_PROBE_TIMEOUT_MS = 3000;
  // Stress the request-authentication / dispatch seam while lock clears the decrypted tree.
  for (let round = 0; round < 3; round++) {
    const listing = Array.from({ length: 32 }, () =>
      mcpRequest(BASE, token, "tools/call", {
        name: "list_connections",
        arguments: {},
      }).then(({ status, value }) => {
        assert([200, 423, 429].includes(status));
        if (status === 429) assert.equal(value.error.data.code, "rate_limited");
        if (status === 200 && value.result?.isError)
          assert.equal(value.result.structuredContent.code, "locked");
      }),
    );
    // 锁定和这批请求一起等：分开等的话，某个请求先失败会变成“未处理的拒绝”直接结束进程，
    // 来不及打印网关日志。请求在上面已经全部发出，发出的先后顺序没有变。
    const outcomes = await Promise.allSettled([
      ...listing,
      req("/api/admin/lock", {}),
    ]);
    const failed = outcomes.filter((outcome) => outcome.status === "rejected");
    if (failed.length) {
      // 这一段过去在 CI 上偶发超时，网关日志里什么都没有。原因已经查明并修掉：tiny_http 的线程池
      // 会漏掉同时到达的连接（见 vendor/tiny_http/WARDEN.md，上面的 simultaneousArrivals 专门测它）。
      // 下面的诊断留着：再卡住时能分清是网关整个不应答了，还是它活着、只是个别请求没有到它手里。
      let probe;
      try {
        const answer = await fetch(BASE + "/api/admin/status", {
          signal: AbortSignal.timeout(STRESS_PROBE_TIMEOUT_MS),
        });
        const body = await answer.json();
        probe = `answered ${answer.status} unlocked=${body.unlocked}`;
      } catch (error) {
        probe = `no answer (${error.name})`;
      }
      console.error(
        `--- stress round ${round}: ${failed.length} of ${outcomes.length} requests failed; ` +
          `lock request ${outcomes.at(-1).status}; gateway afterwards: ${probe}`,
      );
      throw failed[0].reason;
    }
    assert.equal((await req("/api/admin/status")).unlocked, false);
    session = (await req("/api/admin/unlock", { password: MASTER })).session;
  }
  // Token expiry, gateway settings and master-password change.
  const expiring = await req("/api/admin/tokens", {
    name: "Expiring",
    connections: null,
    expiresInDays: 30,
  });
  const listedExpiring = (await req("/api/admin/tokens")).find(
    (t) => t.id === expiring.id,
  );
  assert.equal(listedExpiring.expired, false);
  assert(Date.parse(listedExpiring.expiresAt) - Date.now() > 29 * 864e5);
  assert((await ai("list_connections", undefined, expiring.token)).length > 0);
  assert.equal(
    (await req("/api/admin/tokens")).find((t) => t.id === issued.id)
      .expiresAt ?? null,
    null,
  );
  for (const expiresInDays of [0, -1, "30", 3651])
    await req(
      "/api/admin/tokens",
      { name: "Bad expiry", connections: null, expiresInDays },
      token,
      400,
    );
  // Renewal keeps the same secret: the AI client's existing config keeps working.
  assert.equal(
    (
      await req("/api/admin/tokens/" + expiring.id + "/expiry", {
        expiresInDays: null,
      })
    ).expiresAt,
    null,
  );
  assert.equal(
    (await req("/api/admin/tokens")).find((t) => t.id === expiring.id)
      .expiresAt,
    null,
  );
  const renewed = await req("/api/admin/tokens/" + expiring.id + "/expiry", {
    expiresInDays: 90,
  });
  assert(Date.parse(renewed.expiresAt) - Date.now() > 89 * 864e5);
  assert((await ai("list_connections", undefined, expiring.token)).length > 0);
  await req(
    "/api/admin/tokens/" + expiring.id + "/expiry",
    { expiresInDays: 0 },
    token,
    400,
  );
  await req(
    "/api/admin/tokens/" + scoped.id + "/expiry",
    { expiresInDays: 30 },
    token,
    400,
  );
  await req(
    "/api/admin/tokens/missing/expiry",
    { expiresInDays: 30 },
    token,
    400,
  );
  assert(
    (await req("/api/admin/audit?q=" + encodeURIComponent("Renewed"))).total >= 2,
  );
  // The admin UI must not manufacture AI activity; only an authenticated client request does.
  const untouched = await req("/api/admin/tokens", {
    name: "Same name",
    connections: null,
  });
  assert.equal(
    (await req("/api/admin/token-activity"))[untouched.id],
    undefined,
  );
  await ai("list_connections", undefined, untouched.token);
  const activity = (await req("/api/admin/token-activity"))[untouched.id];
  assert.equal(activity.via, "mcp");
  assert(Number.isFinite(Date.parse(activity.lastUsedAt)));
  const sameName = await req("/api/admin/tokens", {
    name: "Same name",
    connections: null,
  });
  const filteredActivity = await req(
    "/api/admin/audit?tokenId=" + encodeURIComponent(untouched.id),
  );
  assert(filteredActivity.total >= 1);
  assert(filteredActivity.items.every((row) => row.tokenId === untouched.id));
  assert.equal(
    (await req("/api/admin/audit?tokenId=" + encodeURIComponent(sameName.id)))
      .total,
    0,
  );
  assert.equal(
    (await req("/api/admin/token-activity"))[sameName.id],
    undefined,
  );
  // Which connections the AI actually reached, by id: only real executions count, and a
  // deleted connection leaves nothing behind.
  const connectionUse = await req("/api/admin/connection-activity");
  const existingIds = new Set(
    (await req("/api/admin/connections")).map((c) => c.id),
  );
  assert(Object.keys(connectionUse).length >= 1);
  for (const [id, use] of Object.entries(connectionUse)) {
    assert(existingIds.has(id), `activity kept for a deleted connection ${id}`);
    assert(Number.isFinite(Date.parse(use.lastUsedAt)));
    assert(typeof use.client === "string" && use.client.length > 0);
  }
  assert.deepEqual(await req("/api/admin/settings"), {
    auditRetentionDays: 15,
    autoLock: "never",
    requireWriteApproval: false,
  });
  assert.deepEqual(await req("/api/admin/settings", { autoLock: "screen" }), {
    auditRetentionDays: 15,
    autoLock: "screen",
    requireWriteApproval: false,
  });
  await req("/api/admin/settings", { auditRetentionDays: 3 }, token, 400);
  await req("/api/admin/settings", { autoLock: "idle" }, token, 400);
  assert.deepEqual(
    await req("/api/admin/settings", {
      autoLock: "never",
      auditRetentionDays: 30,
    }),
    { auditRetentionDays: 30, autoLock: "never", requireWriteApproval: false },
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8"))
      .auditRetentionDays,
    30,
  );
  // Absolute expiration is shared by creation and renewal, and never silently becomes permanent.
  const exactExpiry = new Date(Date.now() + 3600000).toISOString();
  const customExpiry = await req("/api/admin/tokens", {
    name: "Custom expiry",
    connections: null,
    expiresAt: exactExpiry,
  });
  assert.equal(customExpiry.expiresAt, exactExpiry);
  assert.equal(
    (
      await req("/api/admin/tokens/" + customExpiry.id + "/expiry", {
        expiresAt: exactExpiry,
      })
    ).expiresAt,
    exactExpiry,
  );
  for (const expiresAt of [
    "invalid",
    new Date(Date.now() - 1000).toISOString(),
    new Date(Date.now() + 3651 * 864e5).toISOString(),
  ])
    await req(
      "/api/admin/tokens",
      { name: "Bad absolute expiry", connections: null, expiresAt },
      token,
      400,
    );
  await req(
    "/api/admin/tokens",
    {
      name: "Ambiguous expiry",
      connections: null,
      expiresAt: exactExpiry,
      expiresInDays: 30,
    },
    token,
    400,
  );
  // Decisions bind one immutable operation; no reviewer means no remote write.
  const writable = await save({
    name: "Approval fixture",
    type: "mysql",
    host: "127.0.0.1",
    port: mysqlPort,
    username: "root",
    password: "secret",
    readonly: false,
  });
  await req("/api/admin/settings", { requireWriteApproval: true });
  const writeSql = "DELETE FROM approval_fixture WHERE id=42";
  const writeArgs = {
    connection: writable.name,
    sql: writeSql,
    task_id: "approval-task",
    task: "删除测试记录",
  };
  const dryWrite = await ai("check_policy", writeArgs);
  assert.equal(dryWrite.allowed, true);
  assert.equal(dryWrite.requiresApproval, true);
  const queriesBeforeCheck = sqlSeen.length;
  const cliApproval = JSON.parse(
    (await runCli(["check", writable.name, writeSql])).stdout,
  );
  assert.equal(cliApproval.allowed, true);
  assert.equal(cliApproval.requiresApproval, true);
  assert.equal(sqlSeen.length, queriesBeforeCheck);

  const dryRead = await ai("check_policy", {
    connection: writable.name,
    sql: "SELECT 1",
  });
  assert.equal(dryRead.requiresApproval, false);
  assert.equal((await req("/api/admin/status")).requireWriteApproval, true);
  await ai("mysql_query", writeArgs, token, "approval_unavailable");
  // Force audit storage failure at the unavailable-reviewer branch; execution must stay blocked.
  await sqliteExec(
    path.join(dir, "audit.db"),
    "CREATE TRIGGER test_audit_failure BEFORE INSERT ON audit BEGIN SELECT RAISE(FAIL, 'fixture audit unavailable'); END;",
  );
  try {
    await ai("mysql_query", writeArgs, token, "audit_unavailable");
  } finally {
    await sqliteExec(
      path.join(dir, "audit.db"),
      "DROP TRIGGER test_audit_failure;",
    );
  }
  await ai("mysql_query", { connection: writable.name, sql: "SELECT 1" });
  assert(!sqlSeen.includes(writeSql));
  const waitApproval = async () => {
    for (let n = 0; n < 50; n++) {
      const rows = await req("/api/admin/approvals");
      if (rows.length) return rows[0];
      await delay(100);
    }
    throw new Error("approval missing");
  };
  await req("/api/admin/approvals");
  const deniedWrite = ai("mysql_query", writeArgs, token, "approval_denied");
  const deniedRequest = await waitApproval();
  assert.equal(deniedRequest.content, writeSql);
  assert(
    (await req("/api/admin/audit?status=awaiting_approval")).items.some(
      (row) => row.content === writeSql,
    ),
  );
  await req("/api/admin/approvals/" + deniedRequest.id, { allow: false });
  await deniedWrite;
  assert(!sqlSeen.includes(writeSql));
  const acceptedWrite = ai("mysql_query", writeArgs);
  const acceptedRequest = await waitApproval();
  await req("/api/admin/approvals/" + acceptedRequest.id, { allow: true });
  await acceptedWrite;
  assert(
    (await req("/api/admin/audit?status=ok&limit=500")).items.some(
      (row) => row.content === writeSql && row.approvedAt,
    ),
  );
  assert.equal(sqlSeen.filter((sql) => sql === writeSql).length, 1);
  await req(
    "/api/admin/approvals/" + acceptedRequest.id,
    { allow: true },
    token,
    400,
  );
  // Two waiting writes must leave read capacity available, while a third write cannot take another queue slot.
  const queuedWrites = [
    ai("mysql_query", writeArgs, token, "approval_denied"),
    ai("mysql_query", writeArgs, token, "approval_denied"),
  ];
  let queued = [];
  for (let n = 0; n < 50; n++) {
    queued = await req("/api/admin/approvals");
    if (queued.length === 2) break;
    await delay(100);
  }
  assert.equal(queued.length, 2);
  await ai("mysql_query", { connection: writable.name, sql: "SELECT 1" });
  await ai("mysql_query", writeArgs, token, "approval_unavailable");
  for (const row of queued)
    await req("/api/admin/approvals/" + row.id, { allow: false });
  await Promise.all(queuedWrites);
  // Four waiting AI calls across tokens must leave HTTP workers for reviewer/admin traffic.
  const capacityToken = await req("/api/admin/tokens", {
    name: "Capacity fixture",
    connections: null,
  });
  await req("/api/admin/approvals");
  const capacityWrites = [
    token,
    token,
    capacityToken.token,
    capacityToken.token,
  ].map((auth) => ai("mysql_query", writeArgs, auth, "approval_denied"));
  let fullQueue = [];
  for (let n = 0; n < 50; n++) {
    fullQueue = await req("/api/admin/approvals");
    if (fullQueue.length === 4) break;
    await delay(100);
  }
  assert.equal(fullQueue.length, 4);
  const saturated = await mcpRequest(BASE, token, "tools/list");
  assert.equal(saturated.status, 429);
  assert.equal(saturated.value.error.data.code, "rate_limited");
  assert.equal((await req("/api/admin/status")).unlocked, true);
  for (const row of fullQueue)
    await req("/api/admin/approvals/" + row.id, { allow: false });
  await Promise.all(capacityWrites);
  await ai("list_connections");
  await req("/api/admin/tokens/" + capacityToken.id + "/revoke", {});
  // Heartbeat previews are bounded, full review is exact, execution still receives the original SQL.
  const longSql =
    "/*" + "x".repeat(5000) + "*/ DELETE FROM approval_fixture WHERE id=99";
  const longWrite = ai("mysql_query", { ...writeArgs, sql: longSql });
  const longRequest = await waitApproval();
  assert.equal(longRequest.content.length, 4000);
  assert.equal(longRequest.contentLength, longSql.length);
  assert.equal(longRequest.contentTruncated, true);
  assert.equal(
    (await req("/api/admin/approvals/" + longRequest.id)).content,
    longSql,
  );
  await req("/api/admin/approvals/" + longRequest.id, { allow: true });
  await longWrite;
  assert(sqlSeen.includes(longSql));
  // Revocation, connection edits and vault locking invalidate already displayed requests.
  const reviewToken = await req("/api/admin/tokens", {
    name: "Approval revocation",
    connections: null,
  });
  const revokedWrite = ai(
    "mysql_query",
    writeArgs,
    reviewToken.token,
    "approval_denied",
  );
  await waitApproval();
  await req("/api/admin/tokens/" + reviewToken.id + "/revoke", {});
  await revokedWrite;
  const editedWrite = ai("mysql_query", writeArgs, token, "approval_denied");
  await waitApproval();
  await save({ ...writable, description: "changed during review" });
  await editedWrite;
  const lockedWrite = ai("mysql_query", writeArgs, token, "approval_denied");
  await waitApproval();
  await req("/api/admin/lock", {});
  await lockedWrite;
  session = (await req("/api/admin/unlock", { password: MASTER })).session;
  await req("/api/admin/approvals");
  const cancelWrite = ai("mysql_query", writeArgs, token, "approval_denied");
  await waitApproval();
  await req("/api/admin/settings", { requireWriteApproval: false });
  await cancelWrite;
  assert.equal(sqlSeen.filter((sql) => sql === writeSql).length, 1);

  // Approval per connection: with the global switch off, only the connection that asks for it
  // waits for a person; its neighbour on the same server does not.
  assert.equal((await req("/api/admin/status")).approvalsInUse, false);
  const unguarded = await save({
    name: "Approval neighbour fixture",
    type: "mysql",
    host: "127.0.0.1",
    port: mysqlPort,
    username: "root",
    password: "secret",
    readonly: false,
    group: "  订单系统  ",
  });
  assert.equal(unguarded.group, "订单系统");
  await save({
    id: writable.id,
    name: writable.name,
    type: "mysql",
    host: "127.0.0.1",
    port: mysqlPort,
    username: "root",
    readonly: false,
    requireWriteApproval: true,
  });
  const afterSwitch = await req("/api/admin/status");
  assert.equal(afterSwitch.requireWriteApproval, false);
  assert.equal(afterSwitch.approvalsInUse, true);
  assert.equal((await ai("check_policy", writeArgs)).requiresApproval, true);
  assert.equal(
    (await ai("check_policy", { connection: unguarded.name, sql: writeSql }))
      .requiresApproval,
    false,
  );
  assert.equal(
    (await ai("check_policy", { connection: writable.name, sql: "SELECT 1" }))
      .requiresApproval,
    false,
  );
  const listed = await ai("list_connections");
  const listedAs = (name) => listed.find((c) => c.name === name);
  assert.equal(listedAs(writable.name).writesNeedApproval, true);
  assert.equal(listedAs(unguarded.name).writesNeedApproval, undefined);
  assert.equal(listedAs(unguarded.name).group, "订单系统");
  // The neighbour writes straight away; the guarded one runs only once approved.
  const writesBefore = sqlSeen.filter((sql) => sql === writeSql).length;
  await ai("mysql_query", { connection: unguarded.name, sql: writeSql });
  assert.equal(
    sqlSeen.filter((sql) => sql === writeSql).length,
    writesBefore + 1,
  );
  await req("/api/admin/approvals");
  const guardedWrite = ai("mysql_query", writeArgs);
  const guardedRequest = await waitApproval();
  assert.equal(guardedRequest.connection, writable.name);
  assert.equal(
    sqlSeen.filter((sql) => sql === writeSql).length,
    writesBefore + 1,
  );
  await req("/api/admin/approvals/" + guardedRequest.id, { allow: true });
  await guardedWrite;
  assert.equal(
    sqlSeen.filter((sql) => sql === writeSql).length,
    writesBefore + 2,
  );
  // Turning it on or off is a change of rules and is in the audit like the others.
  assert(
    (
      await req(
        "/api/admin/audit?q=" + encodeURIComponent("Approval for writes"),
      )
    ).items.some((row) => row.connection === writable.name),
  );
  await req(
    "/api/admin/connections",
    {
      id: unguarded.id,
      name: unguarded.name,
      type: "mysql",
      host: "127.0.0.1",
      port: mysqlPort,
      username: "root",
      group: "x".repeat(31),
    },
    token,
    400,
  );
  await req(
    "/api/admin/connections",
    {
      id: unguarded.id,
      name: unguarded.name,
      type: "mysql",
      host: "127.0.0.1",
      port: mysqlPort,
      username: "root",
      requireWriteApproval: "yes",
    },
    token,
    400,
  );
  await save({
    id: writable.id,
    name: writable.name,
    type: "mysql",
    host: "127.0.0.1",
    port: mysqlPort,
    username: "root",
    readonly: false,
    requireWriteApproval: false,
  });
  assert.equal((await req("/api/admin/status")).approvalsInUse, false);

  // Shortcut patches never overwrite credentials/address and reject stale permission snapshots.
  const snapshot = (c) => ({
    readonly: !!c.readonly,
    sshUnrestricted: !!c.sshUnrestricted,
    extraCommands: c.extraCommands ?? [],
  });
  const shortcut = await save({
    name: "Shortcut permission fixture",
    type: "mysql",
    host: "127.0.0.1",
    port: mysqlPort,
    username: "root",
    password: "preserved-password",
    readonly: true,
  });
  const narrowedShortcut = await req("/api/admin/tokens", {
    name: "Shortcut readonly token",
    connections: [shortcut.id],
    connectionModes: { [shortcut.id]: "readonly" },
  });
  await save({ ...shortcut, description: "unrelated edit survives" });
  // A blocked audit must not widen permissions, even though audit IO runs outside State.
  await sqliteExec(
    path.join(dir, "audit.db"),
    "CREATE TRIGGER test_permission_audit_failure BEFORE INSERT ON audit BEGIN SELECT RAISE(FAIL, 'fixture audit unavailable'); END;",
  );
  try {
    const failed = await req(
      "/api/admin/connections/" + shortcut.id + "/permissions",
      { expected: snapshot(shortcut), readonly: false },
      token,
      503,
    );
    assert.equal(failed.code, "audit_unavailable");
    assert.equal(
      (await req("/api/admin/connections")).find((c) => c.id === shortcut.id)
        .readonly,
      true,
    );
  } finally {
    await sqliteExec(
      path.join(dir, "audit.db"),
      "DROP TRIGGER test_permission_audit_failure;",
    );
  }
  const shortcutWrite = await req(
    "/api/admin/connections/" + shortcut.id + "/permissions",
    {
      expected: snapshot(shortcut),
      readonly: false,
      host: "overwrite.invalid",
      password: "overwrite",
    },
  );
  assert.equal(shortcutWrite.readonly, false);
  assert.equal(shortcutWrite.host, "127.0.0.1");
  assert.equal(shortcutWrite.description, "unrelated edit survives");
  assert.equal(
    (
      await req("/api/admin/connections/" + shortcut.id + "/reveal", {
        password: MASTER,
      })
    ).password,
    "preserved-password",
  );
  await req(
    "/api/admin/connections/" + shortcut.id + "/permissions",
    { expected: snapshot(shortcut), readonly: true },
    token,
    409,
  );
  await req(
    "/api/admin/connections/" + shortcut.id + "/permissions",
    { expected: snapshot(shortcutWrite), readonly: "true" },
    token,
    400,
  );
  assert.equal(
    (await ai("list_connections", {}, narrowedShortcut.token))[0].readonly,
    true,
  );
  await ai(
    "mysql_query",
    { connection: shortcut.name, sql: "DELETE FROM t" },
    narrowedShortcut.token,
    "policy_denied",
  );
  const shortcutRead = await req(
    "/api/admin/connections/" + shortcut.id + "/permissions",
    { expected: snapshot(shortcutWrite), readonly: true },
  );
  assert.equal(shortcutRead.readonly, true);
  const shortcutSsh = await save({
    name: "SSH shortcut fixture",
    type: "ssh",
    host: "127.0.0.1",
    port: sshPort,
    username: "test",
    password: "secret",
  });
  assert.equal(shortcutSsh.readonly, true);
  const shortcutExtra = await req(
    "/api/admin/connections/" + shortcutSsh.id + "/permissions",
    {
      expected: snapshot(shortcutSsh),
      readonly: false,
      extraCommands: ["git status", "curl"],
    },
  );
  assert.deepEqual(shortcutExtra.extraCommands, ["git status", "curl"]);
  assert.equal(shortcutExtra.readonly, false);
  const unrestrictedShortcut = await req(
    "/api/admin/connections/" + shortcutSsh.id + "/permissions",
    {
      expected: snapshot(shortcutExtra),
      readonly: false,
      sshUnrestricted: true,
    },
  );
  assert.equal(unrestrictedShortcut.sshUnrestricted, true);
  // What the caller calls it and what the fields add up to must agree.
  for (const contradiction of [
    { readonly: true, sshUnrestricted: true },
    { readonly: true, extraCommands: ["rm"] },
    { readonly: false },
  ])
    await req(
      "/api/admin/connections/" + shortcutSsh.id + "/permissions",
      { expected: snapshot(unrestrictedShortcut), ...contradiction },
      token,
      400,
    );
  const backToReadonly = await req(
    "/api/admin/connections/" + shortcutSsh.id + "/permissions",
    { expected: snapshot(unrestrictedShortcut), readonly: true },
  );
  assert.equal(backToReadonly.readonly, true);
  assert.equal(backToReadonly.sshUnrestricted ?? null, null);
  assert(
    (
      await req(
        "/api/admin/audit?actor=admin&q=" + encodeURIComponent("Changed the connection permission"),
      )
    ).items.some(
      (r) => r.action === "connection_permissions" && r.status === "ok",
    ),
  );
  const writeHistory = await req("/api/admin/audit?operation=write&limit=1");
  assert(writeHistory.total > 0);
  assert.equal(writeHistory.items.length, 1);
  assert.equal(writeHistory.items[0].operation, "write");
  const exportedWrites = path.join(dir, "filtered-writes.json");
  await req("/api/admin/audit/export", {
    path: exportedWrites,
    operation: "write",
  });
  const exportedHistory = JSON.parse(fs.readFileSync(exportedWrites, "utf8"));
  assert.equal(exportedHistory.length, writeHistory.total);
  assert(exportedHistory.every((r) => r.operation === "write"));
  await req("/api/admin/audit?q=" + "x".repeat(201), undefined, token, 400);
  assert(
    (
      await req(
        "/api/admin/audit?since=" +
          encodeURIComponent(new Date(Date.now() - 36e5).toISOString()),
      )
    ).total > 0,
  );
  await req(
    "/api/admin/master-password",
    { password: "wrong", newPassword: "new-master-2" },
    token,
    400,
  );
  await req(
    "/api/admin/master-password",
    { password: MASTER, newPassword: "short" },
    token,
    400,
  );
  await req(
    "/api/admin/master-password",
    { password: MASTER, newPassword: MASTER },
    token,
    400,
  );
  await req("/api/admin/master-password", {
    password: MASTER,
    newPassword: "new-master-2",
  });
  await req("/api/admin/lock", {});
  await req("/api/admin/unlock", { password: MASTER }, undefined, 400);
  session = (await req("/api/admin/unlock", { password: "new-master-2" }))
    .session;
  assert.equal(
    (
      await req("/api/admin/tokens/" + issued.id + "/reveal", {
        password: "new-master-2",
      })
    ).token,
    token,
  );
  assert(
    (await ai("list_connections")).length > 0,
    "tokens keep working after a password change",
  );
  await req("/api/admin/master-password", {
    password: "new-master-2",
    newPassword: MASTER,
  });
  // Rotation must happen on a maintenance tick, even though daily cleanup just ran.
  const LOG_LIMIT_BYTES = 5 * 1024 * 1024,
    ROTATION_WAIT_MS = 10000;
  const logfile = path.join(dir, "gateway.log");
  fs.writeFileSync(logfile, Buffer.alloc(LOG_LIMIT_BYTES + 1, 120));
  const rotationDeadline = Date.now() + ROTATION_WAIT_MS;
  while (Date.now() < rotationDeadline && fs.statSync(logfile).size !== 0)
    await delay(100);
  assert.equal(
    fs.statSync(logfile).size,
    0,
    "oversized log was not rotated on the next maintenance tick",
  );
  assert.equal(fs.statSync(logfile + ".1").size, LOG_LIMIT_BYTES + 1);
  // Unlock and reveal share one throttle; restart is deliberately a new locked process.
  for (let i = 0; i < 5; i++)
    await req(
      "/api/admin/connections/legacy/reveal",
      { password: "wrong" },
      token,
      400,
    );
  const blocked = await req(
    "/api/admin/unlock",
    { password: MASTER },
    token,
    400,
  );
  assert.match(blocked.error, /5 minutes/);
  console.log(
    JSON.stringify({
      event: "rust_backend_verified",
      checks: [
        "task-labels-mcp-cli",
        "token-expiry-settings-rekey",
        "node-rust-node-vault",
        "sqlite-audit",
        "mysql-readonly-transaction",
        "redis-auth-db",
        "ssh-password-encrypted-key",
        "three-hop-all-connectors",
        "cycle-rollback",
        "scope-revoke-lock",
        "official-mcp-client",
        "cli",
        "host-guard",
        "master-throttle",
        "restart-locked",
        "global-mcp-clients",
        "config-backup-merge-conflict",
        "browser-origin-json-guard",
        "sql-comment-exports-denied",
        "encrypted-ssh-pins-before-auth",
        "host-pin-reset-auth",
        "concurrent-lock-lists",
        "simultaneous-connections",
        "connection-order",
        "disable-connection-token-rename",
      ],
    }),
  );
} catch (error) {
  printGatewayLogTail(logs);
  throw error;
} finally {
  await stop();
  for (const socket of sockets) socket.destroy();
  redis.close();
  sqlServer.close();
  ssh.close();
  replacementSsh?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}

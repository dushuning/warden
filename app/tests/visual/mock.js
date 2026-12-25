// 在普通浏览器里看界面用的模拟通道：作为“页面加载前脚本”注入，代替 Rust 侧。
// 只用于人工查看和给 README 截图，不属于自动测试，也不连任何网关。
(() => {
  // 从锁定开始：真实程序每次启动都要先解锁，解锁时才会拉各页数据。
  const state = { unlocked: false };
  // 演示数据：一个订单系统的几条连接，加上一次跨连接的排查。地址都是私网段，名字和语句是编的。
  const day = "2026-12-22";
  // 界面按本机时区显示；这里写的是北京时间。
  const at = (time) => `${day}T${time}+08:00`;
  const now = at("10:41:52");
  const base = { username: "", hasPassword: true, hasPrivateKey: false, hasPassphrase: false, createdAt: now, maskSecrets: true };
  const connections = [
    { ...base, id: "c1", name: "订单库", type: "postgres", host: "10.0.1.10", port: 5432, username: "readonly", database: "orders", via: "c6", readonly: true, environment: "production", group: "订单系统", description: "订单主库的只读副本" },
    { ...base, id: "c2", name: "订单缓存", type: "redis", host: "10.0.1.20", port: 6379, database: "2", via: "c6", readonly: true, environment: "production", group: "订单系统", description: "key 前缀 order:" },
    { ...base, id: "c3", name: "应用服务器", type: "ssh", host: "10.0.1.30", port: 22, username: "deploy", hasPassword: false, hasPrivateKey: true, via: "c6", readonly: false, sshPolicy: "allowlist", commandAllowlist: ["ls", "cat", "grep", "tail", "systemctl"], environment: "production", group: "订单系统", requireWriteApproval: true, description: "订单服务所在的机器，日志在 /var/log/order" },
    { ...base, id: "c4", name: "日志检索", type: "elasticsearch", host: "10.0.2.15", port: 9200, username: "viewer", readonly: true, environment: "production", description: "各服务的应用日志，索引按天分" },
    { ...base, id: "c5", name: "报表库", type: "clickhouse", host: "10.0.2.40", port: 8123, username: "report", database: "analytics", readonly: true },
    { ...base, id: "c6", name: "跳板机", type: "ssh", host: "10.0.0.2", port: 22, username: "ops", hasPassword: false, hasPrivateKey: true, readonly: true, sshPolicy: "readonly" },
    { ...base, id: "c7", name: "本地开发库", type: "mysql", host: "127.0.0.1", port: 3306, username: "root", database: "demo", readonly: false, environment: "development" },
  ];
  // 和网关一样：名字和分类名是英文，另给分类代码，界面按代码显示成当前语言。
  const type = (value, label, category, group, categoryLabel, extra = {}) => ({ value, label, category, group, categoryLabel, ...extra });
  const types = [
    type("mysql", "MySQL", "database", "database", "Database", { defaultPort: 3306, supportsJump: true }),
    type("mariadb", "MariaDB", "database", "database", "Database", { defaultPort: 3306, supportsJump: true }),
    type("postgres", "PostgreSQL", "database", "database", "Database", { defaultPort: 5432, supportsJump: true }),
    type("sqlserver", "SQL Server", "database", "database", "Database", { defaultPort: 1433, supportsJump: true }),
    type("sqlite", "SQLite", "database", "local_database", "Local database"),
    type("mongodb", "MongoDB", "database", "document_database", "Document database", { defaultPort: 27017 }),
    type("redis", "Redis", "cache", "cache", "Cache / messaging", { defaultPort: 6379, supportsJump: true }),
    type("clickhouse", "ClickHouse", "database", "analytics_database", "Analytics database", { defaultPort: 8123, supportsJump: true }),
    type("elasticsearch", "Elasticsearch", "search", "search", "Search engine", { defaultPort: 9200, supportsJump: true }),
    type("opensearch", "OpenSearch", "search", "search", "Search engine", { defaultPort: 9200, supportsJump: true }),
    type("http", "HTTP API", "api", "api", "API", { defaultPort: 443, supportsJump: true }),
    type("ssh", "Linux (SSH)", "server", "server", "Server", { defaultPort: 22, supportsJump: true, defaultCommands: ["ls", "cat", "grep", "tail", "df", "ps"] }),
  ];
  const tokens = [
    { id: "t1", name: "Cursor · 业务开发", prefix: "wd_demo", hasSecret: true, createdAt: now, connections: ["c1", "c2", "c3", "c6"] },
    { id: "t2", name: "Claude Code", prefix: "wd_code", hasSecret: true, createdAt: now, connections: null, expiresAt: "2027-02-01T00:00:00.000Z" },
    { id: "t3", name: "Codex · 只看报表", prefix: "wd_rept", hasSecret: true, createdAt: now, connections: ["c5"], readonly: true },
    { id: "t4", name: "已停用的旧令牌", prefix: "wd_old", createdAt: now, connections: null, revoked: true },
  ];
  const record = (id, time, extra) => ({ id, rev: id, ts: at(time), client: "Cursor · 业务开发", via: "mcp", tokenId: "t1", connection: "订单库", action: "query", status: "ok", rows: 1, rows_kind: "returned", duration_ms: 20, operation: "read", environment: "production", ...extra });
  const investigation = { taskId: "t_a", taskTitle: "排查订单重复原因" };
  const report = { taskId: "t_b", taskTitle: "统计上周退款金额", client: "Claude Code", tokenId: "t2", environment: null };
  const audit = [
    record(6, "10:41:52", { ...investigation, content: "DELETE FROM orders WHERE id = 88213", status: "denied", rows: null, reason: "readonly_statements", params: {}, message: "A read-only connection allows only SELECT, SHOW, DESCRIBE, EXPLAIN and WITH", operation: "write", duration_ms: 2 }),
    record(5, "10:41:20", { ...investigation, content: "SELECT id, user_id, created_at FROM orders WHERE order_no = 'A1222-0931'", rows: 2, duration_ms: 41 }),
    record(4, "10:40:47", { ...investigation, content: "GET order:lock:A1222-0931", connection: "订单缓存", rows: null, rows_kind: "none", duration_ms: 6 }),
    record(3, "10:39:58", { ...investigation, content: 'grep -c "duplicate submit" /var/log/order/app.log', connection: "应用服务器", action: "exec", rows: null, rows_kind: "none", duration_ms: 236 }),
    record(2, "09:15:03", { ...report, content: "SELECT sum(amount) FROM refunds WHERE created_at >= today() - 7", connection: "报表库", duration_ms: 1184 }),
    record(1, "09:14:31", { ...report, content: "list_connections", action: "list_connections", connection: "", connectionActivity: true, operation: "activity", rows: null, duration_ms: 3 }),
  ];
  const ok = (body) => ({ status: 200, body });
  function admin({ method, path }) {
    const route = path.replace("/api/admin/", "").split("?")[0];
    if (route === "status")
      return ok({ initialized: true, unlocked: state.unlocked, loggedIn: state.unlocked, dataDir: "/tmp/warden-visual", service: "app", uptimeSeconds: 600, keychainSupported: false, keychainSaved: false, requireWriteApproval: !!window.__visualApprovals, approvalsInUse: true, aiActivity: state.unlocked ? { active: 1, recent: true } : null, serviceSupported: false, autoLockSupported: true });
    if (route === "unlock") { state.unlocked = true; return ok({ session: "visual" }); }
    if (route === "lock") { state.unlocked = false; return ok({}); }
    if (route === "types") return ok(types);
    if (route === "connections" && method === "GET") return ok(connections);
    if (route === "tokens") return ok(tokens);
    if (route === "ssh-keys") return ok([]);
    if (route === "ssh-config") return ok([{ alias: "web", host: "10.0.1.30", port: 2222, user: "deploy", identityFile: null, proxyJump: null }]);
    if (route === "token-activity") return ok({ t1: { lastUsedAt: now, via: "mcp" }, t2: { lastUsedAt: at("09:15:03"), via: "mcp" } });
    if (route === "audit" || route === "audit-changes") return ok({ total: audit.length, items: audit });
    if (route === "audit-denials") return ok({ count: 1, latest: 6 });
    if (route === "settings") return ok({ auditRetentionDays: 90, autoLock: "sleep", requireWriteApproval: false });
    if (route === "ssh-hostkeys") return ok({ "10.0.0.2:22": { fingerprint: "SHA256:visual-fixture-fingerprint", firstSeenAt: now } });
    if (route === "ai-clients") return ok([]);
    if (route === "connection-activity") return ok({ c1: { lastUsedAt: now, client: "Cursor · 业务开发" }, c2: { lastUsedAt: at("10:40:47"), client: "Cursor · 业务开发" }, c3: { lastUsedAt: at("10:39:58"), client: "Cursor · 业务开发" }, c4: { lastUsedAt: "2026-12-21T16:08:00+08:00", client: "Claude Code" }, c5: { lastUsedAt: at("09:15:03"), client: "Claude Code" }, c6: { lastUsedAt: at("10:41:20"), client: "Cursor · 业务开发" } });
    // 预览写操作审批弹窗：加载前在页面上设 window.__visualApprovals = [请求…]
    if (route === "approvals") return ok(window.__visualApprovals ?? []);
    return method === "GET" ? ok([]) : { status: 400, body: { error: "模拟通道不支持这个操作" } };
  }
  window.__TAURI_INTERNALS__ = {
    invoke: async (command, args) => {
      if (command === "gateway_info") return { port: 7799, failure: null };
      if (command === "admin_request") return admin(args.request);
      return null;
    },
    transformCallback: () => 0,
  };
})();

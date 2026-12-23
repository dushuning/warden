// 在普通浏览器里看界面用的模拟通道：作为“页面加载前脚本”注入，代替 Rust 侧。
// 只用于人工或截图比对（数据仿照 NSH 版截图里的夹具），不属于自动测试，也不连任何网关。
(() => {
  // 从锁定开始：真实程序每次启动都要先解锁，解锁时才会拉各页数据。
  const state = { unlocked: false };
  const now = "2026-11-10T02:00:00.000Z";
  const base = { username: "", hasPassword: true, hasPrivateKey: false, hasPassphrase: false, createdAt: now, maskSecrets: true };
  const connections = [
    { ...base, id: "c1", name: "本地测试库", type: "mysql", host: "127.0.0.1", port: 13306, username: "root", database: "demo", readonly: true, description: "本机 Docker 里的测试 MySQL，demo 库有一张 users 表" },
    { ...base, id: "c2", name: "测试跳板机", type: "ssh", host: "10.0.0.2", port: 22, username: "ops", readonly: true, sshPolicy: "readonly", description: "内网入口" },
    { ...base, id: "c3", name: "订单缓存", type: "redis", host: "10.0.1.20", port: 6379, database: "2", via: "c2", readonly: true, description: "订单服务的 Redis，key 前缀 order:", group: "订单系统" },
    { ...base, id: "c4", name: "应用服务器", type: "ssh", host: "10.0.1.30", port: 22, username: "deploy", readonly: false, sshPolicy: "unrestricted", description: "跑 Java 服务的那台", environment: "production", group: "订单系统", requireWriteApproval: true },
    { ...base, id: "c5", name: "自定义命令测试", type: "ssh", host: "127.0.0.1", port: 22, username: "test", readonly: false, sshPolicy: "allowlist", commandAllowlist: ["ls", "cat"] },
  ];
  const type = (value, label, category, categoryLabel, extra = {}) => ({ value, label, category, categoryLabel, ...extra });
  const types = [
    type("mysql", "MySQL", "database", "数据库", { defaultPort: 3306, supportsJump: true }),
    type("mariadb", "MariaDB", "database", "数据库", { defaultPort: 3306, supportsJump: true }),
    type("postgres", "PostgreSQL", "database", "数据库", { defaultPort: 5432, supportsJump: true }),
    type("sqlserver", "SQL Server", "database", "数据库", { defaultPort: 1433, supportsJump: true }),
    type("sqlite", "SQLite", "database", "数据库"),
    type("mongodb", "MongoDB", "database", "数据库", { defaultPort: 27017 }),
    type("redis", "Redis", "cache", "缓存 / 消息", { defaultPort: 6379, supportsJump: true }),
    type("clickhouse", "ClickHouse", "database", "数据库", { defaultPort: 8123, supportsJump: true }),
    type("elasticsearch", "Elasticsearch", "search", "搜索", { defaultPort: 9200, supportsJump: true }),
    type("opensearch", "OpenSearch", "search", "搜索", { defaultPort: 9200, supportsJump: true }),
    type("http", "HTTP 接口", "api", "接口", { defaultPort: 443, supportsJump: true }),
    type("ssh", "Linux（SSH）", "server", "服务器", { defaultPort: 22, supportsJump: true, defaultCommands: ["ls", "cat", "grep", "tail", "df", "ps"] }),
  ];
  const tokens = [
    { id: "t1", name: "Cursor · 业务开发", prefix: "wd_demo", hasSecret: true, createdAt: now, connections: ["c1", "c3"] },
    { id: "t2", name: "Claude Code", prefix: "wd_code", hasSecret: true, createdAt: now, connections: null, expiresAt: "2027-02-01T00:00:00.000Z" },
    { id: "t3", name: "已停用测试授权", prefix: "wd_old", createdAt: now, connections: null, revoked: true },
  ];
  const record = (id, extra) => ({ id, rev: id, ts: now, client: "Cursor · 业务开发", via: "mcp", tokenId: "t1", connection: "本地测试库", action: "query", status: "ok", rows: 3, rows_kind: "returned", duration_ms: 12, operation: "read", ...extra });
  const audit = [
    record(5, { content: "DELETE FROM users WHERE id = 3", status: "denied", rows: null, message: "只读连接不允许写操作", operation: "write", taskId: "t_a", taskTitle: "排查订单重复原因" }),
    record(4, { content: "SELECT * FROM users LIMIT 100", taskId: "t_a", taskTitle: "排查订单重复原因" }),
    record(3, { content: "df -h", connection: "测试跳板机", action: "exec", rows: null, rows_kind: "none" }),
    record(2, { content: "SELECT count(*) FROM orders", status: "error", rows: null, message: "连接超时" }),
    record(1, { content: "list_connections", action: "list_connections", connection: "", connectionActivity: true, operation: "activity", rows: null }),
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
    if (route === "token-activity") return ok({ t1: { lastUsedAt: now, via: "mcp" } });
    if (route === "audit" || route === "audit-changes") return ok({ total: audit.length, items: audit });
    if (route === "audit-denials") return ok({ count: 1, latest: 5 });
    if (route === "settings") return ok({ auditRetentionDays: 90, autoLock: "sleep", requireWriteApproval: false });
    if (route === "ssh-hostkeys") return ok({ "10.0.0.2:22": { fingerprint: "SHA256:visual-fixture-fingerprint", firstSeenAt: now } });
    if (route === "ai-clients") return ok([]);
    if (route === "connection-activity") return ok({ c1: { lastUsedAt: now, client: "Cursor · 业务开发" }, c4: { lastUsedAt: "2026-09-02T08:30:00.000Z", client: "Claude Code" } });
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

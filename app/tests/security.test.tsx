// 移植自 desktop/tests/security.test.tsx（NSH 版）：步骤和断言照旧，夹具入口换成夹具函数。
import { securityFixture } from "./fixtures/security";
// 网关偏好（审计保留、自动锁定）、修改主密码与令牌有效期的界面回归；数据全部来自网络桩。
import { open, test, type StubRequest } from "./nsh";

const json = (body: unknown, status = 200) => ({ status, body });
/** 同一个处理函数同时接 GET 和 POST（桩的键是「方法 URL」，裸 * 只匹配 GET） */
const stub = (
  handler: (r: StubRequest) => { status: number; body: unknown },
) => ({ "*": handler, "POST *": handler });
const posted = (requests: StubRequest[], suffix: string) =>
  requests
    .filter((r) => r.method === "POST" && r.url.endsWith(suffix))
    .map((r) => JSON.parse(r.body ?? "{}"));

test("审计保留期与自动锁定读取后立即保存", async () => {
  let prefs = { auditRetentionDays: 15, autoLock: "never" };
  const app = await open(securityFixture, {
    platform: "macos",
    width: 1000,
    height: 900,
    network: stub((r) => {
      if (r.url.endsWith("/settings") && r.method === "POST") {
        prefs = { ...prefs, ...JSON.parse(r.body ?? "{}") };
        return json(prefs);
      }
      if (r.url.endsWith("/settings")) return json(prefs);
      return json({});
    }),
  });
  await app.waitFor("text:15 天");
  await app.press("label:保留审计记录");
  await app.press("text:30 天");
  await app.waitUntil(() => posted(app.requests(), "/settings").length === 1);
  await app.waitFor("text:30 天");
  await app.press("label:自动锁定");
  await app.press("text:Mac 锁屏或睡眠时");
  await app.waitUntil(() => posted(app.requests(), "/settings").length === 2);
  const [retention, lock] = posted(app.requests(), "/settings");
  if (JSON.stringify(retention) !== JSON.stringify({ auditRetentionDays: 30 }))
    throw new Error(`保留期请求不对：${JSON.stringify(retention)}`);
  if (JSON.stringify(lock) !== JSON.stringify({ autoLock: "screen" }))
    throw new Error(`自动锁定请求不对：${JSON.stringify(lock)}`);
});

test("网关拒绝保存时回到原来的选项", async () => {
  const app = await open(securityFixture, {
    platform: "macos",
    width: 1000,
    height: 900,
    network: stub((r) =>
      r.url.endsWith("/settings") && r.method === "POST"
        ? json({ error: "审计保留天数无效" }, 400)
        : r.url.endsWith("/settings")
          ? json({ auditRetentionDays: 15, autoLock: "never" })
          : json({}),
    ),
  });
  await app.waitFor("text:15 天");
  await app.press("label:保留审计记录");
  await app.press("text:90 天");
  await app.waitUntil(() => posted(app.requests(), "/settings").length === 1);
  await app.waitFor("text:15 天");
  if (app.shows("text:90 天")) throw new Error("保存失败后仍显示未生效的选项");
});

test("修改主密码：本地校验、网关错误留在弹窗、成功后关闭", async () => {
  let attempts = 0;
  const app = await open(securityFixture, {
    platform: "macos",
    width: 1000,
    height: 900,
    network: stub((r) => {
      if (r.url.endsWith("/master-password"))
        return ++attempts === 1
          ? json({ error: "主密码错误" }, 400)
          : json({ ok: true });
      if (r.url.endsWith("/settings"))
        return json({ auditRetentionDays: 15, autoLock: "never" });
      return json({
        initialized: true,
        unlocked: true,
        loggedIn: true,
        service: "app",
        dataDir: "/tmp/warden-security-fixture",
      });
    }),
  });
  // 每轮重新打开弹窗再输入：既避开原生输入框「清空后再输」的时序问题，也验证每次打开都是空白
  const attempt = async (current: string, next: string, confirm: string) => {
    await app.press("label:修改主密码");
    await app.type("label:当前主密码", current);
    await app.type("label:新主密码", next);
    await app.type("label:再输入一次", confirm);
    await app.press("text:修改");
  };
  await attempt("old-master-1", "short", "short");
  await app.waitFor("text:新主密码至少 8 位");
  await app.press("text:取消");
  await attempt("old-master-1", "new-master-2", "new-master-3");
  await app.waitFor("text:两次输入的新主密码不一致");
  if (posted(app.requests(), "/master-password").length)
    throw new Error("本地校验没通过时不该请求网关");
  await app.press("text:取消");
  await attempt("old-master-1", "new-master-2", "new-master-2");
  await app.waitFor("text:主密码错误");
  await app.press("text:修改");
  await app.waitUntil(() => !app.shows("label:当前主密码"));
  if (app.shows("label:当前主密码")) throw new Error("成功后弹窗应关闭");
  const body = posted(app.requests(), "/master-password").at(-1);
  if (body.password !== "old-master-1" || body.newPassword !== "new-master-2")
    throw new Error(`请求体不对：${JSON.stringify(body)}`);
}, 60000);

test("从菜单续期：快到期改为永久，过期令牌也能续期", async () => {
  const app = await open(securityFixture, {
    platform: "macos",
    width: 1100,
    height: 800,
    host: { params: { screen: "tokens" } },
    network: stub((r) =>
      r.url.endsWith("/expiry")
        ? json({ ok: true, expiresAt: null })
        : r.url.endsWith("/tokens")
          ? json([])
          : json({}),
    ),
  });
  await app.press("label:操作 过期令牌");
  const renewItem = app.menu()?.find((item) => item.label === "续期…");
  if (!renewItem || renewItem.disabled) throw new Error("过期令牌应能续期");
  await app.closeMenu();
  await app.press("label:操作 永久令牌");
  if (!app.menu()?.some((item) => item.label === "设置有效期…"))
    throw new Error("永久令牌应提供「设置有效期…」");
  await app.closeMenu();
  await app.press("label:操作 快到期令牌");
  await app.chooseMenuItem("续期…");
  await app.waitFor("text:当前：3 天后到期");
  await app.press("label:有效期");
  await app.press("text:永久");
  await app.press("text:保存");
  await app.waitUntil(() => posted(app.requests(), "/expiry").length === 1);
  const request = app.requests().find((r) => r.url.endsWith("/expiry"))!;
  if (!request.url.includes("/tokens/soon/expiry"))
    throw new Error(`续期了错误的令牌：${request.url}`);
  if (
    JSON.stringify(JSON.parse(request.body ?? "{}")) !==
    JSON.stringify({ expiresInDays: null })
  )
    throw new Error(`续期请求体不对：${request.body}`);
  await app.waitUntil(() => !app.shows("text:当前：3 天后到期"));
}, 60000);

test("令牌列表显示到期情况，签发时带上所选有效期", async () => {
  const app = await open(securityFixture, {
    platform: "macos",
    width: 1100,
    height: 800,
    host: { params: { screen: "tokens" } },
    network: stub((r) => {
      if (r.url.endsWith("/ai-clients"))
        return json([
          {
            id: "cursor",
            name: "Cursor",
            detected: true,
            evidence: "app",
            configured: false,
            revision: "absent",
            configPath: "/fixture/.cursor/mcp.json",
          },
        ]);
      if (r.url.endsWith("/tokens") && r.method === "POST")
        return json({
          id: "new",
          name: "Cursor",
          prefix: "wd_new0",
          createdAt: new Date().toISOString(),
          token: "wd_new_fixture",
          hasSecret: true,
        });
      if (r.url.endsWith("/tokens")) return json([]);
      return json({});
    }),
  });
  await app.waitFor("text:已过期");
  await app.waitFor("text:3 天后到期");
  await app.waitFor("text:2099-01-01 到期");
  await app.press("label:操作 过期令牌");
  const access = app.menu()?.find((item) => item.label === "接入…");
  if (!access?.disabled) throw new Error("过期令牌不应提供「接入…」");
  await app.closeMenu();
  await app.press("text:接入 AI");
  await app.waitUntil(() => app.enabled("text:下一步：确认授权"));
  await app.press("text:下一步：确认授权");
  await app.press("label:有效期");
  for (const label of ["30 天", "90 天", "永久", "自定义时长"]) {
    if (!app.shows(`text:${label}`))
      throw new Error(`missing expiry option ${label}`);
  }
  if (app.shows("text:指定到期时间")) throw new Error("date option remains");
  await app.press("text:30 天");
  await app.press("label:订单分析库");
  await app.press("text:创建令牌并继续");
  await app.waitFor("text:令牌「Cursor」已就绪");
  const body = posted(app.requests(), "/tokens")[0];
  if (body?.expiresInDays !== 30)
    throw new Error(`有效期没有传给网关：${JSON.stringify(body)}`);
}, 60000);

// 和旧用例一样最多等 8 秒；用例时限要比它长。
const CROSSING_WAIT_MS = 8000;
const CROSSING_TEST_TIMEOUT_MS = 15000;
test("页面保持打开时，令牌到期后更新标记并禁用接入", async () => {
  const app = await open(securityFixture, {
    platform: "macos",
    width: 1100,
    height: 800,
    host: { params: { screen: "tokens", crossExpiry: true } },
    network: stub(() => json({})),
  });
  await app.waitFor("text:1 分钟后到期");
  // 适配层的 waitFor 最多等 3 秒，而令牌 3 秒后才到期、界面还要等下一次计时才更新，所以改用可以等更久的 waitUntil。
  await app.waitUntil(() => app.shows("text:已过期"), { timeout: CROSSING_WAIT_MS });
  await app.press("label:操作 即将到期令牌");
  const access = app.menu()?.find((item) => item.label === "接入…");
  if (!access?.disabled) throw new Error("跨过到期点后接入菜单仍然可用");
  await app.closeMenu();
}, CROSSING_TEST_TIMEOUT_MS);

test("令牌可以单独收紧为只读并随范围保存", async () => {
  const app = await open(securityFixture, {
    platform: "macos",
    width: 1100,
    height: 850,
    host: { params: { screen: "tokens" } },
    network: stub(() => json({ ok: true })),
  });
  await app.press("label:操作 永久令牌");
  await app.chooseMenuItem("编辑范围…");
  await app.press("label:访问权限 订单分析库");
  await app.press("text:仅只读");
  await app.press("text:保存");
  await app.waitUntil(() => posted(app.requests(), "/scope").length === 1);
  const body = posted(app.requests(), "/scope")[0];
  if (body.connections !== null || body.connectionModes?.db !== "readonly")
    throw Error(`只读覆盖未保存：${JSON.stringify(body)}`);
});

test("自定义分钟续期拒绝无效值并提交绝对到期时间", async () => {
  const app = await open(securityFixture, {
    platform: "macos",
    width: 1100,
    height: 850,
    host: { params: { screen: "tokens" } },
    network: stub((r) =>
      r.url.endsWith("/expiry")
        ? json({
            ok: true,
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          })
        : json([]),
    ),
  });
  await app.press("label:操作 快到期令牌");
  await app.chooseMenuItem("续期…");
  await app.press("label:有效期");
  await app.press("text:自定义时长");
  await app.clear("label:有效分钟数");
  await app.type("label:有效分钟数", "0");
  await app.press("text:保存");
  await app.waitFor("text:请输入正整数分钟数（最长十年）");
  if (posted(app.requests(), "/expiry").length)
    throw new Error("invalid expiry sent");
  await app.clear("label:有效分钟数");
  await app.type("label:有效分钟数", "60");
  const before = Date.now();
  await app.press("text:保存");
  await app.waitUntil(() => posted(app.requests(), "/expiry").length === 1);
  const body = posted(app.requests(), "/expiry")[0];
  const duration = Date.parse(body.expiresAt) - before;
  if (body.expiresInDays !== null || duration < 3590000 || duration > 3610000)
    throw new Error("custom expiry missing");
});

test("分钟和小时令牌不再显示一天后到期", async () => {
  const app = await open(securityFixture, {
    platform: "macos",
    host: { params: { screen: "tokens", shortExpiry: true } },
    network: stub(() => json([])),
  });
  await app.waitFor("text:15 分钟后到期");
  await app.waitFor("text:1 小时后到期");
});

// 移植自 desktop/tests/experience.test.tsx（NSH 版）。「连接测试等待反馈按秒更新并保留错误」已在 connections.test.tsx 里。
import { experienceFixture } from "./fixtures/experience";
import { open, test, type StubRequest } from "./nsh";
const settings = { auditRetentionDays: 15, autoLock: "never" };
const sample = {
  id: "first",
  name: "Cursor · 业务开发",
  prefix: "wd_demo",
  createdAt: "2026-11-06T00:00:00.000Z",
  connections: ["db"],
  hasSecret: true,
};
const response = (body: unknown) => ({ status: 200, body });
const clients = [
  {
    id: "cursor",
    name: "Cursor",
    detected: true,
    evidence: "app",
    configured: false,
    revision: "absent",
    configPath: "/fixture/.cursor/mcp.json",
  },
];
const route = (request: StubRequest) => {
  if (request.url.endsWith("/settings")) return response(settings);
  if (request.url.endsWith("/ai-clients")) return response(clients);
  if (request.url.endsWith("/reveal")) return response({ token: "wd_fixture" });
  if (request.url.endsWith("/tokens")) return response([sample]);
  return response({});
};

test("配置写入后等待真实请求，历史请求不能误报本次验证", async () => {
  let installed = false,
    received = false;
  const handler = (r: StubRequest) => {
    if (r.url.endsWith("/install")) {
      installed = true;
      return response({
        ok: true,
        client: "cursor",
        configPath: "/fixture/.cursor/mcp.json",
      });
    }
    if (r.url.endsWith("/token-activity"))
      return response({
        first: {
          lastUsedAt: received
            ? new Date().toISOString()
            : "2026-01-01T00:00:00.000Z",
          via: "mcp",
        },
      });
    return route(r);
  };
  const app = await open(experienceFixture, {
    platform: "macos",
    width: 1000,
    height: 780,
    network: { "*": handler, "POST *": handler },
  });
  await app.press("label:操作 Cursor · 业务开发 >> nth=0");
  await app.chooseMenuItem("接入…");
  await app.type("text:主密码", "fixture-master");
  await app.press("text:继续");
  await app.waitUntil(() => app.enabled("text:一键全局接入"));
  await app.press("text:一键全局接入");
  await app.waitFor("text:等待客户端请求");
  if (!installed || app.shows("text:已收到客户端请求"))
    throw Error("把配置写入或旧请求当成了本次验证");
  received = true;
  await app.press("text:检查请求状态");
  await app.waitFor("text:已收到客户端请求");
  await app.screenshot("/tmp/warden-experience-verified.png");
});

test("同名令牌通过 ID 跳到各自审计，清除后恢复所有记录", async () => {
  const handler = (r: StubRequest) =>
    r.url.includes("/audit?") ? response({ total: 0, items: [] }) : route(r);
  const app = await open(experienceFixture, {
    platform: "macos",
    width: 900,
    height: 640,
    network: { "*": handler },
  });
  await app.press("label:操作 Cursor · 业务开发 >> nth=1");
  await app.chooseMenuItem("查看访问记录…");
  await app.waitFor("text:当前仅查看令牌「Cursor · 业务开发」的记录");
  if (
    !app
      .requests()
      .some((r) => new URL(r.url).searchParams.get("tokenId") === "duplicate")
  )
    throw Error("同名授权没有按 ID 筛选");
  await app.press("text:清除令牌筛选");
  const last = app
    .requests()
    .filter((r) => r.url.includes("/audit?"))
    .at(-1);
  if (!last || new URL(last.url).searchParams.has("tokenId"))
    throw Error("令牌筛选未清除");
});

for (const bodyTimeout of [false, true])
  test(`请求${bodyTimeout ? "响应体" : "连接"}超时有明确提示，保存结果不冒充失败`, async () => {
    const app = await open(experienceFixture, {
      platform: "macos",
      host: { params: { timeout: true, bodyTimeout } },
    });
    await app.press("text:读取超时");
    await app.waitFor("text:请求超时，网关响应较慢，请稍后重试。");
    await app.press("text:保存超时");
    await app.waitFor(
      "text:请求超时，操作可能已经生效。请先刷新确认结果，勿重复提交。",
    );
  });

// 这条用例要真等一轮 5 秒的定时器，超过默认的单条用例时限，所以单独放宽。
const LONG_WAIT_TEST_TIMEOUT_MS = 15000;
test("使用状态轮询不会重建接入向导或叠加请求", async () => {
  const app = await open(experienceFixture, {
    platform: "macos",
    width: 1000,
    height: 780,
    network: { "*": route, "POST *": route },
  });
  await app.press("text:接入 AI");
  await app.waitUntil(() => app.enabled("text:下一步：确认授权"));
  await app.press("text:下一步：确认授权");
  const before = app.value("label:令牌名称");
  await app.press("label:订单分析库");
  const count = app
    .requests()
    .filter((r) => r.url.endsWith("/token-activity")).length;
  await app.wait(5600);
  if (
    app.value("label:令牌名称") !== before ||
    !app.shows("text:创建令牌并继续")
  )
    throw Error("轮询重建了向导");
  const polls =
    app.requests().filter((r) => r.url.endsWith("/token-activity")).length -
    count;
  if (polls < 1 || polls > 2) throw Error(`使用状态轮询次数异常：${polls}`);
}, LONG_WAIT_TEST_TIMEOUT_MS);

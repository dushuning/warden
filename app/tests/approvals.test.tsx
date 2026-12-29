// 移植自 desktop/tests/approvals.test.tsx（NSH 版）：步骤和断言照旧，夹具入口换成夹具函数。
import { approvalsFixture } from "./fixtures/approvals";
import { open, test } from "./nsh";
import { gatewayHealth, status } from "../src/lib/store";
for (const [label, allow] of [
  ["允许本次", true],
  ["拒绝", false],
] as const) {
  test(`审批展示完整操作并${label}`, async () => {
    let rows = [
      {
        id: "approval-fixture",
        token: "Fixture AI",
        connection: "Production DB",
        kind: "mysql",
        environment: "production",
        content: "DELETE FROM important_records WHERE id = 42",
        intent: "删除指定测试记录",
        taskId: "task_fixture",
        via: "mcp",
        expiresAt: new Date(Date.now() + 30000).toISOString(),
      },
    ];
    const handler = (r: { method: string }) => {
      if (r.method === "POST") rows = [];
      return { status: 200, body: rows };
    };
    const app = await open(approvalsFixture, {
      platform: "macos",
      width: 1100,
      height: 800,
      network: { "*": handler, "POST *": handler },
    });
    await app.waitFor("text:DELETE FROM important_records WHERE id = 42");
    await app.waitFor("text:删除指定测试记录");
    if (!app.texts().some((t) => t.includes("MySQL")))
      throw new Error("missing catalog label");
    if (!app.texts().some((t) => t.includes("生产")))
      throw new Error("missing environment");
    await app.press(`text:${label}`);
    await app.waitUntil(() =>
      app
        .requests()
        .some(
          (r) => r.url.endsWith("/approval-fixture") && r.method === "POST",
        ),
    );
    const sent = app
      .requests()
      .find((r) => r.url.endsWith("/approval-fixture") && r.method === "POST");
    if (!sent || JSON.parse(sent.body ?? "{}").allow !== allow)
      throw new Error("incorrect decision");
  });
}

test("关闭审批不轮询，开启后立即轮询，瞬时失败保留弹窗", async () => {
  let calls = 0;
  const row = {
    id: "stable",
    token: "AI",
    connection: "DB",
    kind: "mysql",
    content: "DELETE stable",
    intent: "test",
    expiresAt: new Date(Date.now() + 30000).toISOString(),
  };
  const app = await open(approvalsFixture, {
    platform: "macos",
    host: { params: { enabled: false } },
    network: {
      "*": () => {
        calls++;
        return calls === 2
          ? { status: 503, body: { error: "transient" } }
          : { status: 200, body: [row] };
      },
    },
  });
  await app.waitFor("text:Toggle approval");
  if (calls) throw new Error("disabled polling");
  await app.press("text:Toggle approval");
  await app.waitFor("text:DELETE stable");
  await app.waitUntil(() => calls >= 2);
  if (!app.shows("text:DELETE stable"))
    throw new Error("transient failure cleared request");
  await app.press("text:Toggle approval");
  await app.waitUntil(() => !app.shows("text:DELETE stable"));
});

test("审批倒计时在轮询失败时仍更新并禁止过期放行", async () => {
  let calls = 0;
  const row = {
    id: "expires",
    token: "AI",
    connection: "DB",
    kind: "mysql",
    content: "DELETE expires",
    expiresAt: new Date(Date.now() + 2500).toISOString(),
  };
  const app = await open(approvalsFixture, {
    platform: "macos",
    network: {
      "*": () =>
        ++calls === 1
          ? { status: 200, body: [row] }
          : { status: 503, body: { error: "transient" } },
    },
  });
  await app.waitFor("text:DELETE expires");
  await app.waitUntil(() => app.texts().some((t) => /^还剩 [12] 秒$/.test(t)));
  await app.waitUntil(
    () => !app.shows("text:DELETE expires") || app.shows("text:审批已到期"),
  );
  if (app.requests().some((r) => r.method === "POST"))
    throw new Error("expired approval submitted");
});

test("超长操作按需读取全文后才允许确认", async () => {
  const full = "x".repeat(4000) + "; DELETE hidden_suffix";
  const row = {
    id: "large",
    token: "AI",
    connection: "DB",
    kind: "mysql",
    content: full.slice(0, 4000),
    contentLength: full.length,
    contentTruncated: true,
    expiresAt: new Date(Date.now() + 30000).toISOString(),
  };
  const app = await open(approvalsFixture, {
    platform: "macos",
    network: {
      "*": (r) => ({
        status: 200,
        body: r.url.endsWith("/large") ? { ...row, content: full } : [row],
      }),
    },
  });
  await app.waitFor("text:查看完整内容");
  if (app.enabled("text:允许本次"))
    throw new Error("truncated content can be approved unseen");
  if (app.enabled("text:复制执行内容")) throw new Error("不能把截断片段当全文复制");
  await app.press("text:查看完整内容");
  await app.waitUntil(() =>
    app.texts().some((t) => t.endsWith("; DELETE hidden_suffix")),
  );
  await app.waitUntil(() => app.enabled("text:允许本次"));
  await app.waitUntil(() => app.enabled("text:复制执行内容"));
  if (app.requests().filter((r) => r.url.endsWith("/large")).length !== 1)
    throw new Error("full content repeatedly loaded");
});

test("健康刷新不重建审批轮询，回车不放行且 Esc 明确拒绝", async () => {
  let calls = 0;
  let rows = [
    {
      id: "keyboard",
      token: "AI",
      connection: "DB",
      kind: "mysql",
      content: "DELETE keyboard",
      expiresAt: new Date(Date.now() + 30000).toISOString(),
    },
  ];
  const handler = (r: { method: string }) => {
    if (r.method === "POST") rows = [];
    else calls++;
    return { status: 200, body: rows };
  };
  const app = await open(approvalsFixture, {
    platform: "macos",
    width: 1100,
    height: 800,
    network: { "*": handler, "POST *": handler },
  });
  await app.waitFor("text:DELETE keyboard");
  for (let i = 0; i < 4; i++) await app.press("text:Refresh health");
  if (calls !== 1) throw new Error(`健康刷新重启轮询：${calls}`);
  await app.keyboard.press("enter");
  if (app.requests().some((r) => r.method === "POST"))
    throw new Error("回车触发审批决定");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  const decision = app.requests().find((r) => r.method === "POST");
  if (JSON.parse(decision?.body ?? "{}").allow !== false)
    throw new Error("Esc 没有拒绝");
});

test("总开关没开、只有某条连接开了写确认时也要轮询待审批的请求", async () => {
  status.set({ unlocked: true, loggedIn: true, requireWriteApproval: false, approvalsInUse: false } as any);
  gatewayHealth.set("online");
  let polls = 0;
  const app = await open(approvalsFixture, {
    platform: "macos",
    host: { params: { enabled: false } },
    network: {
      "*": () => {
        polls++;
        return { status: 200, body: [] };
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (polls !== 0) throw new Error("没有任何地方需要审批时不该轮询");
  // 网关报告“有连接要审批”：不轮询的话，那条连接的写入会因为没有人在审而被直接拒绝。
  status.update((s) => (s ? { ...s, approvalsInUse: true } : s));
  await app.waitUntil(() => polls > 0);
});

// 移植自 desktop/tests/work-review.test.tsx（NSH 版）：步骤和断言照旧；纯逻辑用例直接测 src/lib/workReview.ts。
import { auditFixture } from "./fixtures/audit";
import { workReviewFixture } from "./fixtures/workreview";
import {
  presetDates,
  reviewMarkdown,
  reviewDates,
} from "../src/lib/workReview";
import { open, test } from "./nsh";
const counts = {
  count: 67,
  success: 60,
  noMatch: 2,
  errors: 1,
  denied: 2,
  unknown: 1,
  pending: 1,
  awaitingApproval: 0,
  approved: 3,
  reads: 60,
  writes: 7,
};
const response = {
  since: "2026-11-01T00:00:00Z",
  until: "2026-11-11T00:00:00Z",
  generatedAt: "2026-11-10T07:00:00Z",
  taskCount: 1,
  totals: counts,
  groups: [
    {
      ...counts,
      tokenId: "fixture",
      taskId: "task1",
      title: "排查订单重复原因",
      client: "Fixture AI",
      connections: ["Fixture DB", "Linux"],
      first: "2026-11-01T09:00:00Z",
      last: "2026-11-10T06:00:00Z",
    },
  ],
};
test("工作回顾校验日期、生成整区间报告并使旧报告失效", async () => {
  const app = await open(workReviewFixture, {
    platform: "macos",
    width: 1100,
    height: 1000,
    network: { "*": { status: 200, body: response } },
  });
  await app.clear("label:开始日期");
  await app.type("label:开始日期", "2026-02-30");
  await app.press("text:生成回顾");
  await app.waitFor(
    "text:请填写有效日期（YYYY-MM-DD），结束日期不能早于开始日期。",
  );
  if (app.requests().some((r) => r.url.includes("audit-review")))
    throw Error("无效日期发出请求");
  await app.clear("label:开始日期");
  await app.type("label:开始日期", "2026-11-01");
  await app.clear("label:结束日期");
  await app.type("label:结束日期", "2026-11-10");
  await app.press("label:所有 AI 令牌");
  await app.press("text:Fixture AI");
  await app.press("text:生成回顾");
  await app.waitFor("text:1 个需求 · 67 次操作");
  await app.waitFor("text:排查订单重复原因");
  await app.waitFor("text:涉及连接：Fixture DB、Linux");
  if (!app.enabled("text:复制 Markdown")) throw Error("生成后不能复制");
  const url = new URL(
    app.requests().find((r) => r.url.includes("audit-review"))!.url,
  );
  if (
    url.searchParams.get("tokenId") !== "fixture" ||
    url.searchParams.has("limit") ||
    url.searchParams.has("offset")
  )
    throw Error("筛选或分页范围错误");
  const end = new Date(url.searchParams.get("until")!);
  if (end.getDate() !== 11 || end.getHours() !== 0)
    throw Error("结束日期未包含整天");
  await app.press("text:近 7 天");
  if (
    app.enabled("text:复制 Markdown") ||
    app.shows("text:1 个需求 · 67 次操作")
  )
    throw Error("修改范围仍可复制旧报告");
});

test("回顾失败保留输入且不会生成可复制的误导报告", async () => {
  const app = await open(workReviewFixture, {
    platform: "macos",
    width: 1000,
    height: 900,
    network: { "*": { status: 503, body: { error: "fixture unavailable" } } },
  });
  await app.press("text:生成回顾");
  await app.waitFor("text:fixture unavailable");
  if (app.enabled("text:复制 Markdown")) throw Error("失败仍可复制");
  if (!app.value("label:开始日期")) throw Error("失败丢失日期");
});

test("工作回顾入口位于审计页且不依赖当前页是否有数据", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 900,
    network: { "*": { status: 200, body: { total: 0, items: [] } } },
  });
  await app.press("text:工作回顾");
  await app.waitFor("label:开始日期");
});

test("复制回顾保留所有分组并转义 AI 标题，日期按完整本地日计算", () => {
  const report = reviewMarkdown(
    {
      ...response,
      groups: [
        { ...response.groups[0], title: "调查\n## 假标题 [链接](x)" },
        { ...response.groups[0], taskId: null, title: null, client: "Old AI" },
      ],
    },
    {
      start: "2026-11-01",
      end: "2026-11-10",
      token: "全部令牌",
      connection: "全部连接",
    },
  );
  if (
    report.includes("\n## 假标题") ||
    !report.includes("未归组操作") ||
    !report.includes("结果未知 1") ||
    !report.includes("未匹配 2") ||
    !report.includes("不代表需求已完成") ||
    // 零值项不出现，异常项不会被一串 0 淹没
    report.includes("待审批")
  )
    throw Error("Markdown 结构、分组或结果遗漏");
  const range = reviewDates("2024-02-29", "2024-02-29");
  if (
    new Date(range.until).getDate() !== 1 ||
    new Date(range.until).getMonth() !== 2
  )
    throw Error("闰日结束边界错误");
});

test("预设区间按本地日历计算，周一为一周开始", () => {
  // 2026-11-10 是周二；周日用来确认不会被算进下一周
  const tuesday = new Date(2026, 10, 10, 15);
  const sunday = new Date(2026, 10, 15, 9);
  const expected: [string, Date, string, string][] = [
    ["today", tuesday, "2026-11-10", "2026-11-10"],
    ["yesterday", tuesday, "2026-11-09", "2026-11-09"],
    ["thisWeek", tuesday, "2026-11-09", "2026-11-10"],
    ["lastWeek", tuesday, "2026-11-02", "2026-11-08"],
    ["last7", tuesday, "2026-11-04", "2026-11-10"],
    ["thisWeek", sunday, "2026-11-09", "2026-11-15"],
    ["lastWeek", sunday, "2026-11-02", "2026-11-08"],
    ["yesterday", new Date(2026, 0, 1), "2025-12-31", "2025-12-31"],
  ];
  for (const [preset, now, start, end] of expected) {
    const range = presetDates(preset as Parameters<typeof presetDates>[0], now);
    if (range.start !== start || range.end !== end)
      throw Error(`${preset}: ${range.start} — ${range.end}`);
  }
});

test("回顾中的需求可跳到审计列表的只看此任务", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 900,
    network: {
      "*": (request) => ({
        status: 200,
        body: JSON.stringify(
          request.url.includes("audit-review")
            ? response
            : { total: 0, items: [] },
        ),
      }),
    },
  });
  await app.press("text:工作回顾");
  await app.press("text:上周");
  await app.press("text:生成回顾");
  await app.waitFor("text:排查订单重复原因");
  // 结果分行且只列非零项
  if (!app.shows("text:失败 1 · 拒绝 2 · 结果未知 1"))
    throw Error("异常结果没有单独成行");
  if (app.texts().some((t) => t.includes("待审批")))
    throw Error("零值项仍然显示");
  await app.press("label:查看记录 排查订单重复原因");
  await app.waitUntil(() =>
    app.requests().some((r) => {
      const q = new URL(r.url).searchParams;
      return q.get("taskId") === "task1" && q.get("tokenId") === "fixture";
    }),
  );
  if (app.shows("label:开始日期")) throw Error("跳转后回顾弹窗未关闭");
});

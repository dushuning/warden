import { render, screen, fireEvent } from "@solidjs/testing-library";
import { expect } from "vitest";
import { resetSessionData } from "../src/lib/store";
// 移植自 desktop/tests/audit.test.tsx（NSH 版）：步骤和断言照旧，夹具入口换成夹具函数。
import { auditFixture } from "./fixtures/audit";
import { auditActivityFixture } from "./fixtures/auditactivity";
import { auditLiveFixture } from "./fixtures/auditlive";
// Normal audit outcomes stay neutral; denied/error outcomes retain semantic emphasis.
import { type Fixture, open, test } from "./nsh";
import { Audit } from "../src/screens/Audit";
import { pendingAuditConnection } from "../src/lib/store";
import { latestOnly } from "../src/lib/latest";
import type { AuditItem } from "../src/lib/api";
import { auditMessages } from "../src/lib/messages";
import { groupByTask, meta } from "../src/screens/audit/model";
const RESULTS = ["ok", "denied", "error"];
const LABELS = ["成功", "拒绝", "失败"];
for (const scheme of ["light", "dark"] as const) {
  test(`审计结果文字颜色 ${scheme}`, async () => {
    const app = await open(auditFixture, {
      platform: "macos",
      colorScheme: scheme,
      network: {
        "*": {
          status: 200,
          body: JSON.stringify({
            total: RESULTS.length,
            items: RESULTS.map((status, id) => ({
              id,
              status,
              ts: "2026-11-05T00:00:00Z",
              client: "Test AI",
              via: "http",
              connection: "Test",
              conn_type: "mysql",
              action: "query",
              content: `SELECT ${id}`,
              rows: null,
              duration_ms: 1,
              message: null,
            })),
          }),
        },
      },
    });
    await app.waitFor("text:成功");
    // 旧用例在这里用 app.spanStyle 读出文字的实际颜色，核对“成功中性、拒绝偏橙、失败偏红”。
    // jsdom 不计算样式表里的颜色，这个断言在这里无法表达，已删除（颜色由原生截图测试负责）；
    // 只保留它隐含的前提：三种结果的文字都显示出来。
    for (const label of LABELS) await app.waitFor(`text:${label}`);
  });
}

test("管理员事件没有空连接分隔符", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    network: {
      "*": {
        status: 200,
        body: JSON.stringify({
          total: 1,
          items: [
            {
              id: 1,
              status: "ok",
              ts: "2026-11-05T00:00:00Z",
              client: "管理员",
              via: "app",
              connection: "",
              content: "查看令牌接入信息",
              rows: null,
              duration_ms: null,
            },
          ],
        }),
      },
    },
  });
  await app.waitFor("text:查看令牌接入信息");
  if (!app.texts().includes("管理员 · 本机应用"))
    throw new Error("空连接产生了多余分隔符");
  // 管理员事件没有令牌，也不该被当成某个 AI 的连续操作
  if (app.texts().some((t) => t.includes("连续操作")))
    throw new Error("管理员事件被分成了活动段");
});

// 任务归组：AI 自述的 task_id 只在令牌内唯一；没带任务的按同一令牌 10 分钟空闲分段。
const TOKEN_A = "tok-a";
const taskItem = (
  id: number,
  content: string,
  overrides: Record<string, unknown> = {},
) => ({
  id,
  action: "query",
  status: "ok",
  ts: `2026-11-05T0${9 - Math.floor(id / 10)}:${String(59 - (id % 10) * 5).padStart(2, "0")}:00Z`,
  client: "Test AI",
  via: "mcp",
  connection: "Test",
  content,
  rows: 1,
  duration_ms: 1,
  message: null,
  tokenId: TOKEN_A,
  taskId: null,
  taskTitle: null,
  ...overrides,
});
const TASKED = [
  taskItem(1, "SELECT a1", { taskId: "t_a", taskTitle: "核对订单" }),
  taskItem(2, "SELECT b1", { taskId: "t_b", taskTitle: "查库存" }),
  taskItem(3, "SELECT a2", {
    taskId: "t_a",
    taskTitle: "核对订单",
    status: "denied",
    message: "只读",
  }),
  taskItem(4, "SELECT a3", { taskId: "t_a", taskTitle: "核对订单" }),
  taskItem(5, "SELECT other", {
    tokenId: "tok-b",
    client: "Other AI",
    taskId: "t_a",
    taskTitle: "别的任务",
  }),
  // 旧页上的记录带着当时的说法，但组头要用任务当前的描述
  taskItem(6, "SELECT c1", {
    taskId: "t_c",
    taskTitle: "初步看看",
    taskCurrentTitle: "排查库存页报错",
  }),
];
const taskedPage = {
  status: 200,
  body: JSON.stringify({ total: TASKED.length, items: TASKED }),
};

test("审计切页保留搜索，直接查看指定连接和锁定后清空旧条件", async () => {
  const field = () => screen.getByPlaceholderText(auditMessages.search) as HTMLInputElement;
  const first = render(() => <Audit />);
  fireEvent.input(field(), { target: { value: "orders" } });
  first.unmount();
  const second = render(() => <Audit />);
  expect(field().value).toBe("orders");
  second.unmount();
  pendingAuditConnection.set("生产库");
  const third = render(() => <Audit />);
  expect(field().value).toBe("");
  fireEvent.input(field(), { target: { value: "private" } });
  third.unmount();
  resetSessionData();
  const fourth = render(() => <Audit />);
  expect(field().value).toBe("");
  fourth.unmount();
});

test("审计详情按任务内的可见顺序切换并保持边界", async () => {
  const app = await open(auditFixture, {
    platform: "macos", width: 1100, height: 720, network: { "*": taskedPage },
  });
  await app.waitFor("text:SELECT a1");
  await app.press("text:SELECT a1");
  const panel = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const step = (key: string) => panel.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  step("ArrowUp");
  if (!panel.textContent?.includes("SELECT a1")) throw Error("越过首条");
  step("ArrowDown");
  if (!panel.textContent?.includes("SELECT a2")) throw Error("任务内顺序错误");
  await app.press("label:下一条");
  if (!panel.textContent?.includes("SELECT a3")) throw Error("按钮未更新详情");
  step("ArrowDown");
  if (!panel.textContent?.includes("SELECT b1")) throw Error("未切换至下一个任务");
  // 在面板里按下、滑到空白处松开（拖选文字）不收回；按下和松开都在空白处才收回
  const backdrop = panel.parentElement!;
  panel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  if (!document.querySelector('[role="dialog"]')) throw Error("拖选文字时面板被收回了");
  backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
  backdrop.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  if (document.querySelector('[role="dialog"]')) throw Error("点空白处没有收回面板");
});

test("同任务合成一组，不同令牌的同名 id 不合并", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: { "*": taskedPage },
  });
  await app.waitFor("text:核对订单");
  const texts = app.texts();
  const count = (needle: string) => texts.filter((t) => t === needle).length;
  if (
    count("核对订单") !== 1 ||
    count("查库存") !== 1 ||
    count("别的任务") !== 1
  )
    throw new Error(`任务标题出现次数不对：${texts.join(" | ")}`);
  if (count("排查库存页报错") !== 1 || count("初步看看") !== 0)
    throw new Error(`组头没有使用任务当前描述：${texts.join(" | ")}`);
  if (!texts.some((t) => t.startsWith("本页 3 次") && t.includes("1 次拒绝")))
    throw new Error(`任务副标题缺少次数或拒绝数：${texts.join(" | ")}`);
  // 任务组按最新一条排位：核对订单（id 1）在查库存前面
  if (texts.indexOf("核对订单") > texts.indexOf("查库存"))
    throw new Error("任务组顺序不是最新在前");
});

test("没带任务的记录按令牌和空闲间隔分段", async () => {
  // 09:59、09:54（隔 5 分钟 → 同段）、09:20（隔 34 分钟 → 新段）
  const items = [
    taskItem(1, "SELECT r1"),
    taskItem(2, "SELECT r2"),
    { ...taskItem(3, "SELECT r3"), ts: "2026-11-05T09:20:00Z" },
  ];
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: {
      "*": {
        status: 200,
        body: JSON.stringify({ total: items.length, items }),
      },
    },
  });
  await app.waitFor("text:SELECT r3");
  const texts = app.texts();
  const segments = texts.filter((t) => t === "Test AI · 连续操作").length;
  if (segments !== 2) throw new Error(`应分成 2 段，实际 ${segments}`);
  if (!texts.some((t) => t.startsWith("本页 2 次")))
    throw new Error("第一段应有 2 次");
});

test("只看此任务带上任务和令牌 id，清除后恢复", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: { "*": taskedPage },
  });
  await app.waitFor("text:核对订单");
  await app.press("label:只看此任务 核对订单");
  await app.waitFor("text:当前仅查看任务「核对订单」");
  const last = () =>
    new URL(app.requests()[app.requests().length - 1].url).searchParams;
  if (last().get("taskId") !== "t_a" || last().get("tokenId") !== TOKEN_A)
    throw new Error(`筛选请求参数不对：${last().toString()}`);
  await app.press("text:清除任务筛选");
  await app.wait(300);
  if (last().get("taskId")) throw new Error("清除后仍带 taskId");
});

test("详情显示任务并标明是 AI 自述", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: { "*": taskedPage },
  });
  await app.waitFor("text:SELECT a1");
  await app.press("text:SELECT a1");
  await app.waitFor("text:访问详情");
  const texts = app.texts();
  if (
    !texts.includes("任务") ||
    !texts.some((t) => t.includes("由 AI 自述，仅用于归类"))
  )
    throw new Error(`详情缺少任务信息：${texts.join(" | ")}`);
});

const auditPage = (content: string, status = "ok") => ({
  status: 200,
  body: JSON.stringify({
    total: 1,
    items: [
      {
        id: content.length,
        status,
        ts: "2026-11-05T00:00:00Z",
        client: "Test AI",
        via: "mcp",
        connection: "Test",
        conn_type: "mysql",
        action: "query",
        content,
        rows: null,
        duration_ms: 1,
        message: null,
      },
    ],
  }),
});

// 测试步骤会等应用空闲（含网络）才继续，界面操作造不出请求交错，所以直接用可控的 Promise 测审计页用的 latestOnly。
test("慢的旧响应不能覆盖后发的请求", async () => {
  const begin = latestOnly();
  let shown = "";
  let releaseSlow: (v: string) => void = () => {};
  const load = async (response: Promise<string>) => {
    const isCurrent = begin();
    const value = await response;
    if (isCurrent()) shown = value;
  };
  const slow = load(new Promise<string>((resolve) => (releaseSlow = resolve)));
  await load(Promise.resolve("新筛选"));
  releaseSlow("旧请求");
  await slow;
  if (shown !== "新筛选") throw new Error(`旧响应覆盖了新结果：${shown}`);
});

test("修改筛选不会叠加自动刷新定时器", async () => {
  const app = await open(auditLiveFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: { "*": () => auditPage("SELECT 1") },
  });
  await app.waitFor("text:SELECT 1");
  // 触发器显示当前值；列表行的结果都是「成功」，所以只在「拒绝」「失败」之间切，避免重名
  await app.press("label:筛选");
  const sequence = ["所有结果", "拒绝", "失败", "拒绝"];
  for (let i = 1; i < sequence.length; i++) {
    await app.press(`text:${sequence[i - 1]}`);
    await app.press(`text:${sequence[i]}`);
  }
  const before = app.requests().length;
  // 5 秒一次：这段时间里正常只有 1～2 次自动刷新；每次筛选多注册一个定时器的话会有 4 次以上
  await app.wait(5600);
  const ticks = app.requests().length - before;
  if (ticks < 1 || ticks > 2) throw new Error(`自动刷新请求 ${ticks} 次`);
}, 30000);

// 搜索必须发给服务端，不能仅过滤已加载的 50 条。
test("审计搜索与时间筛选发给服务端", async () => {
  const app = await open(auditLiveFixture, {
    platform: "macos",
    width: 1000,
    height: 720,
    network: {
      "*": (request) => {
        const query = new URL(request.url).searchParams;
        return query.get("q")
          ? { status: 200, body: JSON.stringify({ total: 0, items: [] }) }
          : auditPage("SELECT 1");
      },
    },
  });
  await app.waitFor("text:SELECT 1");
  await app.type("label:搜索 SQL、命令或错误信息", "missing_orders");
  await app.waitFor("text:没有符合筛选条件的访问记录");
  if (
    !app
      .requests()
      .some(
        (request) =>
          new URL(request.url).searchParams.get("q") === "missing_orders",
      )
  )
    throw Error("搜索词没有发给服务端");
  await app.press("label:筛选");
  await app.press("text:全部时间");
  await app.press("text:最近 24 小时");
  if (
    !app
      .requests()
      .some((request) => !!new URL(request.url).searchParams.get("since"))
  )
    throw Error("时间范围未发送");
});

test("慢查询带标记并可只看慢查询", async () => {
  const items = [
    taskItem(1, "SELECT fast", { duration_ms: 120 }),
    taskItem(2, "SELECT slow", { duration_ms: 7300 }),
  ];
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: {
      "*": (request) => {
        const min = new URL(request.url).searchParams.get("minDurationMs");
        const shown = min
          ? items.filter((i) => i.duration_ms >= Number(min))
          : items;
        return {
          status: 200,
          body: JSON.stringify({ total: shown.length, items: shown }),
        };
      },
    },
  });
  await app.waitFor("text:SELECT slow");
  const texts = app.texts();
  if (texts.filter((t) => t === "慢").length !== 1)
    throw new Error(`慢标记数量不对：${texts.join(" | ")}`);
  if (!texts.some((t) => t.includes("7.3s")))
    throw new Error("耗时没有按秒显示");
  await app.press("label:筛选");
  await app.press("label:慢查询（≥ 5 秒）");
  await app.wait(300);
  const last = new URL(app.requests()[app.requests().length - 1].url)
    .searchParams;
  if (last.get("minDurationMs") !== "5000" || last.get("status"))
    throw new Error(`慢查询筛选参数不对：${last.toString()}`);
  if (app.texts().includes("SELECT fast"))
    throw new Error("慢查询筛选后仍显示快查询");
  await app.press("label:所有结果");
  await app.press("text:失败");
  await app.wait(300);
  const combined = new URL(app.requests()[app.requests().length - 1].url)
    .searchParams;
  if (
    combined.get("minDurationMs") !== "5000" ||
    combined.get("status") !== "error"
  )
    throw new Error(`失败与慢查询未组合：${combined.toString()}`);
});

// 执行中的记录先落为「未完成」，结果写回是原地更新，自动刷新必须能察觉这种变化。
test("未完成的记录在结果写回后自动变为成功", async () => {
  let calls = 0;
  // 时间要用现在：太久没写回的执行中会被当成结果未知
  const live = (status: string) => ({
    status: 200,
    body: JSON.stringify({
      total: 1,
      items: [
        {
          ...taskItem(1, "SELECT pending_then_ok"),
          status,
          ts: new Date().toISOString(),
        },
      ],
    }),
  });
  const app = await open(auditLiveFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: {
      "*": () => {
        calls += 1;
        return live(calls === 1 ? "pending" : "ok");
      },
    },
  });
  await app.waitFor("text:执行中");
  await app.wait(5600);
  const texts = app.texts();
  if (texts.includes("执行中") || !texts.includes("成功"))
    throw new Error(`原地更新没有被刷新察觉：${texts.join(" | ")}`);
}, 30000);

test("网关重启标记的记录和久未写回的执行中都显示为结果未知", async () => {
  const items = [
    {
      ...taskItem(1, "UPDATE a"),
      status: "unknown",
      message: "网关中途退出，结果未知",
    },
    {
      ...taskItem(2, "UPDATE b"),
      status: "pending",
      ts: "2026-11-05T00:00:00Z",
    },
    {
      ...taskItem(3, "UPDATE c"),
      status: "pending",
      ts: new Date().toISOString(),
    },
  ];
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: {
      "*": {
        status: 200,
        body: JSON.stringify({ total: items.length, items }),
      },
    },
  });
  await app.waitFor("text:UPDATE c");
  const texts = app.texts();
  if (
    texts.filter((t) => t === "结果未知").length !== 2 ||
    texts.filter((t) => t === "执行中").length !== 1
  )
    throw new Error(`状态区分不对：${texts.join(" | ")}`);
});

// Successful protocol chatter is optional; failed integrations must stay visible by default.
test("成功接入默认隐藏，开关恢复且接入不计入执行次数", async () => {
  const app = await open(auditActivityFixture, {
    platform: "macos",
    width: 1300,
    height: 1000,
  });
  await app.waitFor("text:SELECT activity_fixture");
  const texts = () => app.texts();
  if (texts().includes("成功握手") || texts().includes("成功读取工具"))
    throw new Error("成功接入没有默认隐藏");
  if (!texts().includes("失败握手")) throw new Error("接入失败被隐藏");
  if (!texts().includes("Fixture AI · 接入活动"))
    throw new Error("接入没有单独归组");
  if (!texts().some((t) => t.startsWith("本页 1 次")))
    throw new Error("实际执行次数不正确");
  await app.press("label:筛选");
  await app.press("label:显示接入活动");
  await app.waitFor("text:成功读取工具");
  if (!texts().includes("成功握手")) throw new Error("开关没有恢复握手记录");
  if (!texts().some((t) => t.startsWith("本页 3 条接入活动")))
    throw new Error("接入活动计数不正确");
  if (texts().some((t) => t.startsWith("本页 4 次")))
    throw new Error("握手计入了执行次数");
  await app.press("label:显示接入活动");
  await app.waitUntil(() => !app.texts().includes("成功握手"));
  if (!texts().includes("失败握手")) throw new Error("关闭开关隐藏了接入失败");
});

test("行数区分返回、影响和 DDL，操作筛选传给后端", async () => {
  const rows: (ReturnType<typeof taskItem> & { operation?: string })[] = [
    taskItem(1, "SELECT rows", {
      rows: 2,
      rows_kind: "returned",
      operation: "read",
    }),
    taskItem(2, "UPDATE rows", {
      rows: 3,
      rows_kind: "affected",
      operation: "write",
    }),
    taskItem(3, "CREATE TABLE rows", {
      rows: 0,
      rows_kind: "none",
      operation: "write",
    }),
  ];
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1300,
    height: 900,
    network: {
      "*": (r) => {
        const operation = new URL(r.url).searchParams.get("operation");
        const items = operation
          ? rows.filter((row) => row.operation === operation)
          : rows;
        return { status: 200, body: { total: items.length, items } };
      },
    },
  });
  await app.waitUntil(() => app.texts().some((t) => t.includes("返回 2 行")));
  if (!app.texts().some((t) => t.includes("影响 3 行")))
    throw new Error("affected rows missing");
  if (app.texts().some((t) => t.includes("0 行")))
    throw new Error("DDL misleading zero rows");
  await app.press("label:筛选");
  await app.press("label:所有操作");
  await app.press("text:写入 / 待核实操作");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => new URL(r.url).searchParams.get("operation") === "write"),
  );
  await app.waitUntil(() => !app.texts().some((t) => t === "SELECT rows"));
});

test("接入归组信任后端分类，未来方法无需桌面另写名单", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    network: {
      "*": {
        status: 200,
        body: {
          total: 2,
          items: [
            taskItem(2, "future method activity", {
              action: "resources/list",
              operation: "activity",
              connectionActivity: true,
            }),
            taskItem(1, "ordinary auxiliary event", {
              action: "list_connections",
              operation: "activity",
              connectionActivity: false,
            }),
          ],
        },
      },
    },
  });
  await app.waitFor("text:Test AI · 接入活动");
  if (!app.texts().some((text) => text.includes("本页 1 条接入活动")))
    throw new Error("backend activity flag ignored");
});

test("人工确认标记独立于执行失败说明", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    network: {
      "*": {
        status: 200,
        body: {
          total: 1,
          items: [
            taskItem(1, "DELETE approved", {
              status: "error",
              approvedAt: "2026-11-09T10:00:00Z",
              message: "fixture execution failed",
            }),
          ],
        },
      },
    },
  });
  await app.waitFor("text:已人工确认");
  await app.waitFor("text:fixture execution failed");
});

test("grep 未匹配单独展示且不标记为失败", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 800,
    network: {
      "*": {
        status: 200,
        body: {
          total: 1,
          items: [
            taskItem(1, "grep -c ERROR /tmp/info.log", {
              status: "ok",
              action: "exec",
              outcome: "no_match",
              message: "未找到匹配内容（grep 退出码 1）",
            }),
          ],
        },
      },
    },
  });
  await app.waitFor("text:未匹配");
  if (app.texts().includes("失败")) throw Error("未匹配仍标为失败");
  await app.press("text:grep -c ERROR /tmp/info.log");
  await app.waitFor("text:未找到匹配内容（grep 退出码 1）");
});

// 命令执行了但退出码非零，和“根本没执行成”不是一回事：前者 AI 拿到了输出，不该显示成红色的失败。
test("远端命令非零退出单独标记，不与执行失败混在一起", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 800,
    network: {
      "*": {
        status: 200,
        body: JSON.stringify({
          total: 2,
          items: [
            {
              ...taskItem(1, "grep -h ERROR /data/logs"),
              status: "error",
              outcome: "exit_nonzero",
              message: "命令已执行，退出码 2；输出已返回，可能只是部分成功",
            },
            {
              ...taskItem(2, "SELECT 1"),
              status: "error",
              message: "Connection refused",
            },
          ],
        }),
      },
    },
  });
  await app.waitFor("text:非零退出");
  await app.waitFor("text:失败");
  if (app.texts().filter((t) => t === "失败").length !== 1)
    throw Error("非零退出仍被标成失败");
  await app.press("text:grep -h ERROR /data/logs");
  await app.waitFor("text:命令已执行，退出码 2；输出已返回，可能只是部分成功");
});

test("从连接页的「查看审计记录」过来时，第一次请求就只看那条连接", async () => {
  const fromConnection: Fixture = () => {
    pendingAuditConnection.set("订单库");
    return () => <Audit />;
  };
  const app = await open(fromConnection, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: { "*": { status: 200, body: JSON.stringify({ total: 0, items: [] }) } },
  });
  await app.waitFor("text:没有符合筛选条件的访问记录");
  const first = app.requests().find((request) => request.url.includes("/api/admin/audit?"));
  if (new URL(first!.url).searchParams.get("connection") !== "订单库")
    throw new Error(`第一次请求没有带连接筛选：${first?.url}`);
  // 一次性的：读过就清掉，之后再进审计页不会还停在这条连接上
  if (pendingAuditConnection() !== null) throw new Error("跳转参数没有清掉");
});

test("按环境筛选和指定日期范围都发给服务端；日期没填对时不发请求并提示", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1200,
    height: 720,
    network: { "*": { status: 200, body: JSON.stringify({ total: 0, items: [] }) } },
  });
  await app.waitFor("text:共 0 条");
  const audits = () => app.requests().filter((request) => request.url.includes("/api/admin/audit?"));
  const last = () => new URL(audits()[audits().length - 1].url).searchParams;

  await app.press("label:筛选");
  await app.press("text:全部环境");
  await app.press("text:生产");
  await app.waitUntil(() => last().get("environment") === "production");

  // 指定日期：两个框默认是今天，选中就按今天整天查
  await app.press("text:全部时间");
  await app.press("text:指定日期");
  await app.waitUntil(() => !!last().get("until"));
  const day = (offset: number) => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).toISOString();
  };
  if (last().get("since") !== day(0) || last().get("until") !== day(1))
    throw new Error(`今天的范围不对：${last().toString()}`);
  if (last().get("environment") !== "production") throw new Error("加了日期后环境筛选丢了");

  // 改成一个具体的范围：结束那天整天算在内，按本地日历
  await app.clear("label:开始日期");
  const before = audits().length;
  await app.waitFor("text:请填写有效日期（YYYY-MM-DD），结束日期不能早于开始日期。");
  if (audits().length !== before) throw new Error("日期没填对时不应该发请求");
  await app.type("label:开始日期", "2026-11-04");
  await app.clear("label:结束日期");
  await app.type("label:结束日期", "2026-11-05");
  await app.waitUntil(
    () =>
      last().get("since") === new Date(2026, 10, 4).toISOString() &&
      last().get("until") === new Date(2026, 10, 6).toISOString(),
  );
  if (app.shows("text:请填写有效日期（YYYY-MM-DD），结束日期不能早于开始日期。"))
    throw new Error("日期改对后提示还在");
});

// 筛选收进标题栏的面板后，页面顶部默认只有标题一行；生效的条件要在列表上方看得见、能单独去掉。
test("筛选面板默认收起；生效的筛选逐个列出，可以单独去掉，也可以一起清除", async () => {
  const app = await open(auditFixture, {
    platform: "macos",
    width: 1100,
    height: 720,
    network: { "*": { status: 200, body: JSON.stringify({ total: 0, items: [] }) } },
  });
  await app.waitFor("text:共 0 条");
  const audits = () => app.requests().filter((request) => request.url.includes("/api/admin/audit?"));
  const last = () => new URL(audits()[audits().length - 1].url).searchParams;

  if (app.shows("label:所有结果") || app.shows("label:全部环境"))
    throw new Error("筛选控件默认不应该摆在页面上");
  if (app.shows("text:清除筛选")) throw new Error("没有筛选时不应该有清除入口");

  await app.press("label:筛选");
  await app.press("label:全部环境");
  await app.press("text:生产");
  // 面板选完不收起：几个条件要连着改
  await app.press("label:所有结果");
  await app.press("text:拒绝");
  await app.press("label:慢查询（≥ 5 秒）");
  await app.waitUntil(
    () =>
      last().get("environment") === "production" &&
      last().get("status") === "denied" &&
      last().get("minDurationMs") === "5000",
  );
  await app.waitFor("text:筛选 · 3");
  await app.waitFor("text:环境：生产");
  await app.waitFor("text:结果：拒绝");

  // 去掉一个，其余两个仍然生效
  await app.press("label:去掉筛选「结果：拒绝」");
  await app.waitUntil(
    () =>
      !last().get("status") &&
      last().get("environment") === "production" &&
      last().get("minDurationMs") === "5000",
  );
  await app.waitFor("text:筛选 · 2");
  if (app.shows("text:结果：拒绝")) throw new Error("去掉的筛选还列着");

  await app.press("text:清除筛选");
  await app.waitUntil(() => !last().get("environment") && !last().get("minDurationMs"));
  if (app.shows("text:环境：生产") || app.shows("text:筛选 · 2"))
    throw new Error("清除后还显示着筛选");
});

test("按令牌分段的组里，行内不再重复令牌名；任务组和详情照旧", () => {
  const item = (extra: Partial<AuditItem>): AuditItem =>
    ({
      id: 1,
      ts: "2026-11-10T02:00:00.000Z",
      client: "Cursor · 业务开发",
      via: "mcp",
      tokenId: "t1",
      connection: "本地测试库",
      action: "query",
      status: "ok",
      content: "SELECT 1",
      duration_ms: 12,
      ...extra,
    }) as AuditItem;
  const [run] = groupByTask([item({})]);
  const [task] = groupByTask([item({ taskId: "t_a", taskTitle: "排查订单重复原因" })]);
  if (!run.titleNamesClient || !run.title?.includes("Cursor · 业务开发"))
    throw new Error(`分段组的标题应带令牌名：${run.title}`);
  if (meta(run.items[0], run.titleNamesClient) !== "MCP · 本地测试库 · 12ms")
    throw new Error(`分段组的行不该重复令牌名：${meta(run.items[0], run.titleNamesClient)}`);
  // 任务组的标题是任务名，谁做的只有行里写着。
  if (task.titleNamesClient || !meta(task.items[0], task.titleNamesClient).startsWith("Cursor · 业务开发"))
    throw new Error("任务组的行应保留令牌名");
});

test("只有一页时不显示翻页按钮，多页时显示", () => {
  if (auditMessages.pageSummary(5, 1, 1) !== "共 5 条") throw new Error("单页不该写页码");
  if (auditMessages.pageSummary(120, 2, 3) !== "共 120 条 · 第 2 / 3 页")
    throw new Error("多页要写页码");
});

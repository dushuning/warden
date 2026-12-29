import type { Connection } from "../src/lib/api";
// 令牌的重命名与临时停用：直接挂令牌页，网关用替身。
import { render, screen } from "@solidjs/testing-library";
import { beforeEach, expect, test } from "vitest";
import type { Token } from "../src/lib/api";
import { connections, toasts, tokens, types } from "../src/lib/store";
import { Tokens } from "../src/screens/Tokens";
import { type Call, gateway, ok, rejected } from "./fakeGateway";
import {
  chooseMenuItem,
  clearField,
  menuItem,
  pressLabel,
  pressText,
  typeInto,
  valueOf,
  waitFor,
  waitForText,
} from "./harness";

const HTTP_BAD_REQUEST = 400;
const base: Token = {
  id: "t1",
  name: "Claude Code",
  prefix: "wd_test",
  createdAt: "2026-11-05T00:00:00Z",
  hasSecret: true,
  connections: null,
};
const calls = (suffix: string) =>
  gateway.calls.filter((call) => call.method === "POST" && call.path.endsWith(suffix));

/** 替身网关：改名、停用都落到这份列表上，随后的刷新读到的就是改过的 */
function mount(rows: Token[], handler?: (call: Call) => ReturnType<typeof ok> | undefined) {
  let saved = rows;
  types.set([]);
  connections.set([]);
  tokens.set(rows);
  gateway.handler = (call) => {
    const custom = handler?.(call);
    if (custom) return custom;
    const id = call.path.split("/")[4];
    const patch = (change: Partial<Token>) => {
      saved = saved.map((t) => (t.id === id ? { ...t, ...change } : t));
      return ok(saved.find((t) => t.id === id));
    };
    if (call.method === "POST" && call.path.endsWith("/name"))
      return patch({ name: (call.body as { name: string }).name });
    if (call.method === "POST" && call.path.endsWith("/enabled"))
      return patch({ disabled: !(call.body as { enabled: boolean }).enabled });
    if (call.method === "GET" && call.path === "/api/admin/tokens") return ok(saved);
    if (call.method === "GET" && call.path === "/api/admin/token-activity") return ok({});
    return undefined;
  };
  return render(() => <Tokens />);
}

beforeEach(() => gateway.reset({ unlocked: true, loggedIn: true }));

test("重命名：弹窗里带着原名，保存后列表换成新名字；没改就不发请求", async () => {
  mount([base]);
  pressLabel("操作 Claude Code");
  chooseMenuItem("重命名…");
  await waitForText("重命名令牌");
  expect(valueOf("名称")).toBe("Claude Code");
  pressText("保存");
  await waitFor(() => expect(screen.queryByText("重命名令牌")).toBeNull());
  expect(calls("/name").length).toBe(0);

  pressLabel("操作 Claude Code");
  chooseMenuItem("重命名…");
  clearField("名称");
  typeInto("名称", "  Claude Code（笔记本）  ");
  pressText("保存");
  await waitForText("Claude Code（笔记本）");
  expect((calls("/name")[0].body as { name: string }).name).toBe("Claude Code（笔记本）");
  expect(toasts().some((item) => item.text === "已重命名")).toBe(true);
});

test("重命名：空名字和超长名字在界面上就拦住，网关拒绝时把原因留在弹窗里", async () => {
  mount([base], (call) =>
    call.path.endsWith("/name") ? rejected(HTTP_BAD_REQUEST, "虚构的拒绝原因") : undefined,
  );
  pressLabel("操作 Claude Code");
  chooseMenuItem("重命名…");
  clearField("名称");
  pressText("保存");
  await waitForText("请填写名称");
  typeInto("名称", "字".repeat(61));
  pressText("保存");
  await waitForText("名称最多 60 个字");
  expect(calls("/name").length).toBe(0);
  clearField("名称");
  typeInto("名称", "新名字");
  pressText("保存");
  await waitForText("虚构的拒绝原因");
  // 弹窗没有关，输入的内容还在
  expect(valueOf("名称")).toBe("新名字");
});

test("停用后行上标出已停用、菜单变成启用；再启用恢复", async () => {
  mount([base]);
  pressLabel("操作 Claude Code");
  expect(menuItem("启用")).toBeUndefined();
  chooseMenuItem("停用");
  await waitForText("已停用");
  expect((calls("/enabled")[0].body as { enabled: boolean }).enabled).toBe(false);
  expect(toasts().some((item) => item.text.includes("该 AI 暂时不能访问"))).toBe(true);
  pressLabel("操作 Claude Code");
  expect(menuItem("停用")).toBeUndefined();
  chooseMenuItem("启用");
  await waitFor(() => expect(screen.queryByText("已停用")).toBeNull());
  expect((calls("/enabled")[1].body as { enabled: boolean }).enabled).toBe(true);
});

test("停用已生效但刷新失败，不显示旧状态或重复写入", async () => {
  mount([base], (call) => call.path === "/api/admin/tokens" ? rejected(503, "busy") : undefined);
  pressLabel("操作 Claude Code");
  chooseMenuItem("停用");
  await waitFor(() => expect(toasts().some((t) => t.text.includes("尚未同步"))).toBe(true));
  expect(tokens()[0].disabled).toBe(true);
  expect(calls("/enabled")).toHaveLength(1);
});

test("令牌行只标此刻最高的一档权限：按令牌的收紧计算，只读不标，停用的连接不算", () => {
  mount([{ ...base, connectionModes: { prod: "readonly" } }]);
  const db: Connection = {
    id: "prod", createdAt: base.createdAt, name: "订单", type: "mysql", environment: "production",
    host: "db.test", port: 3306, username: "reader", readonly: false,
    hasPassword: true, hasPrivateKey: false, hasPassphrase: false,
  };
  connections.set([db, { ...db, id: "test", environment: "test" }]);
  // 生产被令牌收紧成只读，测试库能写：最高是读写，而且只有这一个标签
  expect(screen.getByText("最高：读写")).toBeTruthy();
  expect(screen.queryByText("生产 · 只读")).toBeNull();
  expect(screen.queryByText("测试 · 读写")).toBeNull();
  // 只剩被收紧成只读的那条：全是只读，不标
  connections.set([db]);
  expect(screen.queryByText(/^最高：/)).toBeNull();
  // sudo 比读写更该被看到，哪怕它只是以 root 身份跑查看命令
  connections.set([
    { ...db, id: "test", environment: "test" },
    { ...db, id: "host", type: "ssh", environment: "test", readonly: true, allowSudo: true },
  ]);
  expect(screen.getByText("最高：只读 · sudo")).toBeTruthy();
  connections.set([{ ...db, disabled: true }]);
  expect(screen.queryByText(/^最高：/)).toBeNull();
  expect(screen.getByText("暂无可用连接")).toBeTruthy();
});

// 表和列限制：文本解析、令牌页摘要，连接表单里的填写、拦截和放宽确认，以及令牌自己另加的限制。
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { beforeEach, expect, test } from "vitest";
import type { Connection, Token, TypeInfo } from "../src/lib/api";
import { accessLineText, accessLines, tokensWithAccess } from "../src/lib/permissions";
import { formatDeniedColumns, parseAccessRules } from "../src/lib/sqlRules";
import { connections, tokens, types } from "../src/lib/store";
import { Connections } from "../src/screens/Connections";
import { Tokens } from "../src/screens/Tokens";
import { type Call, gateway, ok } from "./fakeGateway";
import {
  byLabel,
  chooseMenuItem,
  chooseOption,
  clearField,
  desktop,
  hasLabel,
  hasText,
  pressLabel,
  pressText,
  typeInto,
  valueOf,
  waitFor,
} from "./harness";

const CREATED = "2026-11-16T00:00:00Z";
const TABLES = "禁止访问的表";
const COLUMNS = "禁止读取的列";
const SECTION = "表和列限制";

const typeList: TypeInfo[] = [
  { value: "mysql", label: "MySQL", category: "database", categoryLabel: "数据库" },
  { value: "ssh", label: "Linux（SSH）", category: "server", categoryLabel: "服务器", defaultCommands: ["ls"] },
];
const db: Connection = {
  id: "db",
  name: "订单库",
  type: "mysql",
  host: "db.test",
  port: 3306,
  username: "reader",
  readonly: true,
  hasPassword: true,
  hasPrivateKey: false,
  hasPassphrase: false,
  createdAt: CREATED,
};
const ruled: Connection = {
  ...db,
  deniedTables: ["payment_cards"],
  deniedColumns: [{ table: "users", columns: ["phone", "id_card"] }],
};

const saves = () =>
  gateway.calls.filter((call) => call.method === "POST" && call.path === "/api/admin/connections");
function mount(rows: Connection[]) {
  types.set(typeList);
  connections.set(rows);
  tokens.set([]);
  gateway.handler = (call: Call) =>
    call.method === "POST" && call.path === "/api/admin/connections"
      ? ok({ ...db, ...(call.body as object) })
      : undefined;
  return render(() => <Connections />);
}

beforeEach(() => gateway.reset({ unlocked: true, loggedIn: true }));

test("规则文本按行解析：去重不分大小写，同一张表的列合并，写错的行报出来而不是丢掉", () => {
  const parsed = parseAccessRules(
    "payment_cards\n Payment_Cards \naudit_log",
    "users.phone\nusers.id_card, orders.note\nusers.PHONE",
  );
  expect(parsed.problem).toBeNull();
  expect(parsed.deniedTables).toEqual(["payment_cards", "audit_log"]);
  expect(parsed.deniedColumns).toEqual([
    { table: "users", columns: ["phone", "id_card"] },
    { table: "orders", columns: ["note"] },
  ]);
  expect(formatDeniedColumns(parsed.deniedColumns)).toBe("users.phone\nusers.id_card\norders.note");
  expect(parseAccessRules("app.users", "").problem).toContain("app.users");
  expect(parseAccessRules("", "phone").problem).toContain("表名.列名");
  expect(parseAccessRules("", "app.users.phone").problem).toContain("app.users.phone");
  // 写错的行不影响其余行的解析结果
  expect(parseAccessRules("my table\nsecrets", "").deniedTables).toEqual(["secrets"]);
});

test("令牌页的权限摘要注明有多少表和列不可读", () => {
  const text = accessLineText(accessLines({ connections: null }, [ruled])[0]);
  expect(text).toContain("1 张表、2 列不可读");
  expect(accessLineText(accessLines({ connections: null }, [db])[0])).not.toContain("不可读");
});

test("默认收起；填写时输入框不被重建，保存为结构化的名单", async () => {
  mount([db]);
  pressLabel("编辑 订单库");
  expect(hasLabel(TABLES)).toBe(false);
  pressLabel(SECTION);
  const tables = byLabel(TABLES);
  typeInto(TABLES, "payment_cards");
  typeInto(TABLES, "\nsecrets");
  typeInto(COLUMNS, "users.phone");
  typeInto(COLUMNS, "\nusers.id_card");
  expect(byLabel(TABLES)).toBe(tables);
  expect(valueOf(COLUMNS)).toBe("users.phone\nusers.id_card");
  // 只读连接上限制是可靠的，不出现“只能起辅助作用”的提醒
  expect(hasText("这条连接允许写入：AI 可以先把数据复制到别的表再读取，此时限制只能起辅助作用。要可靠地保护这些数据，请打开只读。")).toBe(false);
  pressText("保存");
  await waitFor(() => expect(saves().length).toBe(1));
  const body = saves()[0].body as Record<string, unknown>;
  expect(body.deniedTables).toEqual(["payment_cards", "secrets"]);
  expect(body.deniedColumns).toEqual([{ table: "users", columns: ["phone", "id_card"] }]);
});

test("已有限制的连接编辑时直接展开；写错的行拦住保存并指出是哪一行", async () => {
  mount([ruled]);
  pressLabel("编辑 订单库");
  expect(valueOf(TABLES)).toBe("payment_cards");
  expect(valueOf(COLUMNS)).toBe("users.phone\nusers.id_card");
  typeInto(COLUMNS, "\nemail");
  pressText("保存");
  await waitFor(() => expect(hasText("「email」无效：请写成 表名.列名，不带库名、引号或空格。")).toBe(true));
  expect(saves().length).toBe(0);
  // 原文还在，没有被解析结果改写
  expect(valueOf(COLUMNS)).toBe("users.phone\nusers.id_card\nemail");
});

test("可写连接上提醒限制只能起辅助作用；生产可写连接改动限制要再确认", async () => {
  mount([{ ...ruled, readonly: false, environment: "production" }]);
  pressLabel("编辑 订单库");
  expect(hasText("这条连接允许写入：AI 可以先把数据复制到别的表再读取，此时限制只能起辅助作用。要可靠地保护这些数据，请打开只读。")).toBe(true);
  typeInto(TABLES, "\naudit_log");
  desktop.answer = () => false;
  pressText("保存");
  await waitFor(() => expect(desktop.asked.length).toBe(1));
  expect(desktop.asked[0].message).toContain("表和列限制有改动");
  expect(saves().length).toBe(0);
});

test("SSH 连接没有这一项", () => {
  mount([{ ...db, id: "s", name: "服务器", type: "ssh", port: 22 }]);
  pressLabel("编辑 服务器");
  expect(hasLabel(SECTION)).toBe(false);
});

// —— 令牌自己的表和列限制：叠加在连接的限制之上 ——
const TOKEN_SECTION = "这个令牌额外的表和列限制";
const RULES_CONNECTION = "连接";
const reports: Connection = { ...db, id: "reports", name: "报表库" };
const server: Connection = { ...db, id: "s", name: "服务器", type: "ssh", port: 22 };
const agent: Token = { id: "t1", name: "助手", prefix: "wd_abcd", createdAt: CREATED, connections: null };
const scopeSaves = () =>
  gateway.calls.filter((call) => call.method === "POST" && call.path === "/api/admin/tokens/t1/scope");
function mountTokens(rows: Connection[], token: Token) {
  types.set(typeList);
  connections.set(rows);
  tokens.set([token]);
  gateway.handler = (call: Call) =>
    call.method === "POST" && call.path.endsWith("/scope") ? ok({ ok: true }) : undefined;
  const view = render(() => <Tokens />);
  pressLabel("操作 助手");
  chooseMenuItem("编辑范围…");
  return view;
}

test("摘要把连接禁的和令牌另禁的分开说；连接页的提示标出带限制的令牌", () => {
  const scope = {
    connections: null,
    connectionRules: { db: { deniedTables: ["audit_log"], deniedColumns: [{ table: "users", columns: ["email"] }] } },
  };
  const text = accessLineText(accessLines(scope, [ruled])[0]);
  expect(text).toContain("1 张表、2 列不可读");
  expect(text).toContain("这个令牌另禁 1 张表、1 列");
  expect(accessLineText(accessLines({ connections: null }, [ruled])[0])).not.toContain("另禁");
  const [access] = tokensWithAccess(ruled, [{ ...agent, connectionRules: scope.connectionRules }]);
  expect(access.restricted).toBe(true);
  // 存着空名单不算有限制
  expect(tokensWithAccess(ruled, [{ ...agent, connectionRules: { db: { deniedTables: [] } } }])[0].restricted).toBe(false);
});

test("令牌的范围弹窗里默认收起；逐条连接填写，输入框不被重建，随范围一起保存", async () => {
  mountTokens([db, reports, server], agent);
  expect(hasLabel(TABLES)).toBe(false);
  pressLabel(TOKEN_SECTION);
  const tables = byLabel(TABLES);
  typeInto(TABLES, "payment_cards");
  typeInto(TABLES, "\nsecrets");
  expect(byLabel(TABLES)).toBe(tables);
  // 摘要随填写更新
  expect(hasText("订单库：只读；这个令牌另禁 2 张表")).toBe(true);
  // 换一条连接：各填各的，回来时原文还在；SSH 连接不在可选项里
  chooseOption(RULES_CONNECTION, "报表库");
  expect(valueOf(TABLES)).toBe("");
  typeInto(COLUMNS, "users.phone");
  fireEvent.click(byLabel(RULES_CONNECTION));
  const options = screen.getAllByRole("option").map((node) => node.textContent?.replace("✓", ""));
  expect(options).toEqual(["订单库（已设置）", "报表库（已设置）"]);
  fireEvent.mouseDown(screen.getAllByRole("option")[0]);
  expect(valueOf(TABLES)).toBe("payment_cards\nsecrets");
  pressText("保存");
  await waitFor(() => expect(scopeSaves().length).toBe(1));
  expect((scopeSaves()[0].body as Record<string, unknown>).connectionRules).toEqual({
    db: { deniedTables: ["payment_cards", "secrets"], deniedColumns: [] },
    reports: { deniedTables: [], deniedColumns: [{ table: "users", columns: ["phone"] }] },
  });
  await waitFor(() => expect(hasText("2 个连接另有表列限制")).toBe(true));
});

test("已有限制的令牌编辑时直接展开；写错的行拦住保存并指出是哪条连接的哪一行", async () => {
  mountTokens([db, reports], {
    ...agent,
    connectionRules: { reports: { deniedColumns: [{ table: "users", columns: ["phone"] }] } },
  });
  // 停在带限制的那条连接上，而不是列表里的第一条
  expect(valueOf(COLUMNS)).toBe("users.phone");
  typeInto(COLUMNS, "\nemail");
  pressText("保存");
  await waitFor(() =>
    expect(hasText("报表库：「email」无效：请写成 表名.列名，不带库名、引号或空格。")).toBe(true),
  );
  expect(scopeSaves().length).toBe(0);
  expect(valueOf(COLUMNS)).toBe("users.phone\nemail");
});

test("移出范围的连接不再带着限制保存；清空名单等于取消", async () => {
  mountTokens([db, reports], {
    ...agent,
    connections: ["db", "reports"],
    connectionRules: {
      db: { deniedTables: ["payment_cards"] },
      reports: { deniedTables: ["audit_log"] },
    },
  });
  pressLabel("报表库");
  clearField(TABLES);
  pressText("保存");
  await waitFor(() => expect(scopeSaves().length).toBe(1));
  const body = scopeSaves()[0].body as Record<string, unknown>;
  expect(body.connections).toEqual(["db"]);
  expect(body.connectionRules).toEqual({});
});

test("范围里没有支持的数据库时说明原因，不给空的输入框", () => {
  mountTokens([server], agent);
  pressLabel(TOKEN_SECTION);
  expect(hasText("所选连接里没有可以设置表和列限制的数据库。")).toBe(true);
  expect(hasLabel(TABLES)).toBe(false);
});

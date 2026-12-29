import { connectionView, tokenQuery, scrollPositions } from "../src/lib/listView";
// 连接页的行为清单。逐条对应 NSH 版的 paths / permissions / data-connections 测试，
// 以及 ux、experience 里与连接有关的用例；每一条都是修过的问题或定下的交互。
import { fireEvent, render, screen } from "@solidjs/testing-library";
import { beforeEach, expect, test } from "vitest";
import type { Connection, ConnectionType, Token, TypeInfo } from "../src/lib/api";
import {
  connectionActivity,
  connections,
  page,
  pendingAuditConnection,
  refreshConnectionActivity,
  resetSessionData,
  status,
  toasts,
  tokens,
  types,
} from "../src/lib/store";
import { Connections } from "../src/screens/Connections";
import { type Call, gateway, ok, rejected } from "./fakeGateway";
import {
  byLabel,
  chooseMenuItem,
  chooseOption,
  clearField,
  desktop,
  enabled,
  hasLabel,
  hasText,
  menuItem,
  pressLabel,
  pressText,
  pressWhenEnabled,
  typeInto,
  valueOf,
  waitFor,
  waitForText,
} from "./harness";

const CREATED = "2026-11-05T00:00:00Z";
const HTTP_CONFLICT = 409;
const HTTP_BAD_GATEWAY = 502;

const sshType: TypeInfo = {
  value: "ssh",
  label: "Linux（SSH）",
  category: "server",
  categoryLabel: "服务器",
  defaultCommands: ["ls"],
};
const allTypes: TypeInfo[] = (
  [
    ["mysql", "MySQL"],
    ["mariadb", "MariaDB"],
    ["postgres", "PostgreSQL"],
    ["sqlite", "SQLite"],
    ["mongodb", "MongoDB"],
    ["redis", "Redis"],
    ["clickhouse", "ClickHouse"],
    ["elasticsearch", "Elasticsearch"],
    ["opensearch", "OpenSearch"],
    ["ssh", "Linux（SSH）"],
  ] as [ConnectionType, string][]
).map(([value, label]) => ({ value, label, category: "database", categoryLabel: "数据库" }));

const sshFixture: Connection = {
  id: "ssh",
  name: "SSH fixture",
  type: "ssh",
  host: "example.test",
  port: 22,
  username: "test",
  readonly: false,
  extraCommands: ["curl", "apt list"],
  hasPassword: false,
  hasPrivateKey: false,
  hasPassphrase: false,
  createdAt: CREATED,
};
const withKey = { hasPrivateKey: true, hasPassphrase: true, hasPassword: true };
const dbFixture: Connection = {
  id: "db",
  name: "Fixture DB",
  type: "mysql",
  host: "fixture.test",
  port: 3306,
  username: "reader",
  readonly: false,
  hasPassword: true,
  hasPrivateKey: false,
  hasPassphrase: false,
  createdAt: CREATED,
  environment: "production",
};

/** 保存接口：把提交的内容当作已保存的连接返回，和网关一样不回传凭据。 */
const saveHandler = (call: Call) => {
  if (call.method !== "POST" || call.path !== "/api/admin/connections") return undefined;
  const body = call.body as Record<string, unknown>;
  return ok({
    hasPassword: false,
    hasPrivateKey: false,
    hasPassphrase: false,
    createdAt: CREATED,
    ...body,
    id: body.id ?? "fixture",
  });
};
const saves = () =>
  gateway.calls.filter((call) => call.method === "POST" && call.path === "/api/admin/connections");
async function savedBody() {
  await waitFor(() => expect(saves().length).toBeGreaterThan(0));
  return saves().at(-1)!.body as Record<string, any>;
}
const permissionPatches = () =>
  gateway.calls.filter((call) => call.method === "POST" && call.path.endsWith("/permissions"));

function mount(rows: Connection[], typeList: TypeInfo[] = [sshType]) {
  types.set(typeList);
  connections.set(rows);
  tokens.set([]);
  gateway.handler = saveHandler;
  return render(() => <Connections />);
}

beforeEach(() => gateway.reset({ unlocked: true, loggedIn: true }));

test("没有跳板机时仍可选择直连或就地新建，禁止路径保留逐字输入", async () => {
  mount([sshFixture]);
  pressLabel("编辑 SSH fixture");
  // 跳板机下拉不再因为“还没有跳板”而禁用：里面有“新建跳板机…”
  expect(enabled("直连")).toBe(true);
  pressLabel("直连");
  expect(screen.getAllByRole("option").map((node) => node.textContent)).toEqual(["新建跳板机…"]);
  fireEvent.keyDown(byLabel("直连"), { key: "Escape" });
  pressLabel("更多选项");
  const field = byLabel("禁止路径（辅助检测）");
  typeInto("禁止路径（辅助检测）", "/srv/private");
  typeInto("禁止路径（辅助检测）", "/nested");
  // 同一个节点、内容完整：编辑器没有在输入过程中被重建。
  expect(byLabel("禁止路径（辅助检测）")).toBe(field);
  expect(valueOf("禁止路径（辅助检测）")).toBe("/srv/private/nested");
  pressText("保存");
  expect((await savedBody()).deniedPaths?.[0]).toBe("/srv/private/nested");
});

test("SSH 的权限是查看命令之上再额外放行几条；不选择私钥不显示口令", async () => {
  mount([sshFixture, { ...sshFixture, id: "jump", name: "Office Jump", host: "jump.test" }]);
  pressLabel("编辑 SSH fixture");
  expect(hasLabel("私钥口令")).toBe(false);
  await waitForText("连接选项");
  expect(enabled("直连")).toBe(true);
  // 查看命令是固定的基础，表单里只填额外要放行的
  await waitForText("预设的 1 条查看命令始终可用，并限制参数用法。");
  expect(valueOf("额外允许的命令")).toBe("curl\napt list");
  pressText("查看命令…");
  await waitForText("ls");
  pressLabel("规则说明");
  await waitForText(/每一段都须是查看命令或上面列出的命令/);
  clearField("额外允许的命令");
  typeInto("额外允许的命令", "git status\ncurl");
  pressText("保存");
  const body = await savedBody();
  expect(body.extraCommands).toEqual(["git status", "curl"]);
  expect(body.sshUnrestricted).toBeFalsy();
  expect(body.readonly).toBe(false);
});

// “只读”对 SSH 不是单独的一项：额外命令清空、没开不限制，就是只读，写入确认也随之收起。
test("额外命令清空就是只读；打开不限制后名单收起，关掉时还在", async () => {
  mount([sshFixture]);
  pressLabel("编辑 SSH fixture");
  await waitForText("AI 可以：执行查看类命令，外加 2 条指定的命令");
  expect(hasLabel("写操作需人工确认")).toBe(true);
  const field = byLabel("额外允许的命令");
  clearField("额外允许的命令");
  await waitForText("AI 可以：执行查看类命令");
  await waitFor(() => expect(hasLabel("写操作需人工确认")).toBe(false));
  typeInto("额外允许的命令", "systemctl restart nginx");
  // 同一个节点：输入框没有在打字过程中被重建
  expect(byLabel("额外允许的命令")).toBe(field);
  pressLabel("不限制命令");
  await waitForText("可执行修改文件、安装软件等操作，请仅向可信 AI 开放，并使用低权限远程账号。");
  await waitForText(/^AI 可以：执行任何命令/);
  expect(hasLabel("额外允许的命令")).toBe(false);
  pressLabel("不限制命令");
  expect(valueOf("额外允许的命令")).toBe("systemctl restart nginx");
  pressText("保存");
  const body = await savedBody();
  expect(body.extraCommands).toEqual(["systemctl restart nginx"]);
  expect(body.sshUnrestricted).toBe(false);
  expect(body.readonly).toBe(false);
});

test("sudo 是一个开关：只决定身份，说明随能用的命令变化，没有密码时就地提醒", async () => {
  mount([sshFixture]);
  pressLabel("编辑 SSH fixture");
  const sudo = () => byLabel("允许使用 sudo");
  expect(sudo().getAttribute("aria-checked")).toBe("false");
  pressLabel("允许使用 sudo");
  expect(sudo().getAttribute("aria-checked")).toBe("true");
  // 夹具有两条额外命令：sudo 能跑的就是查看命令加这两条
  await waitForText("查看命令和上面额外允许的命令都可以加 sudo 执行。");
  // 夹具连接没有保存密码：就地提示，而不是等 AI 执行时才失败
  await waitForText("没有保存登录密码：只有服务器给这个账号配置了免密 sudo 时才能用。");
  clearField("额外允许的命令");
  await waitForText(/以 root 身份读取日志、配置和服务状态/);
  typeInto("密码", "login-pw");
  await waitForText(/密码只交给 sudo 的验证步骤/);
  // “允许访问的目录”已经取消，更多选项里只剩禁止路径
  pressLabel("更多选项");
  expect(hasLabel("禁止路径（辅助检测）")).toBe(true);
  expect(hasText("添加目录")).toBe(false);
  pressText("保存");
  const body = await savedBody();
  expect(body.allowSudo).toBe(true);
  expect(body.readonly).toBe(true);
  expect(body.extraCommands).toEqual([]);
});

// 升级时从旧权限模型里停用的内容：自定义命令名单、sudo 服务授权、允许访问的目录。
const retiredList: Connection = {
  ...sshFixture,
  readonly: true,
  extraCommands: null,
  sshRetired: {
    commands: ["rm", "tail"],
    sudoServices: [{ name: "mms.service", operations: ["status", "restart"] }],
  },
};

test("升级时改成只读的连接：列表上有标记，表单里说明改了什么，原名单可一键填回", async () => {
  mount([retiredList]);
  await waitForText("权限已调整");
  await waitForText("只读 ▾");
  pressLabel("编辑 SSH fixture");
  await waitForText("这条连接的权限在升级时调整过");
  await waitForText(/原来的自定义命令名单（2 条）不再生效，连接已改为只读/);
  await waitForText(/原来的 sudo 服务授权（1 个服务）不再生效/);
  expect(valueOf("额外允许的命令")).toBe("");
  pressText("把原名单填入额外命令");
  expect(valueOf("额外允许的命令")).toBe("rm\ntail");
  // 只恢复命令不能同时确认旧服务设置。
  await waitForText(/mms.service · status, restart/);
  pressText("知道了");
  await waitFor(() => expect(hasText("这条连接的权限在升级时调整过")).toBe(false));
  pressText("保存");
  const body = await savedBody();
  expect(body.extraCommands).toEqual(["rm", "tail"]);
  // 明确告诉网关把这条提示去掉
  expect(body.sshRetired).toBeNull();
});

test("升级提示：只改别的字段时原样留着，下次打开还会提示", async () => {
  mount([retiredList]);
  pressLabel("编辑 SSH fixture");
  await waitForText("这条连接的权限在升级时调整过");
  typeInto("连接说明", "只改说明");
  pressText("保存");
  const body = await savedBody();
  // 没有这个字段：网关保持原样
  expect("sshRetired" in body).toBe(false);
  expect(body.readonly).toBe(true);
});

test("升级提示：点“知道了”之后保存，明确告诉网关把它去掉", async () => {
  mount([retiredList]);
  pressLabel("编辑 SSH fixture");
  await waitForText("这条连接的权限在升级时调整过");
  pressText("知道了");
  await waitFor(() => expect(hasText("这条连接的权限在升级时调整过")).toBe(false));
  pressText("保存");
  const body = await savedBody();
  expect(body.sshRetired).toBeNull();
  // 没有顺手把旧名单加回来
  expect(body.extraCommands).toEqual([]);
});

test("升级时因为取消了允许目录而停用的连接：说明原因，没有可填回的名单", async () => {
  mount([
    {
      ...sshFixture,
      readonly: false,
      extraCommands: null,
      sshUnrestricted: true,
      disabled: true,
      sshRetired: { configPaths: [{ path: "/etc/mms", access: "read" }] },
    },
  ]);
  await waitForText("权限已调整");
  pressLabel("编辑 SSH fixture");
  await waitForText(/“允许访问的目录”功能已取消，原来的 1 个目录不再限制这条连接，所以它被停用了/);
  expect(hasText("把原名单填入额外命令")).toBe(false);
  // 空的旧名单（原来是全部拒绝）也没有可填回的东西
});

test("升级时原名单是空的：说明连接已改为只读并停用", async () => {
  mount([{ ...sshFixture, readonly: true, extraCommands: null, disabled: true, sshRetired: { commands: [] } }]);
  pressLabel("编辑 SSH fixture");
  await waitForText(/原来的自定义命令名单是空的（全部拒绝）。连接已改为只读，并且停用了/);
  expect(hasText("把原名单填入额外命令")).toBe(false);
});

test("不限制命令再打开 sudo 等于把 root 交给 AI：保存前必须确认", async () => {
  mount([{ ...sshFixture, readonly: false, sshUnrestricted: true, extraCommands: null, hasPassword: true }]);
  pressLabel("编辑 SSH fixture");
  pressLabel("允许使用 sudo");
  await waitForText("AI 可以用 sudo 执行任何命令，等于拥有这台服务器的 root 权限。");
  desktop.answer = () => false;
  pressText("保存");
  await waitFor(() => expect(desktop.asked.length).toBe(1));
  expect(desktop.asked[0].title).toBe("允许 AI 以 root 身份执行任何命令？");
  expect(saves().length).toBe(0);
  desktop.answer = () => true;
  pressText("保存");
  expect((await savedBody()).allowSudo).toBe(true);
});

test("权限摘要用一句话说清这条连接给了 AI 什么", async () => {
  mount([sshFixture]);
  pressLabel("编辑 SSH fixture");
  await waitForText("AI 可以：执行查看类命令，外加 2 条指定的命令");
  pressLabel("允许使用 sudo");
  await waitForText("AI 可以：执行查看类命令，外加 2 条指定的命令，并可加 sudo 以 root 身份执行");
  clearField("额外允许的命令");
  await waitForText("AI 可以：执行查看类命令，并可加 sudo 以 root 身份执行");
  pressLabel("更多选项");
  typeInto("禁止路径（辅助检测）", "/srv/private");
  await waitForText("AI 可以：执行查看类命令，并可加 sudo 以 root 身份执行；1 个路径被禁止");
  pressLabel("不限制命令");
  await waitForText(/^AI 可以：执行任何命令/);
});

// 留空的凭据只表示“不修改”；从私钥换成密码必须明确移除旧私钥，否则网关仍会优先用它登录。
test("已保存私钥的连接改用密码登录时明确移除私钥", async () => {
  mount([{ ...sshFixture, ...withKey }]);
  pressLabel("编辑 SSH fixture");
  // 已有私钥：默认是私钥登录，密码一栏只给 sudo 用
  expect(hasLabel("sudo 密码")).toBe(true);
  expect(hasLabel("私钥口令")).toBe(true);
  chooseOption("登录方式", "密码登录");
  await waitForText("保存后会移除已保存的私钥，改用密码登录。");
  expect(hasLabel("私钥口令")).toBe(false);
  typeInto("密码", "new-secret");
  pressText("保存");
  const body = await savedBody();
  expect(body.password).toBe("new-secret");
  expect(body.privateKeyPath).toBeFalsy();
  expect(body.clearSecrets).toEqual(["privateKey", "passphrase"]);
});

test("私钥登录时可以单独移除已保存的 sudo 密码，不动私钥", async () => {
  mount([{ ...sshFixture, ...withKey }]);
  pressLabel("编辑 SSH fixture");
  pressLabel("移除已保存的密码");
  pressText("保存");
  expect((await savedBody()).clearSecrets).toEqual(["password"]);
});

const revealHandler = (call: Call) =>
  call.path.endsWith("/reveal")
    ? ok({ password: "old-password", privateKey: "OLD KEY", passphrase: "old-pass" })
    : saveHandler(call);

test("移除密码后再查看已保存的凭据，旧密码不会被写回", async () => {
  mount([{ ...sshFixture, ...withKey }]);
  gateway.handler = revealHandler;
  pressLabel("编辑 SSH fixture");
  pressLabel("移除已保存的密码");
  pressText("查看已保存的密码…");
  typeInto("主密码", "fixture-master");
  pressText("确认");
  await waitFor(() => expect(hasText("确认")).toBe(false));
  expect(valueOf("sudo 密码")).toBe("");
  pressText("保存");
  const body = await savedBody();
  expect(body.password).toBeFalsy();
  expect(body.clearSecrets).toContain("password");
});

test("切到密码登录后查看凭据，不会把将被移除的私钥带回去", async () => {
  mount([{ ...sshFixture, ...withKey }]);
  gateway.handler = revealHandler;
  pressLabel("编辑 SSH fixture");
  chooseOption("登录方式", "密码登录");
  typeInto("密码", "typed-by-user");
  pressText("查看已保存的密码…");
  typeInto("主密码", "fixture-master");
  pressText("确认");
  await waitFor(() => expect(hasText("确认")).toBe(false));
  expect(valueOf("密码")).toBe("typed-by-user");
  pressText("保存");
  const body = await savedBody();
  expect(body.privateKey).toBeFalsy();
  expect(body.password).toBe("typed-by-user");
});

test("只改了登录方式，取消时也要先确认放弃", async () => {
  mount([{ ...sshFixture, ...withKey }]);
  pressLabel("编辑 SSH fixture");
  chooseOption("登录方式", "密码登录");
  pressText("取消");
  await waitFor(() => expect(hasLabel("登录方式")).toBe(false));
  expect(desktop.asked.some((dialog) => dialog.okLabel === "放弃修改")).toBe(true);
});

test("放弃确认允许继续编辑，Esc 与取消共用保护且关闭清理草稿", async () => {
  mount([], allTypes);
  pressText("新增连接");
  typeInto("连接名", "保留草稿");
  let dialogs = 0;
  // 第一次选“继续编辑”，第二次才放弃
  desktop.answer = () => ++dialogs !== 1;
  pressText("取消");
  await waitFor(() => expect(dialogs).toBe(1));
  expect(valueOf("连接名")).toBe("保留草稿");
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(hasLabel("连接名")).toBe(false));
  expect(dialogs).toBe(2);
  pressText("新增连接");
  expect(valueOf("连接名")).toBe("");
});

test("复制为新连接带上除凭据外的字段；新连接提示去授权，可忽略", async () => {
  mount([], allTypes);
  pressText("新增连接");
  typeInto("连接名", "模板库");
  typeInto("主机", "db.test");
  typeInto("用户名", "reader");
  pressText("保存");
  await waitForText("模板库");
  // 新连接不在任何令牌的范围里：提示去授权，可以直接忽略
  await waitForText("「模板库」已保存。还没有 AI 令牌，AI 暂时访问不到它。");
  pressText("知道了");
  expect(hasText("知道了")).toBe(false);
  pressLabel("操作 模板库");
  chooseMenuItem("复制为新连接…");
  await waitFor(() => expect(hasLabel("连接名")).toBe(true));
  expect(valueOf("连接名")).toBe("模板库 副本");
  expect(valueOf("主机")).toBe("db.test");
  // 凭据不随复制带过来
  expect(valueOf("密码")).toBe("");
});

test("SQLite 使用文件表单，PostgreSQL 显示 TLS 与数据库配置", async () => {
  mount([], allTypes);
  pressText("新增连接");
  chooseOption("选择类型", "SQLite");
  expect(hasLabel("数据库文件")).toBe(true);
  expect(screen.queryByPlaceholderText("IP 或域名")).toBeNull();
  expect(hasLabel("密码")).toBe(false);
  typeInto("连接名", "本机数据");
  typeInto("数据库文件", "/tmp/fixture.db");
  chooseOption("选择类型", "PostgreSQL");
  expect(hasLabel("TLS 加密")).toBe(true);
  expect(screen.getByPlaceholderText("5432")).toBeTruthy();
  expect(screen.getByPlaceholderText("postgres")).toBeTruthy();
  chooseOption("选择类型", "MongoDB");
  await waitForText("认证数据库");
  expect(hasText("通过跳板机")).toBe(false);
});

test("新增类型在连续输入时不重建输入框，保存后列表显示完整地址", async () => {
  mount([], allTypes);
  pressText("新增连接");
  chooseOption("选择类型", "PostgreSQL");
  const name = byLabel("连接名");
  typeInto("连接名", "PostgreSQL ");
  typeInto("连接名", "输入回归");
  expect(byLabel("连接名")).toBe(name);
  typeInto("主机", "database.example.test");
  typeInto("用户名", "readonly_reader");
  typeInto("默认数据库", "production_reporting");
  // 切到别的输入框再回来，前面填的内容都还在
  expect(valueOf("连接名")).toBe("PostgreSQL 输入回归");
  pressText("保存");
  await waitForText("readonly_reader@database.example.test:5432 / production_reporting");
});

test("列表快捷收紧权限，不打开完整编辑且仅提交权限字段", async () => {
  mount([dbFixture], allTypes);
  gateway.handler = (call) =>
    call.path.endsWith("/permissions")
      ? ok({ ...dbFixture, readonly: (call.body as { readonly: boolean }).readonly })
      : undefined;
  await waitForText("生产");
  pressLabel("修改权限 Fixture DB");
  chooseMenuItem("只读");
  await waitFor(() => expect(permissionPatches().length).toBe(1));
  const body = permissionPatches()[0].body as Record<string, unknown>;
  expect(body.readonly).toBe(true);
  // 只提交权限：主机、密码、名称都不在里面
  expect(body.host ?? body.password ?? body.name).toBeUndefined();
  expect(hasText("编辑连接")).toBe(false);
  await pressWhenEnabled("修改权限 Fixture DB");
  expect(menuItem("只读")?.disabled).toBe(true);
});

test("放宽权限可取消，确认后发送并说明令牌影响", async () => {
  mount([{ ...dbFixture, readonly: true }], allTypes);
  gateway.handler = (call) =>
    call.path.endsWith("/permissions")
      ? ok({ ...dbFixture, readonly: (call.body as { readonly: boolean }).readonly })
      : undefined;
  desktop.answer = () => false;
  pressLabel("修改权限 Fixture DB");
  chooseMenuItem("读写");
  await waitFor(() => expect(desktop.asked.length).toBe(1));
  expect(desktop.asked[0].message).toContain("单独收紧为只读");
  expect(permissionPatches().length).toBe(0);
  desktop.answer = () => true;
  await pressWhenEnabled("修改权限 Fixture DB");
  chooseMenuItem("读写");
  await waitFor(() => expect(permissionPatches().length).toBe(1));
  expect((permissionPatches()[0].body as { readonly: boolean }).readonly).toBe(false);
});

test("列表上改额外命令用独立弹窗，提交的是两项访问字段", async () => {
  const ssh = { ...sshFixture, name: "Fixture SSH", readonly: true, extraCommands: null };
  mount([ssh]);
  gateway.handler = (call) =>
    call.path.endsWith("/permissions") ? ok({ ...ssh, ...(call.body as object) }) : undefined;
  pressLabel("修改权限 Fixture SSH");
  // 已经是只读：这一项是灰的
  expect(menuItem("只读")?.disabled).toBe(true);
  chooseMenuItem("额外允许的命令…");
  await waitForText("修改额外允许的命令");
  typeInto("额外允许的命令", "git status\ncurl");
  pressText("保存");
  await waitFor(() => expect(permissionPatches().length).toBe(1));
  const body = permissionPatches()[0].body as Record<string, unknown>;
  expect(body.extraCommands).toEqual(["git status", "curl"]);
  expect(body.sshUnrestricted).toBe(false);
  // readonly 是这两项的结论，网关会核对
  expect(body.readonly).toBe(false);
  expect(body.expected).toEqual({ readonly: true, sshUnrestricted: false, extraCommands: [] });
  expect(hasText("编辑连接")).toBe(false);
  await waitForText("只读 + 2 条命令 ▾");
});

test("列表上放开为不限制要确认，额外命令原样留着；改回只读不用确认", async () => {
  const ssh = { ...sshFixture, name: "Fixture SSH" };
  mount([ssh]);
  gateway.handler = (call) =>
    call.path.endsWith("/permissions") ? ok({ ...ssh, ...(call.body as object) }) : undefined;
  desktop.answer = () => true;
  pressLabel("修改权限 Fixture SSH");
  chooseMenuItem("不限制");
  await waitFor(() => expect(permissionPatches().length).toBe(1));
  expect(desktop.asked.at(-1)?.title).toBe("放宽连接权限？");
  const opened = permissionPatches()[0].body as Record<string, unknown>;
  expect(opened.sshUnrestricted).toBe(true);
  expect(opened.extraCommands).toEqual(["curl", "apt list"]);
  await waitForText("不限制 ▾");
  const asked = desktop.asked.length;
  await pressWhenEnabled("修改权限 Fixture SSH");
  chooseMenuItem("只读");
  await waitFor(() => expect(permissionPatches().length).toBe(2));
  expect(desktop.asked.length).toBe(asked);
  const narrowed = permissionPatches()[1].body as Record<string, unknown>;
  expect(narrowed).toMatchObject({ readonly: true, sshUnrestricted: false, extraCommands: [] });
});

test("保存冲突保持原权限并显示错误", async () => {
  mount([dbFixture], allTypes);
  gateway.handler = (call) => {
    if (call.path.endsWith("/permissions")) return rejected(HTTP_CONFLICT, "权限已变化，请刷新后重试");
    // 冲突后页面会重新拉连接列表：网关那边还是原来的权限
    if (call.method === "GET" && call.path === "/api/admin/connections") return ok([dbFixture]);
    return undefined;
  };
  pressLabel("修改权限 Fixture DB");
  chooseMenuItem("只读");
  await waitForText("权限已变化，请刷新后重试");
  await pressWhenEnabled("修改权限 Fixture DB");
  expect(menuItem("读写")?.disabled).toBe(true);
});

test("连接测试的错误保留在连接行上", async () => {
  mount([dbFixture], allTypes);
  gateway.handler = (call) =>
    call.path.endsWith("/test") ? rejected(HTTP_BAD_GATEWAY, "虚构连接无法访问") : undefined;
  pressLabel("操作 Fixture DB");
  chooseMenuItem("测试连接");
  await waitForText(/测试失败 ·.*虚构连接无法访问/);
});

// 准生产与生产一样受保护：选中即默认只读，放宽成可写要再确认一次。
test("准生产环境默认只读，放宽写权限需要确认", async () => {
  mount([], allTypes);
  pressText("新增连接");
  typeInto("连接名", "预发订单库");
  typeInto("主机", "staging.test");
  typeInto("用户名", "reader");
  // 先关掉只读，再选准生产：环境标记要把它重新设回只读
  pressLabel("只读");
  expect(byLabel("只读").getAttribute("aria-checked")).toBe("false");
  chooseOption("环境", "准生产");
  expect(byLabel("只读").getAttribute("aria-checked")).toBe("true");
  expect(toasts().some((item) => item.text.includes("已将准生产环境默认设为只读"))).toBe(true);

  pressLabel("只读");
  desktop.answer = () => false;
  pressText("保存");
  await waitFor(() => expect(desktop.asked.length).toBe(1));
  expect(desktop.asked[0].title).toBe("允许写入准生产环境？");
  expect(saves().length).toBe(0);

  desktop.answer = () => true;
  pressText("保存");
  const body = await savedBody();
  expect(body.environment).toBe("staging");
  expect(body.readonly).toBe(false);
  // 列表上准生产和生产一样用警示色标出
  await waitForText("准生产");
});

const sshConfigHandler = (call: Call) =>
  call.path === "/api/admin/ssh-config"
    ? ok([
        { alias: "web", host: "10.0.1.30", port: 2222, user: "deploy", identityFile: "/home/me/.ssh/id_ed25519", proxyJump: "Office Jump" },
        { alias: "plain", host: "plain.test", port: 22, user: null, identityFile: null, proxyJump: null },
      ])
    : saveHandler(call);

test("粘贴 ssh 命令自动填好地址、用户名和私钥；没有对应跳板时说明怎么办", async () => {
  mount([], allTypes);
  pressText("新增连接");
  chooseOption("选择类型", "Linux（SSH）");
  // 半截的输入不乱填，原样留在框里
  typeInto("粘贴 ssh 命令", "ssh -p 2222");
  expect(valueOf("主机")).toBe("");
  typeInto("粘贴 ssh 命令", " -i /keys/app -J bastion deploy@app.example.test");
  await waitForText(/已填入，请核对下面的内容。/);
  expect(valueOf("主机")).toBe("app.example.test");
  expect(valueOf("端口")).toBe("2222");
  expect(valueOf("用户名")).toBe("deploy");
  // 连接名默认用主机名，填完后粘贴框清空
  expect(valueOf("连接名")).toBe("app.example.test");
  expect(valueOf("粘贴 ssh 命令")).toBe("");
  await waitForText(/经跳板 bastion 连接，但还没有对应的连接/);
  pressText("保存");
  const body = await savedBody();
  expect(body.privateKeyPath).toBe("/keys/app");
  expect(body.port).toBe("2222");
});

test("从 ssh 配置里选主机预填，跳板按名字对上已有连接", async () => {
  mount([{ ...sshFixture, id: "jump", name: "Office Jump", host: "jump.test" }], allTypes);
  gateway.handler = sshConfigHandler;
  pressText("新增连接");
  chooseOption("选择类型", "Linux（SSH）");
  await waitFor(() => expect(hasLabel("从 ssh 配置选择")).toBe(true));
  chooseOption("从 ssh 配置选择", "web");
  expect(valueOf("连接名")).toBe("web");
  expect(valueOf("主机")).toBe("10.0.1.30");
  expect(valueOf("用户名")).toBe("deploy");
  pressText("保存");
  const body = await savedBody();
  expect(body.via).toBe("jump");
  expect(body.privateKeyPath).toBe("/home/me/.ssh/id_ed25519");
});

test("再次快速填写时，新来源里没有的跳板和私钥要清掉，不沿用上一次的", async () => {
  mount([{ ...sshFixture, id: "jump", name: "Office Jump", host: "jump.test" }], allTypes);
  gateway.handler = sshConfigHandler;
  pressText("新增连接");
  chooseOption("选择类型", "Linux（SSH）");
  // 第一次：带跳板和私钥的命令
  typeInto("粘贴 ssh 命令", "ssh -i /keys/app -J jump.test deploy@app.example.test");
  await waitForText(/已填入，请核对下面的内容。/);
  // 第二次：配置里一个不经跳板、没有私钥的主机
  await waitFor(() => expect(hasLabel("从 ssh 配置选择")).toBe(true));
  chooseOption("从 ssh 配置选择", "plain");
  expect(valueOf("主机")).toBe("plain.test");
  // 私钥清空后表单要求重新选择登录方式（这正是想要的：不能悄悄沿用上一个主机的私钥）；这里改用密码
  chooseOption("登录方式", "密码登录");
  typeInto("密码", "secret");
  pressText("保存");
  const body = await savedBody();
  // 曾经出现过的问题：新地址经旧跳板去连
  expect(body.via ?? null).toBeNull();
  expect(body.privateKeyPath ?? "").toBe("");
});

test("粘贴命令里的 -i ~/.ssh/名字 对上私钥列表时选中那一项；对不上的原样交给网关展开", async () => {
  mount([], allTypes);
  gateway.handler = (call: Call) =>
    call.path === "/api/admin/ssh-keys"
      ? ok([{ name: "id_ed25519", path: "C:\\Users\\me\\.ssh\\id_ed25519" }])
      : saveHandler(call);
  pressText("新增连接");
  chooseOption("选择类型", "Linux（SSH）");
  // 私钥列表是打开表单时异步取的，等它到了再粘贴
  await waitFor(() => expect(gateway.calls.some((call) => call.path === "/api/admin/ssh-keys")).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 0));
  typeInto("粘贴 ssh 命令", "ssh -i ~/.ssh/id_ed25519 deploy@app.example.test");
  await waitForText(/已填入，请核对下面的内容。/);
  pressText("保存");
  expect((await savedBody()).privateKeyPath).toBe("C:\\Users\\me\\.ssh\\id_ed25519");
});

test("粘贴命令里的私钥不在列表里时，~ 路径原样保存，由网关按用户目录展开", async () => {
  mount([], allTypes);
  gateway.handler = (call: Call) =>
    call.path === "/api/admin/ssh-keys" ? ok([]) : saveHandler(call);
  pressText("新增连接");
  chooseOption("选择类型", "Linux（SSH）");
  typeInto("粘贴 ssh 命令", "ssh -i ~/keys/other deploy@app.example.test");
  await waitForText(/已填入，请核对下面的内容。/);
  pressText("保存");
  expect((await savedBody()).privateKeyPath).toBe("~/keys/other");
});

test("选跳板时就地新建：建完回到原来的表单并自动选中，取消则原样回来", async () => {
  mount([], allTypes);
  pressText("新增连接");
  chooseOption("选择类型", "Linux（SSH）");
  typeInto("连接名", "应用服务器");
  typeInto("主机", "app.internal");
  typeInto("用户名", "deploy");
  chooseOption("直连", "新建跳板机…");
  await waitForText("新建跳板机");
  // 这是一张空白的 Linux 表单；正在建跳板时不再提供“新建跳板机…”
  expect(valueOf("连接名")).toBe("");
  pressLabel("直连");
  expect(screen.queryAllByRole("option").length).toBe(0);
  fireEvent.keyDown(byLabel("直连"), { key: "Escape" });
  // 先取消一次：原来的草稿原样回来
  pressText("取消");
  await waitFor(() => expect(valueOf("连接名")).toBe("应用服务器"));
  expect(valueOf("主机")).toBe("app.internal");
  // 再建一次并保存
  chooseOption("直连", "新建跳板机…");
  await waitFor(() => expect(valueOf("连接名")).toBe(""));
  typeInto("连接名", "办公室跳板");
  typeInto("主机", "jump.example.test");
  typeInto("用户名", "ops");
  pressText("保存");
  await waitFor(() => expect(valueOf("连接名")).toBe("应用服务器"));
  expect(saves().length).toBe(1);
  expect((saves()[0].body as { name: string }).name).toBe("办公室跳板");
  // 回到原表单，跳板已选中；保存后带上它的 id
  pressText("保存");
  await waitFor(() => expect(saves().length).toBe(2));
  const body = saves()[1].body as Record<string, unknown>;
  expect(body.name).toBe("应用服务器");
  expect(body.via).toBe("fixture");
});

test("新增时默认用上次新增的类型", async () => {
  mount([], allTypes);
  pressText("新增连接");
  // 第一次没有记录：默认 MySQL
  expect(byLabel("选择类型").textContent).toContain("MySQL");
  chooseOption("选择类型", "Redis");
  typeInto("连接名", "缓存");
  typeInto("主机", "cache.test");
  pressText("保存");
  await savedBody();
  await waitFor(() => expect(hasLabel("连接名")).toBe(false));
  pressText("新增连接");
  expect(byLabel("选择类型").textContent).toContain("Redis");
});

test("私钥登录的连接用 sudo：提醒指向「sudo 密码」一栏，填了之后随连接保存", async () => {
  mount([{ ...sshFixture, hasPrivateKey: true }]);
  pressLabel("编辑 SSH fixture");
  // 私钥登录时，密码一栏只给 sudo 用
  expect(hasLabel("sudo 密码")).toBe(true);
  pressLabel("允许使用 sudo");
  await waitForText(/还没有填写 sudo 密码/);
  typeInto("sudo 密码", "sudo-pw");
  await waitForText(/网关用上面填写的 sudo 密码完成验证/);
  pressText("保存");
  const body = await savedBody();
  expect(body.allowSudo).toBe(true);
  expect(body.password).toBe("sudo-pw");
  // 私钥没有被动过
  expect(body.clearSecrets ?? []).toEqual([]);
});

test("登录测试带回 sudoers 规则时可以打开查看：说明怎么装、哪些没写进去；没有规则时不出现入口", async () => {
  mount([sshFixture]);
  const sudoers = {
    rules: "Cmnd_Alias WARDEN_CMDS = \\\n    /usr/bin/tail\ndeploy ALL=(root) NOPASSWD: WARDEN_CMDS\n",
    file: "/etc/sudoers.d/warden-deploy",
    passwordless: true,
    missing: ["mytool"],
    skipped: [],
  };
  let withRules = false;
  gateway.handler = (call: Call) =>
    call.path.endsWith("/connections/test")
      ? ok({
          // 网关给的是原因和数据，不是拼好的句子
          message: {
            code: "ssh_login_ok",
            params: {},
            message: "Login succeeded (only the connection and authentication were checked)",
          },
          capabilities: {
            account: "deploy",
            groups: ["deploy", "adm"],
            readsSystemLogs: true,
            sudo: "password",
            ...(withRules ? { sudoers } : {}),
          },
        })
      : undefined;
  pressLabel("编辑 SSH fixture");
  pressText("测试登录");
  await waitForText(/登录成功（只验证了连接和身份认证）/);
  // 账号、组和 sudo 能不能用，由界面按数据组织成句子
  await waitForText(/账号 deploy（组：deploy、adm）；sudo 可用（保存的密码已通过验证）/);
  expect(hasText("sudoers 规则…")).toBe(false);
  withRules = true;
  pressText("测试登录");
  await waitForText("sudoers 规则…");
  pressText("sudoers 规则…");
  await waitForText("服务器端的 sudo 规则");
  await waitForText(/deploy ALL=\(root\) NOPASSWD: WARDEN_CMDS/);
  await waitForText(/sudo visudo -f \/etc\/sudoers\.d\/warden-deploy/);
  await waitForText(/规则写成了免密/);
  // 没写进规则的命令要说出来：装上规则后它们加 sudo 会被服务器拒绝
  await waitForText(/没有写进规则：mytool/);
  // 如实说明边界：不限制参数，也不会收回账号已有的 sudo 权限
  await waitForText(/只写程序名的条目不限制参数/);
});

// 弹窗的各分区在不同文件里，各自是独立的更新范围：在一个分区里打字，不能让别的分区（或它自己）
// 的输入框被重新生成——节点一换，真窗口里正在输入的框就丢了焦点。
test("在弹窗里输入时各分区的输入框都保持原来的节点", async () => {
  mount([sshFixture]);
  pressLabel("编辑 SSH fixture");
  const labels = ["连接名", "主机", "用户名"];
  const before = labels.map((label) => byLabel(label));
  for (const label of labels) {
    typeInto(label, "a");
    typeInto(label, "ab");
  }
  pressLabel("允许使用 sudo");
  labels.forEach((label, index) => {
    expect(byLabel(label)).toBe(before[index]);
    expect(before[index].isConnected).toBe(true);
  });
});

const rowNames = () =>
  screen.getAllByLabelText(/^编辑 /).map((row) => row.getAttribute("aria-label")!.slice("编辑 ".length));
const dragHandles = () => screen.getAllByTitle("按住拖动调整顺序");
// 松手后行先滑到最终位置（180ms），然后才改顺序；这期间也不接新的拖动
const SETTLE_MS = 220;
const afterDrop = () => new Promise((done) => setTimeout(done, SETTLE_MS));
// jsdom 不排版，所有元素的位置都是 0。拖动要看行的位置，这里给可排序的行一个假的排版：每行高 64，按在列表里的先后往下排。
const ROW_HEIGHT = 64;
// 拖过整整一行：边缘越过相邻行的中线，又不到再下一行的中线
const ONE_ROW = ROW_HEIGHT;
function layoutRows() {
  const original = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (!this.hasAttribute("data-reorder-id")) return original.call(this);
    const siblings = [...this.parentElement!.children].filter((node) => node.hasAttribute("data-reorder-id"));
    return new DOMRect(0, siblings.indexOf(this) * ROW_HEIGHT, 600, ROW_HEIGHT);
  };
  return () => {
    Element.prototype.getBoundingClientRect = original;
  };
}
/** 按住第 index 行的拖动柄，上下拖过 rows 行（负数向上）；不松手 */
function dragBy(index: number, rows: number) {
  fireEvent.pointerDown(dragHandles()[index], { button: 0, clientY: 0 });
  fireEvent.pointerMove(window, { clientY: rows * ONE_ROW });
}
const shiftOf = (name: string) => byLabel(`编辑 ${name}`).style.transform;
const orderCalls = () =>
  gateway.calls.filter((call) => call.path === "/api/admin/connections/order");

test("排序没存上时退回原来的顺序并提示", async () => {
  const rows = ["甲", "乙"].map((name) => ({ ...dbFixture, id: name, name }));
  mount(rows, allTypes);
  gateway.handler = (call) =>
    call.path === "/api/admin/connections/order"
      ? rejected(HTTP_CONFLICT, "连接列表已变化，请刷新后重试")
      : call.method === "GET" && call.path === "/api/admin/connections"
        ? ok(rows)
        : undefined;
  const restore = layoutRows();
  dragBy(1, -1);
  fireEvent.pointerUp(window);
  await waitFor(() =>
    expect(toasts().some((item) => item.text.includes("连接列表已变化"))).toBe(true),
  );
  expect(rowNames()).toEqual(["甲", "乙"]);
  restore();
});

test("按环境筛选，未标记单独一项；筛选时拖动只在看得见的连接之间换位", async () => {
  const rows: Connection[] = [
    { ...dbFixture, id: "a", name: "预发库", environment: "staging" },
    { ...dbFixture, id: "b", name: "没标的库", environment: null },
    { ...dbFixture, id: "c", name: "预发缓存", environment: "staging" },
    { ...dbFixture, id: "d", name: "测试库", environment: "test" },
  ];
  mount(rows, allTypes);
  gateway.handler = (call) =>
    call.path === "/api/admin/connections/order" ? ok({ ok: true }) : undefined;
  if (!hasLabel("全部环境")) pressLabel("筛选");
  chooseOption("全部环境", "未标记");
  expect(rowNames()).toEqual(["没标的库"]);
  await waitForText("显示 1 / 4 个连接");
  if (!hasLabel("全部环境")) pressLabel("筛选");
  chooseOption("全部环境", "准生产");
  expect(rowNames()).toEqual(["预发库", "预发缓存"]);
  const restore = layoutRows();
  dragBy(1, -1);
  fireEvent.pointerUp(window);
  await waitFor(() => expect(orderCalls().length).toBe(1));
  restore();
  // 中间那条没显示的连接留在原位
  expect((orderCalls()[0].body as { ids: string[] }).ids).toEqual(["c", "b", "a", "d"]);
  pressText("清除筛选");
  expect(rowNames()).toEqual(["预发缓存", "没标的库", "预发库", "测试库"]);
});

test("拖动时被拖的行跟着指针走、别的行让位，顺序松手后才改并只保存一次；Esc 取消并退回", async () => {
  const rows = ["甲", "乙", "丙"].map((name) => ({ ...dbFixture, id: name, name }));
  mount(rows, allTypes);
  gateway.handler = (call) =>
    call.path === "/api/admin/connections/order" ? ok({ ok: true }) : undefined;
  const restore = layoutRows();
  dragBy(0, 2);
  // 拖的过程中列表的顺序没变：只是用位移摆了个样子
  expect(rowNames()).toEqual(["甲", "乙", "丙"]);
  expect(shiftOf("甲")).toBe(`translateY(${2 * ROW_HEIGHT}px)`);
  expect(shiftOf("乙")).toBe(`translateY(-${ROW_HEIGHT}px)`);
  expect(shiftOf("丙")).toBe(`translateY(-${ROW_HEIGHT}px)`);
  // 往回拖一行：丙回到原位
  fireEvent.pointerMove(window, { clientY: ONE_ROW });
  expect(shiftOf("丙")).toBe("");
  fireEvent.pointerMove(window, { clientY: 2 * ONE_ROW });
  expect(orderCalls().length).toBe(0);
  fireEvent.pointerUp(window);
  await waitFor(() => expect(orderCalls().length).toBe(1));
  expect((orderCalls()[0].body as { ids: string[] }).ids).toEqual(["乙", "丙", "甲"]);
  expect(rowNames()).toEqual(["乙", "丙", "甲"]);
  // 重画后的行不带位移
  expect(shiftOf("甲")).toBe("");

  dragBy(2, -1);
  expect(shiftOf("丙")).toBe(`translateY(${ROW_HEIGHT}px)`);
  fireEvent.keyDown(window, { key: "Escape" });
  await afterDrop();
  expect(rowNames()).toEqual(["乙", "丙", "甲"]);
  expect(shiftOf("丙")).toBe("");
  expect(orderCalls().length).toBe(1);
  // 拖动没有打开编辑弹窗
  expect(screen.queryByText("编辑连接")).toBeNull();
  restore();
});

test("只有一条连接时不显示拖动柄", () => {
  mount([dbFixture], allTypes);
  expect(screen.queryAllByTitle("按住拖动调整顺序").length).toBe(0);
});

test("搜索也认类型和环境：输入类型名或环境名就筛出对应的连接", async () => {
  const rows: Connection[] = [
    { ...dbFixture, id: "a", name: "订单", environment: "production" },
    { ...sshFixture, id: "b", name: "跳板", environment: "test" },
    { ...dbFixture, id: "c", name: "报表", environment: null },
  ];
  mount(rows, allTypes);
  const search = (text: string) => {
    clearField("搜索名称、地址或类型");
    typeInto("搜索名称、地址或类型", text);
    return rowNames();
  };
  expect(search("linux")).toEqual(["跳板"]);
  expect(search("SSH")).toEqual(["跳板"]);
  expect(search("生产")).toEqual(["订单"]);
  expect(search(dbFixture.type)).toEqual(["订单", "报表"]);
});

test("连接行上写明几个令牌能访问：已吊销、范围不含它的不算；没有就明说", async () => {
  const token = (id: string, extra: Partial<Token>): Token => ({
    id,
    name: id,
    prefix: "wd_test",
    createdAt: CREATED,
    ...extra,
  });
  mount(
    [
      { ...dbFixture, id: "shared", name: "共用库" },
      { ...dbFixture, id: "lonely", name: "没人用的库" },
    ],
    allTypes,
  );
  tokens.set([
    token("全部连接的令牌", { connections: null }),
    token("只勾了共用库", { connections: ["shared"], connectionModes: { shared: "readonly" } }),
    token("已吊销", { connections: null, revoked: true }),
    token("已过期", { connections: ["shared"], expired: true }),
  ]);
  const rows = screen.getAllByLabelText(/^编辑 /);
  await waitFor(() => expect(rows[0].textContent).toContain("2 个令牌可访问"));
  expect(rows[1].textContent).toContain("1 个令牌可访问");
  tokens.set([token("只勾了共用库", { connections: ["shared"] })]);
  await waitFor(() =>
    expect(screen.getAllByLabelText(/^编辑 /)[1].textContent).toContain("没有令牌可访问"),
  );
});

test("行菜单「查看审计记录」带着连接名去审计页", async () => {
  mount([{ ...dbFixture, name: "订单库" }], allTypes);
  pressLabel("操作 订单库");
  chooseMenuItem("查看审计记录");
  expect(page()).toBe("audit");
  expect(pendingAuditConnection()).toBe("订单库");
});

test("停用连接：行上标出已停用和 AI 不可访问，经它跳转的连接也说明原因；再启用恢复", async () => {
  const jump: Connection = { ...sshFixture, id: "jump", name: "跳板机" };
  const behind: Connection = { ...dbFixture, id: "behind", name: "内网库", via: "jump" };
  mount([jump, behind], allTypes);
  gateway.handler = (call) => {
    if (!call.path.endsWith("/enabled")) return undefined;
    const enabled = (call.body as { enabled: boolean }).enabled;
    return ok({ ...jump, disabled: enabled ? undefined : true });
  };
  tokens.set([{ id: "t", name: "t", prefix: "wd_test", createdAt: CREATED, connections: null }]);
  const row = (name: string) => screen.getByLabelText(`编辑 ${name}`).textContent ?? "";
  await waitFor(() => expect(row("内网库")).toContain("1 个令牌可访问"));
  pressLabel("操作 跳板机");
  expect(menuItem("启用")).toBeUndefined();
  chooseMenuItem("停用");
  await waitFor(() => expect(row("跳板机")).toContain("已停用"));
  expect(row("跳板机")).toContain("AI 不可访问");
  expect(row("内网库")).toContain("跳板机已停用，AI 不可访问");
  expect(toasts().some((item) => item.text.includes("AI 暂时不能访问它"))).toBe(true);
  pressLabel("操作 跳板机");
  chooseMenuItem("启用");
  await waitFor(() => expect(row("内网库")).toContain("1 个令牌可访问"));
  expect(row("跳板机")).not.toContain("已停用");
  const sent = gateway.calls.filter((call) => call.path.endsWith("/enabled"));
  expect(sent.map((call) => (call.body as { enabled: boolean }).enabled)).toEqual([false, true]);
});

// ---------- 多选与批量操作 ----------
const check = (name: string) => fireEvent.click(byLabel(`选择 ${name}`));
/** 多选从行菜单进（进来的那一行自动勾上）；这里再点掉它，让各用例都从“一条没选”开始。 */
function enterMultiSelect(row: string) {
  pressLabel(`操作 ${row}`);
  chooseMenuItem("多选");
  check(row);
}
const checked = (name: string) => (byLabel(`选择 ${name}`) as HTMLInputElement).checked;

test("多选：点整行是勾选而不是打开编辑；全选只选筛选后看得见的；完成后恢复原样", async () => {
  mount(
    [
      { ...dbFixture, id: "a", name: "甲", environment: "test" },
      { ...dbFixture, id: "b", name: "乙", environment: "test" },
      { ...dbFixture, id: "c", name: "丙", environment: "production" },
    ],
    allTypes,
  );
  enterMultiSelect("甲");
  await waitForText("已选 0 条");
  // 多选时行首是复选框，不是拖动柄
  expect(screen.queryAllByTitle("按住拖动调整顺序").length).toBe(0);
  fireEvent.click(screen.getByLabelText("编辑 甲"));
  expect(checked("甲")).toBe(true);
  expect(screen.queryByText("编辑连接")).toBeNull();
  await waitForText("已选 1 条");
  if (!hasLabel("全部环境")) pressLabel("筛选");
  chooseOption("全部环境", "测试");
  pressText("全选");
  await waitForText("已选 2 条");
  pressText("清除筛选");
  expect(checked("丙")).toBe(false);
  pressText("完成");
  await waitFor(() => expect(screen.queryByText("已选 2 条")).toBeNull());
  expect(screen.queryAllByTitle("按住拖动调整顺序").length).toBe(3);
});

test("批量设置环境：逐条保存；设为生产时把可写的连接一并收紧为只读，并在提示里说明", async () => {
  mount(
    [
      // 夹具默认标的是生产，这里改成测试，才有“从测试改成生产”可言
      { ...dbFixture, id: "ro", name: "只读库", environment: "test", readonly: true },
      { ...dbFixture, id: "rw", name: "可写库", environment: "test", readonly: false },
      { ...sshFixture, id: "srv", name: "服务器" },
      { ...dbFixture, id: "prod", name: "已是生产", environment: "production", readonly: true },
    ],
    allTypes,
  );
  enterMultiSelect("只读库");
  for (const name of ["只读库", "可写库", "服务器", "已是生产"]) check(name);
  chooseOption("设置环境", "生产");
  await waitFor(() => expect(saves().length).toBe(3));
  const bodies = Object.fromEntries(
    saves().map((call) => [(call.body as { id: string }).id, call.body as Record<string, unknown>]),
  );
  // 已经是生产的那条不重复提交
  expect(Object.keys(bodies).sort()).toEqual(["ro", "rw", "srv"]);
  expect(bodies.ro.environment).toBe("production");
  expect(bodies.rw.readonly).toBe(true);
  expect(bodies.srv.readonly).toBe(true);
  expect(bodies.srv.sshUnrestricted).toBe(false);
  expect(bodies.srv.extraCommands).toEqual([]);
  // 凭据一律留空（留空表示不改），批量操作不碰它们
  for (const body of Object.values(bodies)) {
    expect(body.password).toBe("");
    expect(body.privateKey).toBe("");
  }
  await waitFor(() =>
    expect(
      toasts().some((item) =>
        item.text.includes("已把 3 条连接的环境设为「生产」，其中 2 条原来可写，已改为只读"),
      ),
    ).toBe(true),
  );
});

test("批量停用、启用只对状态不同的连接发请求", async () => {
  mount(
    [
      { ...dbFixture, id: "on", name: "在用" },
      { ...dbFixture, id: "off", name: "已停", disabled: true },
    ],
    allTypes,
  );
  // 替身网关记住每次停用 / 启用的结果，随后的刷新读到的就是改过的列表
  let saved: Connection[] = [
    { ...dbFixture, id: "on", name: "在用" },
    { ...dbFixture, id: "off", name: "已停", disabled: true },
  ];
  gateway.handler = (call) => {
    if (call.path.endsWith("/enabled")) {
      const id = call.path.split("/")[4];
      const disabled = !(call.body as { enabled: boolean }).enabled;
      saved = saved.map((c) => (c.id === id ? { ...c, disabled } : c));
      return ok(saved.find((c) => c.id === id));
    }
    return call.method === "GET" && call.path === "/api/admin/connections" ? ok(saved) : undefined;
  };
  const sent = () =>
    gateway.calls
      .filter((call) => call.path.endsWith("/enabled"))
      .map((call) => `${call.path.split("/")[4]}:${(call.body as { enabled: boolean }).enabled}`);
  enterMultiSelect("在用");
  check("在用");
  check("已停");
  pressText("停用");
  await waitFor(() => expect(sent()).toEqual(["on:false"]));
  // 现在两条都是停用的：启用对两条都发
  await waitFor(() =>
    expect((screen.getByText("启用").closest("button") as HTMLButtonElement).disabled).toBe(false),
  );
  pressText("启用");
  await waitFor(() => expect(sent()).toEqual(["on:false", "on:true", "off:true"]));
});

test("批量删除：先确认，先删经跳板机的连接再删跳板机；有失败的照实报告", async () => {
  mount(
    [
      { ...sshFixture, id: "jump", name: "跳板机" },
      { ...dbFixture, id: "behind", name: "内网库", via: "jump" },
      { ...dbFixture, id: "stuck", name: "删不掉的" },
    ],
    allTypes,
  );
  gateway.handler = (call) => {
    if (call.method !== "DELETE") return undefined;
    return call.path.endsWith("/stuck") ? rejected(HTTP_CONFLICT, "虚构的失败原因") : ok({ ok: true });
  };
  const deleted = () =>
    gateway.calls.filter((call) => call.method === "DELETE").map((call) => call.path.split("/")[4]);
  enterMultiSelect("跳板机");
  for (const name of ["跳板机", "内网库", "删不掉的"]) check(name);
  desktop.answer = () => false;
  pressText("删除…");
  await waitFor(() => expect(desktop.asked.length).toBe(1));
  expect(desktop.asked[0].title).toBe("删除 3 条连接");
  expect(desktop.asked[0].message).toContain("跳板机、内网库、删不掉的");
  expect(deleted()).toEqual([]);
  desktop.answer = () => true;
  pressText("删除…");
  await waitFor(() => expect(deleted().length).toBe(3));
  expect(deleted().indexOf("behind")).toBeLessThan(deleted().indexOf("jump"));
  await waitFor(() =>
    expect(
      toasts().some((item) =>
        item.text.includes("2 条已完成，1 条没有成功（删不掉的）：虚构的失败原因"),
      ),
    ).toBe(true),
  );
});

test("改了地址又沿用已保存的凭据：网关要求验证主密码，验证后接着保存", async () => {
  const MASTER = "fixture-master";
  const REASON = "修改了地址或跳板：请重新填写密码或私钥，或验证主密码以沿用已保存的凭据";
  mount([{ ...sshFixture, hasPassword: true }]);
  // 和网关一样：没带主密码先拦下，带错了说主密码不对，带对了才保存
  gateway.handler = (call: Call) => {
    if (call.method !== "POST" || call.path !== "/api/admin/connections") return undefined;
    const sent = (call.body as Record<string, unknown>).masterPassword;
    if (!sent) return { status: 403, body: { error: REASON, code: "master_required" } };
    if (sent !== MASTER) return { status: 403, body: { error: "主密码错误", code: "master_rejected" } };
    return saveHandler(call);
  };
  pressLabel("编辑 SSH fixture");
  typeInto("主机", "moved.example.test");
  pressText("保存");
  // 不当成保存失败：弹出主密码框，并带着网关给的原因
  await waitForText("验证主密码");
  await waitForText(REASON);
  typeInto("主密码", "wrong-master");
  pressText("确认");
  // 主密码不对：留在框里重输（输错的那次已清空），表单还在
  await waitForText("主密码错误");
  expect(hasText("验证主密码")).toBe(true);
  typeInto("主密码", MASTER);
  pressText("确认");
  await waitFor(() => expect(hasText("验证主密码")).toBe(false));
  const bodies = saves().map((call) => call.body as Record<string, unknown>);
  expect(bodies.map((body) => body.masterPassword)).toEqual([undefined, "wrong-master", MASTER]);
  // 三次提交的是同一份草稿，凭据字段始终留空（沿用已保存的）
  const moved = bodies[0].host;
  expect(moved).not.toBe(sshFixture.host);
  expect(bodies.every((body) => body.host === moved && !body.password)).toBe(true);
  expect(connections()[0].host).toBe(moved);
});

test("MySQL 可以开启 TLS 并随保存提交；Redis 同样有开关", async () => {
  mount([], allTypes);
  pressText("新增连接");
  // 新增时默认是 MySQL：原来这里只有一句“此类型尚未支持 TLS”
  expect(hasLabel("TLS 加密")).toBe(true);
  expect(hasText("TLS 开启后校验服务端证书与主机名，远程服务建议开启。")).toBe(true);
  typeInto("连接名", "云上的库");
  typeInto("主机", "db.example.test");
  typeInto("用户名", "reader");
  pressLabel("TLS 加密");
  pressText("保存");
  expect((await savedBody()).tls).toBe(true);
  await waitFor(() => expect(hasLabel("连接名")).toBe(false));
  pressText("新增连接");
  chooseOption("选择类型", "Redis");
  expect(hasLabel("TLS 加密")).toBe(true);
});

test("HTTP 接口：默认走 HTTPS，保存鉴权头的名称和值、基础路径、允许的路径；没有用户名一栏", async () => {
  const httpType: TypeInfo = { value: "http", label: "HTTP 接口", category: "api", categoryLabel: "接口" };
  mount([], [...allTypes, httpType]);
  pressText("新增连接");
  chooseOption("选择类型", "HTTP 接口");
  // 凭据是一个请求头，不是账号密码
  expect(hasLabel("用户名")).toBe(false);
  expect(hasLabel("鉴权头名称")).toBe(true);
  expect(screen.getByPlaceholderText("443")).toBeTruthy();
  typeInto("连接名", "监控接口");
  typeInto("主机", "grafana.example.test");
  typeInto("基础路径", "/api");
  typeInto("鉴权头名称", "X-Api-Key");
  typeInto("鉴权头的值", "fixture-key");
  pressLabel("更多选项");
  typeInto("允许访问的路径", "/v1/query\n/health");
  pressText("保存");
  const body = await savedBody();
  expect(body).toMatchObject({
    type: "http",
    tls: true,
    port: 443,
    basePath: "/api",
    authHeader: "X-Api-Key",
    password: "fixture-key",
    httpPaths: ["/v1/query", "/health"],
    username: "",
    readonly: true,
  });
  // 关掉 TLS：默认端口跟着变成 80，并说明鉴权头会明文传输
  await waitFor(() => expect(hasLabel("连接名")).toBe(false));
  pressText("新增连接");
  chooseOption("选择类型", "HTTP 接口");
  pressLabel("TLS 加密");
  expect(screen.getByPlaceholderText("80")).toBeTruthy();
});

test("连接行上写明最近有没有被用过：没读到之前不写，用过的写时间，没用过的明说", async () => {
  connectionActivity.set(null);
  mount(
    [
      { ...dbFixture, id: "busy", name: "常用库" },
      { ...dbFixture, id: "idle", name: "闲置库" },
    ],
    allTypes,
  );
  gateway.handler = (call) =>
    call.path === "/api/admin/connection-activity"
      ? ok({ busy: { lastUsedAt: "2026-11-10T02:00:00.000Z", client: "Claude Code" } })
      : undefined;
  const rows = () => screen.getAllByLabelText(/^编辑 /).map((row) => row.textContent ?? "");
  await refreshConnectionActivity();
  await waitFor(() => expect(rows()[0]).toMatch(/最近使用 2026-11-10 \d\d:00/));
  expect(rows()[1]).toContain("暂无使用记录");
  // 谁用的放在悬停提示里。
  expect(screen.getByTitle(/^最近一次：Claude Code，/)).toBeTruthy();
  // 读取失败时保留上次的结果，不清空也不报错。
  gateway.handler = (call) =>
    call.path === "/api/admin/connection-activity" ? rejected(500, "读不到") : undefined;
  await refreshConnectionActivity();
  expect(rows()[0]).toContain("最近使用");
});

test("起了分组名就按分组成段：没起名的归到“未分组”排最后；一条都没分时照旧", async () => {
  mount(
    [
      { ...dbFixture, id: "a", name: "订单主库", group: "订单系统" },
      { ...dbFixture, id: "b", name: "散的一条" },
      { ...dbFixture, id: "c", name: "报表库", group: "数据平台" },
      { ...dbFixture, id: "d", name: "订单只读库", group: "订单系统" },
    ],
    allTypes,
  );
  const names = () => screen.getAllByLabelText(/^编辑 /).map((row) => row.getAttribute("aria-label"));
  // 组按第一次出现的先后；组内保持原来的先后。
  await waitFor(() =>
    expect(names()).toEqual(["编辑 订单主库", "编辑 订单只读库", "编辑 报表库", "编辑 散的一条"]),
  );
  for (const title of ["订单系统", "数据平台", "未分组"]) expect(hasText(title)).toBe(true);
  // 表单里能填分组，已有的组名作为候选；保存时随表单提交。
  pressLabel("编辑 散的一条");
  const field = byLabel("分组") as HTMLInputElement;
  const offered = [...document.querySelectorAll(`datalist#${field.getAttribute("list")} option`)].map(
    (option) => (option as HTMLOptionElement).value,
  );
  expect(offered).toEqual(["订单系统", "数据平台"]);
  typeInto("分组", "数据平台");
  pressText("保存");
  expect((await savedBody()).group).toBe("数据平台");
  // 一条都没分组时不出现“未分组”这个标题。
  connections.set([{ ...dbFixture, id: "a", name: "订单主库" }]);
  await waitFor(() => expect(hasText("未分组")).toBe(false));
});

test("单条连接的写确认：只读时不出现，可写时能开并随保存提交；总开关开着时显示为开且不可改", async () => {
  mount([{ ...dbFixture, id: "w", name: "可写的库", readonly: false }], allTypes);
  pressLabel("编辑 可写的库");
  expect(screen.queryAllByText(/其他连接不受影响/)).toHaveLength(1);
  pressLabel("写操作需人工确认");
  pressText("保存");
  expect((await savedBody()).requireWriteApproval).toBe(true);
  await waitFor(() => expect(hasLabel("连接名")).toBe(false));
  // 列表上标出来，只读的连接不标（它本来就不能写）。
  connections.set([
    { ...dbFixture, id: "w", name: "可写的库", readonly: false, requireWriteApproval: true },
    { ...dbFixture, id: "r", name: "只读的库", readonly: true, requireWriteApproval: true },
  ]);
  await waitFor(() => expect(screen.getAllByText("写入需确认")).toHaveLength(1));
  pressLabel("编辑 只读的库");
  expect(hasLabel("写操作需人工确认")).toBe(false);
  fireEvent.keyDown(window, { key: "Escape" });
  await waitFor(() => expect(hasLabel("连接名")).toBe(false));
  // 设置里的总开关开着：这条连接随之生效，这里不能单独关。
  status.set({ ...gateway.status, requireWriteApproval: true });
  pressLabel("编辑 可写的库");
  const everywhere = byLabel("写操作需人工确认") as HTMLInputElement;
  expect(screen.queryAllByText(/设置里已对所有连接开启/)).toHaveLength(1);
  expect(everywhere.getAttribute("aria-checked") ?? String(everywhere.checked)).toBe("true");
  expect(enabled("写操作需人工确认")).toBe(false);
});

test("折叠分组后搜索自动展开，清除后恢复，锁定清空页面状态", () => {
  mount([{ ...dbFixture, name: "订单主库", group: "订单系统" }], allTypes);
  pressLabel("收起 订单系统");
  expect(hasText("订单主库")).toBe(false);
  typeInto("搜索名称、地址或类型", "订单");
  expect(hasText("订单主库")).toBe(true);
  clearField("搜索名称、地址或类型");
  expect(hasText("订单主库")).toBe(false);
  tokenQuery.set("Claude");
  scrollPositions.set("tokens", 260);
  resetSessionData();
  expect(connectionView.folded().size).toBe(0);
  expect(scrollPositions.size).toBe(0);
  expect(tokenQuery()).toBe("");
  expect(connections()).toEqual([]);
});

test("紧凑视图保留地址并收起备注，切回标准视图恢复", () => {
  mount([{ ...dbFixture, description: "用于对账" }], allTypes);
  pressLabel("筛选");
  pressLabel("紧凑视图");
  expect(hasText("用于对账")).toBe(false);
  expect(document.body.textContent).toContain(dbFixture.host);
  pressLabel("紧凑视图");
  expect(hasText("用于对账")).toBe(true);
});

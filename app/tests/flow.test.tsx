// 跨页面的操作链路：第一次用的人最容易走的那几步不能断。
// 起因：接入向导里发现没有连接、去新增一条，存完回来要从选工具重新走；首次引导看完落在空页面上还得再找入口。
import { cleanup, fireEvent, render, screen } from "@solidjs/testing-library";
import { beforeEach, expect, test } from "vitest";
import type { Connection, TypeInfo } from "../src/lib/api";
import {
  connections,
  dataLoaded,
  issueResume,
  page,
  pendingIssue,
  pendingNewConnection,
  status,
  tokens,
  types,
} from "../src/lib/store";
import { Connections } from "../src/screens/Connections";
import { Tokens } from "../src/screens/Tokens";
import { OnboardingGuide } from "../src/ui/Onboarding";
import { type Call, gateway, ok } from "./fakeGateway";
import { byLabel, hasText, pressText, typeInto, waitFor, waitForText } from "./harness";

const CREATED = "2026-11-05T00:00:00Z";
const sshType: TypeInfo = {
  value: "ssh",
  label: "Linux（SSH）",
  category: "server",
  categoryLabel: "服务器",
  defaultCommands: ["ls"],
};
const connection = (id: string, name: string): Connection => ({
  id,
  name,
  type: "ssh",
  host: `${id}.example.test`,
  port: 22,
  username: "ops",
  readonly: true,
  sshPolicy: "readonly",
  hasPassword: true,
  hasPrivateKey: false,
  hasPassphrase: false,
  createdAt: CREATED,
});
const cursor = { id: "cursor", name: "Cursor", detected: true, configured: false, configPath: "/fixture/mcp.json" };

beforeEach(() => {
  gateway.reset({ unlocked: true, loggedIn: true });
  status.set(gateway.status);
  types.set([sshType]);
  gateway.handler = (call: Call) => {
    if (call.path === "/api/admin/ai-clients") return ok([cursor]);
    if (call.path === "/api/admin/token-activity") return ok({});
    if (call.method === "POST" && call.path === "/api/admin/connections")
      return ok({
        hasPassword: true,
        hasPrivateKey: false,
        hasPassphrase: false,
        createdAt: CREATED,
        ...(call.body as object),
        id: "fresh",
      });
    return undefined;
  };
});

test("接入向导里去新增连接：存好后回到向导的“确认授权”，工具和名称还在，新连接已勾上", async () => {
  page.set("tokens");
  render(() => <Tokens />);
  pressText("接入 AI");
  await waitForText("1 选择工具");
  await waitFor(() => expect((byLabel("选择 Cursor") as HTMLElement).getAttribute("aria-disabled")).not.toBe("true"));
  pressText("下一步：确认授权");
  await waitForText("令牌名称");
  typeInto("令牌名称", " · 业务");
  // 一条连接都没有：从这里出去新增
  pressText("新增连接");
  expect(page()).toBe("connections");
  expect(issueResume()?.clientId).toBe("cursor");
  cleanup();

  render(() => <Connections />);
  await waitForText("连接名");
  typeInto("连接名", "第一台服务器");
  typeInto("主机", "10.0.0.9");
  typeInto("用户名", "ops");
  pressText("保存");
  // 不停在连接页等用户自己找回去：直接回到向导
  await waitFor(() => expect(page()).toBe("tokens"));
  expect(pendingIssue()).toBe(true);
  cleanup();

  render(() => <Tokens />);
  await waitForText("2 确认授权");
  expect((byLabel("令牌名称") as HTMLInputElement).value).toBe("Cursor · 业务");
  expect((byLabel("第一台服务器") as HTMLInputElement).checked).toBe(true);
  expect(issueResume()).toBeNull();
});

test("从向导出去后取消新增：不再带着向导的进度，之后新增连接照常停在连接页", async () => {
  issueResume.set({ clientId: "cursor", manual: false, name: "Cursor", nameEdited: false, expiry: "90", customMinutes: "60" });
  pendingNewConnection.set(true);
  render(() => <Connections />);
  await waitForText("连接名");
  pressText("取消");
  await waitFor(() => expect(hasText("连接名")).toBe(false));
  expect(issueResume()).toBeNull();
  expect(page()).toBe("connections");
});

test("授权范围：连接多了可以搜索，搜索只影响显示，不动已经勾上的", async () => {
  connections.set(Array.from({ length: 9 }, (_, i) => connection(`c${i}`, `连接${i}`)));
  tokens.set([{ id: "t", name: "Test AI", prefix: "wd_t", createdAt: CREATED, connections: ["c1", "c7"] }]);
  page.set("tokens");
  render(() => <Tokens />);
  fireEvent.click(await screen.findByText("Test AI"));
  const search = await screen.findByPlaceholderText("搜索连接名称、地址或类型");
  fireEvent.input(search, { target: { value: "c7.example" } });
  await waitFor(() => expect(screen.queryByLabelText("连接1")).toBeNull());
  expect((byLabel("连接7") as HTMLInputElement).checked).toBe(true);
  fireEvent.input(search, { target: { value: "没有这条" } });
  await waitForText("没有匹配的连接");
  fireEvent.input(search, { target: { value: "" } });
  await waitFor(() => expect((byLabel("连接1") as HTMLInputElement).checked).toBe(true));
});

test("首次引导：还没有连接时，最后一步可以直接去添加第一个连接；也可以只点完成", async () => {
  dataLoaded.set(true);
  render(() => <OnboardingGuide />);
  await waitForText("下一步");
  pressText("下一步");
  pressText("下一步");
  // 纯介绍的性质不变：「完成」还在
  expect(hasText("完成")).toBe(true);
  pressText("添加第一个连接…");
  await waitFor(() => expect(pendingNewConnection()).toBe(true));
  expect(page()).toBe("connections");
});

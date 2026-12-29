// 锁屏的行为清单，对应 NSH 版的 lock-focus / lock-layout / keychain 三组测试。
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, expect, test, vi } from "vitest";
import { bridgeDouble, gateway, ok, rejected } from "./fakeGateway";

import { admin, setAuthLostHandler } from "../src/lib/api";
import {
  connections,
  dataLoaded,
  refreshStatus,
  reloadTokens,
  status,
  toasts,
  tokens,
} from "../src/lib/store";
import { Lock } from "../src/screens/Lock";

const MASTER = "test-master-1";
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_LOCKED = 423;
const HTTP_SERVER_ERROR = 500;
// 后台补拉隔 1.5 秒试一次，这里等得比一次间隔宽裕。
const RETRY_WAIT_MS = 5000;

async function mountLock(overrides = {}) {
  gateway.reset(overrides);
  await refreshStatus();
  return render(() => <Lock />);
}
const type = (element: HTMLElement, value: string) => fireEvent.input(element, { target: { value } });

beforeEach(() => vi.clearAllMocks());

test("首次设置：保留确认框和无法找回提醒，本地先校验长度和两次输入", async () => {
  await mountLock({ initialized: false });
  expect(screen.getByText("首次使用，请设置主密码")).toBeTruthy();
  expect(screen.getByText(/主密码无法找回/)).toBeTruthy();
  const first = screen.getByPlaceholderText("主密码（至少 8 位）");
  const second = screen.getByPlaceholderText("再输入一次");

  type(first, "short");
  fireEvent.click(screen.getByText("创建保险箱"));
  expect(await screen.findByText("主密码至少 8 位")).toBeTruthy();

  type(first, MASTER);
  type(second, "different-1");
  fireEvent.click(screen.getByText("创建保险箱"));
  expect(await screen.findByText("两次输入不一致")).toBeTruthy();
  // 两道本地校验都没过，不应该有任何请求发到网关。
  expect(gateway.paths()).not.toContain("POST /api/admin/setup");

  gateway.handler = (call) =>
    call.path === "/api/admin/setup" ? ok({ session: "s1" }) : undefined;
  type(second, MASTER);
  fireEvent.click(screen.getByText("创建保险箱"));
  await waitFor(() => expect(gateway.paths()).toContain("POST /api/admin/setup"));
  const setup = gateway.calls.find((call) => call.path === "/api/admin/setup");
  expect((setup?.body as { password: string }).password).toBe(MASTER);
});

test("首次设置：状态轮询不打断确认框的输入", async () => {
  await mountLock({ initialized: false });
  const second = screen.getByPlaceholderText("再输入一次") as HTMLInputElement;
  second.focus();
  type(second, "abc");
  // 健康轮询每次都把 status 换成新对象；确认框必须还是同一个节点、焦点还在、内容还在。
  for (let poll = 0; poll < 3; poll++) await refreshStatus();
  expect(screen.getByPlaceholderText("再输入一次")).toBe(second);
  expect(document.activeElement).toBe(second);
  expect(second.value).toBe("abc");
  // 不重新点击直接回车：应当出现长度校验提示，说明这个框仍然在接收键盘。
  fireEvent.keyDown(second, { key: "Enter" });
  expect(await screen.findByText("主密码至少 8 位")).toBeTruthy();
});

test("解锁：网关的错误就地显示，改动输入后消失；输入法组字时的回车不提交", async () => {
  await mountLock();
  gateway.handler = (call) =>
    call.path === "/api/admin/unlock" ? rejected(HTTP_BAD_REQUEST, "主密码不正确") : undefined;
  const field = screen.getByPlaceholderText("主密码");
  type(field, "wrong-password");

  fireEvent.keyDown(field, { key: "Enter", isComposing: true });
  expect(gateway.paths()).not.toContain("POST /api/admin/unlock");

  fireEvent.keyDown(field, { key: "Enter" });
  expect(await screen.findByText("主密码不正确")).toBeTruthy();
  type(field, "wrong-password-2");
  expect(screen.queryByText("主密码不正确")).toBeNull();
});

test("解锁成功：先拉齐各页数据，再刷新状态进主界面", async () => {
  await mountLock();
  gateway.handler = (call) => {
    if (call.path !== "/api/admin/unlock") return undefined;
    gateway.status = { ...gateway.status, unlocked: true, loggedIn: true };
    return ok({ session: "s1" });
  };
  type(screen.getByPlaceholderText("主密码"), MASTER);
  fireEvent.click(screen.getByText("解锁"));
  await waitFor(() => expect(status()?.loggedIn).toBe(true));
  const paths = gateway.paths();
  const unlocked = paths.indexOf("POST /api/admin/unlock");
  expect(paths.indexOf("GET /api/admin/connections")).toBeGreaterThan(unlocked);
  expect(paths.lastIndexOf("GET /api/admin/status")).toBeGreaterThan(
    paths.indexOf("GET /api/admin/connections"),
  );
  // 解锁之后的请求都带着会话。
  expect(gateway.calls.at(-1)?.session).toBe("s1");
});

test("钥匙串：只在点击后才请求系统确认；不支持钥匙串的平台不显示相关选项", async () => {
  const first = await mountLock({ keychainSupported: true, keychainSaved: true });
  expect(screen.getByText("记住主密码")).toBeTruthy();
  expect(bridgeDouble.adminRequest.mock.calls.map((call) => call[1])).not.toContain(
    "/api/admin/unlock-keychain",
  );
  gateway.handler = (call) =>
    call.path === "/api/admin/unlock-keychain" ? ok({ session: "s2" }) : undefined;
  fireEvent.click(screen.getByText("使用钥匙串解锁"));
  await waitFor(() => expect(gateway.paths()).toContain("POST /api/admin/unlock-keychain"));
  first.unmount();

  await mountLock({ keychainSupported: false });
  expect(screen.queryByText("记住主密码")).toBeNull();
  expect(screen.queryByText("使用钥匙串解锁")).toBeNull();
});

test("密码框：眼睛按钮切换明文显示", async () => {
  await mountLock();
  const field = screen.getByPlaceholderText("主密码") as HTMLInputElement;
  expect(field.type).toBe("password");
  fireEvent.click(screen.getByLabelText("显示密码"));
  expect(field.type).toBe("text");
  fireEvent.click(screen.getByLabelText("隐藏密码"));
  expect(field.type).toBe("password");
});

test("解锁成功但列表没读到：不当成密码错误，进主界面并在后台补拉", async () => {
  await mountLock();
  let connectionReads = 0;
  gateway.handler = (call) => {
    if (call.path === "/api/admin/unlock") {
      gateway.status = { ...gateway.status, unlocked: true, loggedIn: true };
      return ok({ session: "s3" });
    }
    // 第一次读连接列表失败，之后恢复。
    if (call.path === "/api/admin/connections" && connectionReads++ === 0)
      return rejected(HTTP_SERVER_ERROR, "暂时读不到");
    if (call.path === "/api/admin/connections") return ok([{ id: "c1", name: "生产库" }]);
    return undefined;
  };
  dataLoaded.set(false);
  connections.set([]);
  const field = screen.getByPlaceholderText("主密码");
  type(field, MASTER);
  fireEvent.keyDown(field, { key: "Enter" });

  // 状态照常刷新成“已登录”（App 据此切到主界面），提示说的是列表而不是密码。
  await waitFor(() => expect(status()?.loggedIn).toBe(true));
  expect(screen.queryByText("暂时读不到")).toBeNull();
  expect(toasts().map((item) => item.text)).toContain(
    "已解锁，但连接和令牌列表没有读到，正在重试…",
  );
  // 后台补拉成功后列表就有了，不用锁定再解锁。
  await waitFor(() => expect(connections().map((c) => c.name)).toEqual(["生产库"]), {
    timeout: RETRY_WAIT_MS,
  });
  expect(dataLoaded()).toBe(true);
});

test("会话失效：清掉会话并通知界面回锁屏；旧会话迟到的拒绝不影响新会话", async () => {
  gateway.reset();
  const lost = vi.fn();
  setAuthLostHandler(lost);
  const sessionOf = (path: string) => gateway.calls.filter((call) => call.path === path).at(-1)?.session;
  for (const status of [HTTP_UNAUTHORIZED, HTTP_LOCKED]) {
    lost.mockClear();
    gateway.handler = (call) =>
      call.path === "/api/admin/unlock" ? ok({ session: `session-${status}` }) : undefined;
    await admin.unlock(MASTER, false);
    await admin.connections();
    expect(sessionOf("/api/admin/connections")).toBe(`session-${status}`);

    gateway.handler = (call) =>
      call.path === "/api/admin/tokens" ? rejected(status, "请先输入主密码") : undefined;
    await expect(admin.tokens()).rejects.toThrow("请先输入主密码");
    expect(lost).toHaveBeenCalledTimes(1);
    // 之后的请求不再带着那个已经失效的会话。
    await admin.connections();
    expect(sessionOf("/api/admin/connections")).toBeNull();
  }

  // 旧会话发出的请求还没回来，这期间重新解锁拿到了新会话：迟到的 401 说的是旧会话。
  gateway.handler = (call) =>
    call.path === "/api/admin/unlock" ? ok({ session: "old" }) : undefined;
  await admin.unlock(MASTER, false);
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  gateway.handler = async (call) => {
    if (call.path === "/api/admin/unlock") return ok({ session: "new" });
    if (call.path === "/api/admin/tokens") {
      await held;
      return rejected(HTTP_UNAUTHORIZED, "请先输入主密码");
    }
    return undefined;
  };
  lost.mockClear();
  const late = admin.tokens();
  await admin.unlock(MASTER, false);
  release?.();
  await expect(late).rejects.toThrow();
  expect(lost).not.toHaveBeenCalled();
  await admin.connections();
  expect(sessionOf("/api/admin/connections")).toBe("new");
});

test("整表重读：先发的请求后回来时不覆盖新的结果", async () => {
  gateway.reset();
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reads = 0;
  gateway.handler = async (call) => {
    if (call.path !== "/api/admin/tokens") return undefined;
    if (reads++ === 0) {
      await held;
      return ok([{ id: "t1", name: "旧状态" }]);
    }
    return ok([{ id: "t1", name: "新状态" }]);
  };
  const first = reloadTokens();
  await reloadTokens();
  release?.();
  await first;
  expect(tokens().map((token) => token.name)).toEqual(["新状态"]);
});

test("锁定后旧会话的成功写响应不能重新填充列表", async () => {
  gateway.reset();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  gateway.handler = async (call) => {
    if (call.path === "/api/admin/unlock") return ok({ session: "before-lock" });
    if (call.path === "/api/admin/lock") return ok({ ok: true });
    if (call.path.endsWith("/enabled")) {
      await held;
      return ok({ id: "old", disabled: true });
    }
    return undefined;
  };
  await admin.unlock(MASTER, false);
  const pending = admin.setTokenEnabled("old", false);
  await admin.lock();
  release();
  await expect(pending).rejects.toMatchObject({ kind: "session" });
});

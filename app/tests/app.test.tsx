// 启动流程与主界面骨架：网关没起来时说清原因并可重试；已解锁进主界面；导航、锁定。
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, expect, test, vi } from "vitest";
import { bridgeDouble, gateway, ok } from "./fakeGateway";

import { App } from "../src/App";
import { page, refreshStatus } from "../src/lib/store";

beforeEach(() => {
  vi.clearAllMocks();
  page.set("connections");
});

test("端口被占：显示能照着做的说明，重试后进入锁屏", async () => {
  gateway.reset();
  gateway.info.failure = "Address already in use (os error 48)";
  render(() => <App />);
  expect(await screen.findByText(/端口 7799 已被占用/)).toBeTruthy();
  // 线程已经退出时，端口上的回应可能来自别的网关：不能去读它的状态。
  expect(gateway.paths()).not.toContain("GET /api/admin/status");

  bridgeDouble.gatewayRetry.mockImplementationOnce(async () => {
    gateway.info.failure = null;
  });
  fireEvent.click(screen.getByText("重试"));
  expect(await screen.findByText("输入主密码以解锁")).toBeTruthy();
});

test("数据目录被另一个网关占用：给出对应说明", async () => {
  gateway.reset();
  gateway.info.failure = "A gateway is already running on this data directory";
  gateway.info.failureCode = "gateway_already_running";
  render(() => <App />);
  expect(await screen.findByText(/这个数据目录已有另一个网关在使用/)).toBeTruthy();
});

test("已解锁：进入主界面，导航切页，锁定后回到锁屏", async () => {
  gateway.reset({ unlocked: true, loggedIn: true });
  render(() => <App />);
  expect(await screen.findByText("本机 AI 访问网关")).toBeTruthy();
  expect(screen.getByText("网关在线")).toBeTruthy();

  fireEvent.click(screen.getByText("审计"));
  expect(page()).toBe("audit");
  // ⌘1 回到连接页（测试环境按 macOS 处理）。
  fireEvent.keyDown(window, { key: "1", metaKey: true });
  expect(page()).toBe("connections");

  gateway.handler = (call) => {
    if (call.path !== "/api/admin/lock") return undefined;
    gateway.status = { ...gateway.status, unlocked: false, loggedIn: false };
    return ok({});
  };
  fireEvent.click(screen.getByLabelText(/锁定保险箱/));
  expect(await screen.findByText("输入主密码以解锁")).toBeTruthy();
  await waitFor(() => expect(gateway.paths()).toContain("POST /api/admin/lock"));
});

test("侧栏显示 AI 此刻的活动：正在访问、刚访问过、没有时只写网关在线；托盘锁定后回到锁屏", async () => {
  gateway.reset({ unlocked: true, loggedIn: true, aiActivity: { active: 2, recent: true } });
  render(() => <App />);
  expect(await screen.findByText("AI 正在访问 · 2 个请求")).toBeTruthy();
  gateway.status = { ...gateway.status, aiActivity: { active: 1, recent: true } };
  await refreshStatus();
  expect(screen.getByText("AI 正在访问")).toBeTruthy();
  // 请求结束了，但就在刚才：状态每几秒才读一次，毫秒级的查询只能靠这个看到。
  gateway.status = { ...gateway.status, aiActivity: { active: 0, recent: true } };
  await refreshStatus();
  expect(screen.getByText("刚有 AI 访问")).toBeTruthy();
  gateway.status = { ...gateway.status, aiActivity: { active: 0, recent: false } };
  await refreshStatus();
  expect(screen.getByText("网关在线")).toBeTruthy();
  // 托盘里点了“锁定”：页面没有发请求，是从下一次状态里得知的。
  gateway.status = { ...gateway.status, unlocked: false, loggedIn: false, aiActivity: null };
  await refreshStatus();
  expect(await screen.findByText("输入主密码以解锁")).toBeTruthy();
});

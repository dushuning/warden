// 设置页的「登录时启动」：状态在界面壳那边，这里用替身回答。
import { render, screen } from "@solidjs/testing-library";
import { beforeEach, expect, test } from "vitest";
import { status, toasts } from "../src/lib/store";
import { Settings } from "../src/screens/Settings";
import { bridgeDouble, gateway } from "./fakeGateway";
import { byLabel, pressLabel, waitFor } from "./harness";

const isOn = () => byLabel("登录时启动").getAttribute("aria-checked") === "true";

function mount() {
  status.set({
    requireWriteApproval: false,
    initialized: true,
    unlocked: true,
    loggedIn: true,
    service: "app",
    dataDir: "/tmp/warden-autostart-fixture",
  });
  return render(() => <Settings />);
}

beforeEach(() => {
  gateway.reset({ unlocked: true, loggedIn: true });
  bridgeDouble.autostartSet.mockClear();
});

test("开关显示当前状态，打开和关闭都以界面壳返回的结果为准", async () => {
  mount();
  await waitFor(() => expect(isOn()).toBe(false));
  pressLabel("登录时启动");
  await waitFor(() => expect(isOn()).toBe(true));
  expect(bridgeDouble.autostartSet).toHaveBeenLastCalledWith(true);
  expect(toasts().some((item) => item.text === "已设为登录时启动")).toBe(true);
  pressLabel("登录时启动");
  await waitFor(() => expect(isOn()).toBe(false));
  expect(bridgeDouble.autostartSet).toHaveBeenLastCalledWith(false);
});

test("已经开启时进来就是开着的", async () => {
  gateway.autostart = { supported: true, enabled: true };
  mount();
  await waitFor(() => expect(isOn()).toBe(true));
});

test("修改失败时开关留在原来的位置并提示", async () => {
  mount();
  await waitFor(() => expect(isOn()).toBe(false));
  gateway.autostartFails = true;
  pressLabel("登录时启动");
  await waitFor(() =>
    expect(toasts().some((item) => item.text.includes("没能修改登录时启动的设置"))).toBe(true),
  );
  expect(isOn()).toBe(false);
});

test("开发运行（不是安装好的应用）时不显示这个开关和说明", async () => {
  gateway.autostart = { supported: false, enabled: false };
  mount();
  // 等设置页其余部分出来，再确认开关确实没有
  await waitFor(() => expect(screen.getByText("外观")).toBeTruthy());
  await new Promise((done) => setTimeout(done));
  expect(screen.queryByLabelText("登录时启动")).toBeNull();
  expect(screen.queryByText(/登录电脑后自动打开 Warden/)).toBeNull();
});

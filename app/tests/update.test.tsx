// 升级：有新版本时怎么提醒、装之前说清楚什么、装的过程和失败怎么显示。
// 下载、验签和安装在 Rust 侧，这里测的是页面：它只发起和显示，不传版本号和地址。
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, expect, test, vi } from "vitest";
import { bridgeDouble, gateway } from "./fakeGateway";

import { App } from "../src/App";
import { page } from "../src/lib/store";
import {
  autoUpdateCheck,
  checkForUpdate,
  notesFor,
  installUpdate,
  progressLost,
  setAutoUpdateCheck,
  updateCheckFailed,
  updateDialogOpen,
  updateRunning,
  updateStatus,
} from "../src/lib/update";

const NEW_VERSION = {
  supported: true,
  canInstall: true,
  current: "1.1.0",
  available: { version: "1.2.0", notes: "界面支持中文和英文\n新增升级提醒" },
};

beforeEach(() => {
  vi.clearAllMocks();
  page.set("connections");
  updateStatus.set(null);
  updateRunning.set(null);
  progressLost.set(false);
  updateDialogOpen.set(false);
  updateCheckFailed.set(false);
  setAutoUpdateCheck(true);
  gateway.reset({ unlocked: true, loggedIn: true });
});

async function openApp() {
  render(() => <App />);
  await screen.findByText("本机 AI 访问网关");
}

test("有新版本：侧栏出现提醒，点开说明版本、更新内容和升级时会发生什么", async () => {
  gateway.update.status = NEW_VERSION;
  await openApp();
  expect(screen.queryByText("有新版本 1.2.0")).toBeNull();
  await checkForUpdate();
  fireEvent.click(await screen.findByText("有新版本 1.2.0"));
  expect(await screen.findByText("升级到 Warden 1.2.0")).toBeTruthy();
  expect(screen.getByText("当前版本 1.1.0")).toBeTruthy();
  expect(screen.getByText(/界面支持中文和英文/)).toBeTruthy();
  // 装之前必须知道：应用会重开、AI 请求会中断、要重新解锁；以及验签不过不会装
  expect(screen.getByText(/正在执行的 AI 请求会中断/)).toBeTruthy();
  expect(screen.getByText(/验证不通过不会安装/)).toBeTruthy();
  // 只是打开弹窗，没有开始下载
  expect(bridgeDouble.updateInstall).not.toHaveBeenCalled();
});

const BILINGUAL_NOTES =
  "安装包体积减半，升级下载更快。\n\nInstallers are about half the size, so updates download faster.";

test("更新说明中英文各写了一遍时，只取界面语言的那几段", () => {
  expect(notesFor(BILINGUAL_NOTES, "zh")).toBe("安装包体积减半，升级下载更快。");
  expect(notesFor(BILINGUAL_NOTES, "en")).toBe(
    "Installers are about half the size, so updates download faster.",
  );
  // 认的是内容，不是先后：英文写在前面也一样；同一种语言的多段都保留
  expect(notesFor("First.\n\n第一段。\n\nSecond.\n\n第二段。", "zh")).toBe("第一段。\n\n第二段。");
  expect(notesFor("First.\n\n第一段。\n\nSecond.\n\n第二段。", "en")).toBe("First.\n\nSecond.");
  // 中文段落里夹着英文的名字和数字，仍然是中文
  expect(notesFor("macOS 的 dmg 从 26 MB 降到 14 MB。\n\nThe macOS dmg went from 26 MB to 14 MB.", "zh")).toBe(
    "macOS 的 dmg 从 26 MB 降到 14 MB。",
  );
});

test("更新说明只有另一种语言时原样显示，不留空白", () => {
  expect(notesFor("Only English here.", "zh")).toBe("Only English here.");
  expect(notesFor("只有中文。", "en")).toBe("只有中文。");
  expect(notesFor("  ", "zh")).toBe("");
});

test("弹窗里的更新说明只显示界面语言的那一段", async () => {
  gateway.update.status = {
    ...NEW_VERSION,
    available: { version: "1.2.0", notes: BILINGUAL_NOTES },
  };
  await openApp();
  await checkForUpdate();
  updateDialogOpen.set(true);
  expect(await screen.findByText("安装包体积减半，升级下载更快。")).toBeTruthy();
  expect(screen.queryByText(/Installers are about half the size/)).toBeNull();
});

test("点了立即升级才开始：显示下载进度，期间不能关掉弹窗", async () => {
  gateway.update.status = NEW_VERSION;
  gateway.update.progress = {
    phase: "downloading",
    downloaded: 5 * 1024 * 1024,
    total: 20 * 1024 * 1024,
    error: null,
  };
  await openApp();
  await checkForUpdate();
  updateDialogOpen.set(true);
  fireEvent.click(await screen.findByText("立即升级"));
  expect(bridgeDouble.updateInstall).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("正在下载… 5.0 / 20.0 MB")).toBeTruthy();
  fireEvent.keyDown(window, { key: "Escape" });
  expect(updateDialogOpen()).toBe(true);
  gateway.update.progress = { phase: "installing", downloaded: 0, total: null, error: null };
  expect(await screen.findByText(/正在安装/)).toBeTruthy();
});

test("下载或验签失败：说明什么都没装，可以重试或去下载页", async () => {
  gateway.update.status = NEW_VERSION;
  gateway.update.progress = {
    phase: "failed",
    downloaded: 0,
    total: null,
    error: "update_download_failed",
  };
  await openApp();
  await checkForUpdate();
  updateDialogOpen.set(true);
  fireEvent.click(await screen.findByText("立即升级"));
  expect(await screen.findByText(/什么都没有安装/)).toBeTruthy();
  expect(screen.getByText("重试")).toBeTruthy();
  fireEvent.click(screen.getByText("打开下载页"));
  expect(bridgeDouble.openReleasesPage).toHaveBeenCalledTimes(1);
  // 失败后可以关掉
  fireEvent.click(screen.getByText("以后再说"));
  expect(updateDialogOpen()).toBe(false);
});

test("不能一键安装的系统：只说明要手动装，按钮是打开下载页", async () => {
  gateway.update.status = { ...NEW_VERSION, canInstall: false };
  await openApp();
  await checkForUpdate();
  updateDialogOpen.set(true);
  expect(await screen.findByText(/需要手动安装/)).toBeTruthy();
  expect(screen.queryByText("立即升级")).toBeNull();
  fireEvent.click(screen.getByText("打开下载页"));
  expect(bridgeDouble.openReleasesPage).toHaveBeenCalledTimes(1);
  expect(bridgeDouble.updateInstall).not.toHaveBeenCalled();
});

test("设置页：正式包可以手动检查和关掉自动检查；开发包不出现这两行", async () => {
  await openApp();
  fireEvent.click(screen.getByText("设置"));
  await screen.findByText("关于 Warden");
  await checkForUpdate();
  expect(screen.queryByText("软件更新")).toBeNull();

  gateway.update.status = { ...NEW_VERSION, available: null };
  await checkForUpdate();
  expect(await screen.findByText("软件更新")).toBeTruthy();
  expect(screen.getByText("已是最新版本")).toBeTruthy();
  // 手动检查失败要说出来（自动检查失败不打扰）
  gateway.update.checkFails = true;
  fireEvent.click(screen.getByText("检查更新"));
  expect(await screen.findByText("没有查到，请检查网络后重试")).toBeTruthy();

  expect(autoUpdateCheck()).toBe(true);
  fireEvent.click(screen.getByLabelText("自动检查更新"));
  await waitFor(() => expect(autoUpdateCheck()).toBe(false));
  expect(localStorage.getItem("autoUpdateCheck")).toBe("off");
});

test("自动检查失败时不显示任何错误", async () => {
  gateway.update.checkFails = true;
  await openApp();
  await checkForUpdate();
  expect(updateCheckFailed()).toBe(false);
  expect(updateStatus()).toBeNull();
});

test("手动检查复用尚未完成的自动检查", async () => {
  let resolve!: (value: typeof NEW_VERSION) => void;
  bridgeDouble.updateCheck.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  const automatic = checkForUpdate();
  const manual = checkForUpdate(true);
  expect(bridgeDouble.updateCheck).toHaveBeenCalledTimes(1);
  resolve(NEW_VERSION);
  await Promise.all([automatic, manual]);
  expect(updateStatus()?.available?.version).toBe(NEW_VERSION.available.version);
});

test("读取进度瞬断后恢复，不重复安装", async () => {
  vi.useFakeTimers();
  try {
    bridgeDouble.updateProgress
      .mockRejectedValueOnce(new Error("temporary"))
      .mockRejectedValueOnce(new Error("temporary"));
    gateway.update.progress = { phase: "installing", downloaded: 1, total: 1, error: null };
    await installUpdate();
    // 断一下不提示：升级成功、应用退出重开时也会断这一下
    await vi.advanceTimersByTimeAsync(500);
    expect(progressLost()).toBe(false);
    // 连着两次读不到才提示；等待时间逐次翻倍
    await vi.advanceTimersByTimeAsync(1000);
    expect(progressLost()).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(progressLost()).toBe(false);
    expect(updateRunning()?.phase).toBe("installing");
    expect(bridgeDouble.updateInstall).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

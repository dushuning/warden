// 所有用例共用的替身：Rust 侧通道、原生菜单、系统对话框。组件测试因此不依赖桌面环境，
// 也不会起网关或碰任何保险箱。
import { cleanup } from "@solidjs/testing-library";
import { afterEach, vi } from "vitest";
import { setConfirmPresenter } from "../src/lib/confirm";
import { desktop, dialogDouble, resetStores } from "./harness";

vi.mock("../src/lib/bridge", async () => (await import("./fakeGateway")).bridgeDouble);
vi.mock("../src/lib/menu", async () => (await import("./harness")).menuDouble);
vi.mock("@tauri-apps/plugin-dialog", async () => (await import("./harness")).dialogDouble);

// 确认框在页面里画，但各页面的用例只关心“问了什么、答了什么”：交给同一个替身按脚本回答，
// 旧用例里的 onDialog 照常生效。确认框本身的样子和键盘行为在 confirm.test.tsx 里单独测。
setConfirmPresenter((request) =>
  dialogDouble.ask(request.message, {
    title: request.title,
    okLabel: request.okLabel,
    cancelLabel: request.cancelLabel,
  }),
);

afterEach(async () => {
  // 卸载渲染出来的界面，否则上一个用例的输入框会被下一个用例找到。
  cleanup();
  desktop.reset();
  await resetStores();
});

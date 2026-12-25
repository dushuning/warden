import { render } from "solid-js/web";
import { App } from "./App";
import { loadAppearance } from "./lib/appearance";
import { startUpdateChecks } from "./lib/update";
import { setMenuLanguage } from "./lib/bridge";
import { applyDocumentLanguage, LANGUAGE } from "./lib/language";
import { IS_MAC } from "./lib/platform";
import "./styles.css";

// 样式里按平台区分的部分（macOS 的透明窗口与侧栏毛玻璃）认这个标记。
if (IS_MAC) document.documentElement.dataset.platform = "mac";

// 配色要在第一帧之前定好，否则深色模式下会先闪一下白底。
applyDocumentLanguage();
// 不在界面壳里运行（浏览器预览）时没有托盘，失败属于正常情况。
void setMenuLanguage(LANGUAGE).catch((e) =>
  console.debug("[language] tray_menu_skipped", String(e)),
);
loadAppearance();
// 开发包和浏览器预览里，Rust 侧会回答“不支持”或根本没有这个命令，页面上就什么都不显示。
startUpdateChecks();

// 页面空白处的右键菜单是浏览器的（重新载入、检查元素），原生软件里没有；
// 输入框的右键菜单（剪切、拷贝、粘贴）保留。
window.addEventListener("contextmenu", (event) => {
  const target = event.target as HTMLElement | null;
  if (!target?.closest("input, textarea")) event.preventDefault();
});

render(() => <App />, document.getElementById("root")!);

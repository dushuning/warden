// 复制到剪贴板并给出结果提示。放在 lib：页面和样式件都要用，不能让样式件反过来依赖某个页面。
import { uiMessages as ui } from "./messages";
import { toast, toastError } from "./store";

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(ui.copied, "success");
  } catch (e) {
    // 不记内容：复制的可能是令牌或接入命令。
    console.warn("[clipboard] copy_failed");
    toastError(e);
  }
}

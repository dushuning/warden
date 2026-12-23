// 选文件：系统原生的文件对话框。页面只拿到用户选中的路径，文件内容由网关读取。
import { open, save } from "@tauri-apps/plugin-dialog";
import { uiMessages as ui } from "./messages";

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 返回选中文件的绝对路径；用户取消返回 null。 */
export async function pickFile(prompt: string, startDir?: string): Promise<string | null> {
  try {
    return await open({ title: prompt, defaultPath: startDir, multiple: false, directory: false });
  } catch (e) {
    throw new Error(ui.pickFileFailed(describe(e)));
  }
}

/** 系统保存框：返回用户选的绝对路径；取消返回 null。导出审计时用，文件由网关写入。 */
export async function pickSavePath(prompt: string, defaultName: string): Promise<string | null> {
  try {
    return await save({ title: prompt, defaultPath: defaultName });
  } catch (e) {
    throw new Error(ui.savePathFailed(describe(e)));
  }
}

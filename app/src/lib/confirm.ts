// 确认框：调用方只关心“用户点了确定没有”。
// 用页面里自己画的弹窗（ui/ConfirmDialog.tsx），不用系统询问框：系统框把确认按钮当默认按钮，
// 回车就是“放弃修改”“删除”，而底下的对话框库改不了默认按钮；它也不跟随深浅色，
// 在 Windows 上还出现在屏幕中央而不是窗口中央。这里默认聚焦安全的那个按钮。
import { uiMessages as m } from "./messages";
import { signal } from "./reactive";

// 标成 string：词条是字面量类型，不标的话 confirm() 的 okLabel 参数会被推断成只能传“确定”。
const DEFAULT_OK: string = m.confirmOk;
const CANCEL = m.cancel;

export interface ConfirmRequest {
  title: string;
  message: string;
  okLabel: string;
  cancelLabel: string;
  /** 确认按钮用红色：删除、吊销、放弃修改这类收不回的操作。 */
  destructive: boolean;
}

export interface PendingConfirm extends ConfirmRequest {
  answer: (confirmed: boolean) => void;
}

/** 正在显示的确认；由 ui/ConfirmDialog 渲染，没有时为 null。 */
export const pendingConfirm = signal<PendingConfirm | null>(null);

type Presenter = (request: ConfirmRequest) => Promise<boolean>;

// 同一时刻只显示一个：前一个还没回答时又来一个（比如令牌页的确认未答又触发了另一个），排在后面。
let queue: Promise<unknown> = Promise.resolve();

/** 页面内弹窗的展示方式。导出给测试：组件测试默认换成按脚本回答的替身，测弹窗本身时再换回来。 */
export const showInPage: Presenter = (request) => {
  const turn = queue.then(
    () =>
      new Promise<boolean>((resolve) =>
        pendingConfirm.set({
          ...request,
          answer: (confirmed) => {
            pendingConfirm.set(null);
            resolve(confirmed);
          },
        }),
      ),
  );
  queue = turn;
  return turn;
};

let present: Presenter = showInPage;

/** 只给测试用：换掉确认的展示方式。 */
export function setConfirmPresenter(next: Presenter) {
  present = next;
}

export async function confirm(
  title: string,
  description: string,
  okLabel = DEFAULT_OK,
  destructive = false,
): Promise<boolean> {
  return present({ title, message: description, okLabel, cancelLabel: CANCEL, destructive });
}

/** 同一编辑器只允许一个关闭确认，避免 Esc 连按时叠加弹框。 */
export function createDiscardGuard() {
  let asking = false;
  return async (dirty: boolean): Promise<boolean> => {
    if (asking) return false;
    if (!dirty) return true;
    asking = true;
    try {
      return await present({
        title: m.discardTitle,
        message: m.discardBody,
        okLabel: m.discard,
        cancelLabel: m.keepEditing,
        destructive: true,
      });
    } finally {
      asking = false;
    }
  };
}

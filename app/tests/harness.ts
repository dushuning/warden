// 组件测试的操作助手和桌面替身。写法对应 NSH 测试里的 press / type / value / chooseMenuItem / onDialog，
// 旧用例可以逐条照搬过来。
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";

interface MenuEntry {
  label?: string;
  onSelect?: () => void;
  disabled?: boolean;
  type?: string;
}
interface Asked {
  title: string;
  message: string;
  okLabel?: string;
  cancelLabel?: string;
}

/** 每个用例之间把全局状态恢复成刚启动的样子，免得上一个用例的连接、令牌、当前页漏到下一个。 */
export async function resetStores() {
  const store = await import("../src/lib/store");
  store.resetSessionData();
  store.status.set(null);
  store.gatewayHealth.set("checking");
  store.page.set("connections");
  store.types.set([]);
  store.connections.set([]);
  store.tokens.set([]);
  store.dataLoaded.set(false);
  store.toasts.set([]);
  store.lockReason.set("");
  store.connectionSearch.set("");
  store.pendingNewConnection.set(false);
  store.pendingIssue.set(false);
  store.issueResume.set(null);
  store.pendingAuditToken.set(null);
  store.pendingAuditConnection.set(null);
  localStorage.clear();
}

/** 原生菜单和系统对话框的替身状态。 */
export const desktop = {
  menu: null as MenuEntry[] | null,
  asked: [] as Asked[],
  /** 返回 true 表示点了确认按钮；默认全部确认。 */
  answer: (_dialog: Asked): boolean => true,
  pickedFile: null as string | null,
  reset() {
    this.menu = null;
    this.asked = [];
    this.answer = () => true;
    this.pickedFile = null;
  },
};

export const menuDouble = {
  Menu: {
    popup: async (items: MenuEntry[]) => {
      desktop.menu = items;
    },
  },
};

export const dialogDouble = {
  ask: async (message: string, options: { title?: string; okLabel?: string; cancelLabel?: string }) => {
    const dialog = { title: options.title ?? "", message, okLabel: options.okLabel, cancelLabel: options.cancelLabel };
    desktop.asked.push(dialog);
    return desktop.answer(dialog);
  },
  open: async () => desktop.pickedFile,
  save: async () => desktop.pickedFile,
};

/** 按无障碍名找控件；同名多个时取第一个。 */
export const byLabel = (label: string) => screen.getAllByLabelText(label)[0] as HTMLElement;
export const hasLabel = (label: string) => screen.queryAllByLabelText(label).length > 0;
export const hasText = (text: string) => screen.queryAllByText(text).length > 0;

export const pressLabel = (label: string) => fireEvent.click(byLabel(label));
export const pressText = (text: string) => fireEvent.click(screen.getAllByText(text)[0]);

/** 上一个操作收尾时按钮还是禁用的（请求刚返回、忙碌标记还没清）：等它可用再点。 */
export async function pressWhenEnabled(label: string) {
  await waitFor(() => {
    if ((byLabel(label) as HTMLButtonElement).disabled) throw new Error(`「${label}」仍然禁用`);
  });
  pressLabel(label);
}

/** 追加输入：与 NSH 测试的 type 一致，分几次输入用来验证输入框没有被重建。 */
export function typeInto(label: string, text: string) {
  const field = byLabel(label) as HTMLInputElement;
  fireEvent.input(field, { target: { value: field.value + text } });
}
export function clearField(label: string) {
  fireEvent.input(byLabel(label), { target: { value: "" } });
}
export const valueOf = (label: string) => (byLabel(label) as HTMLInputElement).value;
/** 输入框的“禁用”是只读（保留可选中文本）；按钮、开关、复选框是 disabled。 */
export function enabled(label: string) {
  const element = byLabel(label) as HTMLInputElement;
  return !element.disabled && !element.readOnly;
}

/** 下拉选择：点开触发器，再选一项。 */
export function chooseOption(selectLabel: string, optionText: string) {
  fireEvent.click(byLabel(selectLabel));
  // 当前项前面有一个对勾，比较时不算它
  const option = screen
    .getAllByRole("option")
    .find((node) => node.textContent?.replace("✓", "") === optionText);
  if (!option) throw new Error(`下拉「${selectLabel}」里没有「${optionText}」`);
  fireEvent.mouseDown(option);
}

/** 在刚弹出的原生菜单里选一项。 */
export function chooseMenuItem(label: string) {
  const item = desktop.menu?.find((entry) => entry.label === label);
  if (!item) throw new Error(`菜单里没有「${label}」：${JSON.stringify(desktop.menu?.map((entry) => entry.label))}`);
  if (item.disabled) throw new Error(`菜单项「${label}」是禁用的`);
  desktop.menu = null;
  item.onSelect?.();
}
export const menuItem = (label: string) => desktop.menu?.find((entry) => entry.label === label);

export const waitForText = (text: string | RegExp) => screen.findAllByText(text);
export { waitFor };

// 弹出菜单：行尾「⋯」、右键、权限下拉都用系统原生菜单，观感和键盘操作与系统一致。
import { LogicalPosition } from "@tauri-apps/api/dpi";
import {
  Menu as NativeMenu,
  MenuItem as NativeItem,
  PredefinedMenuItem,
} from "@tauri-apps/api/menu";

export type MenuItem =
  | { label: string; onSelect: () => void; disabled?: boolean }
  | { type: "separator" };

type Closable = { close(): Promise<void> };

// Tauri 2.12 在菜单项的 Rust 对象释放时删掉它的回调通道。直接写在 Menu.new({ items: [{ action }] })
// 里的菜单项在 Rust 侧只是临时对象，建完菜单就被释放：点了不回调，Windows 上还会卡住界面。
// 所以每一项单独建成资源，并留到下一次弹出菜单时再释放——选中菜单项的事件在菜单关闭之后才送到页面，
// 弹出一结束就释放的话回调同样会丢。同一时刻只有一个菜单，留着上一个的几项没有代价。
let previous: Closable[] = [];

/** 不给位置时在鼠标处弹出（点按钮）；右键时传点击位置。 */
async function popup(items: MenuItem[], position?: { x: number; y: number }) {
  try {
    const stale = previous;
    previous = [];
    await Promise.all(stale.map((resource) => resource.close().catch(() => {})));
    const entries = await Promise.all(
      items.map((item) =>
        "type" in item
          ? PredefinedMenuItem.new({ item: "Separator" })
          : NativeItem.new({
              text: item.label,
              enabled: !item.disabled,
              action: () => item.onSelect(),
            }),
      ),
    );
    const menu = await NativeMenu.new({ items: entries });
    previous = [...entries, menu];
    await menu.popup(position ? new LogicalPosition(position.x, position.y) : undefined);
  } catch (e) {
    console.error("[menu] popup_failed", e);
  }
}

/** 与 NSH 版的调用写法一致：Menu.popup(items)。 */
export const Menu = { popup };

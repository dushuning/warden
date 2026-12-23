// 键盘和悬停的几条底线：弹窗圈住焦点、关闭后归还；悬停提示不残留；下拉框分得清“当前项”和“指着的项”。
// 起因：弹窗开着时按 Tab 能走到被遮住的页面上打字；鼠标停在一行上用快捷键切页，提示一直浮在别的页面上；
// 下拉框打开后常常两项同时高亮。
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, expect, test, vi } from "vitest";
import { signal } from "../src/lib/reactive";
import { Button } from "../src/ui/Button";
import { Dialog } from "../src/ui/Dialog";
import { ListRow } from "../src/ui/List";
import { Page } from "../src/ui/Page";
import { Select } from "../src/ui/Select";
import { hideTooltip, Tooltip, TooltipLayer } from "../src/ui/Tooltip";
import { Text } from "../src/ui/View";

afterEach(() => {
  hideTooltip();
  vi.useRealTimers();
});

const button = (name: string) => screen.getByRole("button", { name });
const tab = (shiftKey = false) => fireEvent.keyDown(window, { key: "Tab", shiftKey });

test("弹窗圈住焦点：打开时进到弹窗里，Tab 在里面循环，焦点跑到后面会被拉回，关闭后回到原处", async () => {
  const open = signal(false);
  render(() => (
    <>
      <input aria-label="页面搜索" />
      <Button onPress={() => open.set(true)}>打开</Button>
      <Dialog
        open={open()}
        title="访问详情"
        onClose={() => open.set(false)}
        footer={
          <>
            <Button variant="secondary" onPress={() => undefined}>复制</Button>
            <Button onPress={() => open.set(false)}>关闭</Button>
          </>
        }
      >
        <Text>内容</Text>
      </Dialog>
    </>
  ));
  const opener = button("打开");
  opener.focus();
  fireEvent.click(opener);
  const panel = await screen.findByRole("dialog", { name: "访问详情" });
  // 里面没有自动聚焦的控件：焦点落在弹窗本身，下一次 Tab 从弹窗里开始
  await waitFor(() => expect(document.activeElement).toBe(panel));
  // 从最后一个按钮再按 Tab，绕回第一个；反过来也一样
  button("关闭").focus();
  tab();
  expect(document.activeElement).toBe(button("复制"));
  tab(true);
  expect(document.activeElement).toBe(button("关闭"));
  // 不管焦点怎么跑到被遮住的页面上，都回到弹窗里
  screen.getByLabelText("页面搜索").focus();
  expect(panel.contains(document.activeElement)).toBe(true);
  fireEvent.click(button("关闭"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(document.activeElement).toBe(opener);
  // 弹窗关了之后页面恢复正常
  screen.getByLabelText("页面搜索").focus();
  expect(document.activeElement).toBe(screen.getByLabelText("页面搜索"));
});

test("叠着的弹窗：上面那个里的自动聚焦不会被下面的弹窗抢走", async () => {
  const upper = signal(false);
  render(() => (
    <>
      <Dialog open title="连接" onClose={() => undefined} footer={<Button onPress={() => upper.set(true)}>查看密码</Button>}>
        <Text>表单</Text>
      </Dialog>
      <Dialog open={upper()} title="验证主密码" onClose={() => upper.set(false)}>
        <input aria-label="主密码" ref={(node) => queueMicrotask(() => node.focus())} />
      </Dialog>
    </>
  ));
  fireEvent.click(button("查看密码"));
  await screen.findByRole("dialog", { name: "验证主密码" });
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText("主密码")));
  // 下面那个弹窗的按钮此时拿不到焦点
  button("查看密码").focus();
  expect(screen.getByRole("dialog", { name: "验证主密码" }).contains(document.activeElement)).toBe(true);
});

test("悬停提示：按键、点击、滚动，或被悬停的元素不在了，都会收起", async () => {
  vi.useFakeTimers();
  const shown = signal(true);
  render(() => (
    <>
      {() =>
        shown() ? (
          <Text
            tooltip={
              <Tooltip>
                <Text>完整地址</Text>
              </Tooltip>
            }
          >
            地址
          </Text>
        ) : null
      }
      <TooltipLayer />
    </>
  ));
  const hover = () => {
    fireEvent.mouseEnter(screen.getByText("地址"));
    vi.advanceTimersByTime(600);
    expect(screen.queryByRole("tooltip")).not.toBeNull();
  };
  // 鼠标没动，用键盘切页 / 点了别处 / 滚动了列表：都没有“移出”事件
  for (const dismiss of [
    () => fireEvent.keyDown(window, { key: "2", metaKey: true }),
    () => fireEvent.mouseDown(document.body),
    () => fireEvent.scroll(document.body),
  ]) {
    hover();
    dismiss();
    expect(screen.queryByRole("tooltip")).toBeNull();
  }
  // 什么事件都没有，元素被换掉了（定时刷新的列表）
  hover();
  shown.set(false);
  vi.advanceTimersByTime(500);
  expect(screen.queryByRole("tooltip")).toBeNull();
});

test("下拉框：当前项用对勾标出，高亮只跟着指针或方向键走；分组名只出现一次", () => {
  const value = signal<string | null>("mysql");
  render(() => (
    <Select
      required
      placeholder="类型"
      value={value()}
      onChange={(next) => value.set(next)}
      items={[
        { value: "mysql", title: "MySQL", group: "数据库" },
        { value: "postgres", title: "PostgreSQL", group: "数据库" },
        { value: "ssh", title: "Linux（SSH）", group: "服务器" },
      ]}
    />
  ));
  fireEvent.click(screen.getByLabelText("类型"));
  const option = (name: string) => screen.getByRole("option", { name: new RegExp(name) });
  const highlighted = () =>
    screen.getAllByRole("option").filter((node) => node.className.includes("bg-black/5")).length;
  expect(option("MySQL").textContent).toContain("✓");
  expect(option("PostgreSQL").textContent).not.toContain("✓");
  expect(highlighted()).toBe(1);
  // 指针移到另一项：高亮跟过去，对勾留在当前项上，不会两项同时高亮
  fireEvent.mouseEnter(option("PostgreSQL"));
  expect(highlighted()).toBe(1);
  expect(option("PostgreSQL").className).toContain("bg-black/5");
  expect(option("MySQL").textContent).toContain("✓");
  expect(screen.getAllByText("数据库").length).toBe(1);
  expect(screen.getAllByText("服务器").length).toBe(1);
  fireEvent.mouseDown(option("Linux"));
  expect(value()).toBe("ssh");
});

test("页面标题的背景说明：鼠标停在标题上能看到，按住标题仍然能拖动窗口", () => {
  vi.useFakeTimers();
  render(() => (
    <>
      <Page title="设置" description="这些选项只影响这台电脑">
        <Text>内容</Text>
      </Page>
      <Page title="审计">
        <Text>内容</Text>
      </Page>
      <TooltipLayer />
    </>
  ));
  const described = screen.getByText("设置").parentElement as HTMLElement;
  // 外层为了整行可拖关掉了鼠标事件，挂提示的这一块必须自己恢复，否则鼠标碰不到它。
  expect(described.style.pointerEvents).toBe("auto");
  expect(described.hasAttribute("data-tauri-drag-region")).toBe(true);
  fireEvent.mouseEnter(described);
  vi.advanceTimersByTime(600);
  expect(screen.getByRole("tooltip").textContent).toContain("这些选项只影响这台电脑");
  // 没有说明的标题不接鼠标事件，整块照旧只是拖动区域。
  const plain = screen.getByText("审计").parentElement as HTMLElement;
  expect(plain.style.pointerEvents).toBe("");
});

test("整行可点的列表行：Tab 能走到，回车和空格等于点击；行里的按钮各管各的", () => {
  const opened = vi.fn();
  const inner = vi.fn();
  render(() => (
    <>
      <ListRow label="查看这条记录" onPress={opened}>
        <Text>SELECT 1</Text>
        <Button onPress={inner}>行内操作</Button>
      </ListRow>
      <ListRow label="选择 Cursor" radioChecked={false} onPress={opened}>
        <Text>Cursor</Text>
      </ListRow>
      <ListRow label="不可点的行">
        <Text>只读</Text>
      </ListRow>
    </>
  ));
  const row = screen.getByRole("button", { name: "查看这条记录" });
  expect(row.tabIndex).toBe(0);
  fireEvent.keyDown(row, { key: "Enter" });
  fireEvent.keyDown(row, { key: " " });
  expect(opened).toHaveBeenCalledTimes(2);
  // 输入法组字时的回车不算；别的键不算。
  fireEvent.keyDown(row, { key: "Enter", isComposing: true });
  fireEvent.keyDown(row, { key: "a" });
  expect(opened).toHaveBeenCalledTimes(2);
  // 焦点在行内按钮上时按回车，是按钮自己的事，不能再触发整行。
  fireEvent.keyDown(button("行内操作"), { key: "Enter" });
  expect(opened).toHaveBeenCalledTimes(2);

  // 单选里的一项读成单选项，带选中状态。
  const radio = screen.getByRole("radio", { name: "选择 Cursor" });
  expect(radio.getAttribute("aria-checked")).toBe("false");
  fireEvent.keyDown(radio, { key: " " });
  expect(opened).toHaveBeenCalledTimes(3);
  // 没有点击动作的行不进 Tab 顺序。
  expect(screen.getByLabelText("不可点的行").hasAttribute("tabindex")).toBe(false);
});

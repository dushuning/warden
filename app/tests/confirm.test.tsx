// 页面内的确认框：默认聚焦安全的按钮，回车不会删东西或丢掉修改；Esc 是取消；破坏性操作用红色。
// 起因：系统询问框把确认按钮当默认按钮，在“放弃未保存的修改？”上按回车会直接丢掉正在填的内容。
import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, expect, test } from "vitest";
import { confirm, createDiscardGuard, pendingConfirm, setConfirmPresenter, showInPage } from "../src/lib/confirm";
import { ConfirmDialog } from "../src/ui/ConfirmDialog";

beforeEach(() => setConfirmPresenter(showInPage));
afterEach(() => pendingConfirm()?.answer(false));

const button = (name: string) => screen.getByRole("button", { name });

test("打开时焦点在安全的按钮上，点确认才返回 true；关闭后焦点回到原来的输入框", async () => {
  render(() => (
    <>
      <input aria-label="正在编辑" />
      <ConfirmDialog />
    </>
  ));
  const field = screen.getByLabelText("正在编辑") as HTMLInputElement;
  field.focus();
  const answer = confirm("删除连接", "删除连接「订单库」？AI 将立即无法访问它。", "删除", true);
  await waitFor(() => expect(document.activeElement).toBe(button("取消")));
  expect(screen.getByRole("dialog", { name: "删除连接" })).toBeTruthy();
  expect(screen.getByText("删除连接「订单库」？AI 将立即无法访问它。")).toBeTruthy();
  // 破坏性操作的确认按钮是红色的
  expect(button("删除").className).toContain("bg-danger-fill");
  fireEvent.click(button("删除"));
  expect(await answer).toBe(true);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(field);
});

test("Esc 和取消都返回 false；普通确认用强调色", async () => {
  render(() => <ConfirmDialog />);
  const first = confirm("放宽权限", "说明");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeNull());
  expect(button("确定").className).not.toContain("bg-danger-fill");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(await first).toBe(false);

  const second = confirm("放宽权限", "说明");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeNull());
  fireEvent.click(button("取消"));
  expect(await second).toBe(false);
});

test("放弃修改的确认：按钮是“继续编辑 / 放弃修改”，默认聚焦继续编辑", async () => {
  render(() => <ConfirmDialog />);
  const canDiscard = createDiscardGuard();
  const answer = canDiscard(true);
  await waitFor(() => expect(document.activeElement).toBe(button("继续编辑")));
  expect(button("放弃修改").className).toContain("bg-danger-fill");
  // 回车落在获得焦点的按钮上，也就是“继续编辑”
  fireEvent.click(document.activeElement as HTMLElement);
  expect(await answer).toBe(false);
  // 没有修改时不问
  expect(await canDiscard(false)).toBe(true);
});

test("同时来两个确认时排队显示，不叠在一起", async () => {
  render(() => <ConfirmDialog />);
  const first = confirm("第一个", "一");
  const second = confirm("第二个", "二");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "第一个" })).not.toBeNull());
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  fireEvent.click(button("确定"));
  expect(await first).toBe(true);
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "第二个" })).not.toBeNull());
  fireEvent.click(button("取消"));
  expect(await second).toBe(false);
});

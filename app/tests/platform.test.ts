// 本机路径的前置校验要按平台判断：Windows 上写成“以 / 开头”时，任何 SQLite 文件都存不了。
import { expect, test } from "vitest";
import { isAbsolutePath } from "../src/lib/platform";

test("Windows：盘符路径和网络路径是绝对路径，相对路径和 Unix 写法不是", () => {
  const windows = true;
  expect(isAbsolutePath("C:\\data\\app.db", windows)).toBe(true);
  expect(isAbsolutePath("d:/data/app.db", windows)).toBe(true);
  expect(isAbsolutePath("\\\\server\\share\\app.db", windows)).toBe(true);
  expect(isAbsolutePath("app.db", windows)).toBe(false);
  expect(isAbsolutePath("data\\app.db", windows)).toBe(false);
  // 只有盘符没有根：相对于那个盘的当前目录
  expect(isAbsolutePath("C:app.db", windows)).toBe(false);
  // 没有盘符：相对于当前盘
  expect(isAbsolutePath("/data/app.db", windows)).toBe(false);
  expect(isAbsolutePath("", windows)).toBe(false);
});

test("macOS：以 / 开头才是绝对路径", () => {
  const windows = false;
  expect(isAbsolutePath("/Users/me/app.db", windows)).toBe(true);
  expect(isAbsolutePath("app.db", windows)).toBe(false);
  expect(isAbsolutePath("C:\\data\\app.db", windows)).toBe(false);
  expect(isAbsolutePath("", windows)).toBe(false);
});

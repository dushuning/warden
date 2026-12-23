// 拖动排序里“松手该落在第几位”的判断：越过别的行的中线才换。
import { expect, test } from "vitest";
import { autoScrollStep, dropIndex } from "../src/ui/List";

test("边缘越过别的行的中线才换位，一次可以越过好几行", () => {
  const tops = [0, 20, 40, 60];
  const heights = [20, 20, 20, 20];
  // 第 1 行（20～40）往下拖：下边缘越过第 2 行的中线（50）就到第 2 位
  expect(dropIndex(tops, heights, 1, 9)).toBe(1);
  expect(dropIndex(tops, heights, 1, 11)).toBe(2);
  expect(dropIndex(tops, heights, 1, 31)).toBe(3);
  // 往上拖：上边缘越过第 0 行的中线（10）
  expect(dropIndex(tops, heights, 1, -11)).toBe(0);
  // 恰好在中线上不换，避免在边界来回抖
  expect(dropIndex(tops, heights, 1, 10)).toBe(1);
  expect(dropIndex(tops, heights, 1, -10)).toBe(1);
});

test("拖到头一定能落进第一位和最后一位；行高不一样时按各自的中线算", () => {
  // 拖到头：下边缘贴着最后一行的底
  expect(dropIndex([0, 20, 40], [20, 20, 20], 0, 40)).toBe(2);
  expect(dropIndex([0, 20, 40], [20, 20, 20], 2, -40)).toBe(0);
  expect(dropIndex([0, 20, 40], [20, 20, 20], 0, -500)).toBe(0);
  // 第 0 行高 20，第 1 行高 60（中线 50）：下边缘要拖过 50
  expect(dropIndex([0, 20, 80], [20, 60, 20], 0, 29)).toBe(0);
  expect(dropIndex([0, 20, 80], [20, 60, 20], 0, 31)).toBe(1);
});

test("拖到可见区域上下边缘附近才自动滚动，方向跟着边缘走", () => {
  const [top, bottom] = [100, 600];
  expect(autoScrollStep(top, bottom, 350)).toBe(0);
  expect(autoScrollStep(top, bottom, 110)).toBeLessThan(0);
  expect(autoScrollStep(top, bottom, 590)).toBeGreaterThan(0);
  // 拖出区域之外也继续朝那个方向滚
  expect(autoScrollStep(top, bottom, 20)).toBeLessThan(0);
  expect(autoScrollStep(top, bottom, 900)).toBeGreaterThan(0);
});

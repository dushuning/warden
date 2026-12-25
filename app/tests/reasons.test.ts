// 网关给的“原因”怎么变成界面上的句子，以及中文词条有没有跟上网关的清单。
import { expect, test, vi } from "vitest";
import catalog from "../src/lib/reasons/catalog.json";
import zh from "../src/lib/reasons/zh.json";
import { actorName, reasonOf, reasonText } from "../src/lib/reasons";

const PLACEHOLDER = /\{([a-z_]+)\}/g;
const placeholders = (template: string) =>
  [...template.replace(/\{\{|\}\}/g, "").matchAll(PLACEHOLDER)].map((m) => m[1]);

test("网关清单里的每个原因都有中文词条，词条只用网关真的会给的参数", () => {
  const templates: Record<string, string> = zh;
  const missing = catalog.filter((entry) => templates[entry.code] === undefined);
  expect(missing.map((entry) => entry.code)).toEqual([]);
  const strangers = catalog.flatMap((entry) =>
    placeholders(templates[entry.code])
      .filter((name) => !entry.params.includes(name))
      .map((name) => `${entry.code}.${name}`),
  );
  expect(strangers).toEqual([]);
  // 反过来：清单里已经没有的代码，词条也该删掉，免得越积越多
  const known = new Set(catalog.map((entry) => entry.code));
  expect(Object.keys(templates).filter((code) => !known.has(code))).toEqual([]);
});

test("中文界面按代码和参数出句子，不用网关的英文", () => {
  expect(
    reasonText(
      "command_not_allowed",
      { command: "rm" },
      "The command rm is not in the allowlist of this connection",
    ),
  ).toBe("命令 rm 不在连接的允许名单中");
  // 数字和列表各按自己的样子填进去
  expect(reasonText("token_busy", { limit: 2 }, "…")).toBe(
    "此令牌已有 2 个请求执行中，请等待完成后重试",
  );
  expect(reasonText("http_method", { allowed: ["GET", "HEAD"] }, "…")).toBe(
    "不支持的 HTTP 方法（可用 GET、HEAD）",
  );
  expect(reasonOf({ code: "connection_ok", params: {}, message: "Connected successfully" })).toBe(
    "连接成功",
  );
});

test("模板里成对的花括号是字面量，不是参数", () => {
  expect(reasonText("http_query_shape", {}, "…")).toBe('query 需要是对象，如 {"limit":10}');
});

test("网关把字段名和选项当作术语给出，界面换成自己的叫法", () => {
  expect(
    reasonText("event_rules_changed", { fields: ["read-only", "denied paths"] }, "…"),
  ).toBe("修改访问规则：只读、禁止路径");
  expect(reasonText("event_auto_lock_changed", { from: "never", to: "sleep" }, "…")).toBe(
    "自动锁定：从不 → 睡眠时",
  );
  // 只有声明过的参数才当术语：数据库原文里出现同样的词不能被改掉
  expect(reasonText("remote_failure", { detail: "never" }, "never")).toBe("never");
});

test("没有代码的旧记录、界面还不认识的代码，都原样显示网关给的文字", () => {
  expect(reasonText(null, null, "只读连接不允许写操作")).toBe("只读连接不允许写操作");
  expect(reasonText("from_a_newer_gateway", { x: 1 }, "Something new happened")).toBe(
    "Something new happened",
  );
  expect(reasonOf(null)).toBe("");
});

test("操作者：网关起的两个固定名字和旧记录里的中文名都认；令牌的名字不动", () => {
  expect(actorName("Administrator", null)).toBe("管理员");
  expect(actorName("管理员", null)).toBe("管理员");
  expect(actorName("Gateway", undefined)).toBe("网关");
  // 用户完全可以把令牌起名叫 Gateway
  expect(actorName("Gateway", "token-1")).toBe("Gateway");
  expect(actorName("Cursor · 业务开发", "token-2")).toBe("Cursor · 业务开发");
});

test("英文界面：文案是英文那一份，原因直接用网关的英文", async () => {
  localStorage.setItem("language", "en");
  vi.resetModules();
  try {
    const messages = await import("../src/lib/messages");
    expect(messages.unlockMessages).not.toBe(undefined);
    expect(messages.settingsMessages.languageRow).toBe("Language");
    const english = await import("../src/lib/reasons");
    expect(
      english.reasonText(
        "command_not_allowed",
        { command: "rm" },
        "The command rm is not in the allowlist of this connection",
      ),
    ).toBe("The command rm is not in the allowlist of this connection");
    expect(english.actorName("管理员", null)).toBe("Administrator");
  } finally {
    localStorage.setItem("language", "zh");
    vi.resetModules();
  }
});

test("跟随系统：系统语言是中文用中文，其余一律英文", async () => {
  const system = vi.spyOn(navigator, "language", "get");
  localStorage.setItem("language", "system");
  try {
    for (const [locale, expected] of [
      ["zh-CN", "zh"],
      ["zh-TW", "zh"],
      ["en-US", "en"],
      ["ja-JP", "en"],
    ] as const) {
      system.mockReturnValue(locale);
      vi.resetModules();
      expect((await import("../src/lib/language")).LANGUAGE).toBe(expected);
    }
  } finally {
    system.mockRestore();
    localStorage.setItem("language", "zh");
    vi.resetModules();
  }
});

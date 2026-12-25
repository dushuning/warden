// 把网关给的“原因”显示成当前语言的句子。
// 网关不为人写句子：每个结果是一个原因代码、几个参数和一句英文（见 rust/src/reasons.rs）。
// 英文界面直接用那句英文；中文界面按代码查 reasons/zh.json 里的模板，把参数填进去。
// 查不到模板（比如网关比界面新）就退回那句英文，而不是显示一个光秃秃的代码。
import { LANGUAGE } from "./language";
import { auditMessages as am, uiMessages as ui } from "./messages";
import zhTemplates from "./reasons/zh.json";

/** 网关在成功结果里附带的原因（提醒、测试结果、单项错误）。 */
export interface Reason {
  code: string;
  params?: Record<string, unknown> | null;
  message: string;
}

const TEMPLATES: Record<string, string> = zhTemplates;
/** 这些参数的值是网关给的英文术语（见 uiMessages.terms），显示前要换成界面的叫法。 */
const TERM_PARAMS: Record<string, readonly string[]> = {
  event_rules_changed: ["fields"],
  event_auto_lock_changed: ["from", "to"],
};
/** 模板沿用 Rust 的写法：{name} 是参数，{{ 和 }} 是字面的花括号。 */
const PLACEHOLDER = /\{\{|\}\}|\{([a-z_]+)\}/g;

function shown(value: unknown, asTerm: boolean): string {
  if (Array.isArray(value))
    return value.map((item) => shown(item, asTerm)).join(ui.listSeparator);
  const text = value == null ? "" : String(value);
  return asTerm ? (ui.terms[text] ?? text) : text;
}

/** 一条原因在当前语言下的句子。code 为空（旧记录、非网关的错误）时原样返回 message。 */
export function reasonText(
  code: string | null | undefined,
  params: Record<string, unknown> | null | undefined,
  message: string | null | undefined,
): string {
  const fallback = message ?? "";
  if (!code || LANGUAGE === "en") return fallback;
  const template = TEMPLATES[code];
  if (template === undefined) return fallback;
  const terms = TERM_PARAMS[code] ?? [];
  return template.replace(PLACEHOLDER, (match, name: string | undefined) => {
    if (match === "{{") return "{";
    if (match === "}}") return "}";
    return shown(params?.[name!], terms.includes(name!));
  });
}

export const reasonOf = (reason: Reason | null | undefined) =>
  reason ? reasonText(reason.code, reason.params, reason.message) : "";

/** 网关给管理员和它自己起的固定名字，以及这两个名字在旧记录里的中文写法。 */
const ACTOR_NAMES: Record<string, () => string> = {
  Administrator: () => am.actorAdmin,
  管理员: () => am.actorAdmin,
  Gateway: () => am.actorGateway,
  网关: () => am.actorGateway,
};

/**
 * 审计里“是谁做的”。令牌的名字是用户起的，原样显示；只有不属于任何令牌的记录
 * 才可能是网关起的那两个固定名字（否则一个恰好叫 Gateway 的令牌会被改名）。
 */
export const actorName = (client: string, tokenId: string | null | undefined) =>
  tokenId ? client : (ACTOR_NAMES[client]?.() ?? client);

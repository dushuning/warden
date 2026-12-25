// 界面语言：跟随系统 / 中文 / English。选择存在界面自己的本地存储里，和外观一样：
// 没解锁时的锁屏也要按它显示，而且网关不需要知道用户读哪种语言。
// 语言在启动时定下来，之后不变：文案是模块加载时取的常量，换语言就整页重新加载。

export type Language = "zh" | "en";
export type LanguageChoice = "system" | Language;

const STORAGE_KEY = "language";
const CHOICES: readonly LanguageChoice[] = ["system", "zh", "en"];
/** 系统语言以它开头的算中文（zh-CN、zh-TW、zh-Hans…），其余一律英文。 */
const CHINESE_PREFIX = "zh";

function savedChoice(): LanguageChoice {
  try {
    const saved = localStorage.getItem(STORAGE_KEY) as LanguageChoice | null;
    if (saved && CHOICES.includes(saved)) return saved;
  } catch (e) {
    console.warn("[language] load_failed", (e as Error).message);
  }
  return "system";
}

const systemLanguage = (): Language =>
  navigator.language?.toLowerCase().startsWith(CHINESE_PREFIX) ? "zh" : "en";

/** 用户选的那一项（可能是“跟随系统”）。 */
export const LANGUAGE_CHOICE: LanguageChoice = savedChoice();
/** 实际生效的语言。 */
export const LANGUAGE: Language =
  LANGUAGE_CHOICE === "system" ? systemLanguage() : LANGUAGE_CHOICE;

/**
 * 同一个意思，英文比中文占的宽度多得多（“全部环境”四个字，“All environments”十六个字符）。
 * 固定宽度的控件按语言各给一个值，集中从这里取，组件里不各自判断语言。
 */
export const byLanguage = <T,>(zh: T, en: T): T => (LANGUAGE === "en" ? en : zh);

/** 让辅助技术和浏览器的断字、字体回退按正确的语言处理。 */
export function applyDocumentLanguage() {
  document.documentElement.lang = LANGUAGE === "zh" ? "zh-CN" : "en";
}

/** 保存选择并重新加载页面。网关在界面壳的进程里，不受影响；解锁状态由网关保持。 */
export function setLanguageChoice(choice: LanguageChoice) {
  if (choice === LANGUAGE_CHOICE) return;
  try {
    localStorage.setItem(STORAGE_KEY, choice);
  } catch (e) {
    console.warn("[language] save_failed", (e as Error).message);
    return;
  }
  location.reload();
}

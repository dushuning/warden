// NSH 测试接口的适配层：旧界面的行为测试（desktop/tests/*.test.tsx）是用 NSH 的 open / app.press /
// app.waitFor 等写的。这里在 vitest + jsdom 上提供同样的接口，旧用例的步骤和断言可以原样搬过来，
// 只需要把“打开哪个夹具入口”换成夹具函数。请求全部由替身回答，不起网关、不碰任何保险箱。
import { fireEvent, render } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { gateway, type Call } from "./fakeGateway";
import { desktop } from "./harness";

export { test } from "vitest";

export interface StubRequest {
  method: string;
  url: string;
  body?: string;
}
interface StubResponse {
  status: number;
  body?: unknown;
}
type Stub = StubResponse | ((request: StubRequest) => StubResponse | Promise<StubResponse>);
/** 旧夹具里替换 globalThis.fetch 的写法：(url, init) => { ok, status?, json() }。 */
type FetchDouble = (
  url: string,
  init?: { method?: string; body?: string },
) => Promise<{ ok: boolean; status?: number; json: () => Promise<unknown> }>;

export interface FixtureContext {
  /** 对应旧夹具里的 host.params。 */
  params: Record<string, unknown>;
  /** 对应旧夹具里给 globalThis.fetch 赋值。 */
  setFetch(double: FetchDouble): void;
}
export type Fixture = (context: FixtureContext) => () => JSX.Element;

interface OpenOptions {
  network?: Record<string, Stub>;
  host?: { params?: Record<string, unknown> };
  // 窗口尺寸、平台等只对原生宿主有意义，这里接受但不使用。
  [other: string]: unknown;
}
interface DialogInfo {
  title: string;
  message: string;
  description: string;
  buttons: string[];
}

const ORIGIN = "http://127.0.0.1:7799";
const POLL_MS = 10;
const DEFAULT_TIMEOUT_MS = 3000;
const HTTP_OK = 200;
const HTTP_ERROR = 500;
const NTH = / >> nth=(\d+)$/;
const KEYS: Record<string, string> = { escape: "Escape", enter: "Enter", tab: "Tab" };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 元素自己的文字（不含子元素里的）。原样保留首尾空格：诊断报告靠缩进表示层级，旧用例会核对它。 */
function ownText(element: Element): string | null {
  const texts = Array.from(element.childNodes).filter((node) => node.nodeType === Node.TEXT_NODE);
  if (!texts.length) return null;
  const text = texts.map((node) => node.textContent ?? "").join("");
  return text.trim() ? text : null;
}
function screenTexts(): string[] {
  const result: string[] = [];
  for (const element of Array.from(document.body.querySelectorAll("*"))) {
    const text = ownText(element);
    if (text) result.push(text);
    const placeholder = element.getAttribute("placeholder");
    if (placeholder) result.push(placeholder);
  }
  return result;
}

function findAll(selector: string): HTMLElement[] {
  const nth = selector.match(NTH);
  const plain = selector.replace(NTH, "");
  const [kind, ...rest] = plain.split(":");
  const wanted = rest.join(":");
  const all = Array.from(document.body.querySelectorAll<HTMLElement>("*"));
  const found =
    kind === "label"
      ? all.filter((element) => element.getAttribute("aria-label") === wanted)
      : all.filter(
          (element) =>
            ownText(element)?.trim() === wanted.trim() ||
            element.getAttribute("placeholder") === wanted,
        );
  return nth ? found.slice(Number(nth[1]), Number(nth[1]) + 1) : found;
}
function find(selector: string): HTMLElement {
  const element = findAll(selector)[0];
  if (!element) throw new Error(`界面上找不到 ${selector}；当前文字：${screenTexts().slice(0, 40).join(" | ")}`);
  return element;
}
const EDITABLE = "input, textarea";
/**
 * 输入类操作的目标。同一段文字可能既是字段标题又是输入框的占位文字（比如「主密码」），
 * 原生宿主里输入只会落到输入框上，所以有输入框时优先取它。
 */
const field = (selector: string) =>
  (findAll(selector).find((element) => element.matches(EDITABLE)) ?? find(selector)) as HTMLInputElement;
/** 下拉选项在 mousedown 时就选中（等到 click 时弹出层可能已经收起），点它要发 mousedown。 */
const isOption = (element: HTMLElement) => element.closest('[role="option"]') !== null;
/** 旧用例有的把回复体写成 JSON 文本：原生宿主按 HTTP 回复处理，界面拿到的是解析后的值。 */
function parsedBody(body: unknown): unknown {
  if (typeof body !== "string") return body;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}
/** 文字选中的可能是按钮里的文字：是否可用要看它所在的控件。 */
function control(selector: string): HTMLButtonElement | HTMLInputElement {
  const element = find(selector);
  return (element.closest("button, input, textarea") ?? element) as HTMLButtonElement;
}

function installNetwork(options: OpenOptions, fetchDouble: () => FetchDouble | undefined) {
  gateway.handler = async (call: Call) => {
    const request: StubRequest = {
      method: call.method,
      url: `${ORIGIN}${call.path}`,
      body: call.body === undefined ? undefined : JSON.stringify(call.body),
    };
    const double = fetchDouble();
    if (double) {
      // 夹具里抛出的错误相当于网络断开；交给通道替身按“连不上网关”处理。
      const response = await double(request.url, { method: call.method, body: request.body });
      return {
        status: response.ok ? HTTP_OK : (response.status ?? HTTP_ERROR),
        body: await response.json(),
      };
    }
    const stub = options.network?.[`${call.method} *`] ?? options.network?.["*"];
    if (stub === undefined) return undefined;
    const response = typeof stub === "function" ? await stub(request) : stub;
    return { status: response.status, body: parsedBody(response.body) };
  };
}

export async function open(fixture: Fixture, options: OpenOptions = {}) {
  gateway.reset({ unlocked: true, loggedIn: true });
  let fetchDouble: FetchDouble | undefined;
  installNetwork(options, () => fetchDouble);
  const root = fixture({
    params: options.host?.params ?? {},
    setFetch: (double) => {
      fetchDouble = double;
    },
  });
  render(root);
  // 让挂载时发出的请求先回来，和原生宿主里“打开后界面已就绪”一致。
  await sleep(0);

  const app = {
    press: async (selector: string) => {
      const target = find(selector);
      if (isOption(target)) fireEvent.mouseDown(target);
      else fireEvent.click(target);
      await sleep(0);
    },
    /** 追加输入：分几次输入可以验证输入框没有在中途被重建。 */
    type: async (selector: string, text: string) => {
      const input = field(selector);
      fireEvent.input(input, { target: { value: input.value + text } });
      await sleep(0);
    },
    clear: async (selector: string) => {
      fireEvent.input(field(selector), { target: { value: "" } });
      await sleep(0);
    },
    value: (selector: string) => field(selector).value,
    shows: (selector: string) => findAll(selector).length > 0,
    enabled: (selector: string) => {
      const element = control(selector) as HTMLInputElement;
      return !element.disabled && !element.readOnly;
    },
    texts: screenTexts,
    waitFor: async (selector: string, wait: { timeout?: number } = {}) => {
      const deadline = Date.now() + Math.min(wait.timeout ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
      while (!findAll(selector).length) {
        if (Date.now() > deadline) find(selector);
        await sleep(POLL_MS);
      }
    },
    waitUntil: async (check: () => unknown, wait: { timeout?: number } = {}) => {
      const deadline = Date.now() + (wait.timeout ?? DEFAULT_TIMEOUT_MS);
      while (!(await check())) {
        if (Date.now() > deadline) throw new Error(`等待的条件一直没有满足：${check}`);
        await sleep(POLL_MS);
      }
    },
    wait: sleep,
    requests: (): StubRequest[] =>
      gateway.calls.map((call) => ({
        method: call.method,
        url: `${ORIGIN}${call.path}`,
        body: call.body === undefined ? undefined : JSON.stringify(call.body),
      })),
    chooseMenuItem: async (label: string) => {
      const item = desktop.menu?.find((entry) => entry.label === label);
      if (!item) throw new Error(`菜单里没有「${label}」：${desktop.menu?.map((entry) => entry.label)}`);
      if (item.disabled) throw new Error(`菜单项「${label}」是禁用的`);
      desktop.menu = null;
      item.onSelect?.();
      await sleep(0);
    },
    menu: () => desktop.menu?.map((entry) => ({ label: entry.label, disabled: !!entry.disabled })),
    closeMenu: async () => {
      desktop.menu = null;
    },
    /** 处理函数返回要点的按钮文字；返回 null 表示这个对话框不归它管（按取消处理）。 */
    onDialog: (handler: (dialog: DialogInfo) => string | null) => {
      desktop.answer = (asked) => {
        const buttons = [asked.cancelLabel ?? "取消", asked.okLabel ?? "确定"];
        const chosen = handler({
          title: asked.title,
          message: asked.message,
          description: asked.message,
          buttons,
        });
        return chosen !== null && chosen === buttons[1];
      };
    },
    keyboard: {
      press: async (combo: string) => {
        const parts = combo.toLowerCase().split("+");
        const key = parts[parts.length - 1];
        fireEvent.keyDown(document.activeElement ?? document.body, {
          key: KEYS[key] ?? key,
          // 测试环境按 macOS 处理：mod 是 ⌘。
          metaKey: parts.includes("mod"),
          bubbles: true,
        });
        await sleep(0);
      },
    },
    // 截图和滚动只对原生宿主有意义。
    screenshot: async (_path?: string) => undefined,
    scroll: async (..._args: unknown[]) => undefined,
  };
  return app;
}
export type App = Awaited<ReturnType<typeof open>>;

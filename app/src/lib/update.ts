// 升级：有没有新版本、要不要自动检查、下载安装的进度。真正的检查、下载、验签和安装都在
// Rust 侧（src-tauri/src/update.rs），页面只发起和显示，不传版本号和下载地址。
// 只有用户点了“立即升级”才会下载安装；自动的只有“查一下有没有新版本”这一步。
import {
  openReleasesPage,
  updateCheck,
  updateInstall,
  updateProgress,
  type UpdateProgress,
  type UpdateStatus,
} from "./bridge";
import type { Language } from "./language";
import { signal } from "./reactive";

const STORAGE_KEY = "autoUpdateCheck";
const DISABLED = "off";
/** 自动检查的间隔：一天一次足够及时，也不至于频繁联网。 */
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** 启动后稍等再查：让网关先起来，启动时不抢网络和界面。 */
const FIRST_CHECK_DELAY_MS = 10_000;
/** 下载和安装期间多久问一次进度。 */
const PROGRESS_POLL_MS = 500;

/** 上一次检查的结果；从没查成过是 null。 */
export const updateStatus = signal<UpdateStatus | null>(null);
/** 用户主动检查时的状态；自动检查失败不显示，免得没联网时反复打扰。 */
export const updateChecking = signal(false);
export const updateCheckFailed = signal(false);
/** 下载和安装的进度；没在进行时是 null。 */
export const updateRunning = signal<UpdateProgress | null>(null);
/** 升级弹窗是否打开。侧栏的提醒和设置页的按钮都打开同一个弹窗。 */
export const updateDialogOpen = signal(false);

function savedAutoCheck(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) !== DISABLED;
  } catch {
    return true;
  }
}
/** 是否自动检查更新。默认开；这是 Warden 唯一一处自己主动联网的地方，所以可以关。 */
export const autoUpdateCheck = signal(savedAutoCheck());

export function setAutoUpdateCheck(enabled: boolean) {
  autoUpdateCheck.set(enabled);
  try {
    if (enabled) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, DISABLED);
  } catch (e) {
    console.warn("[update] save_failed", (e as Error).message);
  }
}

// Manual checks join an automatic check already in flight.
let checking: Promise<void> | undefined;
export const checkInFlight = signal(false);
export function checkForUpdate(manual = false): Promise<void> {
  if (isInstalling()) return Promise.resolve();
  if (manual) {
    updateChecking.set(true);
    updateCheckFailed.set(false);
  }
  if (!checking) {
    checkInFlight.set(true);
    checking = updateCheck().then((status) => {
      updateStatus.set(status);
      updateCheckFailed.set(false);
    }).catch((error) => {
      console.warn("[update] check_failed", String(error));
      if (updateChecking()) updateCheckFailed.set(true);
    }).finally(() => {
      checking = undefined;
      checkInFlight.set(false);
      updateChecking.set(false);
    });
  }
  return checking;
}

let timer: ReturnType<typeof setInterval> | undefined;
/** 启动时调用一次：之后按间隔自动检查，前提是开关开着。 */
export function startUpdateChecks() {
  if (timer !== undefined) return;
  const tick = () => {
    if (autoUpdateCheck()) void checkForUpdate();
  };
  setTimeout(tick, FIRST_CHECK_DELAY_MS);
  timer = setInterval(tick, CHECK_INTERVAL_MS);
}

/** 连续几次读不到进度才提示“暂时无法读取”。升级成功时应用会退出重开，通道必然断一下，不该为这一下提示。 */
const PROGRESS_LOST_AFTER_FAILURES = 2;
/** 连续读不到这么多次就不再自己重试，留给弹窗里的“重试”。每次失败后等待时间翻倍。 */
const PROGRESS_MAX_FAILURES = 4;
const PROGRESS_BACKOFF_BASE = 2;
export const progressLost = signal(false);
const isInstalling = () => ["downloading", "installing"].includes(updateRunning()?.phase ?? "");
let observer = 0;

/** 同一时间只有一轮在读进度（新的一轮让旧的作废）。读不到进度不等于安装失败：安装在 Rust 侧继续。 */
export function observeProgress() {
  const mine = ++observer;
  progressLost.set(false);
  let failures = 0;
  async function poll() {
    if (mine !== observer || !isInstalling()) return;
    try {
      const progress = await updateProgress();
      if (mine !== observer || !isInstalling()) return;
      failures = 0;
      progressLost.set(false);
      updateRunning.set(progress.phase === "idle" ? null : progress);
    } catch {
      if (mine !== observer || !isInstalling()) return;
      failures++;
      if (failures >= PROGRESS_LOST_AFTER_FAILURES) progressLost.set(true);
      if (failures >= PROGRESS_MAX_FAILURES) return;
    }
    if (isInstalling()) setTimeout(poll, PROGRESS_POLL_MS * PROGRESS_BACKOFF_BASE ** failures);
  }
  setTimeout(poll, PROGRESS_POLL_MS);
}

export async function installUpdate(): Promise<void> {
  if (isInstalling() || checking) return;
  progressLost.set(false);
  updateRunning.set({ phase: "downloading", downloaded: 0, total: null, error: null });
  try {
    await updateInstall();
    observeProgress();
  } catch (e) {
    updateRunning.set({ phase: "failed", downloaded: 0, total: null, error: String(e) });
  }
}

/** 段落之间以空行分隔。 */
const PARAGRAPH_BREAK = /\n\s*\n/;
/** 含有汉字的段落算中文，其余算英文。 */
const HAN = /\p{Script=Han}/u;

/**
 * 更新说明里读者看得懂的那几段。发布时的说明是同一段话中文、英文各写一遍（见 CLAUDE.md 的“升级”一节），
 * 全部显示等于每句话读两遍。按内容而不是按先后顺序来认语言：这样写的时候不用记谁在前，
 * 只有一种语言的说明（或者认不出来的）也照样原样显示，不会变成空白。
 */
export function notesFor(notes: string, language: Language): string {
  const paragraphs = notes.trim().split(PARAGRAPH_BREAK);
  const mine = paragraphs.filter((text) => HAN.test(text) === (language === "zh"));
  return (mine.length ? mine : paragraphs).join("\n\n");
}

export const openDownloadPage = () =>
  openReleasesPage().catch((e) => console.warn("[update] open_page_failed", String(e)));

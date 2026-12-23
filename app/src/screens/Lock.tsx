// 锁屏：首次使用设置主密码；之后每次启动输入主密码解锁。
// 样子照 macOS 登录/钥匙串那类系统界面：居中、克制、一个标识 + 一句话 + 一个输入框。
import { Show } from "solid-js";
import { admin } from "../lib/api";
import {
  shellMessages as sm,
  uiMessages as ui,
  unlockMessages as um,
} from "../lib/messages";
import { IS_WINDOWS, TITLEBAR_INSET } from "../lib/platform";
import { computed, effect, signal } from "../lib/reactive";
import { loadAll, lockReason, refreshStatus, retryLoadAll, status, toast } from "../lib/store";
import { BrandMark } from "../ui/BrandMark";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { Input, type InputRef } from "../ui/Input";
import { DANGER_TEXT, WARNING_TEXT, WINDOW_BG } from "../ui/theme";
import { Text, View } from "../ui/View";

// 与网关 vault.setup 的校验一致；这里先拦一道，免得提交才知道
const MIN_PASSWORD_LENGTH = 8;
// 顶部留给拖动窗口的高度比系统标题栏略高；合计 48，与 NSH 版的拖拽区一致。
const DRAG_STRIP_EXTRA = 10;

export function Lock() {
  const password = signal("");
  const password2 = signal("");
  const busy = signal(false);
  const remember = signal(true);
  const keychainBusy = signal(false);
  const error = signal("");
  // 每次被网关拒绝（多半是密码不对）加一，输入区据此重放一次轻晃。
  const shake = signal(0);
  let second: InputRef | undefined;

  // 健康轮询每 5 秒把 status 换成新对象；这里只取用到的三个布尔值，值没变就不触发任何更新，
  // 正在输入的确认框不会被打断（NSH 版修过的问题，见《开发记录》“首次设置时确认框丢焦点”）。
  const initialized = computed(() => status()?.initialized ?? false);
  const keychainSaved = computed(() => status()?.keychainSaved ?? false);
  const keychainSupported = computed(() => status()?.keychainSupported ?? false);

  /** 进主界面之前先把各页数据拉齐，免得主界面先闪一下"还没有连接"。 */
  async function enter() {
    password.set("");
    password2.set("");
    // 走到这里保险箱已经解锁了。列表没读到不是“解锁失败”：照样进主界面，说清楚并在后台补拉，
    // 而不是落进调用方的错误处理、像密码不对一样晃一下。
    try {
      await loadAll();
    } catch {
      console.warn("[lock] initial_load_failed");
      toast(um.loadFailed, "error");
      void retryLoadAll();
    }
    await refreshStatus();
  }

  async function submit() {
    if (busy()) return;
    error.set("");
    if (!initialized()) {
      if (password().length < MIN_PASSWORD_LENGTH)
        return error.set(ui.passwordTooShort(MIN_PASSWORD_LENGTH));
      if (password() !== password2()) return error.set(ui.passwordMismatch);
    }
    busy.set(true);
    try {
      const saveToKeychain = keychainSupported() && remember();
      const result = initialized()
        ? await admin.unlock(password(), saveToKeychain)
        : await admin.setup(password(), saveToKeychain);
      if (result.warning) toast(result.warning, "error");
      console.log("[lock] vault_opened", { firstSetup: !initialized() });
      await enter();
    } catch (e) {
      error.set((e as Error).message);
      shake.update((count) => count + 1);
    } finally {
      busy.set(false);
    }
  }

  /** 只有这个明确的点击会触发系统的钥匙串确认，页面不会自己去要。 */
  async function unlockKeychain() {
    if (busy()) return;
    error.set("");
    busy.set(true);
    keychainBusy.set(true);
    try {
      await admin.unlockKeychain();
      console.log("[lock] vault_opened", { keychain: true });
      await enter();
    } catch (e) {
      error.set((e as Error).message);
    } finally {
      busy.set(false);
      keychainBusy.set(false);
    }
  }

  return (
    <View class={`flex-1 ${WINDOW_BG}`}>
      {/* 独立拖拽区避开表单控件，也为系统红绿灯保留空间。 */}
      <View
        windowDrag
        class="shrink-0"
        style={{ height: `${TITLEBAR_INSET + DRAG_STRIP_EXTRA}px` }}
      />
      <View class="flex-1 items-center justify-center px-4 pb-12">
        <View class="anim-page w-[320px] items-center gap-4 py-7">
          <BrandMark size="lg" animated />
          <View class="items-center gap-1">
            <Text class="text-[22px] font-semibold text-card-foreground">{sm.appName}</Text>
            <Text class="text-[13px] text-muted-foreground">
              {initialized() ? sm.unlockPrompt : sm.setupPrompt}
            </Text>
          </View>
          <Show when={lockReason()}>
            {/* 只说一句“为什么回到了这里”；再跟一段说明就和它重复了。 */}
            <Text class={`text-xs leading-5 ${WARNING_TEXT}`}>{lockReason()}</Text>
          </Show>
          <View
            class="w-full gap-3"
            ref={(node: HTMLDivElement) => {
              // 重放动画要先摘掉类名、等浏览器结算一次样式，再加回来。
              effect(() => {
                if (!shake()) return;
                node.classList.remove("anim-shake");
                void node.offsetWidth;
                node.classList.add("anim-shake");
              });
            }}
          >
            <Show when={initialized() && keychainSaved()}>
              <Button class="h-9 w-full rounded-md" disabled={busy()} onPress={unlockKeychain}>
                {keychainBusy() ? um.confirming : um.keychain}
              </Button>
            </Show>
            <View class="flex-row">
              <Input
                value={password()}
                onChange={(value) => {
                  password.set(value);
                  error.set("");
                }}
                disabled={busy()}
                masked
                focusHalo
                autoFocus
                placeholder={
                  initialized()
                    ? ui.masterPassword
                    : sm.newPasswordPlaceholder(MIN_PASSWORD_LENGTH)
                }
                onSubmit={() => (initialized() ? submit() : second?.focus())}
              />
            </View>
            <Show when={!initialized()}>
              <View class="flex-row">
                <Input
                  ref={(node) => (second = node)}
                  value={password2()}
                  onChange={(value) => {
                    password2.set(value);
                    error.set("");
                  }}
                  disabled={busy()}
                  masked
                  focusHalo
                  placeholder={sm.confirmPlaceholder}
                  onSubmit={submit}
                />
              </View>
            </Show>
            <Show when={error()}>
              <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>{error()}</Text>
            </Show>
            <Show when={keychainSupported()}>
              <View class="gap-1">
                <Checkbox
                  label={um.remember}
                  checked={remember()}
                  disabled={busy()}
                  onChange={(value) => remember.set(value)}
                />
                <Text class="pl-6 text-xs leading-4 text-muted-foreground">{um.rememberHint}</Text>
              </View>
            </Show>
            <Button
              variant={initialized() && keychainSaved() ? "secondary" : "primary"}
              class="h-9 w-full rounded-md"
              disabled={busy()}
              onPress={submit}
            >
              {busy() && !keychainBusy() ? sm.busy : initialized() ? sm.unlock : sm.createVault}
            </Button>
          </View>
          {/* 首次设置时这句是警示（忘记无法找回），用警告色 */}
          <Text
            class={`text-center text-xs leading-4 ${initialized() ? "text-muted-foreground" : WARNING_TEXT}`}
          >
            {initialized()
              ? um.manualHint
              : IS_WINDOWS
                ? um.initialHintWithoutKeychain
                : um.initialHint}
          </Text>
        </View>
      </View>
    </View>
  );
}

// Warden 桌面界面入口：等进程内的网关就绪 → 锁屏 / 主界面。
import { Match, onCleanup, onMount, Show, Switch } from "solid-js";
import { setAuthLostHandler } from "./lib/api";
import { gatewayInfo, gatewayRetry, openGatewayLog } from "./lib/bridge";
import { setGatewayPort } from "./lib/gateway";
import { shellMessages as sm, uiMessages as ui } from "./lib/messages";
import { TITLEBAR_INSET } from "./lib/platform";
import { signal } from "./lib/reactive";
import {
  gatewayHealth,
  gatewayPort,
  markGatewayOffline,
  ready,
  refreshStatus,
  toast,
} from "./lib/store";
import { Lock } from "./screens/Lock";
import { Shell } from "./screens/Shell";
import { Approvals } from "./ui/Approvals";
import { Button } from "./ui/Button";
import { ConfirmDialog } from "./ui/ConfirmDialog";
import { SEPARATOR, WARNING_TEXT, WINDOW_BG } from "./ui/theme";
import { Toasts } from "./ui/Toasts";
import { TooltipLayer } from "./ui/Tooltip";
import { Text, View } from "./ui/View";

const HEALTH_INTERVAL_MS = 5000;
// 没有浮动窗口按钮的平台上，横幅顶部的常规留白。
const BANNER_MIN_TOP = 12;
// 网关冷启动通常在 1 秒内；给 10 秒是为慢机器留余量。
const READY_POLL_MS = 250;
const READY_POLL_MAX = 40;
// 两种常见的启动失败换成能照着做的说明。端口被占是系统报的，只有错误原文可认；
// 数据目录已有网关在运行是网关自己报的，按原因代码认。
const PORT_BUSY_MARKERS = ["Address already in use", "os error 48", "os error 10048"];
const DATA_DIR_BUSY_CODE = "gateway_already_running";

type Phase = "starting" | "ready" | "error";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function describeFailure(reason: string, code: string | null | undefined, port: number): string {
  if (PORT_BUSY_MARKERS.some((marker) => reason.includes(marker))) return sm.portBusy(port);
  if (code === DATA_DIR_BUSY_CODE) return sm.dataDirBusy;
  return sm.startFailed(reason);
}

export function App() {
  const phase = signal<Phase>("starting");
  const message = signal<string>(ui.starting);
  let probing = false;
  let starting = false;

  const fail = (text: string) => {
    console.error("[app] start_failed", text);
    phase.set("error");
    message.set(text);
  };

  /** 网关线程已经退出时返回给人看的原因；还在运行返回 null。 */
  async function gatewayFailure(): Promise<string | null> {
    const info = await gatewayInfo();
    gatewayPort.set(info.port);
    setGatewayPort(info.port);
    return info.failure ? describeFailure(info.failure, info.failureCode, info.port) : null;
  }

  async function start() {
    if (starting) return;
    starting = true;
    phase.set("starting");
    message.set(ui.starting);
    try {
      for (let attempt = 0; attempt < READY_POLL_MAX; attempt++) {
        // 先问网关线程死没死：端口上即使有回应，也可能是别的网关（比如旧版 Warden），
        // 不能把它当成自己的来显示。
        const failure = await gatewayFailure();
        if (failure) return fail(failure);
        try {
          await refreshStatus();
          phase.set("ready");
          return;
        } catch {
          await sleep(READY_POLL_MS);
        }
      }
      fail(sm.startTimeout);
    } catch (e) {
      fail(sm.startFailed((e as Error).message ?? String(e)));
    } finally {
      starting = false;
    }
  }

  // 运行中失联时只探测，不擅自重启：页面和草稿原样保留，恢复后的锁定状态以网关为准。
  async function probe() {
    if (probing || starting) return;
    probing = true;
    try {
      if (await gatewayFailure()) return markGatewayOffline();
      await refreshStatus();
    } catch {
      markGatewayOffline();
    } finally {
      probing = false;
    }
  }

  /** 「重试」：上一次没起来就再起一次（已在运行的不受影响），然后重新走启动或探测。 */
  async function retry() {
    try {
      await gatewayRetry();
    } catch (e) {
      console.error("[app] gateway_retry_failed", e);
    }
    if (phase() === "ready") await probe();
    else await start();
  }

  async function openLog() {
    try {
      await openGatewayLog();
    } catch (e) {
      console.error("[app] open_log_failed", e);
      toast(sm.openLogFailed, "error");
    }
  }

  setAuthLostHandler(() => void probe());
  onMount(() => {
    const timer = setInterval(() => {
      if (phase() === "ready") void probe();
    }, HEALTH_INTERVAL_MS);
    onCleanup(() => clearInterval(timer));
    void start();
  });

  return (
    <View class="relative flex-1">
      <Show when={phase() === "ready" && gatewayHealth() === "offline"}>
        {/* 横幅在窗口最上面：macOS 上要让出红绿灯的位置，否则文字压在窗口按钮上。 */}
        <View
          class={`gap-2 border-b ${SEPARATOR} ${WINDOW_BG} px-6 pb-3`}
          style={{ paddingTop: Math.max(TITLEBAR_INSET, BANNER_MIN_TOP) }}
        >
          <Text class={`text-xs leading-5 ${WARNING_TEXT}`}>{ui.offlineHint}</Text>
          <View class="flex-row gap-3">
            <Button variant="secondary" size="sm" onPress={retry}>
              {ui.retry}
            </Button>
            <Button variant="link" size="sm" onPress={openLog}>
              {ui.log}
            </Button>
          </View>
        </View>
      </Show>
      <Switch>
        <Match when={phase() !== "ready"}>
          <View windowDrag class={`flex-1 items-center justify-center gap-2 px-10 ${WINDOW_BG}`}>
            <Text class="text-xl font-semibold text-foreground">{sm.appName}</Text>
            <Text class="max-w-md text-center text-sm text-muted-foreground">{message()}</Text>
          </View>
          <Show when={phase() === "error"}>
            <View class={`flex-row justify-center gap-3 pb-16 ${WINDOW_BG}`}>
              <Button onPress={retry}>{ui.retry}</Button>
              <Button variant="secondary" onPress={openLog}>
                {ui.log}
              </Button>
            </View>
          </Show>
        </Match>
        <Match when={ready()}>
          <Shell />
        </Match>
        <Match when={!ready()}>
          <Lock />
        </Match>
      </Switch>
      {/* 写操作审批盖在所有页面之上；只有解锁并持有会话时才轮询。 */}
      <Show when={phase() === "ready" && ready()}>
        <Approvals />
      </Show>
      {/* 确认框排在最后，盖在页面里的弹窗（比如正在编辑的连接）和审批之上。 */}
      <ConfirmDialog />
      <Toasts />
      <TooltipLayer />
    </View>
  );
}

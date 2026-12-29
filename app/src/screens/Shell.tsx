// 主界面骨架：左侧导航 + 右侧当前页；底部服务状态与「锁定」。样子照系统设置 App 的侧栏。
import { updateMessages as um } from "../lib/messages";
import { updateDialogOpen, updateStatus } from "../lib/update";
import { UpdateDialog } from "../ui/UpdateDialog";
import { For, Match, onCleanup, onMount, Show, Switch } from "solid-js";
import iconAudit from "../assets/icons/audit.svg";
import iconConnections from "../assets/icons/connections.svg";
import iconGuide from "../assets/icons/guide.svg";
import iconLock from "../assets/icons/lock.svg";
import iconSettings from "../assets/icons/settings.svg";
import iconTokens from "../assets/icons/tokens.svg";
import { admin } from "../lib/api";
import { unreadDenials, watchAuditDenials } from "../lib/auditActivity";
import { formatUptime } from "../lib/format";
import { bindKey } from "../lib/keymap";
import { auditMessages as am, shellMessages as sm, uiMessages as ui } from "../lib/messages";
import { IS_MAC, TITLEBAR_INSET } from "../lib/platform";
import {
  gatewayHealth,
  gatewayPort,
  page,
  pendingNewConnection,
  listFailure,
  listPending,
  connectionListsMissing,
  anyListMissing,
  retryFailedLists,
  refreshStatus,
  status,
  toastError,
  type Page,
} from "../lib/store";
import { Button } from "../ui/Button";
import { BrandMark } from "../ui/BrandMark";
import { Icon } from "../ui/Icon";
import { ACCENT_TEXT,
  COUNT_BADGE,
  NAV_SELECTED_BG,
  NAV_SELECTED_BG_HOVER,
  NAV_SELECTED_TEXT,
  SEPARATOR,
  SIDEBAR_BG,
  SIDEBAR_BG_TRANSLUCENT,
  SUBTLE_BG_HOVER,
  SUCCESS_DOT,
  WARNING_DOT,
} from "../ui/theme";
import { openDialogCount } from "../ui/Dialog";
import { Text, View } from "../ui/View";
import { OnboardingGuide } from "../ui/Onboarding";
import { Audit } from "./Audit";
import { Connections } from "./Connections";
import { Guide } from "./Guide";
import { Settings } from "./Settings";
import { Tokens } from "./Tokens";

const NAV: { key: Page; icon: string }[] = [
  { key: "connections", icon: iconConnections },
  { key: "tokens", icon: iconTokens },
  { key: "audit", icon: iconAudit },
  { key: "settings", icon: iconSettings },
];

const SIDEBAR_WIDTH_CLASS = "w-[208px]";
// 标题栏下方到品牌标识之间的留白。
const SIDEBAR_HEADER_GAP = 8;
// Windows 没有浮在内容上的窗口按钮，侧栏顶部只留常规内边距。
const SIDEBAR_MIN_TOP = 16;
const LOCK_KEY = "mod+l";
// 角标最多显示两位数，再多写成 99+。
const MAX_BADGE_COUNT = 99;
const NEW_CONNECTION_KEY = "mod+n";

/** 以后台状态为准，避免断线后仍显示网关正在运行。 */
function GatewayStatus() {
  const detail = () => {
    const uptime =
      gatewayHealth() === "online" ? formatUptime(status()?.uptimeSeconds) : "";
    return [
      ui.vaultUnlocked,
      sm.serviceLabel[status()?.service ?? "app"],
      gatewayPort() ? `127.0.0.1:${gatewayPort()}` : "",
      uptime ? ui.uptime(uptime) : "",
    ]
      .filter(Boolean)
      .join("\n");
  };
  // AI 此刻有没有在经 Warden 干活。状态每 5 秒读一次，毫秒级的查询多半赶不上“正在执行”，
  // 所以网关还报一个“刚刚有过请求”，这里退一步显示它：看得到有人在用，比显示一个瞬时的数字有用。
  const aiStatus = () => {
    const activity = status()?.aiActivity;
    if (!activity) return null;
    if (activity.active > 0) return ui.aiWorking(activity.active);
    return activity.recent ? ui.aiRecent : null;
  };
  return (
    <View class="flex-1 flex-row items-center gap-1.5" title={detail()}>
      <View
        class={`h-1.5 w-1.5 rounded-full ${gatewayHealth() === "online" ? `anim-breathe ${SUCCESS_DOT}` : WARNING_DOT}`}
      />
      <Text class="text-xs text-muted-foreground">
        {gatewayHealth() === "offline"
          ? ui.offline
          : gatewayHealth() === "checking"
            ? ui.reconnecting
            : aiStatus() ?? ui.online}
      </Text>
    </View>
  );
}

/** 锁定是真锁：网关丢掉密钥，所有 AI 请求随即被拒。 */
export async function lockVault() {
  try {
    await admin.lock();
    console.log("[shell] vault_locked");
    await refreshStatus();
  } catch (e) {
    toastError(e);
  }
}

/** 始终保留 hover 样式；选中项用同色的 hover，悬停时不会闪成普通悬停色。 */
function NavItem(props: {
  label: string;
  icon: string;
  selected: boolean;
  /** 审计项：显示还没看过的拒绝次数。 */
  denials?: boolean;
  onPress: () => void;
}) {
  return (
    <button
      type="button"
      class={`motion-colors flex h-9 shrink-0 flex-row items-center gap-2.5 rounded-lg px-3 outline-none active:opacity-75 ${
        props.selected ? `${NAV_SELECTED_BG} ${NAV_SELECTED_BG_HOVER}` : SUBTLE_BG_HOVER
      }`}
      aria-current={props.selected ? "page" : undefined}
      onClick={() => props.onPress()}
    >
      <Icon
        src={props.icon}
        class={`h-4 w-4 ${props.selected ? "text-foreground" : "text-muted-foreground"}`}
      />
      <Text
        class={`text-[13px] ${props.selected ? `font-medium ${NAV_SELECTED_TEXT}` : "text-foreground"}`}
      >
        {props.label}
      </Text>
      <Show when={props.denials && unreadDenials() > 0}>
        {/* 以未读数为键：数字一变就换一个新节点，弹跳动画随之重放。 */}
        <Show when={unreadDenials()} keyed>
          {(count) => (
            <span
              class={`anim-pop ml-auto rounded-full px-1.5 py-0.5 text-[11px] ${COUNT_BADGE}`}
              title={am.deniedBadge(count)}
            >
              {count > MAX_BADGE_COUNT ? `${MAX_BADGE_COUNT}+` : String(count)}
            </span>
          )}
        </Show>
      </Show>
    </button>
  );
}

export function Shell() {
  onMount(() => {
    // 弹窗开着时不切页：否则弹窗后面的页面被换掉，没保存的表单跟着丢。
    const bindings = NAV.map((item, index) =>
      bindKey(`mod+${index + 1}`, () => {
        if (!openDialogCount()) page.set(item.key);
      }),
    );
    bindings.push(
      bindKey(NEW_CONNECTION_KEY, () => {
        if (openDialogCount()) return;
        pendingNewConnection.set(true);
        page.set("connections");
      }),
    );
    bindings.push(bindKey(LOCK_KEY, () => void lockVault()));
    // 主界面存在期间盯着新的拒绝记录；锁定或退出主界面时停止，迟到的回复被丢弃。
    // 数据目录在挂载时读一次：健康轮询每次都换新的 status 对象，不能因此重启监视。
    const stopWatching = watchAuditDenials(status()?.dataDir ?? "");
    onCleanup(() => {
      bindings.forEach((dispose) => dispose());
      stopWatching();
    });
  });
  return (
    <View class="flex-1 flex-row">
      <View
        class={`${SIDEBAR_WIDTH_CLASS} shrink-0 border-r ${SEPARATOR} ${IS_MAC ? SIDEBAR_BG_TRANSLUCENT : SIDEBAR_BG} gap-1.5 px-3 pb-3`}
      >
        <View
          windowDrag
          class="flex-row items-center gap-2.5 px-2 pb-4"
          style={{
            "padding-top": `${Math.max(TITLEBAR_INSET + SIDEBAR_HEADER_GAP, SIDEBAR_MIN_TOP)}px`,
          }}
        >
          <BrandMark size="sm" />
          <View>
            <Text class="text-[16px] font-semibold text-foreground">{sm.appName}</Text>
            <Text class="text-[11px] text-muted-foreground">{sm.tagline}</Text>
          </View>
        </View>
        <For each={NAV}>
          {(item) => (
            <NavItem
              label={sm.nav[item.key]}
              icon={item.icon}
              selected={page() === item.key}
              denials={item.key === "audit"}
              onPress={() => page.set(item.key)}
            />
          )}
        </For>
        <View class="flex-1" />
        <NavItem
          label={sm.nav.guide}
          icon={iconGuide}
          selected={page() === "guide"}
          onPress={() => page.set("guide")}
        />
        {/* 有新版本时才出现的一行：平时不占地方，也不用红点之类的东西催人。 */}
        <Show when={updateStatus()?.available}>
          {(available) => (
            <button
              type="button"
              class={`mx-2 flex h-7 flex-row items-center rounded-md px-1.5 text-left outline-none ${SUBTLE_BG_HOVER}`}
              onClick={() => updateDialogOpen.set(true)}
            >
              <Text class={`text-xs ${ACCENT_TEXT}`}>{um.available(available().version)}</Text>
            </button>
          )}
        </Show>
        <View class="flex-row items-center gap-2 px-2 pt-2">
          <GatewayStatus />
          <button
            type="button"
            class={`flex h-7 shrink-0 flex-row items-center justify-center gap-1 rounded-md px-1.5 outline-none ${SUBTLE_BG_HOVER}`}
            aria-label={ui.lockAction}
            title={ui.lockAction}
            onClick={() => void lockVault()}
          >
            <Icon src={iconLock} class="h-4 w-4 text-muted-foreground" />
            {/* 只有图标时不悬停看不出是锁定 */}
            <Text class="text-xs text-muted-foreground">{ui.lockShort}</Text>
          </button>
        </View>
      </View>
      <View class="flex-1">
        <Show when={status()?.auditIncomplete || status()?.migrationFailed}>
          <div role="alert" class="px-6 pb-2 pt-8 text-sm text-warning">
            <Show when={status()?.auditIncomplete}><p>{ui.auditIncomplete}</p></Show>
            <Show when={status()?.migrationFailed}><p>{ui.migrationFailed}</p></Show>
          </div>
        </Show>
        <Show when={listFailure() || anyListMissing()}>
          <div role="status" aria-busy={listPending()} class="flex items-center gap-3 px-6 pb-2 pt-8 text-sm text-foreground">
            <span>{listPending() ? ui.listsLoading : ui.listsFailed}</span>
            <Button size="sm" variant="secondary" disabled={listPending()} onPress={retryFailedLists}>{ui.retry}</Button>
          </div>
        </Show>
        {/* 切页时重建页面组件：弹窗、草稿等状态只在本页停留期间有效。连接、令牌、审计三页的筛选和滚动位置
            例外，放在 lib/listView.ts 里，保留到锁定为止，切回来还在。 */}
        <Switch>
          <Match when={(connectionListsMissing() && page() === "connections") || (anyListMissing() && page() === "tokens")}>
            <View class="flex-1" />
          </Match>
          <Match when={page() === "connections"}>
            <Connections />
          </Match>
          <Match when={page() === "tokens"}>
            <Tokens />
          </Match>
          <Match when={page() === "audit"}>
            <Audit />
          </Match>
          <Match when={page() === "settings"}>
            <Settings />
          </Match>
          <Match when={page() === "guide"}>
            <Guide />
          </Match>
        </Switch>
      </View>
      <OnboardingGuide />
      <UpdateDialog />
    </View>
  );
}

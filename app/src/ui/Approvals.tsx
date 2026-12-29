import { copyText } from "../lib/clipboard";
import { auditMessages as audit } from "../lib/messages";
// Poll globally, independently of the current page. Stale or disconnected dialogs cannot grant permission.
import { computed, effect, signal } from "../lib/reactive";
import { Text, View } from "./View";
import { keymap } from "../lib/keymap";
import { beep, bringToFront } from "../lib/bridge";
import {
  admin,
  isGuardedEnvironment,
  type ApprovalRequest,
  type Environment,
} from "../lib/api";
import { approvalMessages as m, uiMessages as ui } from "../lib/messages";
import { ready, gatewayHealth, status, types, toastError } from "../lib/store";
import { Dialog } from "./Dialog";
import { Button } from "./Button";
import { Tag } from "./Tag";
import { MUTED_DOT, WARNING_DOT, WARNING_TEXT } from "./theme";
const SECOND_MS = 1000;
const POLL_MS = 1000;
const MAX_POLL_FAILURES = 3;
// 与网关的审批等待时长一致（rust/src/approvals.rs 的 TTL）；只用来画倒计时条的比例。
const APPROVAL_TTL_SECONDS = 30;
// 最后这几秒倒计时换成警示色。
const URGENT_SECONDS = 10;
const SSH_KIND = "ssh";
export function Approvals() {
  const requests = signal<ApprovalRequest[]>([]);
  const busy = signal(false);
  const full = signal<{ id: string; content: string } | null>(null);
  const loadingFull = signal(false);
  const now = signal(Date.now());
  // One clock drives both countdown and permission controls even when a poll is delayed.
  effect(() => {
    const timer = setInterval(() => now.set(Date.now()), SECOND_MS);
    return () => clearInterval(timer);
  });
  let generation = 0,
    failures = 0;
  const pollingEnabled = computed(
    () =>
      ready() &&
      gatewayHealth() === "online" &&
      // 不只看总开关：单条连接开了写确认时也要轮询，否则它的请求会因为“没有人在审”被直接拒绝。
      status()?.approvalsInUse === true,
  );
  effect(() => {
    const enabled = pollingEnabled();
    const ownGeneration = ++generation;
    let active = true,
      polling = false;
    if (!enabled) {
      failures = 0;
      requests.set([]);
    }
    const poll = async () => {
      if (polling || !enabled) return;
      polling = true;
      try {
        const next = await admin.approvals();
        failures = 0;
        if (active && ownGeneration === generation && ready())
          requests.set(
            next
              .filter((r) => Date.parse(r.expiresAt) > Date.now())
              .sort(
                (a, b) =>
                  a.expiresAt.localeCompare(b.expiresAt) ||
                  a.id.localeCompare(b.id),
              ),
          );
      } catch (e) {
        // Preserve a live request across transient failures; never keep expired dialogs.
        if (active && ownGeneration === generation) {
          failures++;
          requests.update((rows) =>
            failures >= MAX_POLL_FAILURES
              ? []
              : rows.filter((r) => Date.parse(r.expiresAt) > Date.now()),
          );
        }
        console.warn("[approvals] poll_failed", {
          message: (e as Error).message,
        });
      } finally {
        polling = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  });
  const current = () => requests()[0];
  let announced: string | undefined;
  effect(() => {
    const id = current()?.id;
    if (!id || id === announced) return;
    announced = id;
    // Attention carries no SQL, connection names or credentials into system notifications.
    void bringToFront().catch(() => undefined);
    void beep().catch((e: Error) =>
        console.warn("[approvals] attention_failed", { message: e.message }),
      );
  });
  effect(() => {
    if (!current()) return;
    // Do not let a focused button turn an incidental Return into authorization.
    return keymap.bind("enter", () => {}, { when: "always" });
  });
  const remaining = () =>
    Math.max(
      0,
      Math.ceil((Date.parse(current()?.expiresAt ?? "") - now()) / SECOND_MS),
    ) || 0;
  const needsFull = () =>
    !!current()?.contentTruncated && full()?.id !== current()?.id;
  async function loadFull() {
    const request = current();
    if (!request || loadingFull()) return;
    loadingFull.set(true);
    try {
      const detail = await admin.approvalDetail(request.id);
      if (current()?.id === request.id)
        full.set({ id: request.id, content: detail.content });
    } catch (e) {
      toastError(e);
    } finally {
      loadingFull.set(false);
    }
  }
  async function decide(allow: boolean) {
    const request = current();
    if (
      !request ||
      busy() ||
      (allow && (needsFull() || Date.parse(request.expiresAt) <= Date.now()))
    )
      return;
    busy.set(true);
    try {
      await admin.decideApproval(request.id, allow);
      console.log("[approvals] decided", { id: request.id, allow });
      requests.update((rows) => rows.filter((r) => r.id !== request.id));
    } catch (e) {
      toastError(e);
    } finally {
      busy.set(false);
    }
  }
  /** 标题带上排队进度：处理完一条紧接着又弹一条时，用户事先知道还有几条 */
  const title = () =>
    requests().length > 1 ? m.titleQueued(requests().length) : m.title;
  // 倒计时条的长度：剩余时间占整个等待时长的比例
  const remainingRatio = () => Math.min(1, remaining() / APPROVAL_TTL_SECONDS);
  const urgent = () => remaining() <= URGENT_SECONDS;
  return (
    <Dialog
      open={!!current()}
      title={title()}
      size="wide"
      onClose={() => void decide(false)}
      footer={
        <>
          {/* 倒计时和按钮在同一行：做决定的时候，还剩多久就在手边 */}
          <View class="flex-1 justify-center gap-1.5 pr-4">
            <Text
              class={`text-xs ${urgent() ? WARNING_TEXT : "text-muted-foreground"}`}
            >
              {m.remaining(remaining())}
            </Text>
            <View class="h-1 overflow-hidden rounded-full bg-black/10 dark:bg-white/15">
              <View
                class={`h-1 rounded-full ${urgent() ? WARNING_DOT : MUTED_DOT}`}
                style={{
                  width: `${remainingRatio() * 100}%`,
                  // 每秒更新一次，过渡拉满一秒，看起来是匀速缩短而不是一格一格跳
                  transition: "width 1s linear",
                }}
              />
            </View>
          </View>
          <Button
            variant="secondary"
            disabled={busy()}
            onPress={() => void decide(false)}
          >
            {m.deny}
          </Button>
          {/* 强调色只为好找；回车仍然不会放行，必须明确点击 */}
          <Button
            disabled={busy() || !current() || remaining() <= 0 || needsFull()}
            onPress={() => void decide(true)}
          >
            {m.allowOnce}
          </Button>
        </>
      }
    >
      {() => {
        const r = current();
        if (!r) return null;
        const guarded = isGuardedEnvironment(r.environment as Environment);
        const environment =
          ui.environmentItems.find((item) => item.value === r.environment)
            ?.title ||
          r.environment ||
          m.environment;
        return (
          <>
            {/* 谁、在哪条连接上：环境单独做成标签，只有受保护的环境才用警示色 */}
            <View class="flex-row flex-wrap items-center gap-x-3 gap-y-1">
              <Text class="break-all text-[13px] text-muted-foreground">{r.token}</Text>
              <Text class="text-xs text-muted-foreground">{m.target}</Text>
              <Text class="text-base font-semibold text-foreground break-all">
                {r.connection}
              </Text>
              <Text class="text-xs text-muted-foreground">
                {types().find((t) => t.value === r.kind)?.label || r.kind}
              </Text>
              <Tag strong={guarded} tone={guarded ? "warning" : "neutral"}>{environment}</Tag>
            </View>
            {/* 要判断的就是这条语句：放在最前面，字号比说明文字大一档 */}
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-muted-foreground">
                  {r.kind === SSH_KIND ? m.operationCommand : m.operationStatement}
                </Text>
                <Button variant="link" size="sm" disabled={needsFull() || remaining() <= 0}
                  onPress={() => {
                    if (current()?.id !== r.id || needsFull() || remaining() <= 0) return;
                    const detail = full();
                    void copyText(detail?.id === r.id ? detail.content : r.content);
                  }}>
                  {audit.copy}
                </Button>
              </View>
              <View class="rounded-lg border border-border bg-background px-3 py-2.5">
                <Text
                  class="whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[13px] leading-5 text-foreground"
                  style={{ userSelect: "text" }}
                >
                  {full()?.id === r.id ? full()?.content : r.content}
                </Text>
              </View>
              {r.contentTruncated ? (
                <View class="flex-row items-center gap-3">
                  <Text class={`flex-1 text-xs ${WARNING_TEXT}`}>
                    {needsFull()
                      ? m.preview(r.contentLength ?? 0)
                      : m.fullLength(r.contentLength ?? 0)}
                  </Text>
                  {needsFull() ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={loadingFull() || remaining() <= 0}
                      onPress={() => void loadFull()}
                    >
                      {m.viewFull}
                    </Button>
                  ) : null}
                </View>
              ) : null}
            </View>
            <View class="gap-1" title={m.taskHint}>
              <Text class="text-xs text-muted-foreground">{m.intent}</Text>
              <Text
                class="text-[13px] leading-5 text-foreground"
                style={{ userSelect: "text" }}
              >
                {r.intent || m.noIntent}
              </Text>
            </View>
            <Text class="text-xs leading-5 text-muted-foreground">
              {m.footnote}
            </Text>
          </>
        );
      }}
    </Dialog>
  );
}

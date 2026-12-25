// Review summaries are a snapshot of persisted operations, never a claim that a user goal is complete.
import { effect, signal } from "../lib/reactive";
import { Text, View } from "./View";
import { admin, type WorkReview } from "../lib/api";
import { connections, tokens } from "../lib/store";
import { reviewMessages as m, uiMessages as ui } from "../lib/messages";
import { formatTime } from "../lib/format";
import {
  REVIEW_PRESETS,
  presetDates,
  reviewDates,
  reviewMarkdown,
  reviewGroupTitle,
  reviewResultLines,
  type ReviewPreset,
} from "../lib/workReview";
import { copyText } from "../lib/clipboard";
import type { ReviewCounts } from "../lib/api";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { Input } from "./Input";
import { Select } from "./Select";
import { FormRow, FormSection } from "./Form";
import { DANGER_TEXT, WARNING_TEXT } from "./theme";

const DEFAULT_PRESET: ReviewPreset = "today";
const MUTED = "text-xs leading-5 text-muted-foreground";

/** 只有需要留意的那一行用警示色，正常结果保持安静 */
function ResultLines(props: { counts: ReviewCounts }) {
  const lines = reviewResultLines(props.counts);
  return (
    <>
      {lines.progress ? <Text class={MUTED}>{lines.progress}</Text> : null}
      {lines.alerts ? (
        <Text class={`text-xs leading-5 ${WARNING_TEXT}`}>{lines.alerts}</Text>
      ) : null}
      {lines.kinds ? <Text class={MUTED}>{lines.kinds}</Text> : null}
    </>
  );
}

export function WorkReviewDialog(props: {
  open: boolean;
  onClose: () => void;
  /** 跳到审计列表查看某个需求的全部记录；不传则不显示入口（如独立预览） */
  onOpenTask?: (task: { id: string; title: string; tokenId: string }) => void;
}) {
  const start = signal(""),
    end = signal("");
  // 手动改日期后不再属于任何预设，选中态随之取消
  const activePreset = signal<ReviewPreset | null>(null);
  const token = signal<string | null>(null),
    connection = signal<string | null>(null);
  const busy = signal(false),
    error = signal("");
  const result = signal<WorkReview | null>(null),
    markdown = signal("");
  let generation = 0;
  // Closing or changing scope invalidates in-flight responses and stale copy actions.
  function invalidate() {
    generation++;
    result.set(null);
    markdown.set("");
    error.set("");
  }
  function preset(key: ReviewPreset) {
    invalidate();
    const range = presetDates(key);
    start.set(range.start);
    end.set(range.end);
    activePreset.set(key);
  }
  // 每次打开都回到今天：窗口可能开了好几天，沿用挂载那天的日期会让「今天」悄悄过期
  effect(() => {
    if (props.open) preset(DEFAULT_PRESET);
    else {
      invalidate();
      busy.set(false);
    }
  });
  async function generate() {
    if (busy()) return;
    invalidate();
    const own = generation;
    try {
      const range = reviewDates(start(), end());
      busy.set(true);
      const scope = {
        start: start(),
        end: end(),
        token: tokens().find((t) => t.id === token())?.name ?? m.allTokens,
        connection: connection() ?? m.allConnections,
      };
      const data = await admin.workReview({
        ...range,
        tokenId: token() ?? undefined,
        connection: connection() ?? undefined,
      });
      if (own !== generation || !props.open) return;
      result.set(data);
      markdown.set(reviewMarkdown(data, scope));
      console.log("[work-review] generated", {
        groups: data.groups.length,
        count: data.totals.count,
      });
    } catch (e) {
      if (own === generation) {
        error.set((e as Error).message);
        console.warn("[work-review] generate_failed", {
          message: (e as Error).message,
        });
      }
    } finally {
      if (own === generation) busy.set(false);
    }
  }
  return (
    <Dialog
      open={props.open}
      title={m.title}
      size="wide"
      onClose={props.onClose}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={!result() || busy()}
            onPress={() => void copyText(markdown())}
          >
            {m.copy}
          </Button>
          <Button variant="secondary" onPress={props.onClose}>
            {ui.close}
          </Button>
          <Button disabled={busy()} onPress={() => void generate()}>
            {busy() ? m.generating : m.generate}
          </Button>
        </>
      }
    >
      <Text class={MUTED}>{m.intro}</Text>
      <View class="flex-row flex-wrap gap-2">
        {REVIEW_PRESETS.map((key) => (
          <Button
            variant="toggle"
            size="sm"
            selected={activePreset() === key}
            disabled={busy()}
            onPress={() => preset(key)}
          >
            {m.presets[key]}
          </Button>
        ))}
      </View>
      <FormSection>
        <FormRow label={m.start}>
          <Input
            label={m.start}
            value={start()}
            disabled={busy()}
            placeholder={m.datePlaceholder}
            onChange={(v) => {
              invalidate();
              activePreset.set(null);
              start.set(v);
            }}
          />
        </FormRow>
        <FormRow label={m.end}>
          <Input
            label={m.end}
            value={end()}
            disabled={busy()}
            placeholder={m.datePlaceholder}
            onChange={(v) => {
              invalidate();
              activePreset.set(null);
              end.set(v);
            }}
          />
        </FormRow>
        <FormRow label={m.tokenLabel}>
          <Select
            items={tokens().map((t) => ({ value: t.id, title: t.name }))}
            value={token()}
            placeholder={m.allTokens}
            disabled={busy()}
            widthClass="flex-1"
            onChange={(v) => {
              invalidate();
              token.set(v);
            }}
          />
        </FormRow>
        <FormRow label={m.connectionLabel}>
          <Select
            items={connections().map((c) => ({ value: c.name, title: c.name }))}
            value={connection()}
            placeholder={m.allConnections}
            disabled={busy()}
            widthClass="flex-1"
            onChange={(v) => {
              invalidate();
              connection.set(v);
            }}
          />
        </FormRow>
      </FormSection>
      {() =>
        error() ? <Text class={`text-xs ${DANGER_TEXT}`}>{error()}</Text> : null
      }
      {() => {
        const r = result();
        return r ? (
          <View class="gap-4">
            <View class="gap-1">
              <Text class="text-[14px] font-semibold text-foreground">
                {m.totals(r.taskCount, r.totals.count)}
              </Text>
              {/* 只有一组时总计与该组完全相同，不重复 */}
              {r.groups.length > 1 ? <ResultLines counts={r.totals} /> : null}
              <Text class="text-xs text-muted-foreground">{`${m.created}${ui.colon}${formatTime(r.generatedAt)}`}</Text>
            </View>
            {!r.groups.length ? <Text class={MUTED}>{m.empty}</Text> : null}
            {r.groups.map((g) => {
              const title = reviewGroupTitle(g);
              const { taskId, tokenId } = g;
              return (
                <FormSection title={title}>
                  <FormRow stacked>
                    <View class="gap-1 py-1">
                      <View class="flex-row items-center justify-between gap-3">
                        <Text class="flex-1 text-xs text-foreground">{`${g.client} · ${m.operations(g.count)}`}</Text>
                        {props.onOpenTask && taskId && tokenId ? (
                          <Button
                            variant="link"
                            size="sm"
                            label={`${m.openTask} ${title}`}
                            onPress={() =>
                              props.onOpenTask!({ id: taskId, title, tokenId })
                            }
                          >
                            {m.openTask}
                          </Button>
                        ) : null}
                      </View>
                      <Text class="text-xs text-muted-foreground">{`${formatTime(g.first)} — ${formatTime(g.last)}`}</Text>
                      <Text class="text-xs text-muted-foreground">{`${m.connections}${ui.colon}${g.connections.join(ui.listSeparator)}`}</Text>
                      <ResultLines counts={g} />
                    </View>
                  </FormRow>
                </FormSection>
              );
            })}
          </View>
        ) : null;
      }}
    </Dialog>
  );
}

// 升级弹窗：说清楚要装的是哪个版本、改了什么、装的时候会发生什么，由用户决定装不装。
// 侧栏的提醒和设置页的按钮打开的是同一个弹窗；它只显示状态，逻辑在 lib/update.ts。
import { Show } from "solid-js";
import { LANGUAGE } from "../lib/language";
import { updateMessages as m } from "../lib/messages";
import {
  checkInFlight,
  installUpdate,
  observeProgress,
  progressLost,
  notesFor,
  openDownloadPage,
  updateDialogOpen,
  updateRunning,
  updateStatus,
} from "../lib/update";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { DANGER_TEXT } from "./theme";
import { Scroll, Text, View } from "./View";

const BYTES_PER_MB = 1024 * 1024;
/** 更新说明一般只有一两句，但写多长由发布者定：给一个固定的最高高度，在里面滚动，按钮不被挤出弹窗。 */
const NOTES_MAX_HEIGHT_CLASS = "max-h-[220px]";
const megabytes = (bytes: number) => (bytes / BYTES_PER_MB).toFixed(1);

export function UpdateDialog() {
  const available = () => updateStatus()?.available ?? null;
  const running = () => updateRunning();
  const busy = () => running()?.phase === "downloading" || running()?.phase === "installing";
  const failure = () => {
    const state = running();
    return state?.phase === "failed" ? (m.failed[state.error ?? ""] ?? m.failed.other) : "";
  };
  // 进度失联时允许收起，明确告知用户安装仍可能继续。
  const close = () => {
    if (!busy() || progressLost()) updateDialogOpen.set(false);
  };
  return (
    <Dialog
      open={updateDialogOpen() && !!available()}
      title={m.title(available()?.version ?? "")}
      size="standard"
      onClose={close}
      footer={
        <View class="flex-row items-center justify-end gap-2">
          <Show
            when={updateStatus()?.canInstall}
            fallback={
              <>
                <Button variant="secondary" onPress={close}>
                  {m.later}
                </Button>
                <Button onPress={() => void openDownloadPage()}>{m.openPage}</Button>
              </>
            }
          >
            <Show when={failure()}>
              <Button variant="secondary" onPress={() => void openDownloadPage()}>
                {m.openPage}
              </Button>
            </Show>
            <Show when={!progressLost()} fallback={
              <>
                <Button variant="secondary" onPress={close}>{m.hide}</Button>
                <Button onPress={observeProgress}>{m.retry}</Button>
              </>
            }>
              <Button variant="secondary" disabled={busy()} onPress={close}>
                {m.later}
              </Button>
              <Button disabled={busy() || checkInFlight()} onPress={() => void installUpdate()}>
                {failure() ? m.retry : m.install}
              </Button>
            </Show>
          </Show>
        </View>
      }
    >
      <View class="gap-3">
        <Text class="text-xs text-muted-foreground">
          {m.current(updateStatus()?.current ?? "")}
        </Text>
        <View class="gap-1">
          <Text class="text-xs font-semibold text-foreground">{m.notesTitle}</Text>
          <Scroll class={NOTES_MAX_HEIGHT_CLASS}>
            {/* 说明是发布者写的原文：按纯文字显示并保留换行，不当成网页内容解释。 */}
            <Text class="whitespace-pre-wrap text-xs text-foreground">
              {notesFor(available()?.notes ?? "", LANGUAGE) || m.notesEmpty}
            </Text>
          </Scroll>
        </View>
        <Show
          when={updateStatus()?.canInstall}
          fallback={<Text class="text-xs text-muted-foreground">{m.manualHint}</Text>}
        >
          <Text class="text-xs text-muted-foreground">{m.restartHint}</Text>
          <Text class="text-xs text-muted-foreground">{m.verifyHint}</Text>
        </Show>
        <Show when={progressLost()}>
          <div role="status" class="text-sm text-foreground">{m.lostProgress}</div>
        </Show>
        <Show when={running()?.phase === "downloading"}>
          <Text class="text-xs text-foreground">
            {m.downloading(
              megabytes(running()!.downloaded),
              running()!.total ? megabytes(running()!.total!) : null,
            )}
          </Text>
        </Show>
        <Show when={running()?.phase === "installing"}>
          <Text class="text-xs text-foreground">
            {m.installing}
          </Text>
        </Show>
        <Show when={failure()}>
          <Text class={`text-xs ${DANGER_TEXT}`}>
            {failure()}
          </Text>
        </Show>
      </View>
    </Dialog>
  );
}

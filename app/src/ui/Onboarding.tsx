// 首次使用引导：第一次进入主界面时弹出，蒙版挡住背后的界面，三步介绍「连接 → AI 令牌 → 审计」。
// 纯介绍，点到最后一步的「完成」（或中途跳过）就记为看过，不要求真的添加连接或签发令牌。
import { Storage } from "../lib/storage";
import { Text, View } from "./View";
import { effect, signal } from "../lib/reactive";
import { uiMessages as ui } from "../lib/messages";
import {
  connections,
  dataLoaded,
  page,
  pendingNewConnection,
  status,
  tokens,
  type Page,
} from "../lib/store";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { StepBar } from "./StepBar";

const STORAGE_KEY_PREFIX = "onboarding:v1";
const SEEN = "done";
// 每一步背后切到它介绍的那一页，蒙版后面能看到对应界面长什么样
const STEP_PAGES: Page[] = ["connections", "tokens", "audit"];
const FIRST_PAGE: Page = "connections";

const storageKey = () => `${STORAGE_KEY_PREFIX}:${status()?.dataDir ?? ""}`;
// 模块级：设置页的「重新显示使用引导」要能把已经挂载的引导重新打开
const open = signal(false);
const step = signal(0);

function show() {
  step.set(0);
  page.set(STEP_PAGES[0]);
  open.set(true);
}

/** 设置页入口：清掉“已看过”并立即从第一步重新显示 */
export async function restoreOnboarding() {
  await Storage.setItem(storageKey(), "");
  show();
}

export function OnboardingGuide() {
  let decided = false;
  // 等共用数据拉完再判断：已经在用的保险箱（有连接或令牌）不打扰，直接记为看过
  effect(() => {
    if (!dataLoaded() || decided) return;
    decided = true;
    void (async () => {
      try {
        if ((await Storage.getItem(storageKey())) === SEEN) return;
        if (connections().length || tokens().length) {
          await Storage.setItem(storageKey(), SEEN);
          return;
        }
      } catch (e) {
        console.warn("[onboarding] load_failed", (e as Error).message);
      }
      show();
    })();
  });

  async function finish(reason: "completed" | "skipped") {
    open.set(false);
    page.set(FIRST_PAGE);
    console.log("[onboarding] closed", { reason, step: step() });
    try {
      await Storage.setItem(storageKey(), SEEN);
    } catch (e) {
      console.warn("[onboarding] save_failed", (e as Error).message);
    }
  }
  function go(next: number) {
    step.set(next);
    page.set(STEP_PAGES[next]);
  }
  const last = () => step() === ui.onboardingSteps.length - 1;

  return (
    <Dialog
      open={open()}
      title={ui.onboardingTitle}
      size="compact"
      onClose={() => void finish("skipped")}
      summary={
        <StepBar
          labels={ui.onboardingSteps.map((s) => s.label)}
          index={step()}
        />
      }
      footer={
        <>
          {() =>
            last() ? null : (
              <Button
                variant="link"
                size="sm"
                onPress={() => void finish("skipped")}
              >
                {ui.onboardingSkip}
              </Button>
            )
          }
          <View class="flex-1" />
          {() =>
            step() > 0 ? (
              <Button variant="secondary" onPress={() => go(step() - 1)}>
                {ui.onboardingBack}
              </Button>
            ) : null
          }
          {/* 引导只是介绍，看完就算完成；但还一条连接都没有时，最顺手的下一步就是加第一条，
              给一个直接打开新增表单的按钮，省得关掉引导后再去找。不想加的仍然可以点「完成」。 */}
          {() =>
            last() && !connections().length ? (
              <>
                <Button variant="secondary" onPress={() => void finish("completed")}>
                  {ui.onboardingDone}
                </Button>
                <Button
                  onPress={() => {
                    void finish("completed");
                    pendingNewConnection.set(true);
                  }}
                >
                  {ui.onboardingAddFirst}
                </Button>
              </>
            ) : (
              <Button
                onPress={() =>
                  last() ? void finish("completed") : go(step() + 1)
                }
              >
                {() => (last() ? ui.onboardingDone : ui.onboardingNext)}
              </Button>
            )
          }
        </>
      }
    >
      <Text class="text-[15px] font-semibold text-foreground">
        {() => ui.onboardingSteps[step()].title}
      </Text>
      <Text class="text-[13px] leading-6 text-muted-foreground">
        {() => ui.onboardingSteps[step()].body}
      </Text>
    </Dialog>
  );
}

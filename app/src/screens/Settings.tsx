import { updateMessages as up } from "../lib/messages";
import {
  autoUpdateCheck,
  checkForUpdate,
  setAutoUpdateCheck,
  updateCheckFailed,
  updateChecking,
  updateDialogOpen,
  updateStatus,
} from "../lib/update";
import { restoreOnboarding } from "../ui/Onboarding";
import { workflowMessages as w } from "../lib/messages";
// 设置：外观、运行方式、安全（主密码 / 自动锁定 / 钥匙串）、SSH 指纹、审计保留、数据位置。
import { APP_VERSION } from "../lib/appInfo";
import {
  autostartSet,
  autostartStatus,
  openGatewayLog,
  type AutostartStatus,
} from "../lib/bridge";
import { Text, View } from "../ui/View";
import { signal } from "../lib/reactive";
import { Switch } from "../ui/Switch";
import {
  admin,
  type AutoLock,
  type GatewaySettings,
  type SshHostKeys,
} from "../lib/api";
import { appearance, setAppearance, type Appearance } from "../lib/appearance";
import { LANGUAGE_CHOICE, setLanguageChoice, type LanguageChoice } from "../lib/language";
import { BASE } from "../lib/gateway";
import {
  refreshStatus,
  status,
  toast,
  toastError,
} from "../lib/store";
import {
  approvalMessages as ap,
  shellMessages as shell,
  securityMessages as sm,
  settingsMessages as st,
  unlockMessages as um,
  uiMessages as ui,
} from "../lib/messages";
import { Dialog } from "../ui/Dialog";
import { Field, Input } from "../ui/Input";
import { Button } from "../ui/Button";
import { Page } from "../ui/Page";
import { Select } from "../ui/Select";
import { FormRow, FormSection } from "../ui/Form";
import {
  DANGER_TEXT,
  SWITCH_THUMB_CLASS,
  SWITCH_TRACK_CLASS,
} from "../ui/theme";

const APPEARANCE_ITEMS: { value: Appearance; title: string }[] = [
  { value: "system", title: st.appearanceSystem },
  { value: "light", title: st.appearanceLight },
  { value: "dark", title: st.appearanceDark },
];
const LANGUAGE_ITEMS = [
  { value: "system", title: st.languageSystem },
  { value: "zh", title: st.languageZh },
  { value: "en", title: st.languageEn },
];
// 装服务要等 launchd 起新进程（旧进程退出后 2 秒内重试）；卸服务后 App 自己拉起，很快
// 与网关 vault 的校验一致
const MIN_PASSWORD_LENGTH = 8;

export function Settings() {
  const busy = signal(false);
  const trustOpen = signal(false);
  const pins = signal<SshHostKeys>({});
  const pinLoading = signal(false);
  const pinFailed = signal(false);
  const pinTarget = signal<string | null>(null);
  const pinPassword = signal("");
  const pinBusy = signal(false);
  let pinGeneration = 0;
  // 登录时启动：状态在界面壳那边（系统的登录项），不在网关里；读到之前不显示开关
  const autostart = signal<AutostartStatus | null>(null);
  const autostartBusy = signal(false);
  void autostartStatus()
    .then((value) => autostart.set(value))
    .catch((e) => console.warn("[settings] autostart_status_failed", e));
  async function changeAutostart(enabled: boolean) {
    if (autostartBusy()) return;
    autostartBusy.set(true);
    try {
      // 以界面壳返回的实际状态为准，而不是假定修改一定成功
      autostart.set(await autostartSet(enabled));
      console.log("[settings] 登录时启动", enabled);
      toast(enabled ? st.autostartOn : st.autostartOff, "success");
    } catch (e) {
      console.warn("[settings] autostart_set_failed", e);
      toast(st.autostartFailed, "error");
    } finally {
      autostartBusy.set(false);
    }
  }
  // 网关偏好（审计保留、自动锁定）：读到之前下拉框禁用
  const prefs = signal<GatewaySettings | null>(null);
  const prefsBusy = signal(false);
  // 修改主密码弹窗
  const changeOpen = signal(false);
  const currentPassword = signal("");
  const newPassword = signal("");
  const confirmPassword = signal("");
  const changeError = signal("");
  const changing = signal(false);

  // 读取失败要留在页面上并能原地重试：只弹一下提示的话，下面的控件会一直禁用，只能切页再回来
  const prefsError = signal("");
  function loadPrefs() {
    prefsError.set("");
    admin
      .settings()
      .then((s) => prefs.set(s))
      .catch((e: Error) => {
        prefsError.set(e.message);
        console.warn("[settings] load_failed", { message: e.message });
      });
  }
  loadPrefs();

  /** 立即保存；失败时回到网关确认过的旧值 */
  async function savePrefs(patch: Partial<GatewaySettings>) {
    const previous = prefs();
    if (!previous || prefsBusy()) return;
    prefs.set({ ...previous, ...patch });
    prefsBusy.set(true);
    try {
      const saved = await admin.saveSettings(patch);
      prefs.set(saved);
      // Start reviewer heartbeat immediately when enabling approval, without waiting for status refresh.
      status.update((current) =>
        current
          ? { ...current, requireWriteApproval: saved.requireWriteApproval }
          : current,
      );
      toast(st.saved, "success");
    } catch (e) {
      prefs.set(previous);
      toastError(e);
    } finally {
      prefsBusy.set(false);
    }
  }

  function openChange() {
    currentPassword.set("");
    newPassword.set("");
    confirmPassword.set("");
    changeError.set("");
    changeOpen.set(true);
  }
  function closeChange() {
    if (changing()) return;
    changeOpen.set(false);
    currentPassword.set("");
    newPassword.set("");
    confirmPassword.set("");
    changeError.set("");
  }
  async function changeMaster() {
    if (changing()) return;
    if (newPassword().length < MIN_PASSWORD_LENGTH)
      return changeError.set(st.tooShort);
    if (newPassword() !== confirmPassword())
      return changeError.set(st.mismatch);
    if (newPassword() === currentPassword()) return changeError.set(st.same);
    changing.set(true);
    changeError.set("");
    try {
      const result = await admin.changeMasterPassword(
        currentPassword(),
        newPassword(),
      );
      console.log("[settings] 已修改主密码");
      changing.set(false);
      closeChange();
      toast(st.changed, "success");
      if (result.warning) toast(result.warning, "error");
      await refreshStatus();
    } catch (e) {
      changeError.set((e as Error).message);
    } finally {
      changing.set(false);
    }
  }

  // 行上只显示数量：没有记录时不必打开一个空弹窗。拿不到数量就不显示，按钮照常可用
  const pinCount = signal<number | null>(null);
  void admin
    .sshHostKeys()
    .then((result) => pinCount.set(Object.keys(result ?? {}).length))
    .catch(() => pinCount.set(null));
  /** Fetch the details only on demand; a closed dialog must never receive a stale result. */
  async function openTrust() {
    const generation = ++pinGeneration;
    trustOpen.set(true);
    pins.set({});
    pinLoading.set(true);
    pinFailed.set(false);
    pinTarget.set(null);
    pinPassword.set("");
    try {
      const result = await admin.sshHostKeys();
      if (generation === pinGeneration) {
        pins.set(result);
        pinCount.set(Object.keys(result).length);
      }
    } catch (e) {
      if (generation === pinGeneration) {
        pinFailed.set(true);
        toastError(e);
      }
    } finally {
      if (generation === pinGeneration) pinLoading.set(false);
    }
  }
  function closeTrust() {
    if (pinBusy()) return;
    ++pinGeneration;
    trustOpen.set(false);
    pinTarget.set(null);
    pinPassword.set("");
  }
  /** Forget requires both the password and the exact fingerprint shown, preventing stale removals. */
  async function forgetPin() {
    const identity = pinTarget();
    const pin = identity ? pins()[identity] : null;
    if (!identity || !pin || pinBusy() || !pinPassword()) return;
    pinBusy.set(true);
    try {
      await admin.forgetSshHost(identity, pin.fingerprint, pinPassword());
      const next = { ...pins() };
      delete next[identity];
      pins.set(next);
      pinCount.set(Object.keys(next).length);
      pinTarget.set(null);
      toast(sm.removed, "success");
    } catch (e) {
      toastError(e);
    } finally {
      pinPassword.set("");
      pinBusy.set(false);
    }
  }

  async function forgetKeychain() {
    busy.set(true);
    try {
      await admin.forgetKeychain();
      await refreshStatus();
      toast(um.forgotten, "success");
    } catch (e) {
      toastError(e);
    } finally {
      busy.set(false);
    }
  }

  return (
    <Page
      title={shell.nav.settings}
      description={st.pageDescription}
      readable
    >
      {() =>
        prefsError() ? (
          <View class="flex-row items-center gap-3">
            <Text class={`flex-1 text-xs leading-5 ${DANGER_TEXT}`}>
              {st.loadFailed(prefsError())}
            </Text>
            <Button variant="secondary" size="sm" onPress={loadPrefs}>
              {st.reload}
            </Button>
          </View>
        ) : null
      }
      <FormSection footer={autostart()?.supported ? st.autostartHint : undefined}>
        <FormRow label={st.appearanceRow}>
          <Select
            plain
            items={APPEARANCE_ITEMS}
            value={appearance()}
            onChange={(v) => v && setAppearance(v as Appearance)}
            placeholder={st.appearanceRow}
            widthClass="flex-1"
            required
          />
        </FormRow>
        <FormRow label={st.languageRow}>
          <Select
            plain
            items={LANGUAGE_ITEMS}
            value={LANGUAGE_CHOICE}
            onChange={(v) => v && setLanguageChoice(v as LanguageChoice)}
            placeholder={st.languageRow}
            widthClass="flex-1"
            required
          />
        </FormRow>
        {/* 开发运行（不是安装好的应用）时不显示：登记一个随时会消失的路径没有意义 */}
        {() =>
          autostart()?.supported ? (
            <FormRow label={st.autostartRow}>
              <Switch
                accessibilityLabel={st.autostartRow}
                checked={!!autostart()?.enabled}
                disabled={autostartBusy()}
                onChange={({ checked }) => void changeAutostart(checked)}
                class={SWITCH_TRACK_CLASS}
                thumbClass={SWITCH_THUMB_CLASS}
              />
            </FormRow>
          ) : null
        }
      </FormSection>

      <FormSection
        title={st.securityTitle}
        footer={
          status()?.autoLockSupported === false
            ? st.securityHintWithoutAutoLock
            : st.securityHint
        }
      >
        {() =>
          prefs()?.warning ? (
            <FormRow stacked>
              <Text class={`text-xs ${DANGER_TEXT}`}>{prefs()?.warning}</Text>
            </FormRow>
          ) : null
        }
        <FormRow label={ui.masterPassword}>
          <Button
            variant="secondary"
            size="sm"
            label={st.changeTitle}
            onPress={openChange}
          >
            {st.masterChange}
          </Button>
        </FormRow>
        {() =>
          status()?.autoLockSupported === false ? null : (
            <FormRow label={st.autoLockRow}>
              <Select
                plain
                required
                items={[...st.autoLockItems]}
                value={prefs()?.autoLock ?? null}
                disabled={!prefs() || prefsBusy()}
                onChange={(v) => v && savePrefs({ autoLock: v as AutoLock })}
                placeholder={st.autoLockRow}
                widthClass="flex-1"
              />
            </FormRow>
          )
        }
        {() =>
          status()?.keychainSupported ? (
            <FormRow label={um.keychainRow}>
              <Text class="text-[13px] text-muted-foreground">
                {status()?.keychainSaved
                  ? um.keychainSaved
                  : um.keychainMissing}
              </Text>
              {() =>
                status()?.keychainSaved ? (
                  <Button
                    variant="dangerLink"
                    label={um.forgetLabel}
                    disabled={busy()}
                    onPress={forgetKeychain}
                  >
                    {um.forget}
                  </Button>
                ) : null
              }
            </FormRow>
          ) : null
        }
      </FormSection>
      {/* 单独一张卡片：说明文字按规范放在卡片下方，而且要紧挨着它说的那个开关。和上面几行挤在一张
          卡片里时，这句说明只能塞在卡片中间当一行，另一句关于锁定的脚注又像是在说明整组。 */}
      <FormSection footer={ap.hint}>
        <FormRow label={ap.enable}>
          <Switch
            accessibilityLabel={ap.enable}
            checked={!!prefs()?.requireWriteApproval}
            disabled={!prefs() || prefsBusy()}
            onChange={({ checked }) =>
              savePrefs({ requireWriteApproval: checked })
            }
            class={SWITCH_TRACK_CLASS}
            thumbClass={SWITCH_THUMB_CLASS}
          />
        </FormRow>
      </FormSection>
      <FormSection title={sm.title} footer={sm.hint}>
        <FormRow label={sm.row}>
          <Text class="text-xs text-muted-foreground">
            {() => (pinCount() == null ? "" : sm.count(pinCount()!))}
          </Text>
          <Button
            variant="secondary"
            size="sm"
            disabled={pinCount() === 0}
            onPress={openTrust}
          >
            {sm.manage}
          </Button>
        </FormRow>
      </FormSection>
      <FormSection title={st.auditTitle} footer={st.auditHint}>
        <FormRow label={st.retentionRow}>
          <Select
            plain
            required
            items={[...st.retentionItems]}
            value={prefs() ? String(prefs()!.auditRetentionDays) : null}
            disabled={!prefs() || prefsBusy()}
            onChange={(v) => v && savePrefs({ auditRetentionDays: Number(v) })}
            placeholder={st.retentionRow}
            widthClass="flex-1"
          />
        </FormRow>
      </FormSection>
      <FormSection title={st.dataTitle} footer={ui.dataHint}>
        <FormRow label={st.addressRow}>
          <Text
            class="font-mono text-xs text-muted-foreground"
            style={{ userSelect: "text" }}
          >
            {BASE.replace("http://", "")}
          </Text>
        </FormRow>
        <FormRow label={st.dataDirRow}>
          <Text
            class="font-mono text-xs text-muted-foreground"
            style={{ userSelect: "text" }}
          >
            {() => status()?.dataDir ?? ""}
          </Text>
        </FormRow>
        <FormRow label={st.logRow}>
          <Button
            variant="secondary"
            size="sm"
            onPress={() => openGatewayLog().catch(toastError)}
          >
            {st.logOpen}
          </Button>
        </FormRow>
      </FormSection>
      <FormSection
        title={ui.aboutTitle}
        footer={updateStatus()?.supported ? up.autoCheckHint : undefined}
      >
        <FormRow label={ui.versionLabel}>
          <Text class="text-xs text-muted-foreground">
            {APP_VERSION}
          </Text>
        </FormRow>
        {/* 开发包和从源码运行时不检查更新，这两行也就不出现 */}
        {() =>
          updateStatus()?.supported ? (
            <>
              <FormRow label={up.checkRow}>
                <View class="flex-row items-center gap-2">
                  <Text class="text-xs text-muted-foreground">
                    {updateChecking()
                      ? up.checking
                      : updateCheckFailed()
                        ? up.checkFailed
                        : updateStatus()?.available
                          ? ""
                          : up.upToDate}
                  </Text>
                  {updateStatus()?.available ? (
                    <Button size="sm" onPress={() => updateDialogOpen.set(true)}>
                      {up.viewUpdate(updateStatus()!.available!.version)}
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={updateChecking()}
                      onPress={() => void checkForUpdate(true)}
                    >
                      {up.checkNow}
                    </Button>
                  )}
                </View>
              </FormRow>
              <FormRow label={up.autoCheckRow}>
                <Switch
                  accessibilityLabel={up.autoCheckRow}
                  checked={autoUpdateCheck()}
                  onChange={({ checked }) => setAutoUpdateCheck(checked)}
                  class={SWITCH_TRACK_CLASS}
                  thumbClass={SWITCH_THUMB_CLASS}
                />
              </FormRow>
            </>
          ) : null
        }
        <FormRow label={w.onboardingRow}>
          <Button
            variant="secondary"
            size="sm"
            onPress={() => void restoreOnboarding().catch(toastError)}
          >
            {w.showOnboarding}
          </Button>
        </FormRow>
      </FormSection>
      <Dialog
        open={changeOpen()}
        title={st.changeTitle}
        size="compact"
        onClose={closeChange}
        footer={
          <>
            <Button
              variant="secondary"
              disabled={changing()}
              onPress={closeChange}
            >
              {ui.cancel}
            </Button>
            <Button
              disabled={changing() || !currentPassword() || !newPassword()}
              onPress={changeMaster}
            >
              {() => (changing() ? st.changing : st.change)}
            </Button>
          </>
        }
      >
        <Field label={st.currentPassword}>
          <Input
            label={st.currentPassword}
            masked
            autoFocus
            value={currentPassword()}
            onChange={(v) => currentPassword.set(v)}
            placeholder={st.currentPassword}
          />
        </Field>
        <Field label={st.newPassword}>
          <Input
            label={st.newPassword}
            masked
            value={newPassword()}
            onChange={(v) => newPassword.set(v)}
            placeholder={st.newPasswordPlaceholder}
          />
        </Field>
        <Field label={st.confirmPassword}>
          <Input
            label={st.confirmPassword}
            masked
            value={confirmPassword()}
            onChange={(v) => confirmPassword.set(v)}
            placeholder={st.confirmPassword}
            onSubmit={changeMaster}
          />
        </Field>
        {() =>
          changeError() ? (
            <Text class={`text-xs ${DANGER_TEXT}`}>{changeError()}</Text>
          ) : null
        }
        <Text class="text-xs leading-5 text-muted-foreground">
          {() =>
            status()?.keychainSupported
              ? st.changeHint
              : st.changeHintWithoutKeychain
          }
        </Text>
      </Dialog>
      <Dialog
        open={trustOpen()}
        title={sm.title}
        onClose={closeTrust}
        size="wide"
        footer={
          <>
            <Button
              variant="secondary"
              disabled={pinBusy()}
              onPress={closeTrust}
            >
              {ui.close}
            </Button>
            {() =>
              pinTarget() ? (
                <>
                  <Button
                    variant="secondary"
                    disabled={pinBusy()}
                    onPress={() => {
                      pinTarget.set(null);
                      pinPassword.set("");
                    }}
                  >
                    {sm.back}
                  </Button>
                  <Button
                    disabled={pinBusy() || !pinPassword()}
                    onPress={forgetPin}
                  >
                    {pinBusy() ? sm.busy : sm.forget}
                  </Button>
                </>
              ) : null
            }
          </>
        }
      >
        {() =>
          pinTarget() ? (
            <View class="gap-3">
              <Text class="text-[13px] text-foreground">{pinTarget()}</Text>
              <Text
                class="font-mono text-xs text-foreground"
                style={{ userSelect: "text" }}
              >
                {pins()[pinTarget()!]?.fingerprint}
              </Text>
              <Text class="text-xs leading-5 text-muted-foreground">
                {sm.forgetHint}
              </Text>
              <Field label={ui.masterPassword}>
                <Input
                  masked
                  value={pinPassword()}
                  onChange={(v) => pinPassword.set(v)}
                  placeholder={ui.masterPassword}
                  onSubmit={forgetPin}
                />
              </Field>
            </View>
          ) : (
            <View class="gap-3">
              <Text class="text-xs leading-5 text-muted-foreground">
                {sm.hint}
              </Text>
              {() =>
                pinLoading() ? (
                  <Text class="text-xs text-muted-foreground">
                    {sm.loading}
                  </Text>
                ) : pinFailed() ? (
                  <Text class={`text-xs ${DANGER_TEXT}`}>
                    {sm.failed}
                  </Text>
                ) : Object.keys(pins()).length === 0 ? (
                  <Text class="text-xs text-muted-foreground">{sm.empty}</Text>
                ) : (
                  Object.entries(pins()).map(([identity, pin]) => (
                    <View class="gap-2 rounded-lg border border-border px-3 py-3">
                      <View class="flex-row items-center gap-3">
                        <Text class="flex-1 text-[13px] text-foreground">
                          {identity}
                        </Text>
                        <Button
                          variant="dangerLink"
                          label={`${sm.forget} ${identity}`}
                          onPress={() => {
                            pinTarget.set(identity);
                            pinPassword.set("");
                          }}
                        >
                          {sm.forget}
                        </Button>
                      </View>
                      <Text
                        class="font-mono text-xs text-foreground"
                        style={{ userSelect: "text" }}
                      >
                        {pin.fingerprint}
                      </Text>
                    </View>
                  ))
                )
              }
            </View>
          )
        }
      </Dialog>
    </Page>
  );
}

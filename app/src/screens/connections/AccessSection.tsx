// 连接弹窗的“AI 访问权限”分区：只读或权限模式、sudo、写入确认与环境标记。
import { Switch } from "../../ui/Switch";
import { Text, View } from "../../ui/View";
import { type ConnectionInput } from "../../lib/api";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { Button } from "../../ui/Button";
import { Disclosure } from "../../ui/Disclosure";
import { FormRow, FormSection } from "../../ui/Form";
import { Input } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { DANGER_TEXT, SWITCH_THUMB_CLASS, SWITCH_TRACK_CLASS, WARNING_TEXT } from "../../ui/theme";
import { type ConnectionsModel } from "./model";
import { Slot } from "../../ui/View";

/** AI 访问权限分区。 */
export function AccessSection(props: { model: ConnectionsModel }) {
  const {
    showDefaults,
    showRules,
    form,
    currentType,
    sudoNotice,
    currentPolicy,
    pending,
    set,
    canJump,
    isSsh,
    jumpCandidates,
    chooseJump,
    jumpItems,
    defaultCommands,
    allowlistIsDefault,
    commandDraft,
    allowlistText,
    setAllowlist,
    setSshPolicy,
    sshKeyLogin,
    sudoHasPassword,
    permissionSummary,
    adoptSudo,
    approvalEverywhere,
  } = props.model;
  return (
    <>
    <Slot
      of={() =>
        isSsh() ? (
          <FormSection title={m.permissionTitle}>
            <FormRow label={m.sshMode}>
              <Select
                plain
                required
                disabled={pending()}
                widthClass="flex-1"
                placeholder={m.sshMode}
                items={[
                  { value: "readonly", title: m.sshReadonly },
                  { value: "allowlist", title: m.sshAllowlist },
                  { value: "unrestricted", title: m.sshUnrestricted },
                ]}
                value={currentPolicy()}
                onChange={(v) =>
                  setSshPolicy(v as ConnectionInput["sshPolicy"])
                }
              />
            </FormRow>
            <FormRow stacked>
              {/* 一句话说清这条连接最终给了 AI 什么，不用靠读几段说明去推断 */}
              <Text class="py-1 text-[13px] font-medium leading-5 text-foreground">
                {permissionSummary()}
              </Text>
            </FormRow>
            <FormRow stacked>
              <View class="gap-3 py-1">
                <View class="flex-row items-center gap-3">
                  <Text
                    class={`flex-1 text-xs leading-5 ${currentPolicy() === "unrestricted" ? DANGER_TEXT : "text-muted-foreground"}`}
                  >
                    {currentPolicy() === "readonly"
                      ? m.sshDefaultSummary(defaultCommands().length)
                      : currentPolicy() === "allowlist"
                        ? m.sshCustomSummary
                        : m.sshUnrestrictedHint}
                  </Text>
                  {() =>
                    currentPolicy() === "readonly" ? (
                      <Button
                        variant="link"
                        size="sm"
                        onPress={() => showDefaults.update((v) => !v)}
                      >
                        {showDefaults()
                          ? m.sshHideCommands
                          : m.sshViewCommands}
                      </Button>
                    ) : null
                  }
                </View>
                {() =>
                  currentPolicy() === "readonly" && showDefaults() ? (
                    <Text
                      class="font-mono text-xs leading-5 text-muted-foreground"
                      style={{ userSelect: "text" }}
                    >
                      {defaultCommands()
                        .map((c) => c.replace(/ /g, "\u00a0"))
                        .join("   ")}
                    </Text>
                  ) : null
                }
                {() =>
                  currentPolicy() === "allowlist" ? (
                    <View class="gap-2">
                      <View class="flex-row justify-end">
                        <Button
                          variant="link"
                          size="sm"
                          disabled={pending() || allowlistIsDefault()}
                          onPress={() => {
                            commandDraft.set(null);
                            set("commandAllowlist", defaultCommands());
                          }}
                        >
                          {m.sshFromDefaults}
                        </Button>
                      </View>
                      <Input
                        label={m.sshAllowlistShort}
                        disabled={pending()}
                        placeholder={m.sshCommandsPlaceholder}
                        value={allowlistText()}
                        onChange={setAllowlist}
                        multiline
                        class="h-40 font-mono text-xs"
                      />
                    </View>
                  ) : null
                }
                {() =>
                  currentPolicy() !== "unrestricted" ? (
                    <>
                      <Disclosure
                        title={m.sshRules}
                        open={showRules()}
                        onToggle={() => showRules.update((v) => !v)}
                      />
                      {() =>
                        showRules() ? (
                          <Text class="text-xs leading-5 text-muted-foreground">
                            {currentPolicy() === "readonly"
                              ? m.sshReadonlyHint
                              : m.sshAllowlistHint + " " + m.sshListHint}
                          </Text>
                        ) : null
                      }
                    </>
                  ) : null
                }
              </View>
            </FormRow>
<FormRow stacked>
              <View class="gap-1.5 py-1">
                <View class="min-h-[28px] flex-row items-center justify-between gap-3">
                  <Text class="flex-1 text-[13px] text-foreground">
                    {m.sudoSwitch}
                  </Text>
                  <Switch
                    accessibilityLabel={m.sudoSwitch}
                    disabled={pending()}
                    checked={!!form().allowSudo}
                    onChange={({ checked }) => adoptSudo(checked)}
                    class={SWITCH_TRACK_CLASS}
                    thumbClass={SWITCH_THUMB_CLASS}
                  />
                </View>
                {() =>
                  form().allowSudo ? (
                    <>
                      <Text
                        class={`text-xs leading-5 ${currentPolicy() === "unrestricted" ? DANGER_TEXT : "text-muted-foreground"}`}
                      >
                        {m.sudoModeHint[currentPolicy()]}
                      </Text>
                      <Text
                        class={`text-xs leading-5 ${sudoHasPassword() ? "text-muted-foreground" : WARNING_TEXT}`}
                      >
                        {sudoHasPassword()
                          ? sshKeyLogin()
                            ? m.sudoPasswordNoteKey
                            : m.sudoPasswordNote
                          : sshKeyLogin()
                            ? m.sudoNoPasswordKey
                            : m.sudoNoPassword}
                      </Text>
                    </>
                  ) : null
                }
                {() =>
                  sudoNotice() ? (
                    <Text class="text-xs leading-5 text-muted-foreground">
                      {sudoNotice()}
                    </Text>
                  ) : null
                }
                {() =>
                  !form().allowSudo && form().sudoServices?.length ? (
                    <Text class="text-xs leading-5 text-muted-foreground">
                      {m.sudoLegacy(form().sudoServices!.length)}
                    </Text>
                  ) : null
                }
              </View>
            </FormRow>
          </FormSection>
        ) : (
          <FormSection>
            <FormRow label={m.permissionTitle}>
              <Text class="text-[13px] text-foreground">{m.readonly}</Text>
              <Switch
                accessibilityLabel={m.readonly}
                disabled={pending()}
                checked={!!form().readonly}
                onChange={({ checked }) => set("readonly", checked)}
                class={SWITCH_TRACK_CLASS}
                thumbClass={SWITCH_THUMB_CLASS}
              />
            </FormRow>
            <FormRow stacked>
              <Text
                class={`text-xs leading-5 ${form().readonly ? "text-muted-foreground" : DANGER_TEXT}`}
              >
                {form().readonly
                  ? m.readonlyHints[
                      currentType() as keyof typeof m.readonlyHints
                    ]
                  : m.writeHint}
              </Text>
            </FormRow>
            <FormRow label={ui.maskLabel}>
              <Switch
                accessibilityLabel={ui.maskLabel}
                disabled={pending()}
                checked={form().maskSecrets !== false}
                onChange={({ checked }) => set("maskSecrets", checked)}
                class={SWITCH_TRACK_CLASS}
                thumbClass={SWITCH_THUMB_CLASS}
              />
            </FormRow>
          </FormSection>
        )
      }
    />
    {/* 只读的连接本来就不能写，用不到这个开关；设置里的总开关开着时这里跟着显示为开，改不了。 */}
    <Slot
      of={() =>
        form().readonly ? null : (
          <FormSection footer={approvalEverywhere() ? m.approvalEverywhere : m.approvalHint}>
            <FormRow label={m.approvalLabel}>
              <Switch
                accessibilityLabel={m.approvalLabel}
                disabled={pending() || approvalEverywhere()}
                checked={approvalEverywhere() || !!form().requireWriteApproval}
                onChange={({ checked }) => set("requireWriteApproval", checked)}
                class={SWITCH_TRACK_CLASS}
                thumbClass={SWITCH_THUMB_CLASS}
              />
            </FormRow>
          </FormSection>
        )
      }
    />
    <Slot
      of={() =>
        canJump() ? (
          <FormSection
            title={m.connectionOptions}
            footer={form().via ? m.jumpHint : undefined}
          >
            <FormRow label={m.jumpLabel}>
              <Select
                plain
                disabled={pending()}
                items={jumpItems()}
                value={form().via ?? null}
                onChange={chooseJump}
                placeholder={
                  form().via &&
                  !jumpCandidates().some((c) => c.value === form().via)
                    ? m.missingJump
                    : m.direct
                }
                widthClass="flex-1"
              />
            </FormRow>
          </FormSection>
        ) : null
      }
    />
    </>
  );
}

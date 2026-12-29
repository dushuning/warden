// 连接弹窗的“AI 访问权限”分区。数据库是一个“只读”开关；SSH 是两个问题：
// 可以用哪些命令（查看命令之上额外放行的几条，或不限制），以及能不能用 sudo。之后是写入确认。
import { Switch } from "../../ui/Switch";
import { Text, View } from "../../ui/View";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { Button } from "../../ui/Button";
import { Disclosure } from "../../ui/Disclosure";
import { FormRow, FormSection } from "../../ui/Form";
import { Field, Input } from "../../ui/Input";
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
    unrestricted,
    pending,
    set,
    canJump,
    isSsh,
    jumpCandidates,
    chooseJump,
    jumpItems,
    defaultCommands,
    extraText,
    setExtra,
    setUnrestricted,
    retired,
    restoreRetiredCommands,
    dismissRetired,
    sshKeyLogin,
    sudoHasPassword,
    permissionSummary,
    setSudo,
    approvalEverywhere,
  } = props.model;
  return (
    <>
    <Slot
      of={() =>
        isSsh() ? (
          <FormSection title={m.permissionTitle}>
            {/* 升级时改过权限的连接：先说清楚改了什么，再让人往下看现在的设置 */}
            {() => {
              const old = retired();
              if (!old) return null;
              return (
                <FormRow stacked>
                  <View class="gap-1.5 py-1">
                    <Text class={`text-[13px] font-medium leading-5 ${WARNING_TEXT}`}>
                      {m.retiredTitle}
                    </Text>
                    {old.commands ? (
                      <Text class="text-xs leading-5 text-muted-foreground">
                        {old.commands.length
                          ? m.retiredCommands(old.commands.length)
                          : m.retiredEmptyList}
                      </Text>
                    ) : null}
                    {old.sudoServices?.length ? (
                      <Text class="text-xs leading-5 text-muted-foreground">
                        {m.retiredSudoServices(old.sudoServices.length)}
                      </Text>
                    ) : null}
                    {old.configPaths?.length ? (
                      <Text class="text-xs leading-5 text-muted-foreground">
                        {m.retiredConfigPaths(old.configPaths.length)}
                      </Text>
                    ) : null}
                    {old.sudoServices?.map((service) => (
                      <Text class="font-mono text-xs break-all">{service.name} · {service.operations.join(", ")}</Text>
                    ))}
                    {old.configPaths?.map((entry) => (
                      <Text class="font-mono text-xs break-all">{entry.path} · {entry.access}</Text>
                    ))}
                    <View class="flex-row flex-wrap items-center gap-3">
                      {old.commands?.length ? (
                        <Button
                          variant="link"
                          size="sm"
                          disabled={pending()}
                          onPress={restoreRetiredCommands}
                        >
                          {m.retiredRestore}
                        </Button>
                      ) : null}
                      <Button variant="link" size="sm" disabled={pending()} onPress={dismissRetired}>
                        {m.retiredDismiss}
                      </Button>
                    </View>
                  </View>
                </FormRow>
              );
            }}
            <FormRow stacked>
              {/* 一句话说清这条连接最终给了 AI 什么，不用靠读几段说明去推断 */}
              <Text class="py-1 text-[13px] font-medium leading-5 text-foreground">
                {permissionSummary()}
              </Text>
            </FormRow>
            {/* 第一个问题：可以用哪些命令。查看命令是固定的基础，下面只填额外要放行的。 */}
            {() =>
              unrestricted() ? null : (
                <FormRow stacked>
                  <View class="gap-3 py-1">
                    <View class="flex-row items-center gap-3">
                      <Text class="flex-1 text-xs leading-5 text-muted-foreground">
                        {m.sshViewSummary(defaultCommands().length)}
                      </Text>
                      <Button
                        variant="link"
                        size="sm"
                        onPress={() => showDefaults.update((v) => !v)}
                      >
                        {showDefaults() ? m.sshHideCommands : m.sshViewCommands}
                      </Button>
                    </View>
                    {() =>
                      showDefaults() ? (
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
                    <Field label={m.sshExtraLabel} hint={m.sshExtraHint}>
                      <Input
                        label={m.sshExtraLabel}
                        disabled={pending()}
                        placeholder={m.sshExtraPlaceholder}
                        value={extraText()}
                        onChange={setExtra}
                        multiline
                        class="h-24 font-mono text-xs"
                      />
                    </Field>
                    <Disclosure
                      title={m.sshRules}
                      open={showRules()}
                      onToggle={() => showRules.update((v) => !v)}
                    />
                    {() =>
                      showRules() ? (
                        <Text class="text-xs leading-5 text-muted-foreground">
                          {m.sshRulesText}
                        </Text>
                      ) : null
                    }
                  </View>
                </FormRow>
              )
            }
            <FormRow stacked>
              <View class="gap-1.5 py-1">
                <View class="min-h-[28px] flex-row items-center justify-between gap-3">
                  <Text class="flex-1 text-[13px] text-foreground">
                    {m.sshUnrestrictedRow}
                  </Text>
                  <Switch
                    accessibilityLabel={m.sshUnrestrictedRow}
                    disabled={pending()}
                    checked={unrestricted()}
                    onChange={({ checked }) => setUnrestricted(checked)}
                    class={SWITCH_TRACK_CLASS}
                    thumbClass={SWITCH_THUMB_CLASS}
                  />
                </View>
                {() =>
                  unrestricted() ? (
                    <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>
                      {m.sshUnrestrictedHint}
                    </Text>
                  ) : null
                }
              </View>
            </FormRow>
            {/* 第二个问题：以谁的身份运行。它不改变上面能用哪些命令。 */}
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
                    onChange={({ checked }) => setSudo(checked)}
                    class={SWITCH_TRACK_CLASS}
                    thumbClass={SWITCH_THUMB_CLASS}
                  />
                </View>
                {() =>
                  form().allowSudo ? (
                    <>
                      <Text
                        class={`text-xs leading-5 ${unrestricted() ? DANGER_TEXT : "text-muted-foreground"}`}
                      >
                        {unrestricted()
                          ? m.sudoModeHint.unrestricted
                          : form().extraCommands?.length
                            ? m.sudoModeHint.extra
                            : m.sudoModeHint.readonly}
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

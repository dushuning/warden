// 连接弹窗的“更多选项”：超时、TLS、禁止路径、允许访问的目录等。
import { ConfigPathsEditor } from "../../ui/SshCapabilities";
import { Text, View } from "../../ui/View";
import { connectionMessages as m } from "../../lib/messages";
import { Disclosure } from "../../ui/Disclosure";
import { FormRow, FormSection } from "../../ui/Form";
import { Field, Input } from "../../ui/Input";
import { type ConnectionsModel } from "./model";
import { Slot } from "../../ui/View";

/** 更多选项分区。 */
export function AdvancedSection(props: { model: ConnectionsModel }) {
  const {
    advanced,
    attempted,
    form,
    deniedPathsDraft,
    httpPathsDraft,
    isHttpApi,
    capabilitySeed,
    pathsProblem,
    pending,
    set,
    canJump,
    isSsh,
  } = props.model;
  return (
    <Slot
      of={() =>
        canJump() ? (
          <View class="gap-2">
            <Disclosure
              title={m.advanced}
              hint={
                isSsh() ? m.sshAdvancedHint : isHttpApi() ? m.httpAdvancedHint : m.advancedHintNoJump
              }
              open={advanced()}
              disabled={pending()}
              onToggle={() => advanced.update((v) => !v)}
            />
            {() =>
              advanced() ? (
                <>
                  {() =>
                    isHttpApi() ? (
                      <Field label={m.httpPathsLabel} hint={m.httpPathsHint}>
                        <Input
                          label={m.httpPathsLabel}
                          multiline
                          disabled={pending()}
                          value={httpPathsDraft() ?? (form().httpPaths ?? []).join("\n")}
                          onChange={(value) => {
                            httpPathsDraft.set(value);
                            set(
                              "httpPaths",
                              value
                                .split("\n")
                                .map((p) => p.trim())
                                .filter(Boolean),
                            );
                          }}
                          placeholder={m.httpPathsPlaceholder}
                        />
                      </Field>
                    ) : null
                  }
                  {() =>
                    isSsh() ? (
                      <View class="gap-3">
                        <Field
                          label={m.deniedPathsLabel}
                          hint={m.deniedPathsHint}
                        >
                          <Input
                            label={m.deniedPathsLabel}
                            multiline
                            disabled={pending()}
                            value={
                              deniedPathsDraft() ??
                              (form().deniedPaths ?? []).join("\n")
                            }
                            onChange={(value) => {
                              deniedPathsDraft.set(value);
                              set(
                                "deniedPaths",
                                value
                                  .split("\n")
                                  .map((p) => p.trim())
                                  .filter(Boolean),
                              );
                            }}
                          />
                        </Field>
                        <FormSection
                          title={m.configPathsTitle}
                          footer={m.configPathsHint}
                        >
                          <ConfigPathsEditor
                            seed={capabilitySeed()}
                            value={form().configPaths}
                            disabled={pending()}
                            onChange={(value) => set("configPaths", value)}
                            showProblem={attempted()}
                            onProblem={(problem) => pathsProblem.set(problem)}
                          />
                        </FormSection>
                      </View>
                    ) : null
                  }
                  <FormSection
                    footer={[form().via ? m.jumpHint : "", m.timeoutHint]
                      .filter(Boolean)
                      .join(" ")}
                  >
                    <FormRow label={m.timeoutLabel}>
                      <Input
                        label={m.timeoutLabel}
                        disabled={pending()}
                        plain
                        class="w-24"
                        value={String(form().timeoutSecs ?? "")}
                        onChange={(v) =>
                          set("timeoutSecs", v.replace(/[^0-9]/g, ""))
                        }
                        placeholder={m.timeoutPlaceholder}
                      />
                      <Text class="text-[13px] text-muted-foreground">
                        {m.timeoutUnit}
                      </Text>
                    </FormRow>
                  </FormSection>
                </>
              ) : null
            }
          </View>
        ) : null
      }
    />
  );
}

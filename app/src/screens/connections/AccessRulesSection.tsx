// 连接弹窗的“表和列限制”：SQL 连接可选地不让 AI 读取指定的表或列。
// 默认收起；两段多行文本各自保留原文，结构分支只跟连接类型和展开状态走，敲字不会重建输入框。
import { Text, View } from "../../ui/View";
import { connectionMessages as m } from "../../lib/messages";
import { deniedColumnCount } from "../../lib/sqlRules";
import { Disclosure } from "../../ui/Disclosure";
import { Field, Input } from "../../ui/Input";
import { DANGER_TEXT, WARNING_TEXT } from "../../ui/theme";
import { type ConnectionsModel } from "./model";
import { Slot } from "../../ui/View";

const NOTE = "text-xs leading-5 text-muted-foreground";
const RULES_INPUT_CLASS = "h-20 font-mono text-xs";

/** 表和列限制分区。 */
export function AccessRulesSection(props: { model: ConnectionsModel }) {
  const {
    showAccessRules,
    hasAccessRules,
    deniedTablesText,
    deniedColumnsText,
    accessRules,
    setAccessRules,
    attempted,
    form,
    pending,
  } = props.model;
  const configured = () =>
    !!form().deniedTables?.length || !!form().deniedColumns?.length;
  return (
    <Slot
      of={() =>
        hasAccessRules() ? (
          <View class="gap-2">
            <Disclosure
              title={m.rulesTitle}
              hint={
                configured()
                  ? m.rulesActive(
                      form().deniedTables?.length ?? 0,
                      deniedColumnCount(form().deniedColumns),
                    )
                  : m.rulesHint
              }
              open={showAccessRules()}
              disabled={pending()}
              onToggle={() => showAccessRules.update((v) => !v)}
            />
            {() =>
              showAccessRules() ? (
                <View class="gap-3">
                  <Field label={m.rulesTablesLabel} hint={m.rulesTablesHint}>
                    <Input
                      label={m.rulesTablesLabel}
                      multiline
                      disabled={pending()}
                      placeholder={m.rulesTablesPlaceholder}
                      value={deniedTablesText()}
                      onChange={(value) =>
                        setAccessRules(value, deniedColumnsText())
                      }
                      class={RULES_INPUT_CLASS}
                    />
                  </Field>
                  <Field label={m.rulesColumnsLabel} hint={m.rulesColumnsHint}>
                    <Input
                      label={m.rulesColumnsLabel}
                      multiline
                      disabled={pending()}
                      placeholder={m.rulesColumnsPlaceholder}
                      value={deniedColumnsText()}
                      onChange={(value) =>
                        setAccessRules(deniedTablesText(), value)
                      }
                      class={RULES_INPUT_CLASS}
                    />
                  </Field>
                  {() =>
                    attempted() && accessRules().problem ? (
                      <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>
                        {accessRules().problem}
                      </Text>
                    ) : null
                  }
                  <Text class={NOTE}>{m.rulesNote}</Text>
                  {() =>
                    configured() && !form().readonly ? (
                      <Text class={`text-xs leading-5 ${WARNING_TEXT}`}>
                        {m.rulesWritableNote}
                      </Text>
                    ) : null
                  }
                </View>
              ) : null
            }
          </View>
        ) : null
      }
    />
  );
}

// 新增 / 编辑连接的弹窗：类型、地址、登录、AI 访问权限、更多选项，以及底栏的测试与保存。
import { Text, View } from "../../ui/View";
import {
  type ConnectionInput,
  type ConnectionType,
  type Environment,
  isGuardedEnvironment,
  type TypeInfo,
} from "../../lib/api";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { workflowMessages as w } from "../../lib/messages";
import { toast, types } from "../../lib/store";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { FormRow, FormSection } from "../../ui/Form";
import { Input } from "../../ui/Input";
import { PendingText } from "../../ui/PendingText";
import { Select, type SelectItem } from "../../ui/Select";
import { TypeIcon } from "../../ui/TypeIcon";
import { DANGER_TEXT, SUCCESS_TEXT } from "../../ui/theme";
import { HTTP_API, TEST_RESULT_PREVIEW_CHARS, environmentTitle } from "./shared";
import { type ConnectionsModel } from "./model";
import { AddressSection } from "./AddressSection";
import { LoginSection } from "./LoginSection";
import { AccessSection } from "./AccessSection";
import { AdvancedSection } from "./AdvancedSection";
import { AccessRulesSection } from "./AccessRulesSection";

// 类型下拉里各大类的先后：最常用的数据库在前，服务器在后。
const TYPE_GROUP_ORDER = ["database", "cache", "search", "api", "server"];

/**
 * 类型决定整张表单长什么样，是这个弹窗里最要紧的一个选择：十来种平铺成一列不好找，
 * 所以按大类排在一起、带上列表里用的同一个图标。没见过的大类排在最后，用网关给的名字。
 */
function typeItems(list: TypeInfo[]): SelectItem[] {
  const rank = (t: TypeInfo) => {
    const index = TYPE_GROUP_ORDER.indexOf(t.category);
    return index < 0 ? TYPE_GROUP_ORDER.length : index;
  };
  return [...list]
    .sort((a, b) => rank(a) - rank(b))
    .map((t) => ({
      value: t.value,
      title: t.label,
      group: m.typeGroups[t.category] ?? t.categoryLabel,
      leading: () => <TypeIcon type={t.value} size="sm" />,
    }));
}

/** 新增 / 编辑连接的弹窗。 */
export function ConnectionDialog(props: { model: ConnectionsModel }) {
  const {
    groupNames,
    fieldRefs,
    saveError,
    dialogOpen,
    form,
    currentType,
    syncAccess,
    editing,
    busy,
    testResult,
    sudoersOpen,
    testing,
    testExpanded,
    parentDraft,
    pending,
    set,
    closeDialog,
    fieldError,
    isSsh,
    makeSshReadonly,
    save,
    testDraft,
  } = props.model;
  return (
    <Dialog
      open={dialogOpen()}
      onSave={() => { if (!pending()) void save(); }}
      title={
        parentDraft() ? m.newJumpTitle : editing() ? m.editTitle : ui.addConnection
      }
      onClose={closeDialog}
      footer={
        <View class="flex-1 gap-2">
          {() =>
            saveError() ? (
              <Text class={`text-xs leading-4 ${DANGER_TEXT}`}>
                {saveError()}
              </Text>
            ) : null
          }
          <View class="flex-row items-center gap-2">
            {/* 左半：按钮 + 结果；结果占满剩余宽度并截断，别把右边的按钮挤出去 */}
            <View class="mr-auto flex-1 flex-row items-center gap-3">
              <Button
                variant="secondary"
                disabled={pending()}
                onPress={testDraft}
              >
                {() =>
                  testing() ? m.connecting : isSsh() ? m.testLogin : m.testConnection
                }
              </Button>
              {() => (testing() ? <PendingText /> : null)}
              {() => {
                const r = testResult();
                return r ? (
                  <>
                    <Text
                      class={`flex-1 text-xs leading-4 ${testExpanded() ? "" : "line-clamp-2"} ${r.ok ? SUCCESS_TEXT : DANGER_TEXT}`}
                      style={{ userSelect: "text" }}
                    >
                      {(r.ok ? "✓ " : "✗ ") + r.message}
                    </Text>
                    {/* 驱动原文常常比两行长；截掉的部分往往正是排查要看的 */}
                    {r.sudoers ? (
                      <Button variant="link" size="sm" onPress={() => sudoersOpen.set(true)}>
                        {m.sudoersAction}
                      </Button>
                    ) : null}
                    {r.message.length > TEST_RESULT_PREVIEW_CHARS ? (
                      <Button
                        variant="link"
                        size="sm"
                        onPress={() => testExpanded.update((v) => !v)}
                      >
                        {testExpanded() ? m.testCollapse : m.testExpand}
                      </Button>
                    ) : null}
                  </>
                ) : null;
              }}
            </View>
            <Button
              variant="secondary"
              disabled={pending()}
              onPress={closeDialog}
            >
              {ui.cancel}
            </Button>
            <Button disabled={pending()} onPress={save}>
              {() => (busy() ? m.saving : ui.save)}
            </Button>
          </View>
        </View>
      }
    >
      <FormSection>
        <FormRow label={m.typeLabel}>
          <Select
            items={typeItems(types())}
            value={currentType()}
            onChange={(v) => {
              if (v) {
                set("type", v as ConnectionType);
                set("port", "");
                set("database", "");
                set("via", null);
                // HTTP 接口默认走 HTTPS：鉴权头在明文 HTTP 上谁都能看见，要用明文得自己关掉
                set("tls", v === HTTP_API);
                syncAccess();
              }
            }}
            placeholder={m.typePlaceholder}
            widthClass="flex-1"
            disabled={!!editing() || pending()}
            required
            plain
          />
        </FormRow>
        {() =>
          editing() ? (
            <FormRow stacked>
              <Text class="text-xs text-muted-foreground">{w.typeFixed}</Text>
            </FormRow>
          ) : null
        }
        <FormRow label={ui.name} error={fieldError("name")}>
          <Input
            label={ui.name}
            invalid={!!fieldError("name")}
            ref={(node) => {
              fieldRefs.name = node;
            }}
            disabled={pending()}
            plain
            autoFocus
            value={form().name}
            onChange={(v) => set("name", v)}
            placeholder={isSsh() ? m.sshNamePlaceholder : m.namePlaceholder}
          />
        </FormRow>
      </FormSection>

      <AddressSection model={props.model} />
      <LoginSection model={props.model} />

      <FormSection footer={ui.descriptionHint}>
        <FormRow label={ui.environmentLabel}>
          <Select
            plain
            required
            disabled={pending()}
            items={[...ui.environmentItems]}
            value={form().environment ?? ""}
            onChange={(v) => {
              set(
                "environment",
                (v || null) as ConnectionInput["environment"],
              );
              if (isGuardedEnvironment(v as Environment | null)) {
                set("readonly", true);
                if (isSsh()) makeSshReadonly();
                toast(w.guardedReadonly(environmentTitle(v as Environment)));
              }
            }}
            placeholder={ui.environmentLabel}
            widthClass="flex-1"
          />
        </FormRow>
        <FormRow label={m.groupLabel}>
          <Input
            label={m.groupLabel}
            disabled={pending()}
            plain
            value={form().group ?? ""}
            onChange={(v) => set("group", v)}
            placeholder={m.groupPlaceholder}
            suggestions={groupNames()}
          />
        </FormRow>
        <FormRow label={ui.descriptionLabel}>
          <Input
            label={ui.descriptionLabel}
            disabled={pending()}
            plain
            value={form().description ?? ""}
            onChange={(v) => set("description", v)}
            placeholder={ui.descriptionPlaceholder}
          />
        </FormRow>
      </FormSection>

      <AccessSection model={props.model} />
      <AccessRulesSection model={props.model} />
      <AdvancedSection model={props.model} />
    </Dialog>
  );
}

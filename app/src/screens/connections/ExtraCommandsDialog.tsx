// 从连接列表的权限菜单里直接改“额外允许的命令”的弹窗。
import { Text } from "../../ui/View";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field, Input } from "../../ui/Input";
import { DANGER_TEXT } from "../../ui/theme";
import { type ConnectionsModel } from "./model";

/** 不打开整张连接表单，只改一条 SSH 连接在查看命令之外额外放行的命令。留空保存就是只读。 */
export function ExtraCommandsDialog(props: { model: ConnectionsModel }) {
  const { permissionBusy, extraTarget, extraTargetDraft, permissionError, changePermission } =
    props.model;
  return (
    <Dialog
      open={!!extraTarget()}
      title={m.permissionExtraTitle}
      onClose={() => {
        if (!permissionBusy()) extraTarget.set(null);
      }}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={permissionBusy()}
            onPress={() => extraTarget.set(null)}
          >
            {ui.cancel}
          </Button>
          <Button
            disabled={permissionBusy()}
            onPress={() => {
              const c = extraTarget();
              if (c)
                void changePermission(c, {
                  // 这个弹窗只管“查看之外再放行什么”：保存就是回到受限的状态
                  sshUnrestricted: false,
                  extraCommands: extraTargetDraft()
                    .split("\n")
                    .map((line) => line.trim())
                    .filter(Boolean),
                });
            }}
          >
            {permissionBusy() ? m.permissionSaving : ui.save}
          </Button>
        </>
      }
    >
      {() =>
        permissionError() ? (
          <Text class={`text-xs ${DANGER_TEXT}`}>{permissionError()}</Text>
        ) : null
      }
      <Field label={m.sshExtraLabel} hint={m.permissionExtraHint}>
        <Input
          label={m.sshExtraLabel}
          multiline
          placeholder={m.sshExtraPlaceholder}
          value={extraTargetDraft()}
          disabled={permissionBusy()}
          onChange={(v) => extraTargetDraft.set(v)}
        />
      </Field>
    </Dialog>
  );
}

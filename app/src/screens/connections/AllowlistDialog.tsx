// 从连接列表的权限菜单里直接改命令名单的弹窗。
import { Text } from "../../ui/View";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field, Input } from "../../ui/Input";
import { DANGER_TEXT } from "../../ui/theme";
import { type ConnectionsModel } from "./model";

/** 从列表里直接改“自定义命令”名单的弹窗。 */
export function AllowlistDialog(props: { model: ConnectionsModel }) {
  const {
    permissionBusy,
    allowlistTarget,
    allowlistDraft,
    permissionError,
    changePermission,
  } = props.model;
  return (
    <Dialog
      open={!!allowlistTarget()}
      title={m.permissionAllowlistTitle}
      onClose={() => {
        if (!permissionBusy()) allowlistTarget.set(null);
      }}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={permissionBusy()}
            onPress={() => allowlistTarget.set(null)}
          >
            {ui.cancel}
          </Button>
          <Button
            disabled={permissionBusy()}
            onPress={() => {
              const c = allowlistTarget();
              if (c)
                void changePermission(
                  c,
                  "allowlist",
                  allowlistDraft()
                    .split("\n")
                    .map((v) => v.trim())
                    .filter(Boolean),
                );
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
      <Field label={m.sshAllowlist} hint={m.permissionAllowlistHint}>
        <Input
          label={m.sshAllowlist}
          multiline
          value={allowlistDraft()}
          disabled={permissionBusy()}
          onChange={(v) => allowlistDraft.set(v)}
        />
      </Field>
    </Dialog>
  );
}

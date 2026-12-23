// 连接弹窗上要再输一次主密码的两处：查看已保存的密码；改了地址又要沿用已保存的凭据。
// 两处都是“证明是本人在操作”，所以共用同一个框，只有标题、说明和确认后做的事不同。
import { Text } from "../../ui/View";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { Field, Input } from "../../ui/Input";
import { DANGER_TEXT } from "../../ui/theme";
import { type ConnectionsModel } from "./model";

function MasterPrompt(props: {
  model: ConnectionsModel;
  open: boolean;
  title: string;
  /** 网关给的具体原因（比如“这条连接是其他连接的跳板”），显示在输入框上方。 */
  reason?: string;
  hint: string;
  error: string;
  busy: boolean;
  onInput: () => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { masterPassword } = props.model;
  return (
    <Dialog
      open={props.open}
      title={props.title}
      size="compact"
      onClose={props.onClose}
      footer={
        <>
          <Button variant="secondary" disabled={props.busy} onPress={props.onClose}>
            {ui.cancel}
          </Button>
          <Button disabled={props.busy} onPress={props.onConfirm}>
            {m.revealConfirm}
          </Button>
        </>
      }
    >
      {() =>
        props.reason ? (
          <Text class="text-[13px] leading-5 text-foreground">{props.reason}</Text>
        ) : null
      }
      {() =>
        props.error ? (
          <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>{props.error}</Text>
        ) : null
      }
      <Field label={ui.masterPassword} hint={props.hint}>
        <Input
          disabled={props.busy}
          value={masterPassword()}
          onChange={(v) => {
            masterPassword.set(v);
            props.onInput();
          }}
          masked
          autoFocus
          placeholder={ui.masterPassword}
          onSubmit={props.onConfirm}
        />
      </Field>
    </Dialog>
  );
}

/** 验证主密码后查看已保存的密码。 */
export function RevealDialog(props: { model: ConnectionsModel }) {
  const { busy, revealOpen, revealError, reveal, closeReveal } = props.model;
  return (
    <MasterPrompt
      model={props.model}
      open={revealOpen()}
      title={m.revealTitle}
      hint={m.revealHint}
      error={revealError()}
      busy={busy()}
      onInput={() => revealError.set("")}
      onConfirm={reveal}
      onClose={closeReveal}
    />
  );
}

/** 改了地址或跳板、又要沿用已保存的凭据：验证主密码后接着保存或测试。 */
export function MoveConfirmDialog(props: { model: ConnectionsModel }) {
  const { busy, testing, moveConfirm, moveError, confirmMove, closeMoveConfirm } = props.model;
  return (
    <MasterPrompt
      model={props.model}
      open={!!moveConfirm()}
      title={m.moveTitle}
      reason={moveConfirm()?.reason}
      hint={m.moveHint}
      error={moveError()}
      busy={busy() || testing()}
      onInput={() => moveError.set("")}
      onConfirm={() => void confirmMove()}
      onClose={closeMoveConfirm}
    />
  );
}

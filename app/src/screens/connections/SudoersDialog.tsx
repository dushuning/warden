// 登录测试带回的 sudoers 规则：规则本身、怎么安装、限制不了什么。
import { Text, View } from "../../ui/View";
import { copyText } from "../../lib/clipboard";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { CARD_BG, SEPARATOR, WARNING_TEXT } from "../../ui/theme";
import { SUDOERS_NOTE } from "./shared";
import { type ConnectionsModel } from "./model";

/** 登录测试带回的 sudoers 规则。 */
export function SudoersDialog(props: { model: ConnectionsModel }) {
  const {
    testResult,
    sudoersOpen,
  } = props.model;
  return (
    <Dialog
      open={sudoersOpen() && !!testResult()?.sudoers}
      title={m.sudoersTitle}
      size="wide"
      onClose={() => sudoersOpen.set(false)}
      footer={
        <>
          <Button
            variant="secondary"
            onPress={() => void copyText(testResult()?.sudoers?.rules ?? "")}
          >
            {m.sudoersCopy}
          </Button>
          <Button variant="secondary" onPress={() => sudoersOpen.set(false)}>
            {ui.close}
          </Button>
        </>
      }
    >
      {() => {
        const rules = testResult()?.sudoers;
        if (!rules) return null;
        const notes = [
          m.sudoersInstall(rules.file),
          rules.passwordless ? m.sudoersPasswordless : m.sudoersPassword,
          m.sudoersLimits,
        ];
        return (
          <>
            <Text class={SUDOERS_NOTE}>{m.sudoersIntro}</Text>
            <View class={`rounded-lg border ${SEPARATOR} ${CARD_BG} px-3 py-2`}>
              <Text
                class="whitespace-pre-wrap font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]"
                style={{ userSelect: "text" }}
              >
                {rules.rules}
              </Text>
            </View>
            {notes.map((note) => (
              <Text class={SUDOERS_NOTE}>{note}</Text>
            ))}
            {rules.missing.length ? (
              <Text class={`text-xs leading-5 ${WARNING_TEXT}`}>
                {m.sudoersMissing(rules.missing.join(ui.listSeparator))}
              </Text>
            ) : null}
            {rules.skipped.length ? (
              <Text class={`text-xs leading-5 ${WARNING_TEXT}`}>
                {m.sudoersSkipped(rules.skipped.join(ui.listSeparator))}
              </Text>
            ) : null}
          </>
        );
      }}
    </Dialog>
  );
}

// 接入说明：先推一键接入，再列 AI 能用的工具和手动接入方式。命令可一键复制。
import { Text, View, type Children } from "../ui/View";
import { signal } from "../lib/reactive";
import { gatewayEntry, mcpAddCommand } from "../lib/gateway";
import { GATEWAY_FILE, IS_WINDOWS } from "../lib/platform";
import { guideMessages as m, shellMessages as sm, uiMessages as ui } from "../lib/messages";
import { page, pendingIssue, status } from "../lib/store";
import { Button } from "../ui/Button";
import { ListRow, ListSection } from "../ui/List";
import { Disclosure } from "../ui/Disclosure";
import { Page } from "../ui/Page";
import { CARD_BG, SEPARATOR } from "../ui/theme";
import { copyText } from "../lib/clipboard";

const TOKEN_PLACEHOLDER = m.tokenPlaceholder;

function Section(props: { title: string; children?: Children }) {
  return (
    <View class="gap-2.5">
      <Text class="px-1 text-[13px] font-semibold text-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}

function P(props: { children?: Children }) {
  return <Text class="text-[13px] leading-5 text-foreground">{props.children}</Text>;
}

/** 卡片里的小标题 + 内容（手动接入的每种方式一块） */
function Block(props: { title: string; children?: Children }) {
  return (
    <View class={`gap-2 border-b ${SEPARATOR} px-4 py-3.5`}>
      <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}

/** 命令块：等宽字体 + 右上角复制 */
function Code(props: { text: string }) {
  return (
    <View class="flex-row items-start gap-2 rounded-lg border border-border bg-background px-3 py-2">
      {/* 命令行示例是多行的：保留换行（网页默认把换行当空格，几条命令会挤成一行），过长的行仍自动折行。 */}
      <Text class="flex-1 whitespace-pre-wrap font-mono text-xs leading-5 text-foreground" style={{ userSelect: "text" }}>
        {props.text}
      </Text>
      <Button variant="link" size="sm" onPress={() => copyText(props.text)}>
        {m.copy}
      </Button>
    </View>
  );
}

/** 跳到令牌页并直接打开接入向导 */
function startIssue() {
  pendingIssue.set(true);
  page.set("tokens");
}

export function Guide() {
  const showTools = signal(false);
  const commands = m.cliCommands;
  // Windows 上给 PowerShell 写法；程序路径由网关自己报告，打包后不依赖启动器设置环境变量。
  const cli = IS_WINDOWS
    ? [
        `$env:WARDEN_TOKEN = "${TOKEN_PLACEHOLDER}"`,
        `$warden = '${(status()?.executable ?? GATEWAY_FILE).replace(/'/g, "''")}'`,
        ...commands.map((command) => `& $warden ${command}`),
      ].join("\n")
    : [
        `export WARDEN_TOKEN=${TOKEN_PLACEHOLDER}`,
        `WARDEN_BIN='${gatewayEntry().replace(/'/g, "'\\''")}'`,
        ...commands.map((command) => `"$WARDEN_BIN" ${command}`),
      ].join("\n");
  return (
    <Page title={sm.nav.guide} description={m.pageDescription} readable>
      <View class={`flex-row items-center gap-5 rounded-xl border ${SEPARATOR} ${CARD_BG} px-5 py-4`}>
        <View class="flex-1 gap-1">
          <Text class="text-[14px] font-semibold text-foreground">{m.quickTitle}</Text>
          <Text class="text-xs leading-5 text-muted-foreground">{m.quickBody}</Text>
        </View>
        <Button onPress={startIssue}>{m.quickAction}</Button>
      </View>

      <View class="gap-3">
      <Disclosure title={ui.toolsMore} open={showTools()} onToggle={() => showTools.update((value) => !value)} />
      {() => showTools() ? <Section title={m.toolsTitle}>
        <View class="gap-2">
          <ListSection>
            {m.tools.map(([name, desc]) => (
              <ListRow compact>
                <Text class="w-52 font-mono leading-5 text-xs text-foreground">{name}</Text>
                <Text class="flex-1 text-xs leading-5 text-muted-foreground">{desc}</Text>
              </ListRow>
            ))}
          </ListSection>
          <Text class="px-1 text-xs leading-4 text-muted-foreground">{m.example}</Text>
        </View>
      </Section> : null}
      </View>

      <Section title={m.manualTitle}>
        <View class={`overflow-hidden rounded-xl border ${SEPARATOR} ${CARD_BG}`}>
          <View class="-mb-px">
            <Block title={m.claudeTitle}>
              <Text class="text-xs leading-5 text-muted-foreground">{m.claudeHint}</Text>
              <Code text={mcpAddCommand(TOKEN_PLACEHOLDER)} />
              <Text class="text-xs leading-4 text-muted-foreground">{m.scope}</Text>
              <Text class="text-xs leading-4 text-muted-foreground">{m.resume}</Text>
            </Block>
            <Block title={m.cliTitle}>
              <Code text={cli} />
            </Block>
          </View>
        </View>
      </Section>

      <Section title={m.notesTitle}>
        <View class="gap-1.5 px-1">
          <P>{`· ${m.serviceSupport}`}</P>
          <P>{`· ${m.appClosed}`}</P>
          <P>{`· ${m.locked}`}</P>
          <P>{`· ${m.reconnect}`}</P>
          <P>{() => `· ${m.isolate(status()?.dataDir ?? "")}`}</P>
        </View>
      </Section>
    </Page>
  );
}

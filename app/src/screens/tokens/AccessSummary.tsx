import { createMemo } from "solid-js";
import { type Token } from "../../lib/api";
import { uiMessages as ui } from "../../lib/messages";
import { accessLines, type AccessLevel } from "../../lib/permissions";
import { connections } from "../../lib/store";
import { Tag, type TagTone } from "../../ui/Tag";
import { disabledHop } from "../connections/shared";

const levels: Record<AccessLevel, [string, TagTone]> = {
  readonly: [ui.accessReadonly, "neutral"],
  writable: [ui.accessWritable, "warning"],
  // 额外命令里可能有重启服务这类写操作，和“读写”同一档提醒
  sshExtra: [ui.accessSshExtraTag, "warning"],
  sshUnrestricted: [ui.accessSshUnrestricted, "danger"],
};

// 权限跟环境绑定。测试库可写不能让生产只读库看起来也能写。
export function AccessSummary(props: { token: Token }) {
  const labels = createMemo(() => {
    const tags = new Map<string, TagTone>();
    const lines = accessLines(props.token, connections());
    for (const { connection, level, production } of lines) {
      if (disabledHop(connection)) continue;
      const [access, tone] = levels[level];
      const environment = ui.environmentItems.find((item) => item.value === connection.environment)?.title;
      const label = [environment || ui.environmentUnmarked, access, connection.allowSudo && ui.accessSudoTag]
        .filter(Boolean).join(" · ");
      tags.set(label, connection.allowSudo ? "danger" : production && tone === "neutral" ? "warning" : tone);
    }
    if (!tags.size && lines.length) tags.set(ui.accessNoneActive, "neutral");
    return [...tags];
  });
  return <>{labels().map(([label, tone]) => <Tag tone={tone}>{label}</Tag>)}</>;
}

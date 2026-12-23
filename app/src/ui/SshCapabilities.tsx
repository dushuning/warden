// SSH 允许访问的目录编辑器（放在更多选项里）。
// 每行自带信号，结构只在增删行时重建——若跟着表单每次按键重渲染，输入框会被重建并丢焦点。
import { untrack as untracked } from "solid-js";
import { effect, signal, type Signal } from "../lib/reactive";
import { Text, View } from "./View";
import { connectionMessages as m } from "../lib/messages";
import {
  DEFAULT_CONFIG_ACCESS,
  configGrants,
  normalizeConfigPath,
  validConfigPath,
  type ConfigPath,
} from "../lib/sshCapabilities";
import { Button } from "./Button";
import { FormRow } from "./Form";
import { Input } from "./Input";
import { Select } from "./Select";
import { DANGER_TEXT } from "./theme";

const NOTE = "text-xs leading-5 text-muted-foreground";

interface PathRow {
  path: Signal<string>;
  access: Signal<ConfigPath["access"]>;
}
const pathRow = (
  path = "",
  access: ConfigPath["access"] = DEFAULT_CONFIG_ACCESS,
): PathRow => ({ path: signal(path), access: signal(access) });

export function ConfigPathsEditor(props: {
  seed: number;
  value: ConfigPath[] | null | undefined;
  disabled: boolean;
  onChange: (value: ConfigPath[]) => void;
  onProblem: (problem: string | null) => void;
  showProblem: boolean;
}) {
  const rows = signal<PathRow[]>([]);
  effect(() => {
    void props.seed;
    untracked(() => {
      rows.set((props.value ?? []).map((p) => pathRow(p.path, p.access)));
      props.onProblem(problem());
    });
  });
  // 加了一行就必须填完：只选了权限没填路径的行若被丢弃，会保存成“没有目录限制”
  const problem = (): string | null => {
    const seen = new Set<string>();
    for (const row of rows()) {
      const path = row.path().trim();
      if (!path) return m.configPathMissing;
      if (!validConfigPath(path)) return m.configPathBad(path);
      const normalized = normalizeConfigPath(path);
      if (normalized === "/") return m.configPathRoot;
      if (seen.has(normalized)) return m.configPathDuplicate(path);
      seen.add(normalized);
    }
    return null;
  };
  const emit = () => {
    props.onProblem(problem());
    props.onChange(
      configGrants(
        rows().map((r) => ({ path: r.path(), access: r.access() })),
      ),
    );
  };
  return (
    <>
      {() =>
        rows().map((row, index) => (
          <FormRow stacked>
            <View class="gap-1 py-1">
              <View class="flex-row items-center gap-2">
                <Input
                  label={m.configPathName(index + 1)}
                  plain
                  disabled={props.disabled}
                  placeholder={m.configPathPlaceholder}
                  value={row.path()}
                  invalid={!!row.path().trim() && !validConfigPath(row.path())}
                  onChange={(value) => {
                    row.path.set(value);
                    emit();
                  }}
                />
                <Select
                  required
                  disabled={props.disabled}
                  widthClass="w-28"
                  placeholder={m.configAccessLabel(index + 1)}
                  items={[
                    { value: "read", title: m.configAccess.read },
                    { value: "read_write", title: m.configAccess.read_write },
                  ]}
                  value={row.access()}
                  onChange={(value) => {
                    if (!value) return;
                    row.access.set(value as ConfigPath["access"]);
                    emit();
                  }}
                />
                <Button
                  variant="link"
                  size="sm"
                  label={m.configPathRemove(index + 1)}
                  disabled={props.disabled}
                  onPress={() => {
                    rows.update((list) => list.filter((r) => r !== row));
                    emit();
                  }}
                >
                  {m.removeRow}
                </Button>
              </View>
              {() =>
                row.path().trim() && !validConfigPath(row.path()) ? (
                  <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>
                    {m.configPathInvalid}
                  </Text>
                ) : null
              }
            </View>
          </FormRow>
        ))
      }
      <FormRow stacked>
        <View class="flex-row items-center justify-between gap-3 py-1">
          <View class="flex-1 gap-1">
            <Text class={NOTE}>
              {() => (rows().length ? m.configPathsActive : m.configPathsOff)}
            </Text>
            {() =>
              props.showProblem && problem() ? (
                <Text class={`text-xs leading-5 ${DANGER_TEXT}`}>
                  {problem()}
                </Text>
              ) : null
            }
          </View>
          <Button
            variant="link"
            size="sm"
            disabled={props.disabled}
            onPress={() => {
              rows.update((list) => [...list, pathRow()]);
              emit();
            }}
          >
            {m.configPathAdd}
          </Button>
        </View>
      </FormRow>
    </>
  );
}

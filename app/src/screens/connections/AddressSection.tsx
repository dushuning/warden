// 连接弹窗的“地址”分区：SQLite 文件、Linux 连接的快速填写、主机端口与跳板。
import { Switch } from "../../ui/Switch";
import { Text, View } from "../../ui/View";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { Button } from "../../ui/Button";
import { FormRow, FormSection } from "../../ui/Form";
import { Input } from "../../ui/Input";
import { Select } from "../../ui/Select";
import { SWITCH_THUMB_CLASS, SWITCH_TRACK_CLASS } from "../../ui/theme";

import { type ConnectionsModel } from "./model";
import { Slot } from "../../ui/View";

/** 地址分区。 */
export function AddressSection(props: { model: ConnectionsModel }) {
  const {
    fieldRefs,
    form,
    currentType,
    editing,
    sshHosts,
    importText,
    importNote,
    pending,
    set,
    fieldError,
    isHttp,
    isHttpApi,
    defaultPort,
    isSqlite,
    canTls,
    isSsh,
    applySshTarget,
    importFromText,
    chooseSqliteFile,
  } = props.model;
  return (
    <Slot
      of={() =>
        isSqlite() ? (
          <FormSection footer={m.sqliteHint}>
            <FormRow label={m.sqliteFile} error={fieldError("host")}>
              <Input
                label={m.sqliteFile}
                ref={(node) => {
                  fieldRefs.host = node;
                }}
                disabled={pending()}
                plain
                value={form().filePath ?? ""}
                onChange={(v) => set("filePath", v)}
                placeholder={m.sqlitePlaceholder}
              />
              <Button
                variant="secondary"
                size="sm"
                disabled={pending()}
                onPress={chooseSqliteFile}
              >
                {m.chooseFile}
              </Button>
            </FormRow>
          </FormSection>
        ) : (
          // 主机和端口同一行（数据库客户端的通行写法）；TLS 属于"怎么连"，也放这组
          <>
          {() =>
            isSsh() && !editing() ? (
              <FormSection
                title={m.importTitle}
                footer={importNote() || m.importHint}
              >
                <FormRow stacked>
                  <View class="flex-row items-center gap-2">
                    <Input
                      label={m.importPaste}
                      plain
                      disabled={pending()}
                      value={importText()}
                      onChange={importFromText}
                      placeholder={m.importPlaceholder}
                      class="font-mono text-xs"
                    />
                    {() =>
                      sshHosts().length ? (
                        <Select
                          plain
                          required
                          disabled={pending()}
                          items={sshHosts().map((host) => ({
                            value: host.alias,
                            title: host.alias,
                          }))}
                          value={null}
                          onChange={(alias) => {
                            const host = sshHosts().find((h) => h.alias === alias);
                            if (host) applySshTarget(host);
                          }}
                          placeholder={m.importFromConfig}
                          widthClass="w-44"
                        />
                      ) : null
                    }
                  </View>
                </FormRow>
              </FormSection>
            ) : null
          }
          <FormSection
            title={m.addressTitle}
            footer={
              currentType() === "mongodb"
                ? m.mongoDirect
                : canTls()
                  ? // MySQL / MariaDB 的 TLS 不能和跳板同用：选了跳板就在这里说明，不等保存时才报错
                    ["mysql", "mariadb"].includes(currentType()) && form().tls && form().via
                    ? m.tlsNoJump
                    : currentType() === "sqlserver"
                      ? m.tlsHintSqlServer
                      : isHttpApi()
                        ? m.tlsHintHttp
                        : m.tlsHint
                  : undefined
            }
          >
            {/* 主机和端口同一行，两个错误都要显示，不能只露第一个 */}
            <FormRow
              label={ui.host}
              error={[fieldError("host"), fieldError("port")]}
            >
              <Input
                label={ui.host}
                invalid={!!fieldError("host")}
                ref={(node) => {
                  fieldRefs.host = node;
                }}
                disabled={pending()}
                plain
                value={form().host}
                onChange={(v) => set("host", v)}
                placeholder={isHttp() ? m.httpHostPlaceholder : m.hostPlaceholder}
              />
              <Text class="text-[13px] text-muted-foreground">:</Text>
              <View class="w-[76px]">
                <Input
                  label={m.port}
                  invalid={!!fieldError("port")}
                  ref={(node) => {
                    fieldRefs.port = node;
                  }}
                  disabled={pending()}
                  plain
                  value={String(form().port)}
                  onChange={(v) => set("port", v)}
                  placeholder={String(defaultPort())}
                />
              </View>
            </FormRow>
            {() =>
              isHttpApi() ? (
                <FormRow label={m.httpBasePath}>
                  <Input
                    label={m.httpBasePath}
                    disabled={pending()}
                    plain
                    value={form().basePath ?? ""}
                    onChange={(v) => set("basePath", v)}
                    placeholder={m.httpBasePathPlaceholder}
                  />
                </FormRow>
              ) : null
            }
            {() =>
              canTls() ? (
                <FormRow label={m.tls}>
                  <Switch
                    accessibilityLabel={m.tls}
                    disabled={pending()}
                    checked={!!form().tls}
                    onChange={({ checked }) => set("tls", checked)}
                    class={SWITCH_TRACK_CLASS}
                    thumbClass={SWITCH_THUMB_CLASS}
                  />
                </FormRow>
              ) : null
            }
          </FormSection>
          </>
        )
      }
    />
  );
}

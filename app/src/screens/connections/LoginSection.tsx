// 连接弹窗的“登录”分区：用户名、密码或私钥、sudo 密码、数据库。
import { Text, View } from "../../ui/View";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { PATH_SEPARATOR } from "../../lib/platform";
import { Button } from "../../ui/Button";
import { FormRow, FormSection } from "../../ui/Form";
import { Input } from "../../ui/Input";
import { Select } from "../../ui/Select";
import {
  DATABASE_PLACEHOLDER,
  type SshAuth,
  OTHER_KEY_FILE,
  SSH_DIR_HINT,
  fileName,
} from "./shared";
import { type ConnectionsModel } from "./model";
import { Slot } from "../../ui/View";

/** 登录分区。 */
export function LoginSection(props: { model: ConnectionsModel }) {
  const {
    fieldRefs,
    saveError,
    form,
    currentType,
    sshAuth,
    clearPassword,
    editing,
    testResult,
    sshKeys,
    revealOpen,
    revealError,
    masterPassword,
    revealed,
    pending,
    set,
    fieldError,
    usernameRequired,
    isSqlite,
    isRedis,
    isSsh,
    loginHint,
    chooseKeyFile,
    sshKeyLogin,
    hasSecrets,
    isHttpApi,
  } = props.model;
  // 同一个保存位置，三种叫法：数据库是密码，私钥登录的 Linux 是 sudo 密码，HTTP 接口是鉴权头的值
  const secretLabel = () =>
    sshKeyLogin() ? m.sudoPasswordLabel : isHttpApi() ? m.httpAuthValue : ui.password;
  return (
    <Slot
      of={() =>
        isSqlite() ? null : (
          <FormSection
            title={isHttpApi() ? m.httpAuthTitle : m.loginTitle}
            footer={
              <View class="gap-1">
                {() =>
                  loginHint() ? (
                    <Text class="text-xs leading-4 text-muted-foreground">
                      {loginHint()}
                    </Text>
                  ) : null
                }
                {() =>
                  hasSecrets() && !revealed() ? (
                    <Button
                      variant="link"
                      size="sm"
                      disabled={pending()}
                      class="self-start"
                      onPress={() => {
                        revealError.set("");
                        masterPassword.set("");
                        revealOpen.set(true);
                      }}
                    >
                      {m.revealAction}
                    </Button>
                  ) : null
                }
              </View>
            }
          >
            {/* HTTP 接口没有用户名：凭据是一个请求头，名称和值各一行 */}
            {() =>
              isHttpApi() ? (
                <FormRow label={m.httpAuthHeader}>
                  <Input
                    label={m.httpAuthHeader}
                    disabled={pending()}
                    plain
                    value={form().authHeader ?? ""}
                    onChange={(v) => set("authHeader", v)}
                    placeholder={m.httpAuthHeaderPlaceholder}
                  />
                </FormRow>
              ) : (
                <FormRow label={ui.username} error={fieldError("username")}>
                  <Input
                    label={ui.username}
                    invalid={!!fieldError("username")}
                    ref={(node) => {
                      fieldRefs.username = node;
                    }}
                    disabled={pending()}
                    plain
                    value={form().username}
                    onChange={(v) => set("username", v)}
                    placeholder={usernameRequired() ? m.required : m.optional}
                  />
                </FormRow>
              )
            }
            {() =>
              isSsh() ? (
                <FormRow label={m.authLabel}>
                  <Select
                    plain
                    required
                    disabled={pending()}
                    widthClass="flex-1"
                    placeholder={m.authLabel}
                    items={[
                      { value: "password", title: m.authPassword },
                      { value: "key", title: m.authKey },
                    ]}
                    value={sshAuth()}
                    onChange={(v) => {
                      if (!v || pending()) return;
                      sshAuth.set(v as SshAuth);
                      clearPassword.set(false);
                      saveError.set("");
                      testResult.set(null);
                    }}
                  />
                </FormRow>
              ) : null
            }
            {() =>
              !isSsh() || sshAuth() !== "key" ? null : (
                <>
                  <FormRow label={m.keyLabel} error={fieldError("privateKey")}>
                    {() => {
                      const p = form().privateKeyPath;
                      return p && !sshKeys().some((k) => k.path === p) ? (
                        <Text class="text-xs text-muted-foreground line-clamp-1">
                          {fileName(p)}
                        </Text>
                      ) : null;
                    }}
                    <Select
                      disabled={pending()}
                      plain
                      items={[
                        ...sshKeys().map((k) => ({
                          value: k.path,
                          title: `${SSH_DIR_HINT}${PATH_SEPARATOR}${k.name}`,
                        })),
                        { value: OTHER_KEY_FILE, title: m.keyOtherFile },
                      ]}
                      value={
                        form().privateKeyPath &&
                        sshKeys().some(
                          (k) => k.path === form().privateKeyPath,
                        )
                          ? form().privateKeyPath!
                          : null
                      }
                      onChange={chooseKeyFile}
                      placeholder={
                        editing()?.hasPrivateKey
                          ? m.keySaved
                          : m.keyChoose
                      }
                      widthClass="flex-1"
                    />
                  </FormRow>
                  {() =>
                    form().privateKeyPath || editing()?.hasPrivateKey ? (
                      <FormRow label={ui.passphrase}>
                        <Input
                          disabled={pending()}
                          plain
                          label={ui.passphrase}
                          value={form().passphrase ?? ""}
                          onChange={(v) => set("passphrase", v)}
                          masked
                          placeholder={
                            editing()?.hasPassphrase
                              ? m.savedKeepBlank
                              : m.passphrasePlaceholder
                          }
                        />
                      </FormRow>
                    ) : null
                  }
                </>
              )
            }
            <FormRow label={secretLabel()}>
              <Input
                disabled={pending()}
                plain
                label={secretLabel()}
                value={form().password}
                onChange={(v) => {
                  clearPassword.set(false);
                  set("password", v);
                }}
                masked
                placeholder={
                  sshKeyLogin()
                    ? clearPassword()
                      ? m.passwordWillClear
                      : editing()?.hasPassword
                        ? m.savedKeepBlank
                        : m.sudoPasswordOptional
                    : editing()?.hasPassword
                      ? m.savedKeepBlank
                      : isSsh()
                        ? m.loginPasswordPlaceholder
                        : isHttpApi()
                          ? m.httpAuthValuePlaceholder
                          : m.optional
                }
              />
              {() =>
                sshKeyLogin() && editing()?.hasPassword && !clearPassword() ? (
                  <Button
                    variant="link"
                    size="sm"
                    disabled={pending()}
                    label={m.clearPasswordAction}
                    onPress={() => {
                      set("password", "");
                      clearPassword.set(true);
                    }}
                  >
                    {m.removeRow}
                  </Button>
                ) : null
              }
            </FormRow>
            {/* 数据库统一放在登录后面：各类型位置一致，不再有的在这、有的在「更多选项」 */}
            {() =>
              DATABASE_PLACEHOLDER[currentType()] ? (
                <FormRow label={m.serviceDatabase}>
                  <Input
                    label={m.serviceDatabase}
                    disabled={pending()}
                    plain
                    value={form().database ?? ""}
                    onChange={(v) => set("database", v)}
                    placeholder={DATABASE_PLACEHOLDER[currentType()]}
                  />
                </FormRow>
              ) : null
            }
            {() =>
              isRedis() ? (
                <FormRow label={m.redisDatabase}>
                  <Input
                    label={m.redisDatabase}
                    disabled={pending()}
                    plain
                    value={form().database ?? ""}
                    onChange={(v) =>
                      set("database", v.replace(/[^0-9]/g, ""))
                    }
                    placeholder="0"
                  />
                </FormRow>
              ) : null
            }
            {() =>
              currentType() === "mongodb" ? (
                <FormRow label={m.authDatabase}>
                  <Input
                    label={m.authDatabase}
                    disabled={pending()}
                    plain
                    value={form().authDatabase ?? ""}
                    onChange={(v) => set("authDatabase", v)}
                    placeholder="admin"
                  />
                </FormRow>
              ) : null
            }
          </FormSection>
        )
      }
    />
  );
}

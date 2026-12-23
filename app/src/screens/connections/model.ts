// 连接页的状态与操作（不含界面）：列表筛选、表单草稿与校验、保存 / 测试 / 删除、权限快捷修改。
import { untrack as untracked } from "solid-js";
import { Menu } from "../../lib/menu";
import { effect, signal } from "../../lib/reactive";
import {
  admin,
  ApiError,
  MASTER_REJECTED_CODE,
  MASTER_REQUIRED_CODE,
  type Connection,
  type ConnectionInput,
  type ConnectionType,
  isGuardedEnvironment,
  type SshConfigHost,
  type SshKeyFile,
  type SudoersRules,
} from "../../lib/api";
import { connectionMessages as m, uiMessages as ui } from "../../lib/messages";
import { pickFile } from "../../lib/pickFile";
import { jumpHost, parseSshCommand, type SshTarget } from "../../lib/sshImport";
import { isAbsolutePath } from "../../lib/platform";
import {
  formatDeniedColumns,
  formatDeniedTables,
  parseAccessRules,
  supportsAccessRules,
} from "../../lib/sqlRules";
import { workflowMessages as w } from "../../lib/messages";
import { confirm, createDiscardGuard } from "../../lib/confirm";
import { tokenUsable } from "../../lib/permissions";
import { createBulkActions } from "./bulk";
import {
  connectionSearch,
  issueResume,
  page,
  pendingIssue,
  pendingNewConnection,
  connections,
  reloadConnections,
  status,
  toast,
  toastError,
  tokens,
  types,
} from "../../lib/store";
import { type InputRef } from "../../ui/Input";
import {
  DEFAULT_PORT,
  emptyForm,
  USERNAME_REQUIRED,
  HTTP_TYPES,
  PORT_MIN,
  PORT_MAX,
  type FormErrors,
  type SshAuth,
  type DraftSnapshot,
  OTHER_KEY_FILE,
  SSH_DIR_HINT,
  toForm,
  LAST_TYPE_KEY,
  FALLBACK_TYPE,
  NEW_JUMP,
  environmentTitle,
  matchesConnection,
  FLAT_LIST_LIMIT,
  UNMARKED_ENVIRONMENT,
  HTTP_API,
  HTTP_PLAIN_PORT,
} from "./shared";

// ClickHouse 开 TLS 时惯用的 HTTPS 端口
const CLICKHOUSE_TLS_PORT = 8443;

/** 连接页的全部状态和操作。页面和各个弹窗共用同一份，所以放在一处创建，再整个传给它们。 */
/** 列表里的一张卡片：自己起的分组、某种类型，或（不分段时）全部连接。 */
export interface ConnectionSection {
  key: string;
  title?: string;
  /** 按类型分段时的大类名，显示在标题旁 */
  category?: string;
  items: Connection[];
}

export function createConnectionsModel() {
  const permissionBusy = signal(false);
  const allowlistTarget = signal<Connection | null>(null);
  const allowlistDraft = signal("");
  const permissionError = signal("");
  // A dedicated patch preserves credentials and unrelated edits; stale permission snapshots fail on the server.
  async function changePermission(
    c: Connection,
    mode: "readonly" | "allowlist" | "unrestricted",
    commands?: string[],
  ) {
    if (permissionBusy()) return;
    permissionBusy.set(true);
    permissionError.set("");
    try {
      const needsConfirmation =
        mode !== "readonly" &&
        (c.readonly || mode === "unrestricted" || c.sshPolicy === "allowlist");
      const label =
        c.type !== "ssh"
          ? m.readwrite
          : mode === "allowlist"
            ? m.sshAllowlist
            : m.sshUnrestricted;
      if (
        needsConfirmation &&
        !(await confirm(
          c.readonly || mode === "unrestricted"
            ? m.permissionWidenTitle
            : m.permissionChangeTitle,
          m.permissionWidenBody(c.name, label),
          m.permissionConfirm,
        ))
      )
        return;
      const saved = await admin.setConnectionPermissions(
        c,
        mode === "readonly",
        c.type === "ssh" ? mode : undefined,
        commands,
      );
      connections.update((rows) =>
        rows.map((row) => (row.id === saved.id ? saved : row)),
      );
      allowlistTarget.set(null);
      console.log("[connections] permissions_updated", { id: c.id, mode });
      toast(m.permissionUpdated, "success");
    } catch (e) {
      console.warn("[connections] permissions_failed", { id: c.id });
      permissionError.set((e as Error).message);
      // Refresh a conflicting menu without discarding the SSH draft.
      try {
        await reloadConnections();
      } catch (error) {
        console.warn("[connections] permission_refresh_failed", {
          message: (error as Error).message,
        });
      }
    } finally {
      permissionBusy.set(false);
    }
  }
  function permissionMenu(c: Connection) {
    if (permissionBusy()) return;
    const modes =
      c.type === "ssh"
        ? [
            {
              label: m.sshReadonly,
              onSelect: () => void changePermission(c, "readonly"),
              disabled: !!c.readonly,
            },
            {
              label: m.sshAllowlist,
              onSelect: () => {
                permissionError.set("");
                allowlistDraft.set((c.commandAllowlist ?? []).join("\n"));
                allowlistTarget.set(c);
              },
            },
            {
              label: m.sshUnrestricted,
              onSelect: () => void changePermission(c, "unrestricted"),
              disabled: !c.readonly && c.sshPolicy !== "allowlist",
            },
          ]
        : [
            {
              label: m.readonly,
              onSelect: () => void changePermission(c, "readonly"),
              disabled: !!c.readonly,
            },
            {
              label: m.readwrite,
              onSelect: () => void changePermission(c, "unrestricted"),
              disabled: !c.readonly,
            },
          ];
    Menu.popup(modes);
  }
  const query = signal(connectionSearch());
  connectionSearch.set("");
  const permission = signal<string | null>(null);
  const environmentFilter = signal<string | null>(null);
  // 上一次排序还没存完时不接受下一次：两次请求先后到达的顺序不保证，后到的会盖掉先到的
  let reordering = false;
  const fieldRefs: Partial<Record<keyof FormErrors, InputRef>> = {};
  const advanced = signal(false);
  // 默认查看命令的完整列表默认收起
  const showDefaults = signal(false);
  const showRules = signal(false);
  const attempted = signal(false);
  const saveError = signal("");
  const dialogOpen = signal(false);
  const form = signal<ConnectionInput>(emptyForm());
  // Structural branches observe only type changes; subscribing them to every keystroke remounts native editors.
  const currentType = signal<ConnectionType>("mysql");
  // 同理：SSH 命令名单的分支只跟命令权限走，否则每敲一个字就重建多行编辑器、丢焦点
  const deniedPathsDraft = signal<string | null>(null);
  // 允许的路径同样是多行文本：逐字保留用户正在输入的内容（空行、行尾空格），提交用解析后的数组
  const httpPathsDraft = signal<string | null>(null);
  // 表和列限制的两段原文：由解析结果反推会改写没写完的行，所以原文单独留着
  const deniedTablesDraft = signal<string | null>(null);
  const deniedColumnsDraft = signal<string | null>(null);
  const showAccessRules = signal(false);
  // sudo 服务和允许目录的行编辑器自己持有输入状态；载入另一条连接时递增，让它们从表单重建
  const capabilitySeed = signal(0);
  // 行编辑器里没填完的行（空目录）：提交前必须拦住，否则半截配置会被静默丢弃
  // 旧的 sudo 服务授权被新开关接管时的说明（转成了命令名单，或不再需要）
  const sudoNotice = signal("");
  const pathsProblem = signal<string | null>(null);
  // SSH 登录方式是明确的二选一：留空凭据只表示“不修改”，所以从私钥换成密码必须显式移除已保存的私钥，
  // 否则网关仍优先用旧私钥登录，用户却以为已经换成密码
  const sshAuth = signal<SshAuth>("password");
  // 私钥登录时密码只给 sudo 用；允许单独移除已保存的那一份
  const clearPassword = signal(false);
  const currentPolicy =
    signal<NonNullable<ConnectionInput["sshPolicy"]>>("readonly");
  // 旧连接没有 sshPolicy，按只读开关推断（与命令权限下拉的显示一致）
  const syncPolicy = () => {
    deniedPathsDraft.set(null);
    httpPathsDraft.set(null);
    deniedTablesDraft.set(null);
    deniedColumnsDraft.set(null);
    capabilitySeed.update((n) => n + 1);
    currentPolicy.set(
      form().sshPolicy ?? (form().readonly ? "readonly" : "unrestricted"),
    );
  };
  const editing = signal<Connection | null>(null);
  const busy = signal(false);
  // 弹窗里测试的结果就显示在弹窗里（右上角的提示会被弹窗挡住）
  const testResult = signal<{ ok: boolean; message: string; sudoers?: SudoersRules } | null>(null);
  // 规则只在一次成功的登录测试之后才有：程序路径是那次测试在服务器上查到的
  const sudoersOpen = signal(false);
  const testing = signal(false);
  const testExpanded = signal(false);
  // 新连接保存后，如果现有令牌都访问不到它，在列表上方提示去授权；不弹窗、可忽略
  const needsAccess = signal<{ name: string; hasTokens: boolean } | null>(
    null,
  );
  // ~/.ssh 里的私钥列表，打开弹窗时拉一次
  const sshKeys = signal<SshKeyFile[]>([]);
  // ~/.ssh/config 里的主机，新增 Linux 连接时可以直接选来预填
  const sshHosts = signal<SshConfigHost[]>([]);
  const importText = signal("");
  const importNote = signal("");
  // 正在就地新建跳板机时，这里存着被打断的那份连接草稿；建完或取消后恢复
  const parentDraft = signal<DraftSnapshot | null>(null);
  // 查看已保存的密码：验证主密码后回填遮罩字段，再由用户逐字段点击眼睛查看。
  const revealOpen = signal(false);
  const revealError = signal("");
  const masterPassword = signal("");
  const revealed = signal(false);
  // 改了地址或跳板、又要沿用已保存的凭据时，网关要求验证主密码：记下被拦的是保存还是测试，验证后接着做
  const moveConfirm = signal<null | { action: "save" | "test"; reason: string }>(null);
  const moveError = signal("");
  let initialDraft = "";
  // 草稿不只是表单字段：登录方式和“移除已保存的密码”存在表单之外，同样是用户做出的修改
  const draftSnapshot = () =>
    JSON.stringify({
      form: form(),
      auth: sshAuth(),
      clearPassword: clearPassword(),
    });
  const canDiscard = createDiscardGuard();
  const health = signal<
    Record<
      string,
      { state: "testing" | "ok" | "error"; at?: string; message?: string }
    >
  >({});

  // 请求期间冻结草稿，避免测试结果或保存结果对应到另一份表单。
  const pending = () => busy() || testing();
  const set = <K extends keyof ConnectionInput>(
    k: K,
    v: ConnectionInput[K],
  ) => {
    if (pending()) return;
    if (k === "type") currentType.set(v as ConnectionType);
    form.update((f) => ({ ...f, [k]: v }));
    saveError.set("");
    testResult.set(null);
  };
  // 清理已查看的凭据，避免弹框关闭后仍留在草稿中。
  function clearDraft() {
    dialogOpen.set(false);
    revealOpen.set(false);
    moveConfirm.set(null);
    moveError.set("");
    masterPassword.set("");
    revealed.set(false);
    form.set(emptyForm());
    initialDraft = "";
    parentDraft.set(null);
  }
  async function closeDialog() {
    if (
      pending() ||
      !(await canDiscard(draftSnapshot() !== initialDraft))
    )
      return;
    const parent = parentDraft();
    if (parent) {
      // 放弃的只是这条跳板；原来那份连接草稿原样回来
      parentDraft.set(null);
      restoreDraft(parent);
      return;
    }
    // 从接入向导过来新增连接、又不加了：向导的进度不再有用
    issueResume.set(null);
    clearDraft();
  }

  // 与密码无关的基础校验；空密码在编辑时代表沿用，新增时也可用于无密码账号。
  const errors = (): FormErrors => {
    const f = form();
    const result: FormErrors = {};
    if (!f.name.trim()) result.name = m.nameRequired;
    else if (
      connections().some((c) => c.id !== f.id && c.name === f.name.trim())
    )
      result.name = m.nameDuplicate;
    if (
      f.type === "sqlite"
        ? !isAbsolutePath(f.filePath ?? "")
        : !f.host.trim()
    )
      result.host = f.type === "sqlite" ? m.sqliteRequired : m.hostRequired;
    if (USERNAME_REQUIRED.includes(f.type) && !f.username.trim())
      result.username = m.usernameRequired;
    if (
      f.type === "ssh" &&
      sshAuth() === "key" &&
      !f.privateKeyPath &&
      !f.privateKey &&
      !editing()?.hasPrivateKey
    )
      result.privateKey = m.keyRequired;
    const port = String(f.port).trim();
    if (
      f.type !== "sqlite" &&
      port &&
      (!/^\d+$/.test(port) ||
        Number(port) < PORT_MIN ||
        Number(port) > PORT_MAX)
    )
      result.port = m.portInvalid;
    return result;
  };
  // 测试与保存共用同一份规范化草稿，确保留空端口和首尾空格的处理一致。
  const draftBody = (): ConnectionInput => ({
    ...form(),
    name: form().name.trim(),
    host: form().host.trim(),
    username: form().username.trim(),
    port:
      currentType() === "sqlite"
        ? 0
        : String(form().port).trim() || defaultPort(),
    filePath: form().filePath?.trim(),
    via: ["sqlite", "mongodb"].includes(currentType()) ? null : form().via,
    // 换成不支持的类型后，之前填的限制不能跟着提交（网关会拒绝）
    ...(hasAccessRules() ? {} : { deniedTables: [], deniedColumns: [] }),
    ...(currentType() === "ssh" ? sshSecrets() : {}),
    // 只有 HTTP 接口有这三项；换成别的类型后不能跟着提交（网关会拒绝）
    ...(isHttpApi()
      ? {
          basePath: form().basePath?.trim() ?? "",
          authHeader: form().authHeader?.trim() ?? "",
          username: "",
        }
      : { basePath: null, authHeader: null, httpPaths: [] }),
  });
  /** 按登录方式决定提交哪些凭据、明确移除哪些已保存的凭据 */
  const sshSecrets = (): Partial<ConnectionInput> => {
    const saved = editing();
    const clear: NonNullable<ConnectionInput["clearSecrets"]> = [];
    if (sshAuth() === "password") {
      if (saved?.hasPrivateKey) clear.push("privateKey");
      if (saved?.hasPassphrase) clear.push("passphrase");
      return {
        privateKey: "",
        privateKeyPath: "",
        passphrase: "",
        clearSecrets: clear,
      };
    }
    // 换了一把没有口令的私钥：旧口令不能留给新私钥
    if (form().privateKeyPath && !form().passphrase && saved?.hasPassphrase)
      clear.push("passphrase");
    if (clearPassword() && !form().password && saved?.hasPassword)
      clear.push("password");
    return { clearSecrets: clear };
  };
  const fieldError = (key: keyof FormErrors) =>
    attempted() ? errors()[key] : undefined;
  const validate = () => {
    attempted.set(true);
    const fields = Object.keys(errors());
    const capability =
      currentType() === "ssh"
        ? pathsProblem()
        : hasAccessRules()
          ? accessRules().problem
          : null;
    if (!fields.length && capability) {
      console.warn("[connections] validation_failed", {
        fields: ["capabilities"],
        type: currentType(),
        editing: !!editing(),
      });
      saveError.set(capability);
      return false;
    }
    if (!fields.length) return true;
    console.warn("[connections] validation_failed", {
      fields,
      type: currentType(),
      editing: !!editing(),
    });
    saveError.set(m.validationFailed);
    fieldRefs[fields[0] as keyof FormErrors]?.focus();
    return false;
  };
  const resetFilters = () => {
    query.set("");
    permission.set(null);
    environmentFilter.set(null);
  };
  const filtered = () => {
    const needle = query().trim().toLocaleLowerCase();
    return connections().filter(
      (c) =>
        matchesConnection(c, needle, types()) &&
        (permission() === null ||
          (permission() === "readonly" ? !!c.readonly : !c.readonly)) &&
        (environmentFilter() === null ||
          (c.environment ?? UNMARKED_ENVIRONMENT) === environmentFilter()),
    );
  };
  const bulk = createBulkActions(filtered);
  /** 连接多了以后按类型分成几张卡片；排序也就只在同一张卡片里挪 */
  const grouped = () => connections().length >= FLAT_LIST_LIMIT;
  /** 起过的分组名，按列表里第一次出现的先后；表单用它做候选，免得同一个组敲成两种写法 */
  const groupNames = () => [
    ...new Set(connections().map((c) => c.group?.trim() ?? "").filter(Boolean)),
  ];
  /**
   * 列表分成哪几张卡片。只要有一条连接起了分组名，就按自己的分组来（没起名的归到“未分组”）：
   * 人自己分的组比按类型自动分的更说明问题。一条都没分时照旧：多了按类型分，少了不分。
   */
  const sectionKey = (c: Connection) =>
    groupNames().length
      ? `group:${c.group?.trim() ?? ""}`
      : grouped()
        ? `type:${c.type}`
        : "";
  const sections = (): ConnectionSection[] => {
    const custom = groupNames().length > 0;
    const byKey = new Map<string, ConnectionSection>();
    for (const c of filtered()) {
      const key = sectionKey(c);
      let section = byKey.get(key);
      if (!section) {
        const type = types().find((t) => t.value === c.type);
        section = custom
          ? { key, title: c.group?.trim() || m.ungrouped, items: [] }
          : key
            ? { key, title: type?.label ?? c.type, category: type?.categoryLabel, items: [] }
            : { key, items: [] };
        byKey.set(key, section);
      }
      section.items.push(c);
    }
    const list = [...byKey.values()];
    if (custom) {
      // 没起名的放最后，起了名的按列表里出现的先后。
      const named = groupNames().map((name) => `group:${name}`);
      const rank = (section: ConnectionSection) => {
        const index = named.indexOf(section.key);
        return index < 0 ? named.length : index;
      };
      return list.sort((a, b) => rank(a) - rank(b));
    }
    if (!grouped()) return list;
    // 按类型分时沿用类型目录的顺序。
    const order = types().map((t) => `type:${t.value}`);
    return list.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  };
  /** 和这条连接显示在同一张卡片里的那些（含它自己），顺序就是屏幕上的顺序 */
  const shownWith = (c: Connection) => {
    const key = sectionKey(c);
    return filtered().filter((item) => sectionKey(item) === key);
  };
  /** 设置里的总开关开着：每条连接的写确认都生效，表单里的开关跟着显示为开 */
  const approvalEverywhere = () => status()?.requireWriteApproval === true;
  /**
   * 把一条连接挪到它那一列的第 index 位，返回完整的新排列。
   * 筛选或分卡片时这一列只是全部连接的一部分：只在这一列原来占的那些位置里重排，
   * 没显示的连接留在原位。
   */
  const arranged = (c: Connection, index: number): Connection[] => {
    const all = connections();
    const shown = shownWith(c);
    const slots = shown.map((item) => all.indexOf(item));
    const moved = shown.filter((item) => item.id !== c.id);
    moved.splice(index, 0, c);
    const next = [...all];
    moved.forEach((item, position) => (next[slots[position]] = item));
    return next;
  };
  const sameOrder = (a: Connection[], b: Connection[]) =>
    a.length === b.length && a.every((item, index) => item.id === b[index].id);
  /**
   * 排列存在网关里（保险箱中连接的先后），换一台电脑或重装界面都还在。
   * 界面先换位再保存：松手立刻看到位置变化；保存失败就退回原样并重新拉一次列表。
   */
  async function saveOrder(before: Connection[], next: Connection[]) {
    if (sameOrder(before, next)) return;
    reordering = true;
    connections.set(next);
    try {
      await admin.reorderConnections(next.map((item) => item.id));
      console.log("[connections] 已调整顺序");
    } catch (e) {
      connections.set(before);
      toastError(e);
      await reloadConnections().catch(() => undefined);
    } finally {
      reordering = false;
    }
  }
  // ---------- 拖动排序 ----------
  // 拖的过程中只改界面上的顺序，松手才保存一次；取消（Esc、指针被系统打断）退回拖之前的样子。
  const dragging = signal<string | null>(null);
  let dragOrigin: Connection[] | null = null;
  function dragStart(id: string) {
    if (reordering) return;
    dragOrigin = connections();
    dragging.set(id);
  }
  /** 拖到了另一行上：把正在拖的这条放到那一行的位置 */
  function dragOver(targetId: string) {
    const c = connections().find((item) => item.id === dragging());
    if (!c) return;
    const index = shownWith(c).findIndex((item) => item.id === targetId);
    if (index >= 0) connections.set(arranged(c, index));
  }
  async function dragEnd(commit: boolean) {
    const before = dragOrigin;
    dragOrigin = null;
    dragging.set(null);
    if (!before) return;
    const next = connections();
    // 先退回再交给 saveOrder：它失败时要退回的是拖之前的顺序
    connections.set(before);
    if (commit) await saveOrder(before, next);
  }
  /** 只有一条可挪的时候不显示拖动柄 */
  const canReorder = (c: Connection) => shownWith(c).length > 1;
  const isHttp = () => HTTP_TYPES.includes(currentType());
  const usernameRequired = () => USERNAME_REQUIRED.includes(currentType());
  const isSqlite = () => currentType() === "sqlite";
  const canJump = () => !["sqlite", "mongodb"].includes(currentType());
  const canTls = () =>
    [
      "mysql",
      "mariadb",
      "postgres",
      "sqlserver",
      "mongodb",
      "redis",
      "clickhouse",
      "elasticsearch",
      "opensearch",
      "http",
    ].includes(currentType());
  const isHttpApi = () => currentType() === HTTP_API;
  /** 这种类型没填端口时实际用的端口（两处占位和提交都按它） */
  const defaultPort = () =>
    currentType() === "clickhouse" && form().tls
      ? CLICKHOUSE_TLS_PORT
      : isHttpApi() && !form().tls
        ? HTTP_PLAIN_PORT
        : DEFAULT_PORT[currentType()];
  const isRedis = () => currentType() === "redis";
  const isSsh = () => currentType() === "ssh";
  const hasAccessRules = () => supportsAccessRules(currentType());
  const deniedTablesText = () =>
    deniedTablesDraft() ?? formatDeniedTables(form().deniedTables);
  const deniedColumnsText = () =>
    deniedColumnsDraft() ?? formatDeniedColumns(form().deniedColumns);
  const accessRules = () => parseAccessRules(deniedTablesText(), deniedColumnsText());
  /** 两段文本任意一段改动后，把能解析的部分写回表单；写错的行留在原文里，保存时拦住 */
  const setAccessRules = (tables: string, columns: string) => {
    if (pending()) return;
    deniedTablesDraft.set(tables);
    deniedColumnsDraft.set(columns);
    const parsed = parseAccessRules(tables, columns);
    form.update((f) => ({
      ...f,
      deniedTables: parsed.deniedTables,
      deniedColumns: parsed.deniedColumns,
    }));
    saveError.set("");
    testResult.set(null);
  };
  const loginHint = () =>
    isSsh()
      ? sshAuth() === "key"
        ? m.keyLoginHint(SSH_DIR_HINT)
        : editing()?.hasPrivateKey
          ? m.switchToPasswordNote
          : ""
      : isRedis()
        ? m.redisLoginHint
        : isHttpApi()
          ? m.httpAuthHint
          : "";
  // 能当跳板机的：别的 SSH 连接（不含自己）
  const jumpCandidates = () =>
    connections()
      .filter((c) => c.type === "ssh" && c.id !== form().id)
      .map((c) => ({ value: c.id, title: c.name }));

  /** duplicate：以已有连接为模板新建，凭据不复制（表单里密码本来就留空），名字加后缀避免重名 */
  /** 上次新增的类型；没记过或网关已不提供这个类型时用默认值 */
  function preferredType(): ConnectionType {
    const remembered = localStorage.getItem(LAST_TYPE_KEY) as ConnectionType | null;
    return remembered && types().some((t) => t.value === remembered)
      ? remembered
      : FALLBACK_TYPE;
  }
  function openDialog(c?: Connection, duplicate = false, type?: ConnectionType) {
    const initialType = c?.type ?? type ?? preferredType();
    editing.set(duplicate ? null : (c ?? null));
    commandDraft.set(null);
    importText.set("");
    importNote.set("");
    currentType.set(initialType);
    form.set(
      c
        ? duplicate
          ? {
              ...toForm(c),
              id: undefined,
              name: `${c.name}${ui.duplicateSuffix}`,
            }
          : toForm(c)
        : // HTTP 接口默认走 HTTPS：上次新增的就是它时，打开表单也要是开着的，不能只在切换类型时才设
          { ...emptyForm(), type: initialType, tls: initialType === HTTP_API },
    );
    sshAuth.set(!duplicate && c?.hasPrivateKey ? "key" : "password");
    clearPassword.set(false);
    initialDraft = draftSnapshot();
    sudoNotice.set("");
    pathsProblem.set(null);
    syncPolicy();
    // 已有可选配置直接展开，避免编辑时漏看已生效的跳板。
    advanced.set(
      !!c?.via ||
        !!c?.deniedPaths?.length ||
        !!c?.configPaths?.length ||
        !!c?.httpPaths?.length,
    );
    // 已生效的限制同样直接展开，否则编辑时看不出查询为什么被拒
    showAccessRules.set(!!c?.deniedTables?.length || !!c?.deniedColumns?.length);
    showDefaults.set(false);
    showRules.set(false);
    attempted.set(false);
    saveError.set("");
    revealed.set(false);
    testResult.set(null);
    dialogOpen.set(true);
    admin
      .sshKeys()
      .then((keys) => sshKeys.set(keys))
      .catch(() => sshKeys.set([]));
    admin
      .sshConfig()
      .then((hosts) => sshHosts.set(hosts))
      .catch(() => sshHosts.set([]));
  }

  /**
   * 粘贴的命令里常写 `-i ~/.ssh/id_ed25519`。页面不知道用户目录，展开交给网关；但它若就是私钥列表里
   * 那一项，直接换成列表里的路径，下拉才显示为已选中，而不是一个看起来没选上的文件名。
   */
  function knownKeyPath(path: string): string {
    const relative = path.match(/^~[\\/](.+)$/)?.[1];
    if (!relative) return path;
    const tail = `/${relative.replace(/\\/g, "/")}`;
    return sshKeys().find((k) => k.path.replace(/\\/g, "/").endsWith(tail))?.path ?? path;
  }

  /** 把解析出来的 ssh 目标填进表单：来源是粘贴的 ssh 命令，或 ~/.ssh/config 里选的主机 */
  function applySshTarget(target: SshTarget) {
    if (pending()) return;
    set("host", target.host);
    set("port", target.port ? String(target.port) : "");
    if (target.user) set("username", target.user);
    if (!form().name.trim()) set("name", target.alias ?? target.host);
    // 跳板和私钥属于这个目标：新来源里没有的就清掉，不能留着上一次快速填写的。
    // 否则先粘贴一条带 -J 的命令、再选一个不经跳板的主机时，新地址会经旧跳板去连。
    if (target.identityFile) {
      sshAuth.set("key");
      set("privateKeyPath", knownKeyPath(target.identityFile));
    } else {
      set("privateKeyPath", "");
    }
    const notes: string[] = [m.importApplied];
    let via: string | null = null;
    if (target.proxyJump) {
      const wanted = jumpHost(target.proxyJump);
      const jump = connections().find(
        (c) => c.type === "ssh" && c.id !== form().id && (c.name === wanted || c.host === wanted),
      );
      if (jump) via = jump.id;
      else notes.push(m.importJumpMissing(wanted));
    }
    set("via", via);
    importText.set("");
    importNote.set(notes.join(" "));
  }
  /** 粘贴或输入的内容是一条完整的 ssh 命令时就填进去；不是则原样留在框里继续输入 */
  function importFromText(text: string) {
    importText.set(text);
    const target = parseSshCommand(text);
    if (target) applySshTarget(target);
  }

  // ---------- 就地新建跳板机 ----------
  // 选跳板时发现还没有：不必放弃正在填的连接，先建一条跳板，建完自动选中并回到原来的表单。
  function captureDraft(): DraftSnapshot {
    return {
      form: form(),
      type: currentType(),
      policy: currentPolicy(),
      auth: sshAuth(),
      clearPassword: clearPassword(),
      editing: editing(),
      advanced: advanced(),
      commandDraft: commandDraft(),
      deniedPathsDraft: deniedPathsDraft(),
      deniedTablesDraft: deniedTablesDraft(),
      deniedColumnsDraft: deniedColumnsDraft(),
      showAccessRules: showAccessRules(),
      attempted: attempted(),
      revealed: revealed(),
      sudoNotice: sudoNotice(),
      initialDraft,
    };
  }
  function restoreDraft(snapshot: DraftSnapshot, via?: string) {
    editing.set(snapshot.editing);
    currentType.set(snapshot.type);
    form.set(via ? { ...snapshot.form, via } : snapshot.form);
    currentPolicy.set(snapshot.policy);
    sshAuth.set(snapshot.auth);
    clearPassword.set(snapshot.clearPassword);
    advanced.set(snapshot.advanced);
    commandDraft.set(snapshot.commandDraft);
    deniedPathsDraft.set(snapshot.deniedPathsDraft);
    deniedTablesDraft.set(snapshot.deniedTablesDraft);
    deniedColumnsDraft.set(snapshot.deniedColumnsDraft);
    showAccessRules.set(snapshot.showAccessRules);
    attempted.set(snapshot.attempted);
    revealed.set(snapshot.revealed);
    sudoNotice.set(snapshot.sudoNotice);
    initialDraft = snapshot.initialDraft;
    // 允许目录的行编辑器自己持有输入，要让它按恢复的表单重建
    capabilitySeed.update((n) => n + 1);
    pathsProblem.set(null);
    saveError.set("");
    testResult.set(null);
    importText.set("");
    importNote.set("");
  }
  function startJump() {
    if (pending()) return;
    parentDraft.set(captureDraft());
    openDialog(undefined, false, "ssh");
  }
  const chooseJump = (value: string | null) =>
    value === NEW_JUMP ? startJump() : set("via", value);
  /** 跳板候选加上“新建跳板机…”；正在建跳板时不再提供，避免一层套一层 */
  const jumpItems = () =>
    parentDraft()
      ? jumpCandidates()
      : [...jumpCandidates(), { value: NEW_JUMP, title: m.newJump }];

  // Preserve raw whitespace while editing: trimming each keystroke would erase newlines and subcommand spaces.
  const defaultCommands = () =>
    types().find((t) => t.value === "ssh")?.defaultCommands ?? [];
  const commandDraft = signal<string | null>(null);
  const allowlistText = () =>
    commandDraft() ??
    (form().sshPolicy === "allowlist"
      ? (form().commandAllowlist ?? [])
      : (form().commandAllowlist ?? defaultCommands())
    ).join("\n");
  // 名单已经和默认清单一样时，“恢复默认命令”点了也没有变化：按钮置灰，免得看起来像没反应。
  const allowlistIsDefault = () => {
    const current = form().commandAllowlist ?? [];
    const defaults = defaultCommands();
    return (
      current.length === defaults.length &&
      current.every((command, index) => command === defaults[index])
    );
  };
  const setAllowlist = (text: string) => {
    commandDraft.set(text);
    const list = text
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    set("commandAllowlist", list);
  };

  /** 切换 SSH 命令权限；改为自定义时以默认查看命令为起点 */
  function setSshPolicy(policy: ConnectionInput["sshPolicy"]) {
    if (pending()) return;
    commandDraft.set(null);
    set("sshPolicy", policy);
    currentPolicy.set(policy ?? "readonly");
    set("readonly", policy === "readonly");
    if (policy === "readonly") set("commandAllowlist", null);
    else if (policy === "allowlist" && !form().commandAllowlist?.length)
      set("commandAllowlist", defaultCommands());
  }

  async function chooseSqliteFile() {
    if (pending()) return;
    try {
      const path = await pickFile(m.sqliteFile);
      if (path) set("filePath", path);
    } catch (e) {
      toastError(e);
    }
  }

  async function chooseKeyFile(value: string | null) {
    if (pending()) return;
    if (value !== OTHER_KEY_FILE) return set("privateKeyPath", value ?? "");
    try {
      const picked = await pickFile(m.keyPickPrompt);
      if (picked) set("privateKeyPath", picked);
    } catch (e) {
      toastError(e);
    }
  }

  const sshKeyLogin = () => currentType() === "ssh" && sshAuth() === "key";
  /** sudo 靠保存的登录密码完成验证：表单里新填了，或已保存且没有点移除 */
  const sudoHasPassword = () =>
    !!form().password || (!!editing()?.hasPassword && !clearPassword());
  /** 这条 SSH 连接最终给了 AI 什么：模式、sudo、路径限制合成一句 */
  const permissionSummary = () => {
    const policy = currentPolicy();
    const mode =
      policy === "allowlist"
        ? m.summaryMode.allowlist(form().commandAllowlist?.length ?? 0)
        : m.summaryMode[policy];
    const allowed = form().configPaths?.length ?? 0;
    const denied = form().deniedPaths?.length ?? 0;
    return (
      m.summaryPrefix +
      mode +
      (form().allowSudo ? m.summarySudo : "") +
      (allowed ? m.summaryPaths(allowed) : "") +
      (denied ? m.summaryDenied(denied) : "")
    );
  };
  const DAEMON_RELOAD = "daemon-reload";
  /**
   * 打开或关闭 sudo。旧版的“sudo 服务授权”在这里交接给新开关：自定义命令模式下，把每个
   * 授权转成名单里的一行（systemctl 重启 nginx 这类），其他模式下它已被模式本身覆盖。
   * 只改草稿，保存后才生效；取消就恢复原样。
   */
  function adoptSudo(on: boolean) {
    if (pending()) return;
    set("allowSudo", on);
    const legacy = form().sudoServices ?? [];
    if (!on || !legacy.length) return;
    if (currentPolicy() === "allowlist") {
      const lines = legacy.flatMap((service) =>
        service.operations
          .filter((operation) => operation !== DAEMON_RELOAD)
          .map((operation) => `systemctl ${operation} ${service.name}`),
      );
      if (legacy.some((service) => service.operations.includes(DAEMON_RELOAD)))
        lines.push(`systemctl ${DAEMON_RELOAD}`);
      commandDraft.set(null);
      set("commandAllowlist", [
        ...new Set([...(form().commandAllowlist ?? []), ...lines]),
      ]);
      sudoNotice.set(m.sudoLegacyConverted);
    } else sudoNotice.set(m.sudoLegacyDropped);
    set("sudoServices", []);
  }
  const hasSecrets = () =>
    !!editing() &&
    (editing()!.hasPassword ||
      editing()!.hasPrivateKey ||
      editing()!.hasPassphrase);

  async function reveal() {
    const c = editing();
    if (!c || busy()) return;
    busy.set(true);
    revealError.set("");
    try {
      const secrets = await admin.revealSecrets(c.id, masterPassword());
      const wasClean = draftSnapshot() === initialDraft;
      // 查看只是把“已保存、未改动”的凭据显示出来：用户已经输入的新值、点了移除的密码、
      // 以及切到密码登录后将被移除的私钥，都不能被取回的旧值盖掉，否则保存时会把旧凭据写回去
      const replacingKey = sshAuth() === "password" || !!form().privateKeyPath;
      form.update((f) => ({
        ...f,
        password:
          f.password || clearPassword() ? f.password : secrets.password,
        privateKey:
          f.privateKey || replacingKey ? f.privateKey : secrets.privateKey,
        passphrase:
          f.passphrase || replacingKey ? f.passphrase : secrets.passphrase,
      }));
      if (wasClean) initialDraft = draftSnapshot();
      revealed.set(true);
      revealOpen.set(false);
      masterPassword.set("");
      console.log("[connections] 已查看密码", c.name);
    } catch (e) {
      revealError.set((e as Error).message);
    } finally {
      busy.set(false);
    }
  }

  async function save() {
    if (pending() || !validate()) return;
    saveError.set("");
    const body = draftBody();
    const previous = editing();
    const writableProduction =
      isGuardedEnvironment(body.environment) && !body.readonly;
    // 去掉或改动表和列限制，会让原本读不到的数据变得可读，同样算放宽
    const rulesChanged =
      !!previous &&
      JSON.stringify([previous.deniedTables ?? [], previous.deniedColumns ?? []]) !==
        JSON.stringify([body.deniedTables ?? [], body.deniedColumns ?? []]);
    const widening =
      !previous ||
      !isGuardedEnvironment(previous.environment) ||
      previous.readonly ||
      (body.type === "ssh" &&
        (previous.sshPolicy !== body.sshPolicy ||
          JSON.stringify(previous.commandAllowlist) !==
            JSON.stringify(body.commandAllowlist) ||
          // sudo 让同样的命令以 root 身份运行，打开它同样算放宽
          (!!body.allowSudo && !previous.allowSudo) ||
          JSON.stringify(previous.sudoServices ?? []) !==
            JSON.stringify(body.sudoServices ?? []))) ||
      rulesChanged;
    if (
      writableProduction &&
      widening &&
      !(await confirm(
        w.guardedWriteTitle(environmentTitle(body.environment)),
        w.guardedWrite(body.name, environmentTitle(body.environment)) +
          (body.sudoServices?.length && !body.allowSudo ? m.sudoWidenNote : "") +
          (rulesChanged ? m.rulesWidenNote : ""),
        m.permissionConfirm,
      ))
    )
      return;
    // 不限制模式加 sudo 等于把 root 交给 AI：不论环境标记，新打开时都要确认一次
    if (
      body.type === "ssh" &&
      body.sshPolicy === "unrestricted" &&
      body.allowSudo &&
      !previous?.allowSudo &&
      !(await confirm(
        m.sudoRootConfirmTitle,
        m.sudoRootConfirmBody(body.name),
        m.permissionConfirm,
        true,
      ))
    )
      return;
    await submit(body);
  }

  /**
   * 网关要求验证主密码时不算失败：弹出主密码框，验证后用同一份草稿接着做被拦下的那件事。
   * 返回 true 表示已接手，调用方不用再报错。
   */
  function askMoveConfirmation(e: unknown, action: "save" | "test"): boolean {
    if (!(e instanceof ApiError) || e.code !== MASTER_REQUIRED_CODE) return false;
    // 已经在确认框里：这是主密码之外的原因，留在框里显示
    if (moveConfirm()) return false;
    masterPassword.set("");
    moveError.set("");
    moveConfirm.set({ action, reason: e.message });
    return true;
  }
  function closeMoveConfirm() {
    if (pending()) return;
    moveConfirm.set(null);
    moveError.set("");
    masterPassword.set("");
  }
  async function confirmMove() {
    const asked = moveConfirm();
    if (!asked || pending()) return;
    moveError.set("");
    const body = { ...draftBody(), masterPassword: masterPassword() };
    if (asked.action === "save") await submit(body);
    else await runTest(body);
  }
  /**
   * 带着主密码的请求回来之后收尾。主密码没通过：留在确认框里显示原因，返回 true（调用方不用再报错）。
   * 其余情况（成功，或主密码已通过但保存 / 测试本身失败）都关掉确认框，结果回到表单上显示。
   */
  function settleMoveConfirm(e?: unknown): boolean {
    if (!moveConfirm()) return false;
    if (e instanceof ApiError && e.code === MASTER_REJECTED_CODE) {
      moveError.set(e.message);
      // 输错的那次不留在框里：接着输就是重新输，不用先全选删除
      masterPassword.set("");
      return true;
    }
    moveConfirm.set(null);
    moveError.set("");
    masterPassword.set("");
    return false;
  }

  /** 真正发保存请求的一步：各项放宽确认都已经在 save() 里问过，验证主密码后重发不再问一遍 */
  async function submit(body: ConnectionInput) {
    busy.set(true);
    try {
      const saved = await admin.saveConnection(body);
      settleMoveConfirm();
      // 使用保存接口确认的数据更新列表，避免保存成功但随后的刷新失败被误报为保存失败。
      connections.update((items) =>
        body.id
          ? items.map((item) => (item.id === saved.id ? saved : item))
          : [...items, saved],
      );
      health.update((values) => {
        const next = { ...values };
        delete next[saved.id];
        return next;
      });
      console.log("[connections] 已保存", body.name);
      if (!body.id) localStorage.setItem(LAST_TYPE_KEY, body.type);
      const parent = parentDraft();
      if (parent) {
        parentDraft.set(null);
        restoreDraft(parent, saved.id);
        toast(m.jumpCreated(saved.name), "success");
        return;
      }
      clearDraft();
      toast(ui.saved, "success");
      // 是接入向导里出来新增的：带着新连接回到向导，接着确认授权
      const resume = issueResume();
      if (!body.id && resume) {
        issueResume.set({ ...resume, connectionId: saved.id });
        pendingIssue.set(true);
        page.set("tokens");
        return;
      }
      // 新连接默认不在任何令牌的范围里（除非令牌授权了“全部连接”）；不提醒的话用户会以为 AI 已经能用
      if (!body.id) {
        const usable = tokens().filter((t) => tokenUsable(t));
        needsAccess.set(
          usable.some((t) => t.connections == null)
            ? null
            : { name: saved.name, hasTokens: usable.length > 0 },
        );
      }
    } catch (e) {
      if (askMoveConfirmation(e, "save") || settleMoveConfirm(e)) return;
      saveError.set((e as Error).message);
      console.warn("[connections] save_failed", {
        type: body.type,
        editing: !!body.id,
        message: (e as Error).message,
      });
    } finally {
      busy.set(false);
    }
  }

  async function remove(c: Connection) {
    if (
      !(await confirm(
        m.deleteTitle,
        m.deleteBody(c.name),
        m.deleteConfirm,
        true,
      ))
    )
      return;
    try {
      await admin.deleteConnection(c.id);
      console.log("[connections] 已删除", c.name);
      // 删除已经成功：先按结果更新列表，随后的刷新失败不能让已删除的连接继续显示
      connections.update((items) => items.filter((item) => item.id !== c.id));
      toast(w.deleted, "success");
      await reloadConnections();
    } catch (e) {
      toastError(e);
    }
  }

  /** 临时停用或重新启用：不动配置和授权，所以不需要确认；按网关返回的结果更新这一行 */
  async function setEnabled(c: Connection, enabled: boolean) {
    try {
      const saved = await admin.setConnectionEnabled(c.id, enabled);
      connections.update((items) =>
        items.map((item) => (item.id === saved.id ? saved : item)),
      );
      console.log("[connections] 启用状态", c.name, enabled);
      toast(enabled ? m.enabledToast(c.name) : m.disabledToast(c.name), "success");
    } catch (e) {
      toastError(e);
    }
  }

  /** 表格行上测已保存的；弹窗里测表单当前内容（编辑时密码留空就用已保存的） */
  async function test(c: Connection) {
    if (health()[c.id]?.state === "testing") return;
    health.update((values) => ({ ...values, [c.id]: { state: "testing" } }));
    try {
      const result = await admin.testConnection(c.id);
      health.update((values) => ({
        ...values,
        [c.id]: {
          state: "ok",
          at: new Date().toLocaleTimeString(),
          message: result.message,
        },
      }));
    } catch (e) {
      health.update((values) => ({
        ...values,
        [c.id]: {
          state: "error",
          at: new Date().toLocaleTimeString(),
          message: (e as Error).message,
        },
      }));
      console.warn("[connections] test_failed", { id: c.id });
    }
  }
  async function testDraft() {
    if (pending() || !validate()) return;
    saveError.set("");
    await runTest(draftBody());
  }
  async function runTest(body: ConnectionInput) {
    testing.set(true);
    testResult.set(null);
    try {
      const r = await admin.testConnectionDraft(body);
      settleMoveConfirm();
      testExpanded.set(false);
      testResult.set({ ok: true, message: r.message, sudoers: r.capabilities?.sudoers });
    } catch (e) {
      if (askMoveConfirmation(e, "test") || settleMoveConfirm(e)) return;
      testExpanded.set(false);
      testResult.set({ ok: false, message: (e as Error).message });
    } finally {
      testing.set(false);
    }
  }

  const filtering = () =>
    !!query() || permission() !== null || environmentFilter() !== null;
  function closeReveal() {
    if (busy()) return;
    revealOpen.set(false);
    masterPassword.set("");
    revealError.set("");
  }

  effect(() => {
    if (!pendingNewConnection()) return;
    pendingNewConnection.set(false);
    untracked(() => openDialog());
  });
  return {
    permissionBusy,
    allowlistTarget,
    allowlistDraft,
    permissionError,
    changePermission,
    permissionMenu,
    query,
    permission,
    fieldRefs,
    advanced,
    showDefaults,
    showRules,
    attempted,
    saveError,
    dialogOpen,
    form,
    currentType,
    deniedPathsDraft,
    showAccessRules,
    hasAccessRules,
    deniedTablesText,
    deniedColumnsText,
    accessRules,
    setAccessRules,
    capabilitySeed,
    sudoNotice,
    pathsProblem,
    sshAuth,
    clearPassword,
    currentPolicy,
    syncPolicy,
    editing,
    busy,
    testResult,
    sudoersOpen,
    testing,
    testExpanded,
    needsAccess,
    sshKeys,
    sshHosts,
    importText,
    importNote,
    parentDraft,
    revealOpen,
    revealError,
    masterPassword,
    moveConfirm,
    moveError,
    confirmMove,
    closeMoveConfirm,
    revealed,
    draftSnapshot,
    canDiscard,
    health,
    pending,
    set,
    clearDraft,
    closeDialog,
    errors,
    draftBody,
    sshSecrets,
    fieldError,
    validate,
    resetFilters,
    filtered,
    environmentFilter,
    grouped,
    sections,
    groupNames,
    approvalEverywhere,
    ...bulk,
    setEnabled,
    dragging,
    dragStart,
    dragOver,
    dragEnd,
    canReorder,
    isHttp,
    isHttpApi,
    defaultPort,
    httpPathsDraft,
    usernameRequired,
    isSqlite,
    canJump,
    canTls,
    isRedis,
    isSsh,
    loginHint,
    jumpCandidates,
    preferredType,
    openDialog,
    knownKeyPath,
    applySshTarget,
    importFromText,
    captureDraft,
    restoreDraft,
    startJump,
    chooseJump,
    jumpItems,
    defaultCommands,
    allowlistIsDefault,
    commandDraft,
    allowlistText,
    setAllowlist,
    setSshPolicy,
    chooseSqliteFile,
    chooseKeyFile,
    sshKeyLogin,
    sudoHasPassword,
    permissionSummary,
    DAEMON_RELOAD,
    adoptSudo,
    hasSecrets,
    reveal,
    save,
    remove,
    test,
    testDraft,
    filtering,
    closeReveal,
  };
}
export type ConnectionsModel = ReturnType<typeof createConnectionsModel>;

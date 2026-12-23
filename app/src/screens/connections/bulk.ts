// 连接页的多选与批量操作：改环境、停用 / 启用、删除。
// 每条连接仍走各自的接口，逐条提交、逐条报告结果——其中一条失败不影响其余的，也不会假装全部成功。
import { admin, isGuardedEnvironment, type Connection, type Environment } from "../../lib/api";
import { confirm } from "../../lib/confirm";
import { connectionMessages as m } from "../../lib/messages";
import { signal } from "../../lib/reactive";
import { connections, reloadConnections, toast } from "../../lib/store";
import { environmentTitle, toForm } from "./shared";

interface Failure {
  name: string;
  reason: string;
}

/** 提示里最多列出几条失败的连接名；再多就只报数量，免得提示条长到看不完 */
const FAILURES_SHOWN = 2;

export function createBulkActions(shown: () => Connection[]) {
  const selecting = signal(false);
  const selected = signal<Set<string>>(new Set());
  const busy = signal(false);

  /** 选中的连接；列表变了（别处删掉了）之后，已经不存在的不算 */
  const chosen = () => connections().filter((c) => selected().has(c.id));
  const allShownSelected = () =>
    shown().length > 0 && shown().every((c) => selected().has(c.id));

  function start() {
    selected.set(new Set());
    selecting.set(true);
  }
  function finish() {
    if (busy()) return;
    selecting.set(false);
    selected.set(new Set());
  }
  function toggle(id: string) {
    if (busy()) return;
    selected.update((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }
  /** 全选只选当前看得见的：筛选之后“全选”不应该动到没显示的连接 */
  function toggleAll() {
    if (busy()) return;
    selected.set(allShownSelected() ? new Set() : new Set(shown().map((c) => c.id)));
  }

  /** 逐条执行，收集失败原因；做完重新拉一次列表，以网关里的实际状态为准 */
  async function each(
    items: Connection[],
    action: (c: Connection) => Promise<unknown>,
  ): Promise<{ done: number; failures: Failure[] }> {
    const failures: Failure[] = [];
    let done = 0;
    busy.set(true);
    try {
      for (const c of items) {
        try {
          await action(c);
          done++;
        } catch (e) {
          failures.push({ name: c.name, reason: (e as Error).message });
        }
      }
      await reloadConnections().catch(() => undefined);
    } finally {
      busy.set(false);
    }
    return { done, failures };
  }
  function report(success: string, result: { done: number; failures: Failure[] }) {
    console.log("[connections] 批量操作", success, result.done, result.failures.length);
    if (!result.failures.length) return toast(success, "success");
    const names = result.failures.slice(0, FAILURES_SHOWN).map((f) => f.name);
    toast(
      m.bulkPartial(
        result.done,
        result.failures.length,
        names,
        result.failures[0].reason,
      ),
      "error",
    );
  }

  /**
   * 批量设置环境。设为生产或准生产时，和单条编辑一样把可写的连接收紧为只读——
   * 放宽权限需要逐条确认，不能在批量操作里顺带放过去。
   */
  async function setEnvironment(environment: Environment | null) {
    const items = chosen().filter((c) => (c.environment ?? null) !== environment);
    if (!items.length || busy()) return;
    const guarded = isGuardedEnvironment(environment);
    const tightened = guarded ? items.filter((c) => !c.readonly).length : 0;
    const result = await each(items, (c) =>
      admin.saveConnection({
        ...toForm(c),
        environment,
        ...(guarded && !c.readonly
          ? c.type === "ssh"
            ? { readonly: true, sshPolicy: "readonly" as const, commandAllowlist: null }
            : { readonly: true }
          : {}),
      }),
    );
    const title = environment ? environmentTitle(environment) : m.bulkUnmarked;
    report(
      tightened
        ? m.bulkEnvironmentTightened(result.done, title, tightened)
        : m.bulkEnvironmentDone(result.done, title),
      result,
    );
  }

  async function setEnabled(enabled: boolean) {
    const items = chosen().filter((c) => !!c.disabled === enabled);
    if (!items.length || busy()) return;
    const result = await each(items, (c) => admin.setConnectionEnabled(c.id, enabled));
    report(enabled ? m.bulkEnabled(result.done) : m.bulkDisabled(result.done), result);
  }

  async function remove() {
    const items = chosen();
    if (!items.length || busy()) return;
    if (
      !(await confirm(
        m.bulkDeleteTitle(items.length),
        m.bulkDeleteBody(items.map((c) => c.name)),
        m.deleteConfirm,
        true,
      ))
    )
      return;
    // 网关不让删还在被当作跳板机的连接：先删经它跳转的，再删跳板机本身
    const ordered: Connection[] = [];
    const rest = [...items];
    while (rest.length) {
      const index = rest.findIndex((c) => !rest.some((other) => other.via === c.id));
      ordered.push(...rest.splice(Math.max(index, 0), 1));
    }
    const result = await each(ordered, (c) => admin.deleteConnection(c.id));
    selected.set(new Set(chosen().map((c) => c.id)));
    report(m.bulkDeleted(result.done), result);
  }

  return {
    selecting,
    selected,
    bulkBusy: busy,
    chosen,
    allShownSelected,
    startSelecting: start,
    finishSelecting: finish,
    toggleSelected: toggle,
    toggleAllSelected: toggleAll,
    bulkSetEnvironment: setEnvironment,
    bulkSetEnabled: setEnabled,
    bulkRemove: remove,
  };
}

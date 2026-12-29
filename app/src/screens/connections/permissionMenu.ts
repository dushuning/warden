import { admin, type Connection, type SshAccess, sshAccessOf, sshReadonly } from "../../lib/api";
import { confirm } from "../../lib/confirm";
import { Menu } from "../../lib/menu";
import { connectionMessages as m } from "../../lib/messages";
import { signal } from "../../lib/reactive";
import { connections, reloadConnections, toast } from "../../lib/store";

export function createPermissionMenu() {
  const permissionBusy = signal(false);
  // 列表菜单里改“额外允许的命令”的弹窗：正在改哪条连接，以及输入框里的原文
  const extraTarget = signal<Connection | null>(null);
  const extraTargetDraft = signal("");
  const permissionError = signal("");
  /** 这次改动是不是放宽：从只读变成能写，放开限制，或者换了一份额外命令 */
  const widens = (c: Connection, next: SshAccess | { readonly: boolean }) => {
    if (!("extraCommands" in next)) return !next.readonly && !!c.readonly;
    if (sshReadonly(next)) return false;
    const current = sshAccessOf(c);
    return (
      (next.sshUnrestricted && !current.sshUnrestricted) ||
      JSON.stringify(next.extraCommands) !== JSON.stringify(current.extraCommands)
    );
  };
  // A dedicated patch preserves credentials and unrelated edits; stale permission snapshots fail on the server.
  async function changePermission(c: Connection, next: SshAccess | { readonly: boolean }) {
    if (permissionBusy()) return;
    permissionBusy.set(true);
    permissionError.set("");
    try {
      const label = !("extraCommands" in next)
        ? m.readwrite
        : next.sshUnrestricted
          ? m.sshUnrestricted
          : m.sshExtraShort(next.extraCommands.length);
      if (
        widens(c, next) &&
        !(await confirm(
          c.readonly || ("extraCommands" in next && next.sshUnrestricted)
            ? m.permissionWidenTitle
            : m.permissionChangeTitle,
          m.permissionWidenBody(c.name, label),
          m.permissionConfirm,
        ))
      )
        return;
      const saved = await admin.setConnectionPermissions(c, next);
      connections.update((rows) =>
        rows.map((row) => (row.id === saved.id ? saved : row)),
      );
      extraTarget.set(null);
      console.log("[connections] permissions_updated", { id: c.id, readonly: saved.readonly });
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
    const access = sshAccessOf(c);
    const modes =
      c.type === "ssh"
        ? [
            {
              label: m.readonly,
              onSelect: () =>
                void changePermission(c, { sshUnrestricted: false, extraCommands: [] }),
              disabled: !!c.readonly,
            },
            {
              label: m.sshExtraMenu,
              onSelect: () => {
                permissionError.set("");
                extraTargetDraft.set(access.extraCommands.join("\n"));
                extraTarget.set(c);
              },
            },
            {
              label: m.sshUnrestricted,
              // 额外命令留着不动：以后关掉“不限制”时还在
              onSelect: () => void changePermission(c, { ...access, sshUnrestricted: true }),
              disabled: access.sshUnrestricted,
            },
          ]
        : [
            {
              label: m.readonly,
              onSelect: () => void changePermission(c, { readonly: true }),
              disabled: !!c.readonly,
            },
            {
              label: m.readwrite,
              onSelect: () => void changePermission(c, { readonly: false }),
              disabled: !c.readonly,
            },
          ];
    Menu.popup(modes);
  }
  return {
    permissionBusy,
    extraTarget,
    extraTargetDraft,
    permissionError,
    changePermission,
    permissionMenu,
  };
}

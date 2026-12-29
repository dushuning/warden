import { admin, type Token } from "../../lib/api";
import { confirm } from "../../lib/confirm";
import { tokenMessages as m, workflowMessages as w, uiMessages as ui } from "../../lib/messages";
import { signal } from "../../lib/reactive";
import { reloadTokens, toast, toastError, tokens } from "../../lib/store";
import { expiryRequest } from "../../ui/ExpiryFields";

export const TOKEN_NAME_MAX_CHARS = 60;

function applyToken(id: string, saved: Partial<Token>) {
  tokens.update((items) => items.map((item) => item.id === id ? { ...item, ...saved } : item));
}

export async function syncTokens() {
  await reloadTokens().catch(() => toast(ui.tokenSyncFailed, "info"));
}

export function createTokenManagement() {
  const renewMinutes = signal("60");
  // 续期 / 设置有效期
  const renewTarget = signal<Token | null>(null);
  const renewExpirySelection = signal("90");
  const renewing = signal(false);
  const renewError = signal("");
  // 重命名
  const renameTarget = signal<Token | null>(null);
  const renameValue = signal("");
  const renameBusy = signal(false);
  const renameError = signal("");
  function openRenew(t: Token) {
    renewExpirySelection.set(t.expiresAt ? "90" : "0");
    renewMinutes.set("60");
    renewError.set("");
    renewTarget.set(t);
  }
  function closeRenew() {
    if (!renewing()) renewTarget.set(null);
  }
  async function renew() {
    const t = renewTarget();
    if (!t || renewing()) return;
    renewing.set(true);
    renewError.set("");
    try {
      const validity = expiryRequest(renewExpirySelection(), renewMinutes());
      const saved = await admin.renewToken(t.id, validity.days, validity.at);
      applyToken(t.id, { expiresAt: saved.expiresAt, expired: false });
      console.log("[tokens] 已修改有效期", t.name);
      renewTarget.set(null);
      toast(m.renewed, "success");
      await syncTokens();
    } catch (e) {
      renewError.set((e as Error).message);
    } finally {
      renewing.set(false);
    }
  }

  function openRename(t: Token) {
    renameValue.set(t.name);
    renameError.set("");
    renameTarget.set(t);
  }
  function closeRename() {
    if (!renameBusy()) renameTarget.set(null);
  }
  async function rename() {
    const t = renameTarget();
    if (!t || renameBusy()) return;
    const next = renameValue().trim();
    if (!next) return renameError.set(m.renameEmpty);
    if ([...next].length > TOKEN_NAME_MAX_CHARS)
      return renameError.set(m.renameTooLong(TOKEN_NAME_MAX_CHARS));
    // 没改就不发请求，也不在审计里留一条“改名为自己”
    if (next === t.name) return renameTarget.set(null);
    renameBusy.set(true);
    renameError.set("");
    try {
      const saved = await admin.renameToken(t.id, next);
      applyToken(t.id, saved);
      console.log("[tokens] 已重命名", t.name, next);
      renameTarget.set(null);
      toast(m.renamed, "success");
      await syncTokens();
    } catch (e) {
      renameError.set((e as Error).message);
    } finally {
      renameBusy.set(false);
    }
  }

  /** 临时停用或重新启用：和吊销不同，随时可以恢复，所以不需要确认 */
  async function setEnabled(t: Token, enabled: boolean) {
    try {
      const saved = await admin.setTokenEnabled(t.id, enabled);
      applyToken(t.id, { ...saved, disabled: !enabled });
      console.log("[tokens] 启用状态", t.name, enabled);
      toast(enabled ? m.enabledToast(t.name) : m.disabledToast(t.name), "success");
      await syncTokens();
    } catch (e) {
      toastError(e);
    }
  }

  async function revoke(t: Token) {
    if (
      !(await confirm(
        m.revokeTitle,
        m.revokeBody(t.name),
        m.revokeConfirm,
        true,
      ))
    )
      return;
    try {
      await admin.revokeToken(t.id);
      applyToken(t.id, { revoked: true });
      console.log("[tokens] 已吊销", t.name);
      toast(w.revoked, "success");
      await syncTokens();
    } catch (e) {
      toastError(e);
    }
  }

  return {
    renewMinutes,
    renewTarget,
    renewExpirySelection,
    renewing,
    renewError,
    renameTarget,
    renameValue,
    renameBusy,
    renameError,
    openRenew,
    closeRenew,
    renew,
    openRename,
    closeRename,
    rename,
    setEnabled,
    revoke,
  };
}

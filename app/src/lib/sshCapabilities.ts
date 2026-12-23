// SSH 允许访问的目录在表单里的编辑模型，与保存到网关的结构互相转换。
import type { ConnectionInput } from "./api";

export type ConfigPath = NonNullable<ConnectionInput["configPaths"]>[number];

export const CONFIG_ACCESS = ["read", "read_write"] as const;
export const DEFAULT_CONFIG_ACCESS: ConfigPath["access"] = "read";
/** 只做去空格，不丢弃空行：没填完的行要留在表单里，才能在折叠再展开后恢复，并继续被提交校验拦住 */
export const configGrants = (rows: ConfigPath[]): ConfigPath[] =>
  rows.map((row) => ({ ...row, path: row.path.trim() }));
export const validConfigPath = (path: string) => path.trim().startsWith("/");
/** 与网关的 normalize_remote_path 一致，用来在保存前发现根目录和重复项 */
export function normalizeConfigPath(raw: string): string {
  const parts: string[] = [];
  for (const part of raw.trim().split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

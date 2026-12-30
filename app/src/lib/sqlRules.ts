// 表和列限制的文本解析：表单里是两段多行文本，网关要的是结构化的名单。
// 只做拆分和就地提示，不丢弃写错的行——丢掉等于悄悄少保护一张表；最终校验在网关。
import { type AccessRules, type ConnectionInput, type ConnectionType } from "./api";
import { connectionMessages as m } from "./messages";

export type ColumnRule = NonNullable<ConnectionInput["deniedColumns"]>[number];

export const hasAccessRules = (rules: AccessRules | null | undefined) =>
  !!rules?.deniedTables?.length || !!rules?.deniedColumns?.length;

/** 支持表和列限制的连接类型，与网关 `catalog::sql` 一致 */
const SQL_TYPES: ConnectionType[] = ["mysql", "mariadb", "postgres", "sqlite", "clickhouse"];
export const supportsAccessRules = (type: ConnectionType) => SQL_TYPES.includes(type);

/** 与网关的名称规则一致：字母、数字和 _ $ -，不带库名、引号或空格 */
const NAME = /^[\p{L}\p{N}_$-]+$/u;
const TABLE_COLUMN_SEPARATOR = ".";

const lines = (text: string) =>
  text
    .split(/[\n,，]/)
    .map((line) => line.trim())
    .filter(Boolean);
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface ParsedRules {
  deniedTables: string[];
  deniedColumns: ColumnRule[];
  /** 第一处写错的地方；有值时不能保存 */
  problem: string | null;
}

export function parseAccessRules(tablesText: string, columnsText: string): ParsedRules {
  let problem: string | null = null;
  const deniedTables: string[] = [];
  for (const table of lines(tablesText)) {
    if (!NAME.test(table)) problem ??= m.rulesBadTable(table);
    else if (!deniedTables.some((t) => sameName(t, table))) deniedTables.push(table);
  }
  const deniedColumns: ColumnRule[] = [];
  for (const line of lines(columnsText)) {
    const parts = line.split(TABLE_COLUMN_SEPARATOR).map((part) => part.trim());
    if (parts.length !== 2 || !NAME.test(parts[0]) || !NAME.test(parts[1])) {
      problem ??= m.rulesBadColumn(line);
      continue;
    }
    const [table, column] = parts;
    const rule = deniedColumns.find((r) => sameName(r.table, table));
    if (!rule) deniedColumns.push({ table, columns: [column] });
    else if (!rule.columns.some((c) => sameName(c, column))) rule.columns.push(column);
  }
  return { deniedTables, deniedColumns, problem };
}

export const formatDeniedTables = (tables: string[] | null | undefined) =>
  (tables ?? []).join("\n");
export const formatDeniedColumns = (rules: ColumnRule[] | null | undefined) =>
  (rules ?? [])
    .flatMap((rule) => rule.columns.map((column) => `${rule.table}${TABLE_COLUMN_SEPARATOR}${column}`))
    .join("\n");
/** 被禁列的总数，用于摘要 */
export const deniedColumnCount = (rules: ColumnRule[] | null | undefined) =>
  (rules ?? []).reduce((count, rule) => count + rule.columns.length, 0);

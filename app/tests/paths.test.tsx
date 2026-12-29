// 移植自 desktop/tests/paths.test.tsx（NSH 版）：只移植纯逻辑的权限摘要用例，其余界面用例已在 connections.test.tsx 里。
import type { Connection } from "../src/lib/api";
import { accessLineText, accessLines } from "../src/lib/permissions";
import { test } from "./nsh";

test("权限摘要按实际生效的能力描述：额外命令的条数、sudo，以及令牌收紧后只剩只读", () => {
  const ssh = {
    id: "s",
    name: "应用服务器",
    type: "ssh",
    host: "h",
    port: 22,
    username: "u",
    readonly: false,
    extraCommands: ["systemctl restart nginx", "curl"],
    allowSudo: true,
    hasPassword: true,
    hasPrivateKey: false,
    hasPassphrase: false,
    createdAt: "2026-11-10T00:00:00Z",
  } as unknown as Connection;
  const text = (connection: Connection, modes: Record<string, "readonly"> = {}) =>
    accessLineText(accessLines({ connections: null, connectionModes: modes }, [connection])[0]);
  const open = text(ssh);
  if (open !== "应用服务器：只读，外加 2 条命令；可加 sudo 以 root 身份执行") throw Error(open);
  // 令牌收紧为只读：额外命令一条都不剩，sudo 仍然只是身份
  const tightened = text(ssh, { s: "readonly" });
  if (tightened !== "应用服务器：只读；可加 sudo 以 root 身份执行") throw Error(tightened);
  const unrestricted = text({ ...ssh, sshUnrestricted: true, allowSudo: false } as Connection);
  if (unrestricted !== "应用服务器：不限制") throw Error(unrestricted);
  // 不限制的连接被令牌收紧后同样是只读
  const narrowed = text({ ...ssh, sshUnrestricted: true, allowSudo: false } as Connection, {
    s: "readonly",
  });
  if (narrowed !== "应用服务器：只读") throw Error(narrowed);
});

test("令牌权限摘要里准生产连接带上环境后缀并排在前面", () => {
  const base = {
    type: "mysql",
    host: "h",
    port: 3306,
    username: "u",
    readonly: true,
    hasPassword: true,
    hasPrivateKey: false,
    hasPassphrase: false,
    createdAt: "2026-11-11T00:00:00Z",
  } as const;
  const rows = [
    { ...base, id: "dev", name: "开发库", environment: "development" },
    { ...base, id: "pre", name: "预发库", environment: "staging" },
  ] as Connection[];
  const lines = accessLines({ connections: null }, rows);
  if (lines[0].connection.id !== "pre") throw Error("准生产连接没有排在前面");
  if (!accessLineText(lines[0]).startsWith("预发库（准生产）："))
    throw Error(`缺少环境后缀：${accessLineText(lines[0])}`);
});

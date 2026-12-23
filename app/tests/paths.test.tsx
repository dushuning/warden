// 移植自 desktop/tests/paths.test.tsx（NSH 版）：只移植纯逻辑的权限摘要用例，其余界面用例已在 connections.test.tsx 里。
import type { Connection } from "../src/lib/api";
import { accessLineText, accessLines } from "../src/lib/permissions";
import { test } from "./nsh";

test("权限摘要按实际生效的能力描述空名单、只读下的 sudo 和目录限制", () => {
  const ssh = {
    id: "s",
    name: "应用服务器",
    type: "ssh",
    host: "h",
    port: 22,
    username: "u",
    readonly: false,
    sshPolicy: "allowlist",
    commandAllowlist: [],
    sudoServices: [
      { name: "nginx", operations: ["status", "restart"] },
      { name: "mms", operations: ["restart"] },
    ],
    configPaths: [{ path: "/etc/nginx", access: "read" }],
    hasPassword: true,
    hasPrivateKey: false,
    hasPassphrase: false,
    createdAt: "2026-11-10T00:00:00Z",
  } as unknown as Connection;
  const text = (modes: Record<string, "readonly">) =>
    accessLineText(
      accessLines({ connections: null, connectionModes: modes }, [ssh], ["ls"])[0],
    );
  const open = text({});
  if (
    !open.includes("自定义名单为空，普通命令全部拒绝") ||
    !open.includes("另可用 sudo 管理 2 个服务") ||
    !open.includes("路径限于 1 个目录")
  )
    throw Error(open);
  // 令牌收紧为只读：空名单不会变成“默认查看命令”，sudo 只剩有查看类操作的那一个服务
  const tightened = text({ s: "readonly" });
  if (
    !tightened.includes("自定义名单为空，普通命令全部拒绝") ||
    tightened.includes("默认查看命令") ||
    !tightened.includes("另可用 sudo 查看 1 个服务的状态")
  )
    throw Error(tightened);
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
  const lines = accessLines({ connections: null }, rows, []);
  if (lines[0].connection.id !== "pre") throw Error("准生产连接没有排在前面");
  if (!accessLineText(lines[0]).startsWith("预发库（准生产）："))
    throw Error(`缺少环境后缀：${accessLineText(lines[0])}`);
});

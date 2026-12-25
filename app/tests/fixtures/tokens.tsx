// 令牌页夹具：只改夹具自己的状态，不读写真实的 AI 工具配置和保险箱。
import { connections, tokens, types } from "../../src/lib/store";
import { Tokens } from "../../src/screens/Tokens";
import type { Fixture } from "../nsh";

export const tokensFixture: Fixture = ({ params, setFetch }) => {
  const TOKEN = {
    id: "test",
    name: "Test AI",
    prefix: "wd_test",
    createdAt: "2026-11-05T00:00:00Z",
    hasSecret: true,
  };
  tokens.set([TOKEN]);
  connections.set([
    {
      id: "fixture-connection",
      name: "Fixture DB",
      type: "mysql",
      host: "example.test",
      port: 3306,
      username: "reader",
      readonly: true,
      hasPassword: false,
      hasPrivateKey: false,
      hasPassphrase: false,
      createdAt: TOKEN.createdAt,
    },
    // 自定义名单只有 curl：令牌一旦收紧为只读，与默认查看命令的交集为空
    {
      id: "fixture-ops",
      name: "Ops",
      type: "ssh",
      host: "ops.test",
      port: 22,
      username: "deploy",
      readonly: false,
      sshPolicy: "allowlist",
      commandAllowlist: ["curl"],
      hasPassword: true,
      hasPrivateKey: false,
      hasPassphrase: false,
      createdAt: TOKEN.createdAt,
    },
  ]);
  types.set([
    {
      value: "ssh",
      label: "Linux（SSH）",
      category: "server",
      categoryLabel: "服务器",
      defaultPort: 22,
      supportsJump: true,
      defaultCommands: ["ls", "cat", "git status"],
    },
  ]);
  let installed = false;
  const clients = () => [
    {
      id: "claude-code",
      name: "Claude Code",
      detected: true,
      evidence: "cli",
      configured: false,
      revision: "absent",
      configPath: "/fixture/.claude.json",
    },
    {
      id: "cursor",
      name: "Cursor",
      detected: true,
      evidence: "app",
      configured: installed,
      revision: installed ? "updated" : "original",
      configPath: "/fixture/.cursor/mcp.json",
    },
    {
      id: "codex",
      name: "Codex",
      detected: false,
      evidence: "none",
      configured: false,
      revision: "absent",
      configPath: "/fixture/.codex/config.toml",
    },
    {
      id: "vscode",
      name: "VS Code",
      detected: true,
      evidence: "config",
      configured: false,
      revision: "bad",
      configPath: "/fixture/Code/User/mcp.json",
      error: {
        code: "client_config_unreadable",
        params: {},
        message:
          "The configuration could not be read safely or is malformed; check the file and try again",
      },
    },
  ];
  setFetch(async (url, init) => {
    if (url.endsWith("/tokens") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      if (
        JSON.stringify(body.connections) !==
        JSON.stringify(["fixture-connection"])
      )
        throw new Error("新授权必须只包含主动勾选的连接");
      if (body.expiresInDays !== 90) throw new Error("新令牌应默认 90 天");
      if (body.name !== (params.detectError ? "手动接入" : "Cursor"))
        throw new Error("工具名称没有自动填入授权名称");
      return {
        ok: true,
        json: async () => ({
          ...TOKEN,
          name: body.name,
          token: "wd_testfixture",
        }),
      };
    }
    if (url.endsWith("/tokens")) return { ok: true, json: async () => [TOKEN] };
    // 诊断会按状态拉最近失败：异常原文里放一个敏感字串，报告不能原样带出
    if (url.includes("/api/admin/audit?")) {
      const status = new URL(url, "http://x").searchParams.get("status");
      const items =
        status === "error"
          ? [
              {
                id: 9,
                ts: "2026-11-05T01:00:00Z",
                client: "Test AI",
                via: "mcp",
                connection: "Fixture DB",
                action: "query",
                content: "SELECT 1",
                status: "error",
                message: "DriverError: access denied for password=hunter2",
              },
            ]
          : status === "denied"
            ? [
                {
                  id: 8,
                  ts: "2026-11-05T00:59:00Z",
                  client: "Test AI",
                  via: "mcp",
                  connection: "Ops",
                  action: "exec",
                  content: "ss --password=fixture-secret",
                  status: "denied",
                  message:
                    "默认查看模式只放行 ss 的常用查看参数，--password=fixture-secret 不在其中；需要时请改为自定义名单",
                },
              ]
            : [];
      return { ok: true, json: async () => ({ total: items.length, items }) };
    }
    if (url.endsWith("/ai-clients") && params.detectError)
      return {
        ok: false,
        status: 503,
        json: async () => ({ error: "fixture detection unavailable" }),
      };
    if (url.endsWith("/ai-clients"))
      return { ok: true, json: async () => clients() };
    if (url.endsWith("/cursor/install")) {
      const body = JSON.parse(String(init?.body));
      if (
        body.tokenId !== "test" ||
        body.token ||
        body.revision !== (installed ? "updated" : "original") ||
        (installed && !body.replace)
      )
        throw new Error("Unexpected installation request");
      installed = true;
      return {
        ok: true,
        json: async () => ({
          ok: true,
          client: "cursor",
          configPath: "/fixture/.cursor/mcp.json",
          backupPath: "/fixture/mcp.json.warden-backup-test",
          revision: "updated",
        }),
      };
    }
    return { ok: true, json: async () => ({ token: "wd_testfixture" }) };
  });
    return () => <Tokens />;
};

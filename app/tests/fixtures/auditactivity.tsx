// 真实审计页 + 模拟“服务端筛选”的替身：用来核对接入活动的开关、计数和恢复。
import { Audit } from "../../src/screens/Audit";
import type { Fixture } from "../nsh";

export const auditActivityFixture: Fixture = ({ setFetch }) => {
  const rows = [
    { id: 4, connectionActivity: true, action: "initialize", content: "成功握手", status: "ok" },
    { id: 3, connectionActivity: true, action: "tools/list", content: "成功读取工具", status: "ok" },
    {
      id: 2,
      connectionActivity: true,
      action: "initialize",
      content: "失败握手",
      status: "error",
      message: "fixture failure",
    },
    { id: 1, connectionActivity: false, action: "query", content: "SELECT activity_fixture", status: "ok" },
  ].map((r) => ({
    ts: "2026-11-09T10:00:00Z",
    client: "Fixture AI",
    via: "mcp",
    tokenId: "tok-fixture",
    connection: "",
    ...r,
  }));
  setFetch(async (input) => {
    const url = new URL(String(input), "http://localhost");
    const hide = url.searchParams.get("hideConnectionActivity") === "true";
    const items = rows.filter((r) => !hide || r.status !== "ok" || !r.connectionActivity);
    return { ok: true, json: async () => ({ total: items.length, items }) };
  });
  return () => <Audit />;
};

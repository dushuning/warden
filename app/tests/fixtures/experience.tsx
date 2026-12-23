// Shell 夹具：导航是真实的，请求留在各用例自己的网络桩里。
// 旧夹具里的 chrome 参数（显示标题栏尺寸）只给原生布局测试用，这里没有移植。
import { api } from "../../src/lib/api";
import { signal } from "../../src/lib/reactive";
import { connections, gatewayHealth, page, status, tokens, types } from "../../src/lib/store";
import { Shell } from "../../src/screens/Shell";
import { Button } from "../../src/ui/Button";
import { Text, View } from "../../src/ui/View";
import type { Fixture } from "../nsh";

const CREATED = "2026-11-06T00:00:00.000Z";
const SCREENS = ["connections", "tokens", "audit", "guide", "settings"] as const;
// 超时用例用很短的期限，免得真等默认的 15 秒。
const SHORT_DEADLINE_MS = 100;

export const experienceFixture: Fixture = ({ params, setFetch }) => {
  status.set({
    requireWriteApproval: false,
    initialized: true,
    unlocked: true,
    loggedIn: true,
    service: "app",
    uptimeSeconds: 8100,
    dataDir: String(params.dataDir ?? "/tmp/warden-experience"),
  });
  gatewayHealth.set("online");
  connections.set([
    {
      id: "db",
      name: "订单分析库",
      type: "mysql",
      host: "db.example.test",
      port: 3306,
      username: "reader",
      readonly: true,
      hasPassword: true,
      hasPrivateKey: false,
      hasPassphrase: false,
      createdAt: CREATED,
    },
  ]);
  types.set([{ value: "mysql", label: "MySQL", category: "database", categoryLabel: "数据库" }]);
  tokens.set([
    { id: "first", name: "Cursor · 业务开发", prefix: "wd_demo", hasSecret: true, createdAt: CREATED, connections: ["db"] },
    { id: "duplicate", name: "Cursor · 业务开发", prefix: "wd_same", hasSecret: true, createdAt: CREATED, connections: [] },
  ]);
  // 折叠预览只加入虚拟吊销记录，避免影响其他向导测试的授权数量。
  if (params.revoked)
    tokens.update((items) => [
      ...items,
      { id: "revoked", name: "已停用测试授权", prefix: "wd_old", createdAt: CREATED, connections: null, revoked: true },
    ]);
  page.set(SCREENS.find((screen) => screen === params.screen) ?? "tokens");

  if (!params.timeout) return () => <Shell />;

  // 只有短期限用例用这个永不返回的通道；bodyTimeout 模拟“连上了但响应体一直不来”。
  const hang = () => new Promise<never>(() => {});
  setFetch(async () => (params.bodyTimeout ? { ok: true, json: hang } : hang()));
  return () => {
    const message = signal("");
    const run = async (method: "GET" | "POST") => {
      try {
        await api(method, "/api/admin/settings", undefined, SHORT_DEADLINE_MS);
      } catch (e) {
        message.set((e as Error).message);
      }
    };
    return (
      <View>
        <Button onPress={() => run("GET")}>读取超时</Button>
        <Button onPress={() => run("POST")}>保存超时</Button>
        <Text>{() => message()}</Text>
      </View>
    );
  };
};

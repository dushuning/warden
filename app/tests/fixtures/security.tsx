// 设置页和令牌页夹具：数据全是虚构的，请求由各用例的网络桩回答。
import { connections, status, tokens } from "../../src/lib/store";
import { Settings } from "../../src/screens/Settings";
import { Tokens } from "../../src/screens/Tokens";
import { Toasts } from "../../src/ui/Toasts";
import { View } from "../../src/ui/View";
import type { Fixture } from "../nsh";

const DAY = 24 * 60 * 60 * 1000;
const MINUTE = 60 * 1000;
// 「跨过到期点」用例里令牌离到期的时间：够界面先显示一次“未到期”，又不让用例等太久。
const CROSSING_MS = 3000;

export const securityFixture: Fixture = ({ params }) => {
  const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString();
  const inMinutes = (minutes: number) => new Date(Date.now() + minutes * MINUTE).toISOString();
  status.set({
    requireWriteApproval: false,
    initialized: true,
    unlocked: true,
    loggedIn: true,
    service: "app",
    dataDir: "/tmp/warden-security-fixture",
  });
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
      createdAt: iso(-30),
    },
  ]);
  tokens.set(
    params.crossExpiry
      ? [
          {
            id: "crossing",
            name: "即将到期令牌",
            prefix: "wd_test",
            createdAt: iso(-30),
            expiresAt: new Date(Date.now() + CROSSING_MS).toISOString(),
            connections: null,
            hasSecret: true,
          },
        ]
      : params.shortExpiry
        ? [
            { id: "minutes", name: "分钟令牌", prefix: "wd_min", createdAt: iso(-1), expiresAt: inMinutes(15), connections: null, hasSecret: true },
            { id: "hours", name: "小时令牌", prefix: "wd_hour", createdAt: iso(-1), expiresAt: inMinutes(60), connections: null, hasSecret: true },
          ]
        : [
            { id: "forever", name: "永久令牌", prefix: "wd_aaaa", createdAt: iso(-10), connections: null, hasSecret: true },
            { id: "soon", name: "快到期令牌", prefix: "wd_bbbb", createdAt: iso(-27), expiresAt: iso(3), connections: null, hasSecret: true },
            { id: "later", name: "长期令牌", prefix: "wd_cccc", createdAt: iso(-1), expiresAt: "2099-01-01T00:00:00.000Z", connections: null, hasSecret: true },
            { id: "gone", name: "过期令牌", prefix: "wd_dddd", createdAt: iso(-40), expiresAt: iso(-10), expired: true, connections: null, hasSecret: true },
          ],
  );
  const Screen = params.screen === "tokens" ? Tokens : Settings;
  return () => (
    <View class="flex-1">
      <Screen />
      <Toasts />
    </View>
  );
};

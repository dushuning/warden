// 首次使用引导的夹具：真实的 Shell 和导航，数据全是虚构的，不接触网关。
import { connections, dataLoaded, gatewayHealth, status, types } from "../../src/lib/store";
import { Shell } from "../../src/screens/Shell";
import type { Fixture } from "../nsh";

export const onboardingFixture: Fixture = ({ params, setFetch }) => {
  status.set({
    requireWriteApproval: false,
    initialized: true,
    unlocked: true,
    loggedIn: true,
    service: "app",
    uptimeSeconds: 60,
    dataDir: `/tmp/warden-onboarding-${params.existing ? "existing" : "fresh"}`,
  });
  gatewayHealth.set("online");
  types.set([{ value: "mysql", label: "MySQL", category: "database", categoryLabel: "数据库" }]);
  if (params.existing)
    connections.set([
      {
        id: "db",
        name: "已有连接",
        type: "mysql",
        host: "db.example.test",
        port: 3306,
        username: "reader",
        readonly: true,
        hasPassword: true,
        hasPrivateKey: false,
        hasPassphrase: false,
        createdAt: "2026-11-06T00:00:00Z",
      },
    ]);
  setFetch(async () => ({ ok: true, json: async () => ({ total: 0, items: [] }) }));
  dataLoaded.set(true);
  return () => <Shell />;
};

// 整个 App 的生命周期都由虚构的状态回复驱动，绝不连接真实网关或操作用户配置。
import { App } from "../../src/App";
import type { Fixture } from "../nsh";

// 新界面启动时只读一次状态（网关线程是否活着改由 Rust 侧通道回答，不再靠状态接口探测）。
const STARTUP_STATUS_READS = 1;
// 和旧夹具一样：第一次健康轮询正常，第二次失败。旧界面启动占两次状态请求，所以那里写的是“第 4 次”。
const FAILING_HEALTH_POLL = 2;
const FAILING_STATUS_READ = STARTUP_STATUS_READS + FAILING_HEALTH_POLL;

export const gatewayHealthFixture: Fixture = ({ setFetch }) => {
  let probes = 0;
  setFetch(async (url) => {
    if (url.endsWith("/status")) {
      ++probes;
      if (probes === FAILING_STATUS_READ) throw new Error("fixture offline");
      return {
        ok: true,
        json: async () => ({
          initialized: true,
          unlocked: true,
          loggedIn: true,
          service: "manual",
          dataDir: "/tmp/fixture-health",
        }),
      };
    }
    if (url.endsWith("/types"))
      return {
        ok: true,
        json: async () => [
          { value: "mysql", label: "MySQL", category: "database", categoryLabel: "数据库" },
        ],
      };
    return { ok: true, json: async () => [] };
  });
  return () => <App />;
};

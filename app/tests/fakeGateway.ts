// 测试里代替 Rust 侧通道的假网关：记录每一次管理接口请求，按路径返回预先设定的回复。
// 所有组件测试都经它运行，不起真实网关，也就不会碰任何保险箱。
import { vi } from "vitest";
import type { Status } from "../src/lib/api";
import type { UpdateProgress, UpdateStatus } from "../src/lib/bridge";

export interface Call {
  method: string;
  path: string;
  body: unknown;
  session: string | null;
}
type Reply = { status: number; body: unknown } | Promise<{ status: number; body: unknown }>;
type Handler = (call: Call) => Reply | undefined | Promise<{ status: number; body: unknown } | undefined>;

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;

export const gateway = {
  calls: [] as Call[],
  info: { port: 7799, failure: null as string | null, failureCode: null as string | null },
  retries: 0,
  status: {} as Status,
  handler: undefined as Handler | undefined,
  autostart: { supported: true, enabled: false },
  /** 升级：默认是开发包那样“不支持”，页面上什么都不显示；各用例按需改 */
  update: {
    status: { supported: false, canInstall: false, current: "1.1.0", available: null } as UpdateStatus,
    progress: { phase: "idle", downloaded: 0, total: null, error: null } as UpdateProgress,
    /** 让下一次检查失败（没联网） */
    checkFails: false,
  },
  /** 让下一次修改登录时启动失败，测界面的报错 */
  autostartFails: false,
  /** 恢复到“已初始化、已锁定、没有钥匙串”的保险箱。 */
  reset(overrides: Partial<Status> = {}) {
    this.calls = [];
    this.info = { port: 7799, failure: null, failureCode: null };
    this.retries = 0;
    this.handler = undefined;
    this.autostart = { supported: true, enabled: false };
    this.update = {
      status: { supported: false, canInstall: false, current: "1.1.0", available: null },
      progress: { phase: "idle", downloaded: 0, total: null, error: null },
      checkFails: false,
    };
    this.autostartFails = false;
    this.status = {
      requireWriteApproval: false,
      initialized: true,
      unlocked: false,
      loggedIn: false,
      dataDir: "/tmp/warden-test",
      service: "app",
      uptimeSeconds: 61,
      keychainSupported: false,
      keychainSaved: false,
      ...overrides,
    };
  },
  paths() {
    return this.calls.map((call) => `${call.method} ${call.path}`);
  },
};

export const ok = (body: unknown = {}) => ({ status: HTTP_OK, body });
export const rejected = (status: number, error: string) => ({ status, body: { error } });

/** 给 vi.mock("../src/lib/bridge") 用的替身实现。 */
export const bridgeDouble = {
  gatewayInfo: vi.fn(async () => ({ ...gateway.info })),
  gatewayRetry: vi.fn(async () => {
    gateway.retries++;
  }),
  openGatewayLog: vi.fn(async () => {}),
  bringToFront: vi.fn(async () => {}),
  beep: vi.fn(async () => {}),
  setMenuLanguage: vi.fn(async () => {}),
  updateCheck: vi.fn(async () => {
    if (gateway.update.checkFails) throw "update_check_failed";
    return { ...gateway.update.status };
  }),
  updateProgress: vi.fn(async () => ({ ...gateway.update.progress })),
  updateInstall: vi.fn(async () => {}),
  openReleasesPage: vi.fn(async () => {}),
  // 登录时启动：默认是“支持、未开启”，各用例可以改 gateway.autostart
  autostartStatus: vi.fn(async () => ({ ...gateway.autostart })),
  autostartSet: vi.fn(async (enabled: boolean) => {
    if (gateway.autostartFails) throw "autostart_failed";
    gateway.autostart = { ...gateway.autostart, enabled };
    return { ...gateway.autostart };
  }),
  adminRequest: vi.fn(
    async (method: string, path: string, body: unknown, session: string | null) => {
      const call = { method, path, body, session };
      gateway.calls.push(call);
      const custom = await gateway.handler?.(call);
      if (custom) return custom;
      if (path === "/api/admin/status") return ok(gateway.status);
      // 解锁后首轮数据：类型、连接、令牌都给空表。
      if (method === "GET") return ok([]);
      return rejected(HTTP_NOT_FOUND, `unexpected ${method} ${path}`);
    },
  ),
};

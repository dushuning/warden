// 网关的地址和命令行程序位置，给接入命令、诊断、设置页显示用。
import { GATEWAY_FILE } from "./platform";
import { status } from "./store";

const DEFAULT_PORT = 7788;
const baseFor = (port: number) => `http://127.0.0.1:${port}`;

/** 网关地址。端口由 Rust 侧在启动时告知（测试用 7799）；导入方读到的始终是最新值。 */
export let BASE = baseFor(DEFAULT_PORT);
export function setGatewayPort(port: number) {
  BASE = baseFor(port);
}

/** Claude Code 的接入命令：签发令牌后和接入说明里都要用，所以放在页面之外。 */
export const mcpAddCommand = (token: string, scope: string = "user") =>
  `claude mcp add --scope ${scope} --transport http warden ${BASE}/mcp --header "Authorization: Bearer ${token}"`;

/** 随包分发的命令行网关的路径，由网关自己报告；还没拿到状态时只给出程序名。 */
export const gatewayEntry = () => status()?.executable ?? GATEWAY_FILE;

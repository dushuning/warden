// 页面与 Rust 侧之间唯一的通道。页面不直接 fetch 127.0.0.1：网关会拒绝来源是
// tauri://localhost 的请求，这道防护不为界面放宽，所以管理接口一律经 Rust 侧转发。
import { invoke } from "@tauri-apps/api/core";

export interface GatewayInfo {
  port: number;
  /** 网关线程已经退出时的原因（端口被占、数据目录已有网关在运行等）。 */
  failure: string | null;
  /** 网关自己报的原因代码；系统层面的失败（端口被占）没有。 */
  failureCode?: string | null;
}

export interface AdminResponse<T> {
  status: number;
  body: T;
}

export const gatewayInfo = () => invoke<GatewayInfo>("gateway_info");

/** 上一次没起来时再起一次；已经在运行的网关不受影响。 */
export const gatewayRetry = () => invoke<void>("gateway_retry");

/** 路径由 Rust 侧按数据目录算出，页面不传路径。 */
export const openGatewayLog = () => invoke<void>("open_gateway_log");

/** 把窗口带到前面（隐藏在托盘里时也会重新显示）：有写操作等待审批时用。 */
export const bringToFront = () => invoke<void>("bring_to_front");

/** 托盘菜单在 Rust 侧，页面定下语言后告诉它换成同一种。 */
export const setMenuLanguage = (language: string) =>
  invoke<void>("set_menu_language", { language });

/** 系统提示音；不带任何内容。 */
export const beep = () => invoke<void>("system_beep");

export interface AutostartStatus {
  /** 开发运行（不是安装好的应用）时为 false：这时不显示开关 */
  supported: boolean;
  enabled: boolean;
}

/** 登录时启动：只登记“登录后打开 Warden”，不带参数、不存凭据。 */
export const autostartStatus = () => invoke<AutostartStatus>("autostart_status");

/** 返回改完之后的实际状态；失败时抛出错误代号。 */
export const autostartSet = (enabled: boolean) =>
  invoke<AutostartStatus>("autostart_set", { enabled });

/** 失败时抛出的是 Rust 侧给的错误代号（字符串），由接口层换成给人看的文字。 */
export const adminRequest = <T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body: unknown,
  session: string | null,
) =>
  invoke<AdminResponse<T>>("admin_request", {
    request: { method, path, body, session },
  });

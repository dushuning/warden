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

export interface UpdateStatus {
  /** 开发包和从源码运行时为 false：这时不显示任何与升级有关的东西 */
  supported: boolean;
  /** 这个平台能不能点一下就装上（Linux 只提醒） */
  canInstall: boolean;
  current: string;
  available: { version: string; notes?: string | null } | null;
}
export interface UpdateProgress {
  phase: "idle" | "downloading" | "installing" | "failed";
  downloaded: number;
  /** 服务器没报大小时为空 */
  total: number | null;
  /** 失败的种类（Rust 侧的代号），不是给人看的句子 */
  error: string | null;
}
/** 查有没有新版本。只查询，不下载。 */
export const updateCheck = () => invoke<UpdateStatus>("update_check");
export const updateProgress = () => invoke<UpdateProgress>("update_progress");
/** 下载、验签并安装上一次查到的版本；立刻返回，进度用 updateProgress 问。 */
export const updateInstall = () => invoke<void>("update_install");
/** 打开发布页。地址固定在 Rust 侧，页面不能让它打开别的网址。 */
export const openReleasesPage = () => invoke<void>("open_releases_page");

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

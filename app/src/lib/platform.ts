// 操作系统差异集中在这里：路径和快捷键怎么写、标题栏留多少空。其他模块不各自判断平台。
// 选文件、打开文件这类系统调用在 Rust 侧（见 bridge.ts），这里只有页面自己要用的常量。

// WebView 的 UA 里一定带平台名；测试环境（jsdom）两者都不带，按 macOS 处理。
export const IS_WINDOWS = /Windows/.test(navigator.userAgent);
export const IS_MAC = /Macintosh|Mac OS X/.test(navigator.userAgent);
export const PATH_SEPARATOR = IS_WINDOWS ? "\\" : "/";
/** 界面上写给人看的快捷键修饰键：Windows 上 `mod` 是 Ctrl。 */
export const MOD_KEY_LABEL = IS_WINDOWS ? "Ctrl+" : "⌘";
/** 界面上写给人看的用户目录。 */
export const HOME_LABEL = IS_WINDOWS ? "%USERPROFILE%\\" : "~/";
export const GATEWAY_FILE = IS_WINDOWS ? "warden-gateway.exe" : "warden-gateway";

// macOS 的红绿灯浮在内容上，内容顶部要让出这一段；Windows 保留系统标题栏，不用让。
// 38 是对照 NSH 版截图量出的：侧栏品牌标识的位置与原界面一致。
const MAC_TITLEBAR_HEIGHT = 38;
export const TITLEBAR_INSET = IS_WINDOWS ? 0 : MAC_TITLEBAR_HEIGHT;

// Windows 的绝对路径是“盘符加根”（C:\…）或网络路径（\\主机\共享），不以 / 开头。
const WINDOWS_ABSOLUTE_PATH = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]+[^\\/]+)/;

/**
 * 本机路径是不是绝对路径。只是表单上的前置提示，与网关用的规则一致，最终仍由网关判定。
 * 只用于本机文件（如 SQLite）；远端 Linux 服务器上的路径始终以 / 开头，不走这里。
 */
export const isAbsolutePath = (path: string, windows = IS_WINDOWS) =>
  windows ? WINDOWS_ABSOLUTE_PATH.test(path) : path.startsWith("/");

/** 把目录和文件名拼成本平台的路径；目录来自网关，已经是本平台的写法。 */
export const joinPath = (directory: string, name: string) =>
  `${directory.replace(/[\\/]$/, "")}${PATH_SEPARATOR}${name}`;

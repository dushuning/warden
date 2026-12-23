// 在隔离环境里运行一条命令：端口 7799、临时数据目录、禁用钥匙串、AI 工具配置写到临时目录。
// 开发和测试一律经这里启动，绝不碰 7788 上真实的网关和保险箱。
//   node scripts/isolated.mjs tauri dev          开发运行
//   node scripts/isolated.mjs <打包后的可执行文件>  运行打好的包
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_PORT = "7799";
const HOME_PREFIX = "warden-app-";
const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("用法：node scripts/isolated.mjs <命令> [参数…]");
  process.exit(1);
}

// 允许调用方指定目录，用来验证“已有数据目录能直接打开”；但仍然只能用测试端口。
const home = process.env.WARDEN_HOME ?? mkdtempSync(join(tmpdir(), HOME_PREFIX));
console.error(`[isolated] WARDEN_HOME=${home} WARDEN_PORT=${TEST_PORT}`);
const child = spawn(command, args, {
  stdio: "inherit",
  // Windows 上 npm 装的命令是 .cmd，要经 shell 才能找到。
  shell: process.platform === "win32",
  env: {
    ...process.env,
    WARDEN_HOME: home,
    WARDEN_PORT: TEST_PORT,
    WARDEN_KEYCHAIN_MODE: "disabled",
    WARDEN_CLIENT_HOME: join(home, "ai-clients"),
    PATH: `${join(import.meta.dirname, "..", "node_modules", ".bin")}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}`,
  },
});
child.on("exit", (code) => process.exit(code ?? 1));

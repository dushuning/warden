// Linux 安装包（实验性）：界面程序的 deb 和单独的命令行网关压缩包。不读取任何用户的保险箱或 SSH 文件。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'app');
const metadata = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
// 应用名和标识与另外两个平台的正式包一致；开发时的配置用的是 “Warden Next”，这里在打包时覆盖。
const PRODUCT_NAME = 'Warden';
const IDENTIFIER = 'dev.local.warden';
const GATEWAY = 'warden-gateway';
const RELEASE_DIR = path.join(ROOT, 'target', 'release');
const DEB_DIR = path.join(RELEASE_DIR, 'bundle', 'deb');
// 界面程序按“同目录”找命令行网关，deb 把界面程序装在 /usr/bin，网关也放进去。
const GATEWAY_INSTALL_PATH = `/usr/bin/${GATEWAY}`;
const LICENSE_FILE = 'LICENSE';
// 本项目的许可证装到文档目录下。deb 里目前没有附第三方依赖的许可证清单（另外两个平台有）。
const LICENSE_INSTALL_PATH = '/usr/share/doc/warden/LICENSE';
const OUTPUT = path.join(ROOT, 'dist');
// 界面没有在真实的 Linux 桌面上验证过，文件名里标明，免得被当成和另外两个平台同等成熟的包。
const PACKAGE = path.join(OUTPUT, `Warden-${metadata.version}-linux-x64-experimental.deb`);
// 网关本身在 Linux 上有测试覆盖，不带“实验性”；给不用 deb 的发行版和只要命令行的人。
const GATEWAY_ARCHIVE = path.join(OUTPUT, `${GATEWAY}-${metadata.version}-linux-x64.tar.gz`);

// 安装包里的命令行程序是“只发请求”的精简版（不带 standalone 特性）：界面程序已经把网关跑在自己的
// 进程里，再放一份完整的就是同样的十几 MB 放两遍。完整的那个单独打成“独立网关”压缩包，给不装界面的人。
// 两次构建用同一个输出目录、同一个文件名，所以每次构建完要立刻把结果拿走。
const CLI_BUILD = ['build', '--release', '--locked', '--bin', 'warden-gateway', '--no-default-features'];
// 精简版应该比完整版小得多（macOS 上 1 MB 对 15 MB；Linux 上它还带着静态链接的 OpenSSL，约 7 MB）。
// 不到完整版的一半才算数：否则说明放进安装包的是完整版（特性没生效，或拿错了文件），宁可打包失败。
const CLI_MAX_SHARE = 0.5;
function ensureSlim(cliBytes, fullBytes) {
    if (cliBytes > fullBytes * CLI_MAX_SHARE) throw new Error(`安装包里的命令行程序有 ${cliBytes} 字节，完整版是 ${fullBytes} 字节：它不是精简版`);
}

const run = (command, args, cwd = ROOT) => execFileSync(command, args, { cwd, stdio: 'inherit' });
// 只算出来记进打包日志，不另写 .sha256 文件：发布页上 GitHub 自己会在每个文件旁边显示 SHA-256，再传一份是重复的。
const checksum = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('此构建脚本需要 x64 Linux');
for (const file of [PACKAGE, GATEWAY_ARCHIVE]) if (fs.existsSync(file)) throw new Error(`安装包已存在，请先移到 dist/archive 或提高版本号：${file}`);

run('cargo', ['build', '--release', '--locked']);
// 完整的网关先打成独立的压缩包；下面的精简版构建会覆盖同一个文件。
fs.mkdirSync(OUTPUT, { recursive: true });
// 压缩包里除了程序还带一份许可证：它是单独分发的，不能指望用户另有安装包里的那一份。
run('tar', ['-czf', GATEWAY_ARCHIVE, '-C', RELEASE_DIR, GATEWAY, '-C', ROOT, LICENSE_FILE]);
const fullBytes = fs.statSync(path.join(RELEASE_DIR, GATEWAY)).size;
run('npm', ['run', 'check'], APP_DIR);
run('npm', ['test'], APP_DIR);
// 先清掉以前打出来的 deb：下面按“目录里唯一的 deb”取结果，留着旧版本的文件会取错。
fs.rmSync(DEB_DIR, { recursive: true, force: true });
// deb 里装进 /usr/bin 的是精简版；它在 tauri build 之前构建，打包时拿到的就是它。
run('cargo', CLI_BUILD);
ensureSlim(fs.statSync(path.join(RELEASE_DIR, GATEWAY)).size, fullBytes);
// 只出 deb，不出 AppImage：AppImage 要把 WebKitGTK 和 GTK 整套带上，一个文件 90 MB（deb 是 23 MB），不值得多维护一个包。
run('npx', ['tauri', 'build', '--bundles', 'deb', '--config', JSON.stringify({
    productName: PRODUCT_NAME, identifier: IDENTIFIER,
    // 路径相对 app/src-tauri。
    bundle: { linux: { deb: { files: {
        [GATEWAY_INSTALL_PATH]: path.join('..', '..', 'target', 'release', GATEWAY),
        [LICENSE_INSTALL_PATH]: path.join('..', '..', LICENSE_FILE),
    } } } },
})], APP_DIR);

const built = fs.readdirSync(DEB_DIR).filter((name) => name.endsWith('.deb'));
if (built.length !== 1) throw new Error(`预期 ${DEB_DIR} 里只有一个 deb，实际有 ${built.length} 个`);
fs.copyFileSync(path.join(DEB_DIR, built[0]), PACKAGE);
console.log(JSON.stringify({ event: 'package_complete', version: metadata.version, package: PACKAGE, packageSha256: checksum(PACKAGE), packageBytes: fs.statSync(PACKAGE).size, gatewayArchive: GATEWAY_ARCHIVE, gatewayArchiveSha256: checksum(GATEWAY_ARCHIVE) }));

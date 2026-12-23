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
const OUTPUT = path.join(ROOT, 'dist');
// 界面没有在真实的 Linux 桌面上验证过，文件名里标明，免得被当成和另外两个平台同等成熟的包。
const PACKAGE = path.join(OUTPUT, `Warden-${metadata.version}-linux-x64-experimental.deb`);
// 网关本身在 Linux 上有测试覆盖，不带“实验性”；给不用 deb 的发行版和只要命令行的人。
const GATEWAY_ARCHIVE = path.join(OUTPUT, `${GATEWAY}-${metadata.version}-linux-x64.tar.gz`);

const run = (command, args, cwd = ROOT) => execFileSync(command, args, { cwd, stdio: 'inherit' });
const checksum = (file) => {
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    fs.writeFileSync(`${file}.sha256`, `${sha256}  ${path.basename(file)}\n`);
    return sha256;
};

if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error('此构建脚本需要 x64 Linux');
for (const file of [PACKAGE, GATEWAY_ARCHIVE]) if (fs.existsSync(file)) throw new Error(`安装包已存在，请先移到 dist/archive 或提高版本号：${file}`);

run('cargo', ['build', '--release', '--locked']);
run('npm', ['run', 'check'], APP_DIR);
run('npm', ['test'], APP_DIR);
// 先清掉以前打出来的 deb：下面按“目录里唯一的 deb”取结果，留着旧版本的文件会取错。
fs.rmSync(DEB_DIR, { recursive: true, force: true });
// 只出 deb，不出 AppImage：AppImage 要把 WebKitGTK 和 GTK 整套带上，一个文件 90 MB（deb 是 23 MB），不值得多维护一个包。
run('npx', ['tauri', 'build', '--bundles', 'deb', '--config', JSON.stringify({
    productName: PRODUCT_NAME, identifier: IDENTIFIER,
    // 路径相对 app/src-tauri。
    bundle: { linux: { deb: { files: { [GATEWAY_INSTALL_PATH]: path.join('..', '..', 'target', 'release', GATEWAY) } } } },
})], APP_DIR);

const built = fs.readdirSync(DEB_DIR).filter((name) => name.endsWith('.deb'));
if (built.length !== 1) throw new Error(`预期 ${DEB_DIR} 里只有一个 deb，实际有 ${built.length} 个`);
fs.mkdirSync(OUTPUT, { recursive: true });
fs.copyFileSync(path.join(DEB_DIR, built[0]), PACKAGE);
run('tar', ['-C', RELEASE_DIR, '-czf', GATEWAY_ARCHIVE, GATEWAY]);
console.log(JSON.stringify({ event: 'package_complete', version: metadata.version, package: PACKAGE, packageSha256: checksum(PACKAGE), packageBytes: fs.statSync(PACKAGE).size, gatewayArchive: GATEWAY_ARCHIVE, gatewayArchiveSha256: checksum(GATEWAY_ARCHIVE) }));

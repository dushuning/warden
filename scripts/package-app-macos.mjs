// macOS 试用包：ZIP 和 DMG 各一份。不读取任何用户的保险箱或 SSH 文件。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'app');
const metadata = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
// 正式的应用名和标识从最早的版本起没有变过：用户把它拖进「应用程序」就是原地替换，钥匙串条目和系统授权也沿用。
// 开发时的配置用的是 “Warden Next”，这里在打包时覆盖。
const PRODUCT_NAME = 'Warden';
const IDENTIFIER = 'dev.local.warden';
const GATEWAY = 'warden-gateway';
const MINIMUM_MACOS = '14.0';
const RELEASE = `Warden-${metadata.version}-macos-arm64`;
const OUTPUT = path.join(ROOT, 'dist');
const ARCHIVE = path.join(OUTPUT, `${RELEASE}.zip`);
const IMAGE = path.join(OUTPUT, `${RELEASE}.dmg`);
// 应用内升级下载的就是这个：只含 Warden.app 的压缩包。它的签名和版本清单在发布时另外生成
// （scripts/update-manifest.mjs），打包这一步不碰签名钥匙。
const UPDATE_ARCHIVE = path.join(OUTPUT, `${RELEASE}.app.tar.gz`);
const STANDALONE_ARCHIVE = path.join(OUTPUT, `${GATEWAY}-${metadata.version}-macos-arm64.tar.gz`);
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
const sign = (target) => run('/usr/bin/codesign', ['--force', '--sign', '-', target]);
const checksum = (file) => {
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    fs.writeFileSync(`${file}.sha256`, `${sha256}  ${path.basename(file)}\n`);
    return sha256;
};

if (process.platform !== 'darwin' || process.arch !== 'arm64') throw new Error('此构建脚本需要 Apple Silicon Mac');
for (const file of [ARCHIVE, IMAGE, UPDATE_ARCHIVE, STANDALONE_ARCHIVE]) if (fs.existsSync(file)) throw new Error(`安装包已存在，请先移到 dist/archive 或提高版本号：${file}`);
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-package-'));

try {
    run('cargo', ['build', '--release', '--locked']);
    const standalone = path.join(staging, GATEWAY);
    fs.copyFileSync(path.join(ROOT, 'target', 'release', GATEWAY), standalone);
    run('npm', ['run', 'check'], APP_DIR);
    run('npm', ['test'], APP_DIR);
    run('npx', ['tauri', 'build', '--bundles', 'app', '--config', JSON.stringify({ productName: PRODUCT_NAME, identifier: IDENTIFIER })], APP_DIR);

    const releaseDir = path.join(staging, RELEASE);
    fs.mkdirSync(releaseDir);
    const app = path.join(releaseDir, `${PRODUCT_NAME}.app`);
    run('/usr/bin/ditto', [path.join(ROOT, 'target', 'release', 'bundle', 'macos', `${PRODUCT_NAME}.app`), app]);
    const contents = path.join(app, 'Contents');
    // 命令行网关放在界面程序旁边：界面程序按“同目录”找它，并把这个路径报给接入说明。
    const cli = path.join(contents, 'MacOS', GATEWAY);
    run('cargo', CLI_BUILD);
    fs.copyFileSync(path.join(ROOT, 'target', 'release', GATEWAY), cli);
    ensureSlim(fs.statSync(cli).size, fs.statSync(standalone).size);
    fs.chmodSync(cli, 0o755);
    run('node', ['scripts/third-party-licenses.mjs', path.join(contents, 'Resources', 'licenses')]);
    // 先签里面的程序，再签整个包；顺序反了外层签名会失效。
    sign(cli);
    sign(app);
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);

    for (const [source, name] of [['macOS 试用说明.md', '试用说明.md'], ['连接类型说明.md', '连接类型说明.md']])
        fs.copyFileSync(path.join(ROOT, 'docs', source), path.join(releaseDir, name));
    fs.writeFileSync(path.join(releaseDir, 'build-info.json'), JSON.stringify({
        name: 'warden', version: metadata.version, platform: 'macos', arch: 'arm64',
        minimumMacOS: MINIMUM_MACOS, backend: 'rust', shell: 'tauri',
        rust: execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim(), signing: 'ad-hoc', notarized: false,
    }, null, 2) + '\n');

    fs.mkdirSync(OUTPUT, { recursive: true });
    // 独立网关：完整的命令行程序，单独一个压缩包。和 App 里的一样做本地签名，否则在 Apple Silicon 上运行不了。
    fs.chmodSync(standalone, 0o755);
    sign(standalone);
    execFileSync('/usr/bin/tar', ['-czf', STANDALONE_ARCHIVE, '-C', staging, GATEWAY], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } });
    checksum(STANDALONE_ARCHIVE);
    run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', releaseDir, ARCHIVE]);
    const archiveSha = checksum(ARCHIVE);

    // 升级包里也是同一个已签名的 App。COPYFILE_DISABLE 让 tar 不往包里写 ._ 开头的资源分支文件，
    // 否则解出来的应用包里多出没签名的文件，签名校验会失败。
    execFileSync('/usr/bin/tar', ['-czf', UPDATE_ARCHIVE, '-C', releaseDir, `${PRODUCT_NAME}.app`], { stdio: 'inherit', env: { ...process.env, COPYFILE_DISABLE: '1' } });
    checksum(UPDATE_ARCHIVE);

    // 磁盘镜像里是同一个已签名的 App，外加拖放安装用的「应用程序」链接。
    fs.symlinkSync('/Applications', path.join(releaseDir, 'Applications'));
    run('/usr/bin/hdiutil', ['create', '-volname', `Warden ${metadata.version}`, '-srcfolder', releaseDir, '-fs', 'HFS+', '-format', 'UDZO', IMAGE]);
    run('/usr/bin/hdiutil', ['verify', IMAGE]);
    const imageSha = checksum(IMAGE);
    console.log(JSON.stringify({ event: 'package_complete', version: metadata.version, archive: ARCHIVE, archiveSha256: archiveSha, image: IMAGE, imageSha256: imageSha, appBytes: fs.statSync(path.join(contents, 'MacOS', 'warden-app')).size }));
} finally {
    fs.rmSync(staging, { recursive: true, force: true });
}

// 新界面（Tauri）的 Windows 试用包：单文件安装程序和一份解压即用的压缩包。不读取任何用户的保险箱或 SSH 文件。
// 与 NSH 版的 package-windows.mjs 并存，直到 NSH 界面被删除。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP_DIR = path.join(ROOT, 'app');
const metadata = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8'));
// 正式的应用名和标识与 macOS 包相同；开发配置用的是 “Warden Next”，这里在打包时覆盖。
const PRODUCT_NAME = 'Warden';
const IDENTIFIER = 'dev.local.warden';
const SHELL_EXE = 'warden-app.exe';
const GATEWAY_EXE = 'warden-gateway.exe';
// 界面程序按“同目录下的 warden-gateway.exe”找命令行网关，所以两个程序必须放在一起。
const APP_EXE = `${PRODUCT_NAME}.exe`;
const RELEASE = `Warden-${metadata.version}-windows-x64`;
const SETUP_NAME = `Warden-${metadata.version}-windows-x64-setup`;
const OUTPUT = path.join(ROOT, 'dist');
const ARCHIVE = path.join(OUTPUT, `${RELEASE}.zip`);
const SETUP = path.join(OUTPUT, `${SETUP_NAME}.exe`);
const STANDALONE = `warden-gateway-${metadata.version}-windows-x64`;
const STANDALONE_ARCHIVE = path.join(OUTPUT, `${STANDALONE}.zip`);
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
const INSTALLER_SCRIPT = path.join(ROOT, 'scripts', 'windows-installer', 'warden.iss');
const SETUP_ICON = path.join(APP_DIR, 'src-tauri', 'icons', 'icon.ico');
const TAURI_CLI = path.join(APP_DIR, 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const MINIMUM_WINDOWS = '10 1809';
// 命令行网关动态链接 VC++ 运行库（界面程序由 Tauri 的构建脚本静态链接，不需要），干净的 Windows 上不一定装了；
// 这两个是微软允许随程序分发的文件，放在程序旁边即可。取自构建机上已安装的运行库。
const VC_RUNTIME = ['vcruntime140.dll', 'vcruntime140_1.dll'];
const SYSTEM_DIR = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
// WebView2 运行库：Windows 11 自带，Windows 10 绝大多数也已由系统更新装上，但不保证。
// 安装程序里带微软的引导安装程序（约 2 MB），检测到没有运行库时才运行它联网安装。
// 不带离线安装包：那会让安装程序大出一百多 MB，而需要它的机器很少。
const WEBVIEW2_BOOTSTRAPPER_URL = 'https://go.microsoft.com/fwlink/p/?LinkId=2124703';
const WEBVIEW2_BOOTSTRAPPER = path.join(ROOT, 'target', 'webview2', 'MicrosoftEdgeWebview2Setup.exe');
const WEBVIEW2_SIGNER = 'CN=Microsoft Corporation,';
const MAX_CAPTURE_BYTES = 32 * 1024 * 1024;
// 杀毒软件会短暂占住刚生成的安装程序，Inno Setup 写入图标资源时偶尔因此失败（EndUpdateResource failed）；隔一会儿重试即可。
const INSTALLER_ATTEMPTS = 3;
const INSTALLER_RETRY_MS = 3000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const run = (command, args, cwd = ROOT) => execFileSync(command, args, { cwd, stdio: 'inherit' });
// Windows 上 npm 是 .cmd，要经 shell 才能运行；参数都是固定的字面量。
const npm = (args, cwd) => execFileSync('npm', args, { cwd, stdio: 'inherit', shell: true });
// 不把外层的 PSModulePath 传给它：从 PowerShell 7 里启动时（GitHub Actions 的默认 shell 就是），这个变量指向
// 7 的模块目录，系统自带的 Windows PowerShell 5.1 会因此加载不了自己的安全模块，核对数字签名的命令就找不到。
// 去掉之后 5.1 用它自己的默认值。
const powershellEnv = (extra) => {
    const env = { ...process.env, ...extra };
    for (const name of Object.keys(env)) if (name.toLowerCase() === 'psmodulepath') delete env[name];
    return env;
};
const powershell = (script, env = {}) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', env: powershellEnv(env), maxBuffer: MAX_CAPTURE_BYTES });
// 只算出来记进打包日志，不另写 .sha256 文件：发布页上 GitHub 自己会在每个文件旁边显示 SHA-256，再传一份是重复的。
const checksum = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Inno Setup 的命令行编译器：先看环境变量 ISCC，再看它登记的安装位置，最后看 PATH。找不到返回 null。 */
function findInnoSetup() {
    if (process.env.ISCC) return process.env.ISCC;
    const UNINSTALL = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Inno Setup 6_is1';
    for (const key of [`HKCU\\${UNINSTALL}`, `HKLM\\${UNINSTALL}`, `HKLM\\Software\\WOW6432Node\\${UNINSTALL.slice('Software\\'.length)}`]) {
        try {
            const output = execFileSync('reg', ['query', key, '/v', 'InstallLocation'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
            const location = output.match(/InstallLocation\s+REG_SZ\s+(.+)/)?.[1]?.trim();
            if (location && fs.existsSync(path.join(location, 'ISCC.exe'))) return path.join(location, 'ISCC.exe');
        } catch { /* 这个位置没有登记，看下一个 */ }
    }
    try {
        return execFileSync('where', ['ISCC.exe'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/)[0].trim() || null;
    } catch {
        return null;
    }
}

/**
 * 取得微软的 WebView2 引导安装程序并核对数字签名。它会被放进安装程序、在用户的机器上运行，
 * 所以签名无效或签发者不是微软就直接失败，不打包来历不明的程序。下载过的留在 target/ 里复用，每次都重新核对。
 */
async function webview2Bootstrapper() {
    if (!fs.existsSync(WEBVIEW2_BOOTSTRAPPER)) {
        const response = await fetch(WEBVIEW2_BOOTSTRAPPER_URL);
        if (!response.ok) throw new Error(`下载 WebView2 引导安装程序失败：HTTP ${response.status}`);
        fs.mkdirSync(path.dirname(WEBVIEW2_BOOTSTRAPPER), { recursive: true });
        fs.writeFileSync(WEBVIEW2_BOOTSTRAPPER, Buffer.from(await response.arrayBuffer()));
    }
    // 路径经环境变量传入，不拼进命令。
    const signature = powershell('$s = Get-AuthenticodeSignature -LiteralPath $env:WARDEN_SIGNED_FILE; "$($s.Status)|$($s.SignerCertificate.Subject)"',
        { WARDEN_SIGNED_FILE: WEBVIEW2_BOOTSTRAPPER }).trim();
    const [status, subject = ''] = signature.split('|');
    if (status !== 'Valid' || !`${subject},`.includes(WEBVIEW2_SIGNER)) {
        fs.rmSync(WEBVIEW2_BOOTSTRAPPER, { force: true });
        throw new Error(`WebView2 引导安装程序的数字签名不对（${signature}），已删除，请重试`);
    }
    return WEBVIEW2_BOOTSTRAPPER;
}

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('此构建脚本需要 x64 Windows');
for (const file of [ARCHIVE, SETUP, STANDALONE_ARCHIVE]) if (fs.existsSync(file)) throw new Error(`安装包已存在，请先移到 dist/archive 或提高版本号：${file}`);
const iscc = findInnoSetup();
const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-package-'));

try {
    run('cargo', ['build', '--release', '--locked']);
    // 独立网关：完整的命令行程序和它需要的 VC++ 运行库，放进一个目录，稍后压成 zip。
    const standaloneDir = path.join(staging, STANDALONE);
    fs.mkdirSync(standaloneDir);
    fs.copyFileSync(path.join(ROOT, 'target', 'release', GATEWAY_EXE), path.join(standaloneDir, GATEWAY_EXE));
    for (const name of VC_RUNTIME) fs.copyFileSync(path.join(SYSTEM_DIR, name), path.join(standaloneDir, name));
    // 压缩包里除了程序还带一份许可证：它是单独分发的，不能指望用户另有安装包里的那一份。加上 .txt 才能在 Windows 上双击打开。
    fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(standaloneDir, 'LICENSE.txt'));
    npm(['run', 'check'], APP_DIR);
    npm(['test'], APP_DIR);
    // 只要可执行文件，不用 Tauri 自带的安装包：安装程序沿用 Inno Setup 和原来的 AppId，才能原地替换 NSH 版。
    // 直接用 node 运行 Tauri 的命令行入口：经 npx.cmd 的话 JSON 参数里的引号会被 shell 吃掉。
    run(process.execPath, [TAURI_CLI, 'build', '--no-bundle', '--config', JSON.stringify({ productName: PRODUCT_NAME, identifier: IDENTIFIER })], APP_DIR);

    const releaseDir = path.join(staging, RELEASE);
    const app = path.join(releaseDir, PRODUCT_NAME);
    fs.mkdirSync(app, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'target', 'release', SHELL_EXE), path.join(app, APP_EXE));
    run('cargo', CLI_BUILD);
    fs.copyFileSync(path.join(ROOT, 'target', 'release', GATEWAY_EXE), path.join(app, GATEWAY_EXE));
    ensureSlim(fs.statSync(path.join(app, GATEWAY_EXE)).size, fs.statSync(path.join(standaloneDir, GATEWAY_EXE)).size);
    for (const name of VC_RUNTIME) fs.copyFileSync(path.join(SYSTEM_DIR, name), path.join(app, name));
    run('node', ['scripts/third-party-licenses.mjs', path.join(app, 'licenses')]);
    for (const [source, name] of [['Windows 试用说明.md', '试用说明.md'], ['连接类型说明.md', '连接类型说明.md']])
        fs.copyFileSync(path.join(ROOT, 'docs', source), path.join(releaseDir, name));
    fs.writeFileSync(path.join(releaseDir, 'build-info.json'), JSON.stringify({
        name: 'warden', version: metadata.version, platform: 'windows', arch: 'x64',
        minimumWindows: MINIMUM_WINDOWS, backend: 'rust', shell: 'tauri',
        rust: execFileSync('rustc', ['--version'], { encoding: 'utf8' }).trim(), signing: 'none', vcRuntime: 'bundled', webview2: 'evergreen-bootstrapper',
    }, null, 2) + '\n');

    fs.mkdirSync(OUTPUT, { recursive: true });
    // .NET 的压缩库给中文文件名打 UTF-8 标记，资源管理器解压后不会乱码；路径经环境变量传入，不拼进命令。
    powershell('Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:WARDEN_ZIP_SOURCE, $env:WARDEN_ZIP_TARGET, [System.IO.Compression.CompressionLevel]::Optimal, $true)',
        { WARDEN_ZIP_SOURCE: releaseDir, WARDEN_ZIP_TARGET: ARCHIVE });
    powershell('Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:WARDEN_ZIP_SOURCE, $env:WARDEN_ZIP_TARGET, [System.IO.Compression.CompressionLevel]::Optimal, $true)',
        { WARDEN_ZIP_SOURCE: standaloneDir, WARDEN_ZIP_TARGET: STANDALONE_ARCHIVE });
    const result = { event: 'package_complete', version: metadata.version, archive: ARCHIVE, archiveSha256: checksum(ARCHIVE),
        standaloneArchive: STANDALONE_ARCHIVE, standaloneArchiveSha256: checksum(STANDALONE_ARCHIVE),
        appBytes: fs.statSync(path.join(app, APP_EXE)).size, gatewayBytes: fs.statSync(path.join(app, GATEWAY_EXE)).size };
    if (!iscc) {
        // 压缩包已经可用；没装 Inno Setup 时说清楚少了什么，而不是悄悄只出一半。
        console.log(JSON.stringify({ ...result, installerSkipped: '未找到 Inno Setup 6（ISCC.exe），只生成了压缩包；安装后重新运行，或用环境变量 ISCC 指定它的路径' }));
    } else {
        const bootstrapper = await webview2Bootstrapper();
        for (let attempt = 1; ; attempt++) {
            try {
                run(iscc, ['/Qp', `/DAppVersion=${metadata.version}`, `/DSourceDir=${app}`, `/DOutputDir=${OUTPUT}`, `/DOutputName=${SETUP_NAME}`,
                    `/DSetupIcon=${SETUP_ICON}`, `/DWebView2Bootstrapper=${bootstrapper}`, INSTALLER_SCRIPT]);
                break;
            } catch (error) {
                if (attempt === INSTALLER_ATTEMPTS) throw error;
                fs.rmSync(SETUP, { force: true });
                sleep(INSTALLER_RETRY_MS);
            }
        }
        console.log(JSON.stringify({ ...result, installer: SETUP, installerSha256: checksum(SETUP), installerBytes: fs.statSync(SETUP).size }));
    }
} finally {
    fs.rmSync(staging, { recursive: true, force: true });
}

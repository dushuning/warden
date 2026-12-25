// 发布时给每个升级包签名，并生成应用内升级要用的版本清单 latest.json（签名就写在清单里）。
// 已安装的 Warden 定期去取 latest.json，看到更新的版本号就提示升级；下载的升级包必须和清单里的
// 签名对得上才会安装。签名里绑定了版本号，旧版本的包不能冒充新版本。
// 用法：node scripts/update-manifest.mjs <放安装包的目录> <版本号>
// 需要环境变量 TAURI_SIGNING_PRIVATE_KEY（签名私钥的内容）。它只该出现在发布这一步，见 release.yml。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAURI_CLI = path.join(ROOT, 'app', 'node_modules', '@tauri-apps', 'cli', 'tauri.js');
const REPOSITORY = 'dushuning/warden';
const MANIFEST = 'latest.json';
const KEY_VARIABLE = 'TAURI_SIGNING_PRIVATE_KEY';
const KEY_PASSWORD_VARIABLE = 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD';
// 清单里的平台名（更新插件按“系统-架构”查）对应哪个文件。Windows 的升级包就是安装程序本身，
// Linux 的是 deb（Linux 上目前只提醒、不自动安装，但清单里要有，检查才不会报“没有这个平台”）。
const PLATFORMS = [
    ['darwin-aarch64', (version) => `Warden-${version}-macos-arm64.app.tar.gz`],
    ['windows-x86_64', (version) => `Warden-${version}-windows-x64-setup.exe`],
    ['linux-x86_64', (version) => `Warden-${version}-linux-x64-experimental.deb`],
];
// 少了哪个平台的包就少哪个平台的升级，其余照常；但这两个是正式支持的平台，缺了就不该发布。
const REQUIRED_PLATFORMS = ['darwin-aarch64', 'windows-x86_64'];

const [directory, version] = process.argv.slice(2);
if (!directory || !version) throw new Error('用法：node scripts/update-manifest.mjs <放安装包的目录> <版本号>');
if (!process.env[KEY_VARIABLE]) throw new Error(`没有设置 ${KEY_VARIABLE}：升级包不签名就不能发布`);

/**
 * 升级弹窗里显示的更新说明：变更记录里这个版本一节开头的摘要（第一个小标题之前的几句话）；没有这一节就留空。
 * 小标题之后是做法、实现和验证，写给开发者看，篇幅长，弹窗又不渲染 Markdown，所以不放进去；想看的人去发布页。
 */
function releaseNotes() {
    const lines = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8').split('\n');
    const start = lines.findIndex((line) => line.trim() === `## ${version}`);
    if (start < 0) return '';
    const rest = lines.slice(start + 1);
    // 下一个版本（##）和本版本的第一个小标题（###）都以 ## 开头，哪个先出现就在哪里截断。
    const end = rest.findIndex((line) => line.startsWith('##'));
    return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

const platforms = {};
for (const [target, fileName] of PLATFORMS) {
    const name = fileName(version);
    const file = path.join(directory, name);
    if (!fs.existsSync(file)) {
        if (REQUIRED_PLATFORMS.includes(target)) throw new Error(`缺少 ${name}，不能生成版本清单`);
        console.log(JSON.stringify({ event: 'update_platform_skipped', target, reason: `没有 ${name}` }));
        continue;
    }
    // 私钥经环境变量传给签名工具，不出现在命令行里；密码为空时也要显式给出，否则工具会停下来等输入。
    execFileSync(process.execPath, [TAURI_CLI, 'signer', 'sign', '--app-version', version, file], {
        stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, [KEY_PASSWORD_VARIABLE]: process.env[KEY_PASSWORD_VARIABLE] ?? '' },
    });
    // 签名工具把结果写在旁边的 .sig 文件里。读进清单后就删掉：应用只看清单，这个目录里剩下的文件会全部传到发布页。
    const signatureFile = `${file}.sig`;
    const signature = fs.readFileSync(signatureFile, 'utf8').trim();
    fs.rmSync(signatureFile);
    platforms[target] = {
        signature,
        url: `https://github.com/${REPOSITORY}/releases/download/v${version}/${encodeURIComponent(name)}`,
    };
}

const manifest = { version, notes: releaseNotes(), pub_date: new Date().toISOString(), platforms };
fs.writeFileSync(path.join(directory, MANIFEST), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify({ event: 'update_manifest_written', version, platforms: Object.keys(platforms), notesChars: manifest.notes.length }));

// 版本号写在十一个文件的十四处：两个 Cargo 包和它们共用的锁文件、三份 Node 的清单和两份锁文件、界面壳的配置、
// 三份文档的标题。手改漏掉一处的后果见《开发记录》2026-11-19：只改了界面那两处，界面写 1.1.0，
// 命令行 `warden-gateway --version` 还报 1.0.0。
//
// 用法（在仓库根）：
//   node scripts/set-version.mjs 1.2.0     把所有位置改成 1.2.0
//   node scripts/set-version.mjs --check   只核对各处是否一致，不一致时退出码非 0
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK_FLAG = '--check';
// 只接受 主.次.修订：安装包的文件名、Windows 安装程序的版本比较都按这个格式读。
const VERSION_FORMAT = /^\d+\.\d+\.\d+$/;
const VERSION = String.raw`\d+\.\d+\.\d+`;

/** 清单里第一个 version 字段就是包自己的版本（依赖的版本写在后面的表里）。 */
const cargoPackage = { pattern: new RegExp(`^(\\[package\\]\\nname = "[^"]+"\\nversion = ")(${VERSION})(")`, 'm') };
const cargoLockEntry = (name) => ({ pattern: new RegExp(`(name = "${name}"\\nversion = ")(${VERSION})(")`) });
/** 逐字替换而不是解析后重写：重写会改动缩进和键的顺序，提交里全是无关的差异。 */
const jsonTopLevel = { pattern: new RegExp(`^(\\{\\n  "name": "[^"]+",\\n  "version": ")(${VERSION})(")`) };
const jsonLockRoot = { pattern: new RegExp(`("packages": \\{\\n    "": \\{\\n      "name": "[^"]+",\\n      "version": ")(${VERSION})(")`) };
const tauriConfig = { pattern: new RegExp(`("productName": "[^"]+",\\n  "version": ")(${VERSION})(")`) };
const documentTitle = { pattern: new RegExp(`^(# Warden )(${VERSION})( )`) };

/** 每一处：哪个文件、怎么找到那个版本号。一个文件里有两处的列两行。 */
const PLACES = [
    ['Cargo.toml', cargoPackage],
    ['app/src-tauri/Cargo.toml', cargoPackage],
    ['Cargo.lock', cargoLockEntry('warden-core')],
    ['Cargo.lock', cargoLockEntry('warden-app')],
    ['package.json', jsonTopLevel],
    ['package-lock.json', jsonTopLevel],
    ['package-lock.json', jsonLockRoot],
    ['app/package.json', jsonTopLevel],
    ['app/package-lock.json', jsonTopLevel],
    ['app/package-lock.json', jsonLockRoot],
    ['app/src-tauri/tauri.conf.json', tauriConfig],
    ['README.md', documentTitle],
    ['docs/macOS 试用说明.md', documentTitle],
    ['docs/Windows 试用说明.md', documentTitle],
];

function read(file) {
    return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

/** 找不到就停：文件的写法变了，悄悄跳过等于又漏掉一处。 */
function current(file, place) {
    const found = place.pattern.exec(read(file));
    if (!found) throw new Error(`在 ${file} 里找不到版本号（文件的写法变了？请更新 scripts/set-version.mjs）`);
    return found[2];
}

function check() {
    const versions = PLACES.map(([file, place]) => [file, current(file, place)]);
    const distinct = new Set(versions.map(([, version]) => version));
    if (distinct.size === 1) {
        console.log(`各处版本号一致：${[...distinct][0]}（${versions.length} 处）`);
        return;
    }
    for (const [file, version] of versions) console.error(`${version}  ${file}`);
    throw new Error('各处版本号不一致');
}

function set(next) {
    if (!VERSION_FORMAT.test(next)) throw new Error(`版本号要写成 主.次.修订，例如 1.2.0；收到的是 ${next}`);
    // 先把每一处都找到再动手：中途才发现某处找不到，会留下改了一半的仓库。
    for (const [file, place] of PLACES) current(file, place);
    for (const [file, place] of PLACES) {
        const before = current(file, place);
        fs.writeFileSync(path.join(ROOT, file), read(file).replace(place.pattern, `$1${next}$3`));
        console.log(`${before} → ${next}  ${file}`);
    }
    check();
    console.log('还要手动做的：两份使用说明（中英文各一份）里“这一版的主要变化”；CHANGELOG.md 里把“未发布”改成这个版本号（升级弹窗里的更新说明取自这一节）。');
}

const [argument] = process.argv.slice(2);
try {
    if (argument === CHECK_FLAG) check();
    else if (argument) set(argument);
    else throw new Error(`用法：node scripts/set-version.mjs <版本号> | ${CHECK_FLAG}`);
} catch (error) {
    console.error(error.message);
    process.exit(1);
}

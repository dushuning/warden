// 随包附上许可证：第三方依赖的许可证和署名（网关与界面壳静态链接的 Rust 依赖，以及打进页面的前端依赖），
// 再加上本项目自己的那一份。只复制许可证文件，不带源码。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const output = process.argv[2];
if (!output) throw new Error('Missing license output directory');

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appDir = path.join(repo, 'app');
// 各数据库驱动展开后，cargo metadata 的输出超过 Node 默认的 1 MB 捕获上限。
const MAX_METADATA_BYTES = 32 * 1024 * 1024;
const LICENSE_FILE = /^(licen[cs]e|copying|notice|copyright)([.\-_]|$)/i;
// 前端依赖的目录加前缀，避免和同名的 Rust 包（如 tauri 的插件）撞在一起。
const NPM_PREFIX = 'npm-';
const NPM_ROOT = 'node_modules/';
// 构建工具本身不随包，但 Tailwind 生成的样式里带有它自己的基础样式表，等于分发了它的一部分。
const BUILD_TIME_EMBEDDED = ['tailwindcss'];

fs.mkdirSync(output, { recursive: true });
const index = [];

/** 两类依赖落成同一种结构：每个包一个目录，里面是许可证原文和一份署名。 */
function record({ dirName, label, root, files, license, url }) {
  const dir = path.join(output, dirName);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of new Set(files)) {
    const source = path.join(root, name);
    if (fs.statSync(source).isFile()) fs.copyFileSync(source, path.join(dir, path.basename(name)));
  }
  fs.writeFileSync(path.join(dir, 'attribution.txt'), `${label}\nLicense: ${license || 'See license file'}\n${url || ''}\n`);
  index.push(`${label}: ${license || 'See included license'}`);
}

const licenseFilesIn = (root) => fs.readdirSync(root).filter((name) => LICENSE_FILE.test(name));

// 工作区同时包含网关和界面壳，一次 metadata 就覆盖两者的 Rust 依赖。
const metadata = JSON.parse(execFileSync('cargo', ['metadata', '--locked', '--format-version', '1'], { cwd: repo, encoding: 'utf8', maxBuffer: MAX_METADATA_BYTES }));
// 本项目自己的包不算第三方。不能按“有没有来源”或“是不是工作区成员”来分：vendor/ 下那份带修复的
// tiny_http 放在仓库里，两样都和本项目的包一样，按那个分会把它的许可证漏掉。
const VENDOR_DIR = path.join(repo, 'vendor') + path.sep;
const thirdParty = (pkg) => Boolean(pkg.source) || pkg.manifest_path.startsWith(VENDOR_DIR);
for (const pkg of metadata.packages.filter(thirdParty)) {
  const root = path.dirname(pkg.manifest_path);
  const files = licenseFilesIn(root);
  if (pkg.license_file) files.push(pkg.license_file);
  record({ dirName: `${pkg.name}-${pkg.version}`, label: `${pkg.name} ${pkg.version}`, root, files, license: pkg.license, url: pkg.repository || pkg.homepage });
}

// 前端依赖以锁文件为准（不调用 npm，两个平台行为一致）：非开发依赖都会进页面的打包结果。
const lock = JSON.parse(fs.readFileSync(path.join(appDir, 'package-lock.json'), 'utf8'));
const shipped = Object.entries(lock.packages).filter(([key, entry]) => {
  if (!key.startsWith(NPM_ROOT)) return false;
  return !entry.dev || BUILD_TIME_EMBEDDED.includes(key.slice(NPM_ROOT.length));
});
for (const [key] of shipped) {
  const root = path.join(appDir, key);
  // 缺目录说明没装依赖；宁可让打包失败，也不要发出一份漏了署名的包。
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const repository = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
  record({
    dirName: `${NPM_PREFIX}${manifest.name.replace('/', '-')}-${manifest.version}`,
    label: `${manifest.name} ${manifest.version}`,
    root,
    files: licenseFilesIn(root),
    license: manifest.license,
    url: repository || manifest.homepage,
  });
}

fs.writeFileSync(path.join(output, 'THIRD-PARTY-NOTICES.txt'), index.sort().join('\n') + '\n');

// 本项目自己的许可证放在同一个目录的最外层：装好的软件里应当找得到它是按什么条款发布的，
// 而不是只有别人的许可证。文件名带上项目名，免得和旁边各个依赖目录里的 LICENSE 混在一起。
const OWN_LICENSE = 'Warden-LICENSE.txt';
fs.copyFileSync(path.join(repo, 'LICENSE'), path.join(output, OWN_LICENSE));

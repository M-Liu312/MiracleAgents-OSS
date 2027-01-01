'use strict';

// 将本机已构建的 MetaBot Bridge/Core 与生产依赖裁剪到 build/metabot-runtime。
// 该脚本只在发布机构建时运行；最终安装包不依赖构建机 Node 或 MetaBot 源码目录。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const dest = path.join(projectRoot, 'build', 'metabot-runtime');
const isWindows = process.platform === 'win32';
const nodeBinary = isWindows ? 'node.exe' : 'node';
const requiredMarkers = [
  {
    file: path.join('dist', 'api', 'routes', 'core-chat-routes.js'),
    marker: 'content: finalResponseText, text: finalResponseText'
  },
  {
    file: path.join('dist', 'bridge', 'outputs-manager.js'),
    marker: 'safeOutputSegment'
  }
];

function assertSupportedNodeVersion() {
  const [major, minor = 0] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) {
    throw new Error(`MetaBot 要求 Node.js >= 22.19.0，当前为 ${process.versions.node}。`);
  }
}

function resolveMetaBotSource() {
  const candidates = [];
  if (process.env.METABOT_SOURCE_DIR) {
    const configured = process.env.METABOT_SOURCE_DIR;
    candidates.push(path.isAbsolute(configured) ? configured : path.resolve(projectRoot, configured));
  }
  candidates.push(
    path.join(os.homedir(), 'metabot'),
    path.resolve(projectRoot, '..', 'metabot')
  );

  const valid = [...new Set(candidates.map(dir => path.resolve(dir)))].find(dir =>
    fs.existsSync(path.join(dir, 'package.json')) &&
    fs.existsSync(path.join(dir, 'dist', 'index.js')) &&
    fs.existsSync(path.join(dir, 'packages', 'server', 'dist', 'index.js'))
  );

  if (!valid) {
    throw new Error([
      '找不到已构建的 MetaBot 运行时。',
      '请设置 METABOT_SOURCE_DIR，并先在 MetaBot 目录完成 Bridge/Core 构建。',
      `已检查：${candidates.join('；')}`
    ].join('\n'));
  }
  return valid;
}

function isInside(parent, target) {
  const rel = path.relative(path.resolve(parent), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function shouldCopyFile(file) {
  const base = path.basename(file);
  const normalized = file.replace(/\\/g, '/');
  if (fs.lstatSync(file).isSymbolicLink()) return false;
  if (/^(node_modules|\.git|\.github|\.cache)$/i.test(base)) return false;
  if (/^\.env/i.test(base)) return false;
  if (/^(bots\.json|npm-debug\.log|yarn-error\.log)$/i.test(base)) return false;
  if (/\.(map|log|db|db-wal|db-shm|ts|pem|key)$/i.test(base)) return false;
  // better-sqlite3 的 C/C++ 源码和 node-gyp 中间文件不参与已编译 .node 的运行时加载，
  // 同时避免上游源码注释中的示例路径进入安装包。
  if (/\/node_modules\/better-sqlite3\/(deps|src)(\/|$)/i.test(normalized)) return false;
  if (/\.(c|h|cc|cpp|hpp|pdb|ilk|exp|lib)$/i.test(base)) return false;
  return true;
}

function copyTree(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, {
    recursive: true,
    filter: source => {
      try { return shouldCopyFile(source); } catch { return false; }
    }
  });
}

assertSupportedNodeVersion();
const root = resolveMetaBotSource();
const copiedPackages = new Set();

function copyDependency(dep, fromDir) {
  let base = fromDir;
  let location = '';

  while (isInside(root, base)) {
    const candidate = path.join(base, 'node_modules', dep);
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      location = candidate;
      break;
    }
    const parent = path.dirname(base);
    if (parent === base) break;
    base = parent;
  }

  if (!location) {
    throw new Error(`缺少生产依赖 ${dep}，请先在 MetaBot 目录执行 npm install。`);
  }
  if (fs.lstatSync(location).isSymbolicLink()) {
    throw new Error(`依赖 ${dep} 是 workspace 软链接，当前裁剪脚本尚未支持；请改为复制真实包或使用 npm pack。`);
  }
  if (copiedPackages.has(location)) return;
  copiedPackages.add(location);

  copyTree(location, path.join(dest, path.relative(root, location)));
  const pkg = JSON.parse(fs.readFileSync(path.join(location, 'package.json'), 'utf8'));
  for (const child of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    copyDependency(child, location);
  }
}

function copyPackageRuntime(relativeDir) {
  const sourceDir = path.join(root, relativeDir);
  for (const item of ['package.json', 'dist']) {
    const from = path.join(sourceDir, item);
    if (fs.existsSync(from)) copyTree(from, path.join(dest, relativeDir, item));
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));
  for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
    copyDependency(dep, sourceDir);
  }
}

fs.rmSync(dest, { recursive: true, force: true });
fs.mkdirSync(dest, { recursive: true });

copyPackageRuntime('');
copyPackageRuntime(path.join('packages', 'server'));

for (const file of ['LICENSE', 'LICENSE.md']) {
  if (fs.existsSync(path.join(root, file))) fs.copyFileSync(path.join(root, file), path.join(dest, file));
}

const bundledNodePath = path.join(dest, nodeBinary);
fs.copyFileSync(process.execPath, bundledNodePath);
if (!isWindows) fs.chmodSync(bundledNodePath, 0o755);
const nodeLicense = path.join(path.dirname(process.execPath), 'LICENSE');
if (fs.existsSync(nodeLicense)) fs.copyFileSync(nodeLicense, path.join(dest, 'NODE-LICENSE'));
fs.copyFileSync(
  path.join(projectRoot, 'build', 'metabot', 'embedded-entry.cjs'),
  path.join(dest, 'embedded-entry.cjs')
);

for (const marker of requiredMarkers) {
  const target = path.join(dest, marker.file);
  if (!fs.existsSync(target) || !fs.readFileSync(target, 'utf8').includes(marker.marker)) {
    throw new Error(`MetaBot 运行时缺少必要补丁或编译产物：${marker.file}（${marker.marker}）`);
  }
}

const sqliteBinary = path.join(dest, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
if (!fs.existsSync(sqliteBinary)) {
  throw new Error(`缺少 ${process.platform}-${process.arch} 版 better-sqlite3 原生二进制，请在目标系统的 MetaBot 目录使用当前 Node 版本执行 npm rebuild better-sqlite3。`);
}

execFileSync(bundledNodePath, [
  '-e',
  "new (require('better-sqlite3'))(':memory:').close(); console.log('better-sqlite3 ok')"
], { cwd: dest, stdio: 'inherit' });

const sizeMb = fs.readdirSync(dest, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .reduce((sum, entry) => {
    const full = path.join(entry.parentPath || dest, entry.name);
    try { return sum + fs.statSync(full).size; } catch { return sum; }
  }, 0) / 1024 / 1024;

console.log(`MetaBot runtime staged: ${dest}`);
console.log(`source=${root}`);
console.log(`packages=${copiedPackages.size}, size=${sizeMb.toFixed(1)} MB`);

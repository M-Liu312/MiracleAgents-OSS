'use strict';

// electron-builder afterPack：把完整 MetaBot Runtime（含嵌套 node_modules 与
// better-sqlite3 原生 .node）复制到 resources/metabot-runtime。
// 不使用 extraResources，因为 electron-builder 的依赖收集过滤器会裁掉该嵌套运行时依赖。

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function resolveResourcesDir(context) {
  if (context.electronPlatformName === 'darwin') {
    const productName = context.packager?.appInfo?.productFilename || 'MiracleAgents NG';
    const direct = path.join(context.appOutDir, `${productName}.app`, 'Contents', 'Resources');
    if (fs.existsSync(direct)) return direct;

    const appBundle = fs.readdirSync(context.appOutDir, { withFileTypes: true })
      .find(entry => entry.isDirectory() && entry.name.endsWith('.app'));
    if (appBundle) {
      return path.join(context.appOutDir, appBundle.name, 'Contents', 'Resources');
    }
    throw new Error(`无法定位 macOS .app/Contents/Resources：${context.appOutDir}`);
  }
  return path.join(context.appOutDir, 'resources');
}

module.exports = async function packMetaBotRuntime(context) {
  const projectRoot = path.resolve(__dirname, '..');
  const source = path.join(projectRoot, 'build', 'metabot-runtime');
  const resourcesDir = resolveResourcesDir(context);
  const destination = path.join(resourcesDir, 'metabot-runtime');
  const nodeBinary = context.electronPlatformName === 'win32' ? 'node.exe' : 'node';

  const required = [
    path.join(source, nodeBinary),
    path.join(source, 'embedded-entry.cjs'),
    path.join(source, 'dist', 'index.js'),
    path.join(source, 'packages', 'server', 'dist', 'index.js'),
    path.join(source, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')
  ];

  const missing = required.filter(file => !fs.existsSync(file));
  if (missing.length) {
    throw new Error(`MetaBot Runtime 不完整，无法打包：\n${missing.join('\n')}\n请先执行 npm run runtime:stage。`);
  }

  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(destination), { recursive: true });

  fs.cpSync(source, destination, {
    recursive: true,
    filter(sourcePath) {
      const base = path.basename(sourcePath);
      if (/^\.env/i.test(base)) return false;
      if (/\.(log|db|db-wal|db-shm)$/i.test(base)) return false;
      if (base === 'admin-bootstrap-token.txt' || base === 'bots.json') return false;
      return true;
    }
  });

  const packagedNative = path.join(
    destination,
    'node_modules',
    'better-sqlite3',
    'build',
    'Release',
    'better_sqlite3.node'
  );
  if (!fs.existsSync(packagedNative)) {
    throw new Error('复制后未找到 better-sqlite3 原生二进制。');
  }

  if (context.electronPlatformName === 'darwin') {
    const packagedNode = path.join(destination, nodeBinary);
    fs.chmodSync(packagedNode, 0o755);
    // Apple Silicon 要求可执行代码至少具有有效签名；无 Developer ID 时先做 ad-hoc 签名。
    for (const binary of [packagedNode, packagedNative]) {
      execFileSync('codesign', ['--force', '--sign', '-', binary], { stdio: 'inherit' });
    }
  }

  console.log(`[metabot-runtime] copied to ${destination}`);
};

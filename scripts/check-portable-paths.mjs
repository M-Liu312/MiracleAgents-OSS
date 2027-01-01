import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scanRoots = [
  path.join(root, 'src'),
  path.join(root, 'dist'),
  path.join(root, 'package.json')
];

const forbidden = [
  { pattern: /C:[\\/]+Users[\\/]+build-user/i, label: '构建机用户绝对路径' },
  { pattern: /\/home\/user\//, label: 'Linux 构建机绝对路径' },
  { pattern: /C:[\\/]+Users[\\/]+[^\\/"'`]+[\\/]+Desktop[\\/]+miracleagents/i, label: '桌面项目硬编码路径' }
];

const allowedExtensions = new Set(['.js', '.jsx', '.ts', '.tsx', '.json', '.html', '.css', '.cjs', '.mjs']);
const errors = [];
let scanned = 0;

function scanFile(filePath) {
  const relative = path.relative(root, filePath);
  if (relative.includes('node_modules') || relative.includes('release')) return;
  const ext = path.extname(filePath).toLowerCase();
  if (!allowedExtensions.has(ext)) return;

  scanned += 1;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rule of forbidden) {
    if (rule.pattern.test(content)) {
      errors.push(`${relative}: 发现${rule.label}`);
    }
  }
}

function walk(target) {
  if (!fs.existsSync(target)) return;
  const stat = fs.statSync(target);
  if (stat.isFile()) {
    scanFile(target);
    return;
  }
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    walk(path.join(target, entry.name));
  }
}

for (const target of scanRoots) walk(target);

if (errors.length) {
  console.error('可移植路径检查失败：');
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}

console.log(`可移植路径检查通过：扫描 ${scanned} 个文件，未发现构建机绝对路径。`);

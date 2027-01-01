'use strict';

// 扫描 electron-builder 解包目录中的构建机用户路径。
// 文本文件命中视为可移植性错误；原生二进制中的 PDB/调试路径单独标记为警告。

const fs = require('node:fs');
const path = require('node:path');

const target = path.resolve(process.argv[2] || path.join(__dirname, '..', 'release', 'win-unpacked'));
const MAX_FILE_SIZE = 180 * 1024 * 1024;
const MAX_MATCHES_PER_FILE = 20;

const pathPatterns = [
  String.raw`C:\Users\build-user`,
  'C:/Users/build-user',
  String.raw`\\?\C:\Users\build-user`,
  '/c/Users/build-user',
  '/mnt/c/Users/build-user',
  String.raw`C:\Users\runneradmin`,
  'C:/Users/runneradmin',
  '/home/user/.doubao',
  '/home/user/Doubao',
  '/Users/build-user/Desktop',
  '/Users/build-user/metabot'
];

const textExtensions = new Set([
  '.js', '.mjs', '.cjs', '.json', '.html', '.htm', '.css', '.map',
  '.txt', '.md', '.cmd', '.bat', '.ps1', '.nsh', '.nsi', '.sh', '.env'
]);
const binaryExtensions = new Set(['.exe', '.dll', '.node', '.pdb', '.bin', '.wasm']);

function toUtf16Le(value) {
  return Buffer.from(value, 'utf16le');
}

function printableSnippet(buffer, start, end, encoding) {
  const slice = buffer.subarray(Math.max(0, start), Math.min(buffer.length, end));
  const text = encoding === 'utf16le' ? slice.toString('utf16le') : slice.toString('utf8');
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);
}

function walk(directory, files = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.git') continue;
      walk(fullPath, files);
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

function scanFile(file) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_FILE_SIZE || stat.size === 0) return [];

  const buffer = fs.readFileSync(file);
  const ext = path.extname(file).toLowerCase();
  const encodings = ['utf8', 'utf16le'];
  const findings = [];

  for (const encoding of encodings) {
    for (const pattern of pathPatterns) {
      const needle = encoding === 'utf16le' ? toUtf16Le(pattern) : Buffer.from(pattern, 'utf8');
      let offset = buffer.indexOf(needle);
      let count = 0;

      while (offset !== -1 && count < MAX_MATCHES_PER_FILE) {
        findings.push({
          encoding,
          pattern,
          offset,
          snippet: printableSnippet(buffer, offset - 80, offset + needle.length + 160, encoding)
        });
        count += 1;
        offset = buffer.indexOf(needle, offset + needle.length);
      }
    }
  }

  return findings.map(finding => ({
    ...finding,
    file: path.relative(target, file),
    kind: textExtensions.has(ext) ? 'text' : binaryExtensions.has(ext) ? 'binary' : 'other',
    extension: ext
  }));
}

if (!fs.existsSync(target)) {
  console.error(`扫描目录不存在：${target}`);
  process.exit(2);
}

const files = walk(target);
const allFindings = [];
for (const file of files) {
  try {
    allFindings.push(...scanFile(file));
  } catch (error) {
    console.warn(`跳过无法读取的文件：${file} (${error.message})`);
  }
}

const textFindings = allFindings.filter(item => item.kind !== 'binary');
const binaryFindings = allFindings.filter(item => item.kind === 'binary');

console.log(`扫描目录：${target}`);
console.log(`扫描文件：${files.length}`);
console.log(`文本/脚本命中：${textFindings.length}`);
console.log(`二进制命中：${binaryFindings.length}`);

for (const item of textFindings) {
  console.log(`\n[TEXT] ${item.file}:${item.offset} (${item.encoding}, ${item.pattern})`);
  console.log(`  ${item.snippet}`);
}

for (const item of binaryFindings.slice(0, 100)) {
  console.log(`\n[BIN] ${item.file}:${item.offset} (${item.encoding}, ${item.pattern})`);
  console.log(`  ${item.snippet}`);
}

if (binaryFindings.length > 100) {
  console.log(`\n二进制命中较多，仅显示前 100 条；剩余 ${binaryFindings.length - 100} 条。`);
}

if (textFindings.length > 0) {
  console.error('\n打包产物中存在可被运行时读取的构建机绝对路径，需修复后重新打包。');
  process.exit(1);
}

if (binaryFindings.length > 0) {
  console.warn('\n仅在二进制调试/PDB 段发现构建路径；如确认不参与运行时路径解析，可作为警告处理。');
}

console.log('打包路径扫描通过：未发现文本/脚本中的构建机用户绝对路径。');

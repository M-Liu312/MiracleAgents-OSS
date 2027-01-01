'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { recheckTarget, resolveTarget } = require('../services/project-workspace');
const { CREDENTIAL_PATH } = require('../services/trace-redaction');

const EXCLUDED = new Set(['node_modules', 'vendor', 'dist', 'build', 'coverage', 'release', 'target', '__pycache__']);
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|less|html?|md|txt|jsonc?|toml|ya?ml|xml|py|rb|php|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|sh|ps1|sql)$/i;
const MAX_ENTRIES = 3000;
const MAX_FILES = 500;
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_RESULTS = 100;

function searchable(name) {
  return !name.startsWith('.') && !EXCLUDED.has(name.toLowerCase()) && !/[\r\n]/.test(name);
}

function collectLines(text, query, label, rows) {
  let start = 0;
  let line = 1;
  while (start < text.length && rows.length < MAX_RESULTS) {
    const newline = text.indexOf('\n', start);
    const end = newline < 0 ? text.length : newline;
    const value = text.slice(start, end).replace(/\r$/, '');
    const index = value.indexOf(query);
    if (index >= 0) {
      const left = Math.max(0, index - 80);
      const right = index + query.length + 160;
      rows.push(label + ':' + line + ':' + (left ? '…' : '') + value.slice(left, right) + (right < value.length ? '…' : ''));
    }
    start = end + 1;
    line++;
  }
}

// 逐个目录扫描，每个目标独立核对权限。不沿目录联接访问外部项目。
async function searchProject(permissions, targetPath, query, context) {
  const { workspace, signal } = context;
  signal?.throwIfAborted();
  const root = (await permissions.authorize({ targetPath, operation: 'list', context, interactive: false })).targetPath;
  if (root === path.parse(root).root) {
    throw Object.assign(new Error('请选择具体项目或子目录。'), { code: 'invalid_path' });
  }
  await recheckTarget(workspace, permissions, root, false, signal);
  const rows = [];
  const queue = [root];
  let visited = 0;
  let scanned = 0;
  let skipped = 0;
  let bytes = 0;
  let limited = false;
  for (const file of queue) {
    signal?.throwIfAborted();
    if (rows.length >= MAX_RESULTS || scanned >= MAX_FILES || bytes >= MAX_BYTES) {
      limited = true;
      break;
    }
    try {
      const stat = await fs.lstat(file);
      const directory = stat.isDirectory();
      if (stat.isSymbolicLink() || (!directory && (!stat.isFile() || stat.nlink !== 1))) {
        skipped++;
        continue;
      }
      const resolved = await resolveTarget(root, file, signal);
      if (resolved !== file || CREDENTIAL_PATH.test(file) || permissions.isProtectedExecutionCwd(file)) {
        skipped++;
        continue;
      }
      const access = await permissions.authorize({
        targetPath: file, operation: directory ? 'list' : 'read', context, interactive: false
      });
      if (access.targetPath !== file) {
        skipped++;
        continue;
      }
      if (directory) {
        if (limited) continue;
        const entries = await fs.opendir(file);
        for await (const entry of entries) {
          signal?.throwIfAborted();
          if (++visited > MAX_ENTRIES) { limited = true; break; }
          if (searchable(entry.name) && (entry.isFile() || entry.isDirectory())) queue.push(path.join(file, entry.name));
        }
        continue;
      }
      const label = path.relative(root, file) || path.basename(file);
      if (!query) {
        rows.push(label);
        continue;
      }
      if (!searchable(path.basename(file)) || !SOURCE.test(file) || stat.size > 1024 * 1024 || bytes + stat.size > MAX_BYTES) {
        skipped++;
        continue;
      }
      bytes += stat.size;
      scanned++;
      const handle = await fs.open(file, 'r');
      try {
        const current = await handle.stat();
        if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1 || current.size !== stat.size) {
          skipped++;
          continue;
        }
        const buffer = await handle.readFile({ signal: signal ?? undefined });
        if (buffer.includes(0)) { skipped++; continue; }
        collectLines(buffer.toString('utf8'), query, label, rows);
      } finally {
        await handle.close();
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (file === root || error.code?.startsWith('workspace_')) throw error;
      skipped++;
    }
  }
  signal?.throwIfAborted();
  await recheckTarget(workspace, permissions, root, false, signal);
  await permissions.authorize({ targetPath: root, operation: 'list', context, interactive: false });
  const text = rows.join('\n');
  return {
    path: root, content: text.slice(0, 16000), scanned, skipped,
    limited: limited || rows.length >= MAX_RESULTS || text.length > 16000,
    scope: query ? '常见源码与文档，忽略隐藏项、依赖和构建目录' : '普通文件，忽略隐藏项、依赖和构建目录'
  };
}

module.exports = { searchProject };

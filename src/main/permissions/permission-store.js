'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ACCESS_LEVELS = new Set(['sandbox', 'scoped', 'auto', 'full']);
const FOLDER_ACCESS = new Set(['read', 'write']);
const COMMAND_POLICIES = new Set(['confirm', 'deny']);
const MCP_POLICIES = new Set(['confirm', 'allow_readonly']);

function now() {
  return new Date().toISOString();
}

function isInside(rootPath, targetPath) {
  const root = path.resolve(rootPath);
  const target = path.resolve(targetPath);
  if (process.platform === 'win32') {
    const relative = path.relative(root.toLowerCase(), target.toLowerCase());
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function normalizeFolderPath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

class PermissionStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = {
      version: 2,
      level: 'scoped',
      folders: [],
      commandAccess: 'confirm',
      mcpAccess: 'confirm',
      updatedAt: now()
    };
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.data = {
        version: 2,
        level: ACCESS_LEVELS.has(parsed.level) ? parsed.level : 'scoped',
        folders: Array.isArray(parsed.folders) ? parsed.folders : [],
        commandAccess: COMMAND_POLICIES.has(parsed.commandAccess) ? parsed.commandAccess : 'confirm',
        mcpAccess: MCP_POLICIES.has(parsed.mcpAccess) ? parsed.mcpAccess : 'confirm',
        updatedAt: parsed.updatedAt || now()
      };
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(this.filePath, backup); } catch {}
      console.error('[permission-store] 读取失败，已备份:', error.message);
    }
  }

  persistNow() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  get() {
    return {
      level: this.data.level,
      folders: this.data.folders.map(folder => ({ ...folder })),
      commandAccess: this.data.commandAccess,
      mcpAccess: this.data.mcpAccess,
      updatedAt: this.data.updatedAt
    };
  }

  setToolPolicies(patch = {}) {
    if (patch.commandAccess !== undefined) {
      if (!COMMAND_POLICIES.has(patch.commandAccess)) throw new Error('未知的命令执行策略。');
      this.data.commandAccess = patch.commandAccess;
    }
    if (patch.mcpAccess !== undefined) {
      if (!MCP_POLICIES.has(patch.mcpAccess)) throw new Error('未知的 MCP 调用策略。');
      this.data.mcpAccess = patch.mcpAccess;
    }
    this.data.updatedAt = now();
    this.persistNow();
    return this.get();
  }

  setLevel(level) {
    if (!ACCESS_LEVELS.has(level)) throw new Error('未知的访问层级。');
    const previous = this.data;
    this.data = { ...previous, level, updatedAt: now() };
    try {
      this.persistNow();
    } catch (error) {
      this.data = previous;
      throw error;
    }
    return this.get();
  }

  addFolder(input = {}) {
    const folderPath = path.resolve(String(input.path || '').trim());
    const isDiskRoot = Boolean(folderPath) && folderPath === path.parse(folderPath).root;
    if (!folderPath) {
      const error = new Error('请输入或选择文件夹路径。');
      error.code = 'folder_path_required';
      throw error;
    }
    if (isDiskRoot && input.allowRoot !== true) {
      const error = new Error('磁盘根目录需要单独确认后才能授权。');
      error.code = 'root_confirmation_required';
      error.path = folderPath;
      throw error;
    }
    let stat;
    try {
      stat = fs.statSync(folderPath);
    } catch {
      throw new Error('文件夹不存在或无法访问。');
    }
    if (!stat.isDirectory()) throw new Error('授权路径必须是文件夹。');

    const access = FOLDER_ACCESS.has(input.access) ? input.access : 'read';
    const normalized = normalizeFolderPath(folderPath);
    const existing = this.data.folders.find(folder => folder.normalizedPath === normalized);
    const stamp = now();

    if (existing) {
      existing.access = access;
      existing.name = input.name || path.basename(folderPath);
      existing.updatedAt = stamp;
      this.data.updatedAt = stamp;
      this.persistNow();
      return { ...existing };
    }

    const folder = {
      id: `folder-${crypto.randomUUID()}`,
      name: input.name || (isDiskRoot ? `${folderPath} 全盘` : path.basename(folderPath)),
      path: folderPath,
      normalizedPath: normalized,
      access,
      createdAt: stamp,
      updatedAt: stamp
    };
    this.data.folders.push(folder);
    this.data.updatedAt = stamp;
    this.persistNow();
    return { ...folder };
  }

  updateFolder(id, patch = {}) {
    const folder = this.data.folders.find(item => item.id === id);
    if (!folder) throw new Error('授权文件夹不存在。');
    if (patch.access !== undefined) {
      if (!FOLDER_ACCESS.has(patch.access)) throw new Error('文件夹权限只能是只读或读写。');
      folder.access = patch.access;
    }
    if (patch.name) folder.name = String(patch.name).slice(0, 120);
    folder.updatedAt = now();
    this.data.updatedAt = folder.updatedAt;
    this.persistNow();
    return { ...folder };
  }

  removeFolder(id) {
    this.data.folders = this.data.folders.filter(folder => folder.id !== id);
    this.data.updatedAt = now();
    this.persistNow();
    return { ok: true, id };
  }

  finalize() {
    this.persistNow();
  }
}

module.exports = {
  PermissionStore,
  ACCESS_LEVELS,
  COMMAND_POLICIES,
  MCP_POLICIES,
  isInside,
  normalizeFolderPath
};

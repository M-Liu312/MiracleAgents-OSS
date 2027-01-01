'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { isInside } = require('../permissions/permission-store');
const { readWithTimeout } = require('./file-read');

function workspaceError(message, code = 'workspace_unavailable') {
  return Object.assign(new Error(message), { code });
}

function probe(operation, signal) {
  return readWithTimeout(operation, signal, () =>
    workspaceError('项目目录响应超时，请检查磁盘连接后重试。', 'workspace_timeout'));
}

function identifyDirectory(directory, signal) {
  return probe(async active => {
    try {
      if (!path.isAbsolute(directory)) throw new Error();
      const resolved = await fs.realpath(directory);
      active.throwIfAborted();
      const stat = await fs.stat(resolved, { bigint: true });
      if (!stat.isDirectory()) throw new Error();
      return { path: resolved, name: path.basename(resolved) || resolved,
        identity: [stat.dev, stat.ino, stat.birthtimeNs].join(':') };
    } catch {
      throw workspaceError('项目目录不可用，请检查磁盘连接或重新选择目录。');
    }
  }, signal);
}

async function verifyWorkspace(project, permissions, signal) {
  const current = await identifyDirectory(project.path, signal);
  if (project.identity !== current.identity || project.path !== current.path) {
    throw workspaceError('项目目录已被移动或替换，请重新选择并核实项目。');
  }
  return workspaceAccess(current, permissions);
}

function workspaceAccess(current, permissions) {
  const context = { workspace: current };
  const read = permissions?.checkResolved?.({ targetPath: current.path, operation: 'list', context });
  if (!read?.allowed || read.targetPath !== current.path) {
    throw workspaceError('项目目录未获授权或权限已撤销，请在设置中检查文件夹权限。', 'workspace_unauthorized');
  }
  return permissions.checkResolved({ targetPath: current.path, operation: 'write', context }).allowed ? 'write' : 'read';
}

function resolveTarget(root, value, signal) {
  return probe(active => resolveAncestor(root, value, active), signal);
}

// 新文件可能还没有父目录。检查最近的已存在祖先，断开的链接和访问错误不得视为新路径。
async function resolveAncestor(root, value, active) {
  const requested = path.resolve(root, value);
  if (!isInside(root, requested)) throw workspaceError('目标超出当前项目目录。', 'workspace_outside');
  let ancestor = requested;
  while (ancestor !== root) {
    active.throwIfAborted();
    try {
      await fs.lstat(ancestor);
      break;
    } catch (error) {
      const parent = path.dirname(ancestor);
      if (error.code !== 'ENOENT' || parent === ancestor) throw workspaceError('无法核实项目内目标路径。');
      ancestor = parent;
    }
  }
  let real;
  active.throwIfAborted();
  try { real = await fs.realpath(ancestor); }
  catch { throw workspaceError('项目内路径已失效，请检查链接或目录。'); }
  const target = path.resolve(real, path.relative(ancestor, requested));
  if (!isInside(root, target)) throw workspaceError('链接目标超出当前项目目录。', 'workspace_outside');
  return target;
}

async function workspaceTarget(project, permissions, value, write = false, signal) {
  await verifyWorkspace(project, permissions, signal);
  const target = await resolveTarget(project.path, value, signal);
  // 解析子目录链接期间，用户可能已撤销或降级权限。
  const access = workspaceAccess(project, permissions);
  if (write && (access !== 'write' || !permissions.checkResolved({ targetPath: target, operation: 'write', context: { workspace: project } }).allowed)) {
    throw workspaceError('当前项目路径只读或无写入权限，无法执行修改或命令。', 'workspace_readonly');
  }
  return target;
}

async function recheckTarget(project, permissions, target, write = false, signal) {
  if (project && await workspaceTarget(project, permissions, target, write, signal) !== target) {
    throw workspaceError('操作期间目标路径已变化，已停止执行。');
  }
}

module.exports = { probe, identifyDirectory, workspaceAccess, verifyWorkspace, resolveTarget, workspaceTarget, recheckTarget, workspaceError };

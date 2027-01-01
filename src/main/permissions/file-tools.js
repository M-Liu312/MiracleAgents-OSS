'use strict';

const fs = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');
const { normalizeFolderPath } = require('./permission-store');
const { mutationState, withMutation } = require('./workspace-mutations');
const { probe, recheckTarget } = require('../services/project-workspace');
const { readVersion } = require('../services/file-read');
const { searchProject } = require('./project-search');
const { MAX_OBSERVATION_CHARS } = require('./agent-tool-runner');
const path = require('node:path');

const MAX_TEXT_BYTES = 2 * 1024 * 1024;
// 授权和写入来源仅在本次工具调用内传递，不进入模型可见的 JSON 回执。
const TEAM_WRITE = Symbol('teamWrite');

function fileVersion(file, content) {
  return { path: file, size: Buffer.byteLength(content), digest: createHash('sha256').update(content).digest('hex') };
}

async function verifyOriginal(file, original, signal) {
  const conflict = () => Object.assign(new Error('原文件已变化或无法核对，已停止覆盖。'),
    { code: original.bytes ? 'revision_conflict' : 'write_conflict' });
  if (file !== original.path) throw conflict();
  const inspect = () => fs.lstat(file, { bigint: true }).catch(() => null);
  const stat = await inspect();
  if (!stat?.isFile() || stat.nlink !== 1n || Number(stat.size) !== (original.bytes?.length ?? original.size)
      || (original.version && original.version !== readVersion(stat))) throw conflict();
  const bytes = await fs.readFile(file, { signal }).catch(() => null);
  const current = await inspect();
  signal?.throwIfAborted();
  if (current?.nlink !== 1n || readVersion(current) !== readVersion(stat)
      || !bytes || !(original.bytes ? bytes.equals(original.bytes) : fileVersion(file, bytes).digest === original.digest)) throw conflict();
}

class FileTools {
  constructor({ permissions }) {
    this.permissions = permissions;
    const { writing, teamWrites } = mutationState(permissions);
    this.writing = writing;
    this.teamWrites = teamWrites;
  }

  assertWritable(key, owners, stepIndex) {
    const owner = owners?.get(key);
    if (this.writing.has(key) || (owner !== undefined && owner !== stepIndex)
        || [...this.teamWrites].some(active => active !== owners && active.has(key))) {
      throw Object.assign(new Error('另一任务或步骤正在写入或已写入同一文件，已阻止覆盖。'), { code: 'write_conflict' });
    }
  }

  // 恢复时先一次核对全部文件，再登记。任何一项冲突都不占用其他路径。
  beginTeamWrites(owners) {
    for (const [key, stepIndex] of owners) this.assertWritable(key, owners, stepIndex);
    this.teamWrites.add(owners);
    return () => this.teamWrites.delete(owners);
  }

  async listDirectory(targetPath, context = {}) {
    const decision = await this.permissions.authorize({
      targetPath,
      operation: 'list',
      context
    });
    await recheckTarget(context.workspace, this.permissions, decision.targetPath, false, context.signal);
    const items = context.workspace
      ? await probe(signal => this.listItems(decision.targetPath, signal), context.signal)
      : await this.listItems(decision.targetPath);
    await recheckTarget(context.workspace, this.permissions, decision.targetPath, false, context.signal);
    return { path: decision.targetPath, rootId: decision.rootId, items };
  }

  search(targetPath, query, context = {}) {
    return searchProject(this.permissions, targetPath, query, context);
  }

  async listItems(directory, signal) {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const items = [];
    for (const entry of entries.slice(0, 500)) {
      signal?.throwIfAborted();
      const fullPath = path.join(directory, entry.name);
      let size = null;
      let updatedAt = null;
      try {
        const stat = await fs.lstat(fullPath);
        size = stat.size;
        updatedAt = stat.mtime.toISOString();
      } catch {}
      items.push({
        name: entry.name,
        path: fullPath,
        isDirectory: entry.isDirectory(),
        isFile: entry.isFile(),
        size,
        updatedAt
      });
    }
    items.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name));
    return items;
  }

  async readText(targetPath, context = {}) {
    const decision = await this.permissions.authorize({
      targetPath,
      operation: 'read',
      interactive: !context.nonInteractive,
      context
    });
    await recheckTarget(context.workspace, this.permissions, decision.targetPath, false, context.signal);
    const inspect = () => fs.stat(decision.targetPath, { bigint: true });
    const stat = context.workspace ? await probe(inspect, context.signal) : await inspect();
    if (!stat.isFile()) throw new Error('目标不是文件。');
    if (stat.nlink > 1 && (context.codex || this.permissions.store?.get?.().level === 'auto')) {
      throw Object.assign(new Error('当前模式不读取具有多个硬链接的文件。'), { code: 'protected_link' });
    }
    if (stat.size > MAX_TEXT_BYTES) throw new Error('文本文件超过 2MB，请先拆分或使用专用解析器。');
    await recheckTarget(context.workspace, this.permissions, decision.targetPath, false, context.signal);
    const buffer = context.workspace
      ? await probe(signal => fs.readFile(decision.targetPath, { signal }), context.signal)
      : await fs.readFile(decision.targetPath, { signal: context.signal });
    const current = context.workspace ? await probe(inspect, context.signal) : await inspect();
    await recheckTarget(context.workspace, this.permissions, decision.targetPath, false, context.signal);
    if (readVersion(current) !== readVersion(stat) || buffer.length !== Number(stat.size)) {
      throw Object.assign(new Error('读取期间文件已变化，请重新读取。'), { code: 'file_changed' });
    }
    const content = buffer.toString('utf8');
    if (context.codex && (content.length > MAX_OBSERVATION_CHARS || content.includes('\0') || !Buffer.from(content).equals(buffer))) {
      throw Object.assign(new Error('文件无法完整回传为 UTF-8 文本，未开放覆盖。'), { code: 'incomplete_file' });
    }
    context.fileVersions?.set(normalizeFolderPath(decision.targetPath), {
      ...fileVersion(decision.targetPath, buffer), ...(context.codex && { text: content, version: readVersion(current) })
    });
    return {
      path: decision.targetPath,
      rootId: decision.rootId,
      size: buffer.length,
      content
    };
  }

  async mutate(request, context, apply) {
    const { writeOwners, stepIndex, fileVersions } = context;
    const target = path.resolve(context.workspace?.path || '.', request.targetPath);
    // 审批展示与提交使用同一版原文，等待期间的另一轮读取不能刷新此次覆盖依据。
    const snapshot = context.codex && request.operation === 'write'
      ? { ...context, fileVersions: new Map(fileVersions) } : context;
    return withMutation(this.permissions, context, target, false, async claim => {
      if (context.codex && context.groupId) {
        await recheckTarget(context.workspace, this.permissions, target, true, context.signal);
        context.assertMemberActive?.();
        this.assertWritable(normalizeFolderPath(target), writeOwners, stepIndex);
      }
      const decision = await this.permissions.authorize({ ...request, context: snapshot });
      const file = decision.targetPath;
      await recheckTarget(context.workspace, this.permissions, file, true, context.signal);
      const key = normalizeFolderPath(file);
      this.assertWritable(key, writeOwners, stepIndex);
      context.signal?.throwIfAborted();
      context.assertMemberActive?.();
      claim(file);
      this.writing.add(key);
      try {
        return await apply(decision, key, snapshot.fileVersions?.get(key));
      } finally {
        this.writing.delete(key);
      }
    });
  }

  async writeText(targetPath, content, { revisionOriginal, ...context } = {}) {
    if (typeof content !== 'string') throw new Error('写入内容必须是文本。');
    if (Buffer.byteLength(content) > MAX_TEXT_BYTES) throw new Error('单次写入内容不能超过 2MB。');
    return this.mutate({
      targetPath, operation: 'write',
      ...(context.codex && { proposedText: content }),
      replacementBytes: content.trim() ? Buffer.byteLength(content) : 0
    }, context, (decision, key, original) => this.commitText(decision, key, revisionOriginal ?? original, content, context));
  }

  async commitText(decision, key, original, content, context) {
    const { fileVersions, writeOwners, stepIndex } = context;
    const file = decision.targetPath;
    // 落盘必须先于临时文件创建，避免延长最终版本检查与原子替换之间的窗口。
    context.beforeCommitText?.(file, content);
    const tmp = `${file}.ma-tmp-${randomUUID()}`;
    let temporary = false;
    try {
      if (!original) await fs.mkdir(path.dirname(file), { recursive: true });
      await recheckTarget(context.workspace, this.permissions, file, true, context.signal);
      const handle = await fs.open(tmp, 'wx');
      temporary = true;
      try {
        await handle.writeFile(content, 'utf8');
      } finally {
        await handle.close();
      }
      await recheckTarget(context.workspace, this.permissions, file, true, context.signal);
      if (original) await verifyOriginal(file, original, context.signal);
      context.signal?.throwIfAborted();
      context.assertMemberActive?.();
      if ((fileVersions || context.codex) && !original) {
        // 新建时排他提交，不能用先判断存在再 rename 的方式覆盖并发创建的文件。
        try {
          await fs.copyFile(tmp, file, fs.constants.COPYFILE_EXCL);
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          if (context.codex && context.groupId && context.agentId) {
            throw Object.assign(new Error('审批期间目标已被创建，已停止覆盖。'), { code: 'write_conflict' });
          }
          throw Object.assign(new Error('目标文件已存在。请先用 fs.read 读取原文，保留用户修改后再写入。'),
            { code: 'read_required' });
        }
      } else {
        await fs.rename(tmp, file);
        temporary = false;
      }
      writeOwners?.set(key, stepIndex);
      const stat = await fs.stat(file, { bigint: true });
      const version = fileVersions && fileVersion(file, content);
      fileVersions?.set(key, { ...version, ...(context.codex && { text: content, version: readVersion(stat) }) });
      const { runId, agentId } = context;
      const share = context[TEAM_WRITE] === true && version && !original?.bytes && runId && agentId && Number.isInteger(stepIndex);
      return { ok: true, path: file, rootId: decision.rootId, size: Number(stat.size), updatedAt: stat.mtime.toISOString(),
        ...(share && { [TEAM_WRITE]: { runId, agentId, stepIndex, before: original?.digest, after: version.digest } }),
        ...((context.codex || fileVersions) && { created: !original }) };
    } finally {
      if (temporary) await fs.unlink(tmp).catch(() => {});
    }
  }

  async createDirectory(targetPath, context = {}) {
    return this.mutate({ targetPath, operation: 'mkdir' }, context, async (decision, key) => {
      const created = await fs.mkdir(decision.targetPath, { recursive: true });
      if (created) context.writeOwners?.set(key, context.stepIndex);
      return { ok: true, path: decision.targetPath, rootId: decision.rootId };
    });
  }
}

module.exports = { FileTools, MAX_TEXT_BYTES, TEAM_WRITE };

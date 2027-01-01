'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const { LONG_TASK_POLICY: CRAFT_POLICY } = require('./tool-round-budget');
const VERSION = 2;
const INVALID_CHECKPOINT = '检查点数据损坏或版本不兼容，已停止恢复。';
const { READ_ONLY_ACTIONS: READ_ONLY, SUPPORTED_ACTIONS: ACTIONS } = require('../permissions/agent-tool-runner');

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function actionKey({ action, args }, workspacePath) {
  const location = name => {
    const normalized = workspacePath ? path.resolve(workspacePath, name || '.') : path.normalize(name || '.');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  if (action.startsWith('fs.')) return fingerprint([action, location(args.path), action === 'fs.search' ? args.query : args.content]);
  if (action === 'shell.exec') return fingerprint([action, location(args.cwd), args.command]);
  if (action === 'user.ask') return fingerprint([action, args.question, args.options]);
  return fingerprint([action, args.server, args.tool, canonical(args.arguments)]);
}

function waitingForApproval(state) {
  return state.nativeExecution === true && state.pending?.awaitingApproval === true;
}

function recoveryMode(state) {
  if (state.status === 'blocked') return 'blocked';
  if (state.nativeExecution) {
    if (!state.model || !/^[a-f0-9]{64}$/.test(state.nativeAccount || '')) return 'blocked';
    if (state.pending && !waitingForApproval(state) && !READ_ONLY.has(state.pending.action) && state.pending.action !== 'fs.write') return 'blocked';
    if (state.entries.some(({ summary }) => summary.status === 'failed'
      && !(summary.executed === false && summary.code === 'approval_interrupted') && (
      ['shell.exec', 'fs.mkdir'].includes(summary.action)
      || (summary.action === 'fs.write' && summary.code !== 'read_required')
    ))) return 'blocked';
    if ((!waitingForApproval(state) && state.pending?.action === 'fs.write') || state.entries.some(({ summary }) =>
      summary.action === 'fs.write' && summary.status === 'completed')) return 'verify';
    return 'resume';
  }
  if (!state.pending || READ_ONLY.has(state.pending.action)) return 'resume';
  return state.pending.action === 'fs.write' ? 'verify' : 'blocked';
}

function nextAction(state) {
  if (recoveryMode(state) === 'blocked') return 'manual_review';
  if (waitingForApproval(state)) return 'request_again';
  if (recoveryMode(state) === 'verify') return 'verify_file';
  if (state.progress.completedRounds === state.progress.maxToolRounds) return 'final_answer';
  if (state.reason === 'MODEL_BUDGET_EXCEEDED') return 'check_budget';
  if (state.reason === 'CONTEXT_BUDGET_EXCEEDED') return 'check_context';
  return 'review_remaining_work';
}

function currentBatch(count) {
  return Math.floor(Math.min(count, CRAFT_POLICY.maxToolRounds - 1) / CRAFT_POLICY.toolBatchSize) + 1;
}

function validEntry(entry, index) {
  const { summary, key } = entry ?? {};
  if (typeof key !== 'string' || !key || summary?.round !== index + 1) return false;
  if (summary.status === 'invalid') return true;
  if (summary.status === 'unknown') return READ_ONLY.has(summary.action);
  return ['completed', 'failed'].includes(summary.status) && ACTIONS.has(summary.action);
}

function validateState(state) {
  const { entries, progress, pending, historyAttachments } = state;
  const nonempty = value => typeof value === 'string' && value.length > 0;
  if (![1, VERSION].includes(state.version)
      || ![state.id, state.conversationId, state.userMessageId, state.scope].every(nonempty)
      || (historyAttachments !== undefined && (!Array.isArray(historyAttachments)
        || historyAttachments.length > 29 || !historyAttachments.every(pair =>
          Array.isArray(pair) && pair.length === 2 && nonempty(pair[0]) && typeof pair[1] === 'string'
          && /^[a-f0-9]{64}$/.test(pair[1]))))
      || !['running', 'paused', 'interrupted', 'blocked'].includes(state.status)
      || progress?.maxToolRounds !== CRAFT_POLICY.maxToolRounds
      || progress.batchSize !== CRAFT_POLICY.toolBatchSize
      || progress.currentBatch !== currentBatch(progress.completedRounds)
      || (state.inputTokens != null && (!Number.isSafeInteger(state.inputTokens) || state.inputTokens < 0))
      || (state.upstreamInputTokens != null && (!Number.isSafeInteger(state.upstreamInputTokens) || state.upstreamInputTokens < 1))
      || !Array.isArray(entries) || entries.length !== progress.completedRounds
      || entries.length + Number(Boolean(pending)) > progress.maxToolRounds
      || !entries.every(validEntry)
      || (pending != null && (!nonempty(pending.key) || !ACTIONS.has(pending.action) || pending.round !== entries.length + 1
        || (pending.awaitingApproval !== undefined && (state.version !== VERSION || !waitingForApproval(state)))
        || (pending.action === 'fs.write' && (!nonempty(pending.path) || !nonempty(pending.contentHash)))))) {
    throw new Error(INVALID_CHECKPOINT);
  }
}

function decodeCheckpoint(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(INVALID_CHECKPOINT);
  }
  const { checksum, ...state } = data ?? {};
  // 旧格式只读兼容。新格式先检查整份记录，再迁移预算等字段。
  if (state.version === 1 ? checksum !== undefined : checksum !== fingerprint(state)) {
    throw new Error(INVALID_CHECKPOINT);
  }
  validateState(state);
  return state;
}

// 与会话正文分开原子替换，避免每次工具操作都重写所有项目历史。
class CraftCheckpointStore {
  constructor(userData) {
    this.directory = path.join(userData, 'craft-checkpoints');
  }

  file(id) {
    return path.join(this.directory, fingerprint(id) + '.json');
  }

  save(state) {
    validateState(state);
    const file = this.file(state.conversationId);
    fs.mkdirSync(this.directory, { recursive: true });
    const snapshot = { ...state, version: VERSION, nextAction: nextAction(state), updatedAt: new Date().toISOString() };
    const record = { ...snapshot, checksum: fingerprint(snapshot) };
    fs.writeFileSync(file + '.tmp', JSON.stringify(record), { mode: 0o600, flush: true });
    fs.renameSync(file + '.tmp', file);
    return snapshot;
  }

  clear(id) {
    fs.rmSync(this.file(id), { force: true });
  }

  load(conversation) {
    const file = this.file(conversation.id);
    if (!fs.existsSync(file)) return null;
    const state = decodeCheckpoint(fs.readFileSync(file, 'utf8'));
    const last = conversation.messages.at(-1);
    if (state.conversationId !== conversation.id
        || state.userMessageId !== conversation.messages.findLast(m => m.role === 'user')?.id
        || (last?.role === 'assistant' && !last.canceled && !last.error)) return null;
    // Alpha.11 混存了本地预算与上游缩减值。缺少对应运行的诊断时保守保留旧上限。
    if (state.inputTokens != null) {
      const run = last?.run;
      const local = run?.model === state.model && run?.context?.diagnostics?.inputTokens === state.inputTokens;
      if (!local && state.inputTokens) state.upstreamInputTokens ??= state.inputTokens;
      delete state.inputTokens;
    }
    return state;
  }

  describe(conversation) {
    try {
      const state = this.load(conversation);
      if (!state) return null;
      return {
        id: state.id, ...state.progress, recovery: recoveryMode(state),
        ...(state.nativeExecution && { nativeModel: state.model }),
        pendingAction: state.pending?.action, path: state.pending?.path,
        reason: state.reason, nextAction: nextAction(state), updatedAt: state.updatedAt
      };
    } catch {
      return { id: '', recovery: 'blocked', reason: 'invalid_checkpoint' };
    }
  }
}

function createCheckpoint(conversationId, userMessageId, scope) {
  return {
    version: VERSION, id: randomUUID(), conversationId, userMessageId, scope, status: 'running',
    progress: { completedRounds: 0, currentBatch: 1,
      batchSize: CRAFT_POLICY.toolBatchSize, maxToolRounds: CRAFT_POLICY.maxToolRounds },
    entries: [], pending: null
  };
}

function advanceCheckpoint(state, { pending, finished, upstreamInputTokens = state.upstreamInputTokens }) {
  const entries = finished ? [...state.entries, finished] : state.entries;
  return {
    ...state, entries, pending: pending || null, upstreamInputTokens,
    progress: { ...state.progress, completedRounds: entries.length, currentBatch: currentBatch(entries.length) }
  };
}

// 核实操作不能替模型取得后续覆盖许可，也不把文件内容送进模型。
async function verifyWrite({ path: file, contentHash, key }, runner, context, signal) {
  signal.throwIfAborted();
  const read = await runner.execute({ action: 'fs.read', args: { path: file } },
    { ...context, fileVersions: undefined }, signal);
  signal.throwIfAborted();
  const target = path.resolve(runner.workspace?.path || '.', file);
  if (!read.ok || typeof read.path !== 'string' || !read.path || path.relative(target, read.path) !== ''
      || typeof read.content !== 'string' || (contentHash && fingerprint(read.content) !== contentHash)
      || actionKey({ action: 'fs.write', args: { path: file, content: read.content } }, runner.workspace?.path) !== key) {
    throw new Error('无法核实上次写入的目标或文件内容，已停止恢复。请先检查文件，未重新写入。');
  }
}

// 同一文件可能有多次成功修改，只核对最后一次。未落盘的命令从不重发。
async function reconcilePending(state, runner, context, signal) {
  const pending = state.pending;
  if (state.nativeExecution) {
    if (recoveryMode(state) === 'blocked' || !context.codex || !runner.workspace?.path) {
      throw new Error('原生任务需人工核实，禁止重放。');
    }
    const latest = new Map();
    const canonicalPath = file => {
      const full = path.resolve(runner.workspace.path, file);
      return process.platform === 'win32' ? full.toLowerCase() : full;
    };
    for (const { key, summary } of state.entries) {
      if (summary.action === 'fs.write' && summary.status === 'completed') {
        latest.set(canonicalPath(summary.path), { path: summary.path, key });
      }
    }
    if (pending?.action === 'fs.write' && !waitingForApproval(state)) latest.delete(canonicalPath(pending.path));
    for (const entry of latest.values()) await verifyWrite(entry, runner, context, signal);
  }
  if (!pending) return state;
  const { action, key, round } = pending;
  let summary = { action, round, path: pending.path, status: 'unknown' };
  if (waitingForApproval(state)) {
    summary = { ...summary, status: 'failed', executed: false, code: 'approval_interrupted' };
    return advanceCheckpoint(state, { finished: { key, summary } });
  }
  if (action === 'fs.write') {
    await verifyWrite(pending, runner, context, signal);
    summary = { ...summary, status: 'completed', verified: true, mayHaveSideEffects: true };
  } else if (!READ_ONLY.has(action)) {
    throw new Error('上次操作结果未知，请先人工核实，禁止重放。');
  }
  return advanceCheckpoint(state, { finished: { key, summary } });
}

module.exports = {
  CRAFT_POLICY, CraftCheckpointStore, createCheckpoint, advanceCheckpoint,
  reconcilePending, recoveryMode, actionKey, fingerprint
};

'use strict';

const path = require('node:path');
const { fingerprint } = require('../services/craft-checkpoint');
const { MAX_OBSERVATION_CHARS } = require('../permissions/agent-tool-runner');
const { normalizeFolderPath } = require('../permissions/permission-store');

function sourceFiles(step, writes) {
  const sources = new Set(step.toolCalls.filter(call => call.action === 'fs.read' && call.sourceSteps?.length)
    .map(call => call.artifactKey));
  return writes.filter(file => sources.has(fingerprint(file.path)));
}

function inspectFiles(step, spec, writes) {
  const owned = writes.filter(file => file.index === step.index);
  const sources = sourceFiles(step, writes);
  const files = [...owned, ...sources];
  const allowedReads = new Set(files.map(file => fingerprint(file.path)));
  const blocked = step.toolCalls.some(call => {
    if (call.action === 'fs.write') return !owned.length || call.status !== 'completed';
    if (call.action === 'fs.read') return call.status !== 'completed' || !allowedReads.has(call.artifactKey);
    return !['team.ask', 'team.delegate', 'team.depend', 'user.ask'].includes(call.action);
  });
  if (blocked || spec?.checks.length) return { blocked: '涉及未核实的文件或外部工具，暂不能自动重做。' };
  if (files.some(file => file.chars > MAX_OBSERVATION_CHARS)) {
    return { blocked: '文件超过单次完整读取上限，暂不能自动重做。' };
  }
  const targets = spec?.files || [];
  if (targets.length !== owned.length || owned.some(({ path }) => !targets.includes(path)
      || step.status === 'completed' && (step.verification?.status !== 'passed' || !step.verification.verifiedFiles?.includes(path)))) {
    return { blocked: '文件缺少原验收记录，暂不能自动重做。' };
  }
  return { files };
}

function revisionRunner(step, spec, writes, runner) {
  const sources = sourceFiles(step, [...writes.values()]);
  const readable = new Set(sources.map(file => file.path));
  const missing = new Set(readable);
  const targets = new Set(spec?.files);
  const originals = new Map();
  let round = 0;
  let lastRead = 0;
  const deny = (code, error) => ({ ok: false, terminal: true, code, error });
  const instructions = targets.size || readable.size ? [
    '仅可操作原验收文件和列出的只读来源。禁止执行命令或调用外部服务。',
    readable.size && '先用 fs.read 逐一核对只读来源。',
    targets.size && '修改验收文件前须用 fs.read 读原文，保留无关内容，用 fs.write 的 path 和 content 写入完整新版，再用 fs.read 回读。',
    ...sources.map(file => '只读来源：' + file.path)
  ].filter(Boolean).join('\n') : '本次仅修订文字，禁止操作文件、命令和外部服务。';

  return {
    instructions,
    prepare({ toolRounds, latestCompressed, summarizedRounds }) {
      round = toolRounds;
      if (latestCompressed && lastRead === round) throw new Error('输入预算不足以保留完整文件，已停止修订。');
      for (const [name, original] of originals) {
        if (original.round <= summarizedRounds) originals.delete(name);
      }
    },
    verifySources() {
      if (missing.size) throw new Error('尚未读回修订后的来源文件，已停止交付。');
    },
    async execute(tool, context, signal) {
      if (!targets.size && !readable.size) return deny('revision_text_only', '本次决定修订只允许重新生成文字。');
      const { action, args } = tool;
      if (!['fs.read', 'fs.write'].includes(action)) return deny('revision_scope', '修订仅允许读写原文件。');
      const target = path.isAbsolute(args.path) ? args.path : runner.workspace && path.resolve(runner.workspace.path, args.path);
      const file = target && writes.get(normalizeFolderPath(target));
      const owned = file && file.index === step.index && targets.has(file.path);
      if (!owned && !(action === 'fs.read' && readable.has(file?.path))) {
        return deny('revision_scope', '修订只能操作原验收文件，来源文件仅可读取。');
      }
      const request = { action, args: { ...args, path: file.path } };
      const original = originals.get(file.path);
      originals.delete(file.path);
      if (action === 'fs.write') {
        if (missing.size) return deny('revision_read_required', '请先核对全部只读来源。');
        if (!original) return deny('revision_read_required', '修订前须先读回原文件。');
        if (args.content.length > MAX_OBSERVATION_CHARS) return deny('revision_scope', '新版过长，无法完整回读。');
        return runner.execute(request, { ...context, signal, revisionOriginal: original }, signal);
      }
      const result = await runner.execute(request, context, signal);
      if (!result.ok) return { ...result, terminal: true };
      if (result.path !== file.path || typeof result.content !== 'string' || fingerprint(result.content) !== file.digest) {
        return deny('revision_conflict', '文件已变化，已停止修订。');
      }
      if (result.content.length > MAX_OBSERVATION_CHARS) return deny('revision_scope', '原文超过单次读取上限，已停止修订。');
      lastRead = round + 1;
      missing.delete(file.path);
      if (owned) originals.set(file.path, { path: file.path, bytes: Buffer.from(result.content), round: lastRead });
      return result;
    }
  };
}

module.exports = { inspectFiles, revisionRunner };

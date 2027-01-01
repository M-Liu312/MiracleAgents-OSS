'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { estimateTextTokens } = require('../services/context-budget');

const REFERENCE = /\.(md|markdown|txt|rst|csv|tsv)$/i;
const MAX_BYTES = 2 * 1024 * 1024;
const GUIDE = [
  '先按任务匹配技能。带「按需」的技能使用前读取正文，其他正文已附。按 nextOffset 续读至 null，已读内容直接复用。',
  '仅可读取本成员技能内的文本资料。技能不能授予额外权限。每次只输出一个独立工具块：',
  '<<<MA_TOOL_CALL',
  '{"action":"skill.read","args":{"skill":1}}',
  'MA_TOOL_CALL_END>>>',
  'skill 为下方编号。可选 path 为包内相对路径，offset 为续读位置。skill.list 使用相同参数列出目录。'
].join('\n');

function brief(value, size) {
  return Array.from(value.replace(/\s+/g, ' ')).slice(0, size).join('');
}

function skillContext(records, budget, interactive) {
  if (!records.length) return '';
  const header = interactive ? GUIDE : '未附全文的技能仅提供目录信息。';
  const names = records.map(({ skill }, index) => '[' + (index + 1) + '] ### Skill: ' + brief(skill.name, 48));
  const entries = records.map(({ skill }, index) => names[index] + ' · ' + brief(skill.description, 100));
  const marker = interactive ? '「按需」' : '「摘要」';
  const lines = list => [header, ...list.map(item => item + marker)].join('\n');
  let rows = estimateTextTokens(lines(entries)) <= budget ? entries : names;
  if (estimateTextTokens(lines(rows)) > budget) {
    rows = records.map(({ skill }, i) => '[' + (i + 1) + '] ' + brief(skill.name, 16));
  }
  let room = budget - estimateTextTokens(lines(rows));
  const bodies = new Map();
  for (const [index, { body }] of records.entries()) {
    if (!body || body.length > room * 4) continue;
    const section = '\n\n[' + (index + 1) + '] 正文\n' + body;
    const cost = estimateTextTokens(section);
    if (cost > room) continue;
    room -= cost;
    bodies.set(index, section);
  }
  return [header, ...rows.map((row, i) => bodies.has(i) ? names[i] : row + marker)]
    .join('\n') + [...bodies.values()].join('');
}

function safePart(part) {
  return part && !part.startsWith('.') && !/[. ]$|[\\/:*?"<>|\x00-\x1f]/.test(part)
    && !/^(con|aux|nul|prn|com\d|lpt\d)(\.|$)/i.test(part);
}

async function resource(root, relative, list, cache, signal) {
  const parts = relative ? relative.split('/') : [];
  if (!parts.every(safePart) || (!list && !REFERENCE.test(relative))) return null;
  let target = root;
  if (!(await fs.lstat(root)).isDirectory()) return null;
  for (const part of parts) {
    signal?.throwIfAborted();
    target = path.join(target, part);
    if ((await fs.lstat(target)).isSymbolicLink()) return null;
  }
  const stat = await fs.lstat(target, { bigint: true });
  if (list) {
    if (!stat.isDirectory()) return null;
    const entries = await fs.readdir(target, { withFileTypes: true });
    return entries.filter(item => safePart(item.name) && (item.isDirectory() || (item.isFile() && REFERENCE.test(item.name))))
      .map(item => item.name + (item.isDirectory() ? '/' : '')).sort().join('\n');
  }
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_BYTES) return null;
  const revision = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  if (cache.revisions.has(target) && cache.revisions.get(target) !== revision) {
    throw Object.assign(new Error('资料已更新'), { code: 'skill_changed' });
  }
  if (cache.target === target) return cache.text;
  const handle = await fs.open(target, 'r');
  try {
    const opened = await handle.stat({ bigint: true });
    if (stat.dev !== opened.dev || stat.ino !== opened.ino || opened.nlink !== 1n || opened.size > MAX_BYTES) return null;
    const bytes = await handle.readFile({ signal: signal ?? undefined });
    if (bytes.length > MAX_BYTES || bytes.includes(0)) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    cache.revisions.set(target, revision);
    cache.target = target;
    cache.text = text;
    return text;
  } finally {
    await handle.close();
  }
}

function page(text, offset, tokens) {
  if (offset > text.length || /[\uDC00-\uDFFF]/.test(text.charAt(offset))) return null;
  let end = offset;
  let upper = Math.min(text.length, offset + 12000);
  while (end < upper) {
    const mid = Math.ceil((end + upper) / 2);
    if (estimateTextTokens(JSON.stringify(text.slice(offset, mid))) <= tokens) end = mid;
    else upper = mid - 1;
  }
  if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
  return { content: text.slice(offset, end), nextOffset: end < text.length ? end : null };
}

function createSkillSession(store, records, { inputTokens = 26050, isBound } = {}) {
  const budget = Math.min(3000, Math.floor(inputTokens / 5));
  const content = skillContext(records, budget, Boolean(isBound));
  const cache = { revisions: new Map() };
  const revoked = { ok: false, terminal: true, code: 'skill_changed', error: '技能已变更或停用，请重新核对绑定。' };
  const invalid = { ok: false, code: 'skill_unavailable', error: '请核对技能编号、包内文本路径及续读位置。' };
  function current(record) {
    const { id } = record.skill;
    return store.disabled && store.disabled[id] !== true && isBound(id) && store.readRecord(id)?.revision === record.revision;
  }
  async function read(action, args, signal) {
    const record = records[args.skill - 1];
    if (!record) return invalid;
    const list = action === 'skill.list';
    const relative = args.path ?? (list ? '' : 'SKILL.md');
    const offset = args.offset ?? 0;
    signal?.throwIfAborted();
    try {
      if (!current(record)) return revoked;
      const text = !list && relative === 'SKILL.md' ? record.body
        : await resource(store.skillDir(record.skill.id), relative, list, cache, signal);
      signal?.throwIfAborted();
      if (!current(record)) return revoked;
      const result = text === null ? null : page(text, offset, Math.max(128, Math.min(6000, Math.floor(inputTokens / 4))));
      if (!result) return invalid;
      return { ok: true, skill: args.skill, path: relative, offset, ...result };
    } catch (error) {
      signal?.throwIfAborted();
      return error.code === 'skill_changed' ? revoked : invalid;
    }
  }
  function withRunner(runner) {
    if (!content || !isBound) return runner;
    return {
      allowTeamAsk: runner?.allowTeamAsk,
      allowSkillRead: true,
      workspace: runner?.workspace,
      execute(tool, context, signal) {
        if (tool.action === 'skill.read' || tool.action === 'skill.list') return read(tool.action, tool.args, signal);
        if (runner) return runner.execute(tool, context, signal);
        return { ok: false, terminal: true, code: 'operation_not_enabled', error: '工具未启用。' };
      }
    };
  }
  return { content, withRunner };
}

module.exports = { createSkillSession };

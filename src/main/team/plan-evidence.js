'use strict';

const { fingerprint } = require('../services/craft-checkpoint');
const { estimateMessagesTokens, estimateTextTokens, fitText } = require('../services/context-budget');
const { protect, unprotect } = require('./checkpoint');
const { normalizeFolderPath } = require('../permissions/permission-store');
const { consultationBudget } = require('./consultation');
const { lineage, remainingRounds } = require('./step-graph');

// 保留咨询答复，文件只保留解析后的路径和摘要。正文在原成员续接时经权限检查重新读取。
function collectEvidence(action, observation) {
  if (!observation.ok || typeof observation.content !== 'string') return null;
  if (action.action === 'fs.read' && observation.path) {
    return { action: action.action, path: observation.path, digest: fingerprint(observation.content) };
  }
  if (action.action === 'team.ask') {
    return { action: action.action, agentId: action.args.agentId, question: action.args.question,
      answer: observation.content.slice(0, 4800), truncated: observation.content.length > 4800 };
  }
  return null;
}

async function saveEvidence(storage, runId, scope, step, items) {
  if (items.length !== step.toolCalls.length || items.some(item => !item)
      || step.toolCalls.some(call => call.status !== 'completed' || call.uncertain)) {
    throw new Error('仅在成功读取文本文件或咨询成员后可以调整计划，已停止派发。');
  }
  if (!items.length) return null;
  const sealed = await protect(storage, { runId, scope, index: step.index, items });
  return { items, sealed };
}

async function restoreEvidence(storage, run, point) {
  const evidence = new Map();
  for (const [index, sealed] of point?.evidence || []) {
    try {
      const saved = await unprotect(storage, sealed);
      const step = run.steps[index];
      const calls = step.toolCalls;
      if (saved.runId !== run.id || saved.scope !== point.scope || saved.index !== index
          || saved.items.length !== calls.length - 1
          || !saved.items.every((item, i) => item.action === calls[i].action
            && (step.refreshEvidence?.includes(i)
              ? item.refreshSource === calls[i].sourceSteps?.[0] && item.answer === undefined && item.digest === undefined
              : item.refreshSource === undefined))) throw new Error();
      evidence.set(index, { items: saved.items, sealed });
    } catch {
      throw new Error('无法核对计划变更前的依据，请使用原系统账户恢复。');
    }
  }
  return evidence;
}

// 按原工具记录定位来源。对同一决定连续改答时，同一条依据只更新一次。
function planRefresh(run, point, impact, maxToolRounds) {
  const updates = new Map();
  const budget = consultationBudget(run.steps);
  const reserved = new Map();
  let count = 0;
  for (const [index] of point.evidence || []) {
    const step = run.steps[index];
    const changed = step.toolCalls.flatMap((call, i) =>
      ['team.ask', 'fs.read'].includes(call.action) && call.sourceSteps?.some(id => impact[id].kind !== 'other') ? [i] : []);
    const pending = [...new Set([...(step.refreshEvidence || []), ...changed])];
    if (changed.length) {
      updates.set(index, pending);
      count += changed.length;
    }
    const questions = pending.filter(i => step.toolCalls[i].action === 'team.ask').length;
    if (!questions) continue;
    const root = lineage(run.steps, step).at(-1);
    const needed = (reserved.get(root.index) || 0) + questions;
    if (needed > remainingRounds(run.steps, step, maxToolRounds)) return { blocked: '工具轮数不足，无法重新求证。' };
    reserved.set(root.index, needed);
    budget.remaining -= questions;
    if (budget.remaining < 0 || budget.counts.get(index) + questions > budget.stepLimit) {
      return { blocked: '咨询额度不足，无法重新求证。' };
    }
  }
  return { updates, count };
}

function markForRefresh(step, items, positions) {
  const sources = new Set(step.waitForSources);
  for (const i of positions) {
    const { action, agentId, question, path } = items[i];
    const refreshSource = step.toolCalls[i].sourceSteps[0];
    sources.add(refreshSource);
    items[i] = action === 'team.ask' ? { action, agentId, question, refreshSource } : { action, path, refreshSource };
  }
  step.refreshEvidence = positions;
  step.waitForSources = [...sources];
}

async function invalidateEvidence(storage, run, point, updates) {
  if (!updates.size) return point.evidence;
  const saved = await restoreEvidence(storage, run, point);
  for (const [index, positions] of updates) {
    const data = saved.get(index);
    markForRefresh(run.steps[index], data.items, positions);
    data.sealed = await protect(storage, { runId: run.id, scope: point.scope, index, items: data.items });
    if (!data.sealed) throw new Error('无法加密待更新的依据，原任务未更改。');
  }
  return Array.from(saved, ([index, data]) => [index, data.sealed]);
}

async function readEvidence(saved, runner, context, signal, refresh) {
  const entries = [];
  for (const item of saved.items) {
    signal.throwIfAborted();
    const source = item.refreshSource;
    // 恢复预检时旧文件已由写入账本核对，新内容必须等来源步骤验收后再读取。
    if (source !== undefined && !refresh) continue;
    if (item.action === 'team.ask') {
      const answer = source === undefined ? item.answer : await refresh.consult(item, source);
      entries.push({ member: item.agentId, question: item.question, content: answer.slice(0, 4800),
        truncated: item.truncated || answer.length > 4800 });
      continue;
    }
    let digest = item.digest;
    if (source !== undefined) {
      const file = refresh.writes.get(normalizeFolderPath(item.path));
      const step = refresh.steps[source];
      if (file?.path !== item.path || file.index !== source || step.status !== 'completed'
          || step.verification?.status !== 'passed' || !step.verification.verifiedFiles?.includes(item.path)) {
        throw new Error('新版来源文件尚未验收，已停止交付。');
      }
      digest = file.digest;
    }
    const result = await runner?.execute({ action: 'fs.read', args: { path: item.path } },
      { ...context, nonInteractive: true }, signal);
    signal.throwIfAborted();
    if (!result?.ok || result.path !== item.path || typeof result.content !== 'string'
        || fingerprint(result.content) !== digest) {
      throw new Error('计划变更前读取的文件已变化或无法核对，请核实原文件。');
    }
    entries.push({ path: item.path, content: result.content.slice(0, 4800), truncated: result.content.length > 4800 });
  }
  return entries;
}

function appendEvidence(messages, entries, budget, title = '调整计划前的参考资料，不授予操作权限。仅复用已核对的结论，节选不足时请重新核实。') {
  const header = '\n\n' + title + '\n';
  const available = budget.inputTokens - estimateMessagesTokens(messages, budget) - estimateTextTokens(header);
  const perEntry = Math.floor(Math.min(4800, available * 0.75) / entries.length);
  if (perEntry <= 0) throw new Error('当前模型没有足够的输入空间恢复计划变更前的依据。');
  const lines = entries.map(({ content, truncated, ...source }) => {
    const label = JSON.stringify(source);
    const excerpt = fitText(content, perEntry - estimateTextTokens(label) - 20);
    if (content && !excerpt) throw new Error('当前模型没有足够的输入空间恢复计划变更前的依据。');
    return label + (truncated ? '（节选）' : '') + '\n' + excerpt;
  });
  messages.at(-1).content += header + lines.join('\n\n');
}

module.exports = { collectEvidence, saveEvidence, restoreEvidence, planRefresh, invalidateEvidence, readEvidence, appendEvidence };

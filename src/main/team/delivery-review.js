'use strict';

const { reviewMessages } = require('./acceptance');
const { sections, goalSources } = require('./goal-list');
const { fingerprint } = require('../services/craft-checkpoint');

// 每个目标恰好交付一份已明确引用的新文件时，直接按目标顺序保留已复核原稿。
// 省去改写、比对和重复计费。交付前仍由编排器重新检查磁盘内容。
function verifiedFileDelivery(steps, count) {
  if (count < 2 || steps.length !== count) return null;
  const parts = new Map();
  for (const step of steps) {
    const check = step.verification;
    if (check?.status !== 'passed' || check.verifiedFiles?.length !== 1 || check.goals?.length !== 1) return null;
    const [goal] = check.goals;
    if (!goal.passed || !goal.fileRefs?.includes(1) || parts.has(goal.id)) return null;
    const target = fingerprint(check.verifiedFiles[0]);
    const created = step.toolCalls.some(call => call.action === 'fs.write' && call.status === 'completed'
      && call.created && !call.uncertain && call.artifactKey === target);
    const text = goalSources(step.content, [goal.id])?.get(goal.id);
    if (!created || !text || !Number.isInteger(goal.id) || goal.id < 1 || goal.id > count) return null;
    parts.set(goal.id, text);
  }
  return Array.from({ length: count }, (_, i) => `【目标 ${i + 1}】\n${parts.get(i + 1)}`).join('\n\n');
}

function percentages(text) {
  const values = new Set();
  const normalized = text.normalize('NFKC').replaceAll('−', '-');
  for (const [, value] of normalized.matchAll(/(?<![\d.])(-?(?:\d+(?:\.\d+)?|\.\d+))[ \t]*%/g)) {
    values.add(Number(value));
  }
  return values;
}

function compareVerdict(content, changed, sources) {
  const invalid = '汇总复核缺少有效的目标依据。';
  let result;
  try { result = JSON.parse(content); } catch { return invalid; }
  const rows = result?.comparisons;
  if (!Array.isArray(rows) || rows.length !== changed.length || Object.keys(result).length !== 1) return invalid;
  for (const { id } of changed) {
    const row = rows.find(item => item?.id === id);
    if (row?.verdict === 'conflict') return `汇总中目标 ${id} 与已核实成果冲突。`;
    if (row?.verdict !== 'supported' || typeof row.quote !== 'string' || row.quote.length > 120
        || !/[\p{L}\p{N}]/u.test(row.quote) || !sources.get(id).includes(row.quote)) {
      return `汇总中目标 ${id} 缺少可核对的原文依据。`;
    }
  }
  return '';
}

async function reviewDelivery(answer, { goal, count, steps, reviewCriteria, decisionContext, review, isActive, signal }) {
  const { gap, byId } = sections(answer, Array.from({ length: count }, (_, i) => i + 1));
  if (gap) return gap;
  const pending = [];
  for (const step of steps) {
    const ids = step.verification.goals.map(item => item.id);
    const sources = goalSources(step.content, ids);
    if (!sources) return '原稿未按目标分段，无法逐项核对汇总。';
    const changed = ids.filter(id => byId.get(id) !== sources.get(id))
      .map(id => ({ id, text: byId.get(id) }));
    const unsupported = changed.find(({ id, text }) => {
      const rates = percentages(sources.get(id));
      return [...percentages(text)].some(value => !rates.has(value));
    });
    if (unsupported) return '汇总中目标 ' + unsupported.id + ' 出现原稿未列出的百分比。';
    if (changed.length) pending.push({ step, ids, changed, sources });
  }

  for (const { step, ids, changed, sources } of pending) {
    signal.throwIfAborted();
    const { reviewerId, secondReviewerId, verifiedFiles, exitCodes } = step.verification;
    const task = [step.task, decisionContext(step)].filter(Boolean).join('\n\n');
    const criteria = await reviewCriteria(step.index).catch(() => null);
    if (typeof criteria !== 'string') return '无法恢复原验收要求，未采纳汇总。';
    const evidence = { verifiedFiles, exitCodes, reason: '', uncertain: false };
    const messages = reviewMessages(goal, task, criteria, step.content, evidence, [], false, ids, { comparison: changed, secondReviewerId });
    try {
      for (const id of [reviewerId, secondReviewerId].filter(Boolean)) {
        const result = await review(messages, id, step.index, 'delivery');
        const issue = compareVerdict(result, changed, sources);
        if (issue) return issue;
      }
      if (secondReviewerId && !isActive(reviewerId)) return '交叉复核期间成员已停用或移出工作群。';
    } catch (error) {
      if (signal.aborted || error?.code === 'CHAT_ABORTED') throw error;
      if (error?.code === 'MODEL_BUDGET_EXCEEDED') return '预算不足以核对改写后的汇总。';
      if (error?.code === 'CONTEXT_BUDGET_EXCEEDED') return '汇总复核超出上下文容量。';
      return '未能取得汇总复核结果。';
    }
  }
  return '';
}

module.exports = { reviewDelivery, verifiedFileDelivery };

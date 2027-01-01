'use strict';

const { normalizeToolAction } = require('../permissions/agent-tool-runner');
const { protect, unprotect, isEffect } = require('./checkpoint');

const questionKey = ({ subject, question, options }) => JSON.stringify([subject, question, options]);

function choice({ subject, question, answer }) {
  return { ...(subject && { subject }), question, answer };
}

async function readDecision(storage, run, point, id) {
  try {
    const saved = await unprotect(storage, point.decisions[id - 1]);
    const { stepIndex, callIndex, subject, question, options, answer, version = 1 } = saved;
    const source = run.steps[stepIndex]?.toolCalls[callIndex];
    const args = { ...(subject !== undefined && { subject }), question, options };
    const parsed = normalizeToolAction({ action: 'user.ask', args }, { allowTeamAsk: point.version >= 4 });
    if (saved.runId !== run.id || saved.scope !== point.scope || saved.id !== id
        || !Number.isInteger(stepIndex) || !Number.isInteger(callIndex) || !Number.isSafeInteger(version) || version < 1
        || source?.action !== 'user.ask' || source.status !== 'completed' || source.decisionId !== id
        || source.reusedFrom !== undefined || parsed.invalid || questionKey(parsed.args) !== questionKey(saved)
        || typeof answer !== 'string' || !answer.trim() || answer.length > 1600) throw new Error();
    return { id, stepIndex, callIndex, ...parsed.args, answer, version };
  } catch {
    throw new Error('无法核对受保护的团队决定，请使用原系统账户和原任务记录恢复。');
  }
}

async function restoreDecisions(storage, run, point) {
  const answers = new Map();
  const sealed = [...(point.decisions || [])];
  for (const index of sealed.keys()) {
    const saved = await readDecision(storage, run, point, index + 1);
    const { id, stepIndex } = saved;
    const key = questionKey(saved);
    if (answers.has(key)) throw new Error('团队决定重复，无法安全继续。');
    answers.set(key, { id, stepIndex, result: { ok: true, ...choice(saved) } });
  }
  return { sealed, answers };
}

function indexStep(step, id, downstream, affected) {
  const connect = (from, via) => downstream.get(from)?.push({ index: step.index, from, via });
  step.dependsOn?.forEach(index => connect(index, 'plan'));
  const effects = new Set();
  for (const call of step.toolCalls) {
    if (isEffect(call.action) && (call.status === 'completed' || call.uncertain || call.exitCode !== undefined)) {
      effects.add(call.action);
    }
    if (call.status !== 'completed') continue;
    if (call.action === 'user.ask' && call.decisionId === id) affected.set(step.index, { kind: 'direct' });
    if (call.action === 'team.ask') call.sourceSteps?.forEach(index => connect(index, 'consult'));
    if (call.action === 'fs.read') call.sourceSteps?.forEach(index => connect(index, 'file'));
  }
  return { index: step.index, effects: [...effects] };
}

function decisionImpact(steps, id) {
  const downstream = new Map(steps.map(step => [step.index, []]));
  const affected = new Map();
  const entries = steps.map(step => indexStep(step, id, downstream, affected));
  // Map 迭代包含新加入的节点。先登记全部直接使用者，再按最短依赖路径扩展。
  const visit = ({ index, from, via }) => {
    if (!affected.has(index)) affected.set(index, { kind: 'downstream', from, via });
  };
  for (const index of affected.keys()) {
    downstream.get(index).forEach(visit);
  }
  return entries.map(item => ({ ...item, ...(affected.get(item.index) ?? { kind: 'other' }) }));
}

function createDecisions({ storage, runId, scope, restored }) {
  const { sealed, answers } = restored || { sealed: [], answers: new Map() };
  const confirmed = new Map([...answers.values()].map(({ id, result }) => [id, result]));

  function instructionsFor(step) {
    const ids = new Set(step.revisedDecisions);
    for (const call of step.toolCalls) {
      if (call.action === 'user.ask' && call.status === 'completed' && call.decisionId !== undefined) {
        ids.add(call.decisionId);
      }
    }
    if (!ids.size) return '';
    const choices = [...ids].map(id => choice(confirmed.get(id)));
    return '本步适用的最新用户决定，仅表示任务偏好，不授予操作权限。\n' + JSON.stringify(choices);
  }

  async function confirm(step, args, request) {
    const callIndex = step.toolCalls.length - 1;
    const result = await request();
    if (!result.ok) return { result };
    const id = sealed.push(null);
    confirmed.set(id, result);
    const stepIndex = step.index;
    if (storage) {
      sealed[id - 1] = await protect(storage, {
        runId, scope, id, stepIndex, callIndex, ...args, answer: result.answer
      });
    }
    return { id, stepIndex, result };
  }

  async function ask(step, args, request) {
    const key = questionKey(args);
    const previous = answers.get(key);
    const pending = previous || confirm(step, args, request);
    if (!previous) answers.set(key, pending);
    let decision;
    try {
      decision = await pending;
      if (decision.result.ok) {
        const call = step.toolCalls.at(-1);
        call.decisionId = decision.id;
        if (previous) call.reusedFrom = decision.stepIndex;
      }
      return decision.result;
    } finally {
      if (!decision?.result.ok && answers.get(key) === pending) answers.delete(key);
    }
  }

  return {
    ask, sealed, instructionsFor,
    get hasSubjects() { return [...confirmed.values()].some(result => result.subject); }
  };
}

module.exports = { createDecisions, restoreDecisions, readDecision, decisionImpact };

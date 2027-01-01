'use strict';

const { normalizeFolderPath } = require('../permissions/permission-store');
const { countReworks } = require('./acceptance');
const { makePoint, openCriteria, protect, readPoint, verifyWrites } = require('./checkpoint');
const { decisionImpact, readDecision } = require('./decisions');
const { inspectFiles } = require('./file-revision');
const { planRefresh, invalidateEvidence } = require('./plan-evidence');

async function revisionScope(storage, run, point, affected, criteria) {
  const required = affected.filter(({ index }) => criteria.has(index)).map(({ index }) => [index, criteria.get(index)]);
  const specs = await openCriteria(storage, run.id, required);
  const files = new Set();
  for (const { index } of affected) {
    const step = run.steps[index];
    if (step.verification && !criteria.has(index)) return { blocked: '未保存原验收要求，暂不能修订。' };
    const scope = inspectFiles(step, specs.get(index)?.spec, point.writes);
    if (scope.blocked) return scope;
    scope.files.forEach(file => files.add(file));
  }
  return { blocked: null, files };
}

async function inspectDecision(owner, runId, id, expectedKey) {
  const { store, usageStore } = owner;
  const current = () => store.data.runs.find(item => item.id === runId);
  const run = current();
  if (run?.status !== 'paused' || owner.isRunActive(runId)) throw new Error('只能查看已暂停任务的决定。');
  const checkpoint = store.data.checkpoints[runId];
  if (expectedKey !== undefined && expectedKey !== checkpoint?.key) throw new Error('任务进度已变化，请重新查看。');
  const point = readPoint(store, run, usageStore);
  if (!Number.isSafeInteger(id) || id < 1 || !point.decisions?.[id - 1]) throw new Error('找不到该决定。');
  function checkCurrent() {
    if (owner.isRunActive(runId) || store.data.checkpoints[runId] !== checkpoint ||
        current() !== run || run.status !== 'paused') throw new Error('任务状态已变化，请重新查看。');
  }
  const decision = await readDecision(store.storage, run, point, id);
  checkCurrent();
  const steps = decisionImpact(run.steps, id);
  const related = steps.filter(({ kind, index }) => kind !== 'other'
    && (run.steps[index].revision || run.steps[index].status === 'completed'));
  const affected = related.filter(item => run.steps[item.index].status === 'completed');
  const criteria = new Map([...(point.completedCriteria || []), ...point.pending]);
  const refresh = planRefresh(run, point, steps, owner.maxToolRounds);
  const { blocked, files } = refresh.blocked ? refresh
    : await revisionScope(store.storage, run, point, related, criteria);
  checkCurrent();
  const { stepIndex, subject, question, answer, version, options } = decision;
  const preview = { id, stepIndex, subject, question, answer, version, steps, blocked,
    options: blocked ? [] : options, checkpointKey: checkpoint.key, redoCount: affected.length,
    fileCount: files?.size || 0, refreshCount: refresh.count || 0 };
  return { preview, run, point, decision, affected, criteria, files, updates: refresh.updates, checkCurrent };
}

function requeue(step) {
  const sources = step.toolCalls
    .filter(call => call.status === 'completed')
    .flatMap(call => call.sourceSteps ?? []);
  return {
    taskId: step.taskId, attemptNo: step.attemptNo,
    index: step.index, agentId: step.agentId, task: step.task, dependsOn: step.dependsOn,
    parentIndex: step.parentIndex, childIndex: step.childIndex,
    replacement: step.replacement,
    routing: step.routing, difficulty: step.difficulty,
    status: 'queued', content: '', startedAt: null, endedAt: null,
    toolCalls: step.toolCalls, toolRounds: step.toolRounds || 0,
    revision: (step.revision || 0) + 1, revisionStart: step.toolCalls.length,
    revisedDecisions: step.revisedDecisions, waitForSources: [...new Set(sources)],
    priorReworks: countReworks(step)
  };
}

async function reviseDecision(owner, { runId, id, checkpointKey, answer } = {}) {
  if (typeof checkpointKey !== 'string' || !checkpointKey) throw new Error('请先查看决定影响范围。');
  if (typeof answer !== 'string' || !answer.trim() || answer.trim().length > 1600) {
    throw new Error('请填写 1 至 1600 字的回答。');
  }
  const { preview, run, point, decision, affected, criteria, files, updates, checkCurrent } =
    await inspectDecision(owner, runId, id, checkpointKey);
  if (preview.blocked) throw new Error(preview.blocked);
  if (decision.answer === answer.trim()) throw new Error('回答没有变化。');
  const { store } = owner;
  if (files.size) {
    const group = store.getGroup(run.groupId);
    if (!group || (group.projectId || 'default') !== run.projectId) throw new Error('任务所属项目已变化，请核实。');
    const { signal } = new AbortController();
    const runner = run.projectId === 'default' ? owner.toolRunner : await owner.toolRunnerFor(group, signal);
    await verifyWrites(files, runner, { runId, taskId: runId, conversationId: group.id }, signal);
    checkCurrent();
  }

  const version = decision.version + 1;
  const encrypted = await protect(store.storage, {
    ...decision, runId, scope: point.scope, version, answer: answer.trim()
  });
  if (!encrypted) throw new Error('无法加密新决定，原回答和进度已保留。');
  const decisions = [...point.decisions];
  decisions[id - 1] = encrypted;
  const revised = structuredClone(run);
  const evidence = await invalidateEvidence(store.storage, revised, point, updates);
  checkCurrent();
  for (const { index, kind } of preview.steps) {
    if (kind === 'other') continue;
    const step = revised.steps[index];
    if (step.status === 'queued' && !step.revision && !updates.has(index)) continue;
    step.revisedDecisions = [...new Set([...(step.revisedDecisions || []), id])];
    if (step.status === 'completed') revised.steps[index] = requeue(step);
  }
  revised.pauseReason = '决定已更新，继续后将按最新要求执行。';
  const checkpoint = makePoint(revised, {
    scope: point.scope, history: point.history, criteria, decisions, hasSubjects: point.version === 4, evidence,
    writes: new Map(point.writes.map(write => [normalizeFolderPath(write.path), write]))
  });
  if (!checkpoint) throw new Error('无法保存修订进度，原任务未更改。');

  // 加密期间可能发生恢复、删除或另一项修订。最终校验与落盘之间不再等待。
  checkCurrent();
  if (owner.hasActiveReply({ runId })) throw new Error('请等待成员回复结束再修订。');
  readPoint(store, run, owner.usageStore);
  store.saveRevision(revised, checkpoint);
  return { version, requeued: affected.map(item => item.index) };
}

module.exports = { inspectDecision, reviseDecision };

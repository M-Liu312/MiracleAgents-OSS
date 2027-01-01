'use strict';

const { fingerprint } = require('../services/craft-checkpoint');
const { normalizeFolderPath } = require('../permissions/permission-store');
const { isRejectedAction } = require('../permissions/agent-tool-runner');
const { MAX_ASSIGNMENTS } = require('./plan-utils');
const { verifiedGoals, stalledGoal } = require('./goal-list');
const { MAX_DELEGATION_DEPTH, lineage, validDependencies, dependenciesOf } = require('./step-graph');
const { PROVIDER: CODEX } = require('../adapters/codex-native');

function memberScope(agent, config) {
  const scope = [agent.id, agent.name, agent.role, agent.systemPrompt, agent.skillIds, agent.capability,
    config.providerId, config.baseUrl, config.protocol, config.model, config.reasoningEffort];
  // 仅扩展原生绑定，保持旧 API 检查点摘要不变。
  if (config.providerId === CODEX) scope.push(config.accountScope, agent.codexEffort, config.requestedReasoningEffort);
  return scope;
}

function teamScope({ group, agents, configs, toolRunner, permissions, history, coordinatorId, codexAccess }) {
  const workspace = toolRunner?.workspace;
  const policy = permissions?.store?.get?.();
  const directory = workspace ? [workspace.id, workspace.path, workspace.identity, workspace.access]
    : permissions?.roots?.().map(root => [root.path, root.access]);
  // 旧版只读任务不能在升级后静默获得项目修改能力。
  if (workspace && (codexAccess?.write || codexAccess?.command)
      && agents.some(agent => configs.get(agent.id).providerId === CODEX)) {
    directory.push(codexAccess.write, codexAccess.command);
  }
  return fingerprint([
    group.id, group.projectId, coordinatorId, directory,
    policy?.level, policy?.commandAccess, policy?.mcpAccess,
    agents.map(agent => memberScope(agent, configs.get(agent.id))),
    history.map(item => [item.id, item.role, item.content])
  ]);
}

function progressKey(run, state) {
  return fingerprint([run.id, run.goal, run.groupId, run.projectId, run.runCostLimit, run.coordinatorId,
    run.plan, run.steps, state]);
}

function isPlanChange(call) {
  return call.action === 'team.depend' || call.action === 'team.delegate';
}

function validReplacement(run, step, state) {
  const { callCount, rework, reason, draft } = step.replacement;
  const original = rework?.agentId;
  if (state.version < 8 || step.childIndex !== undefined || step.rework
      || step.agentId === run.coordinatorId || !original || step.routing?.originalAgentId !== original
      || run.plan.assignments[step.index].routing?.originalAgentId !== original
      || lineage(run.steps, step).some(item => item.agentId === original)
      || rework.verification?.status !== 'failed' || !reason || !draft
      || !Number.isInteger(callCount) || callCount < 0 || callCount > step.toolCalls.length
      || step.priorReworks !== 2 || !(step.toolRounds > callCount)) return false;
  if (step.parentIndex === undefined) {
    const assignment = run.plan.assignments[step.index];
    const prior = step.replacement.verification;
    return state.version === 13 && assignment.goalIds?.length && !step.toolCalls.length && step.toolRounds === 1
      && ![assignment.reviewerId, assignment.secondReviewerId].includes(original)
      && prior?.status === 'failed' && prior.reviewerId === assignment.reviewerId
      && prior.secondReviewerId === assignment.secondReviewerId && stalledGoal(rework.verification, prior);
  }
  return step.toolCalls.slice(0, callCount).every(call => call.status === 'completed'
    && ['team.ask', 'user.ask'].includes(call.action));
}

function validStep(run, state, step, index) {
  if (step?.index !== index || !Array.isArray(step.toolCalls)
      || ((state.version >= 5 || step.dependsOn !== undefined) && !Array.isArray(step.dependsOn))
      || (step.waitForSources !== undefined && !Array.isArray(step.waitForSources))
      || !Number.isSafeInteger(step.toolRounds ?? 0) || (step.toolRounds ?? 0) < 0
      || step.toolCalls.some(call => !call || call.uncertain)) return false;
  const { parentIndex, childIndex, dependsOn = [], toolCalls } = step;
  const offset = toolCalls.findIndex(isPlanChange);
  const change = toolCalls[offset];
  if (offset > 0 && (state.version < 7 || step.toolRounds <= offset
      || toolCalls.slice(0, offset).some(call => call.status !== 'completed' || !['fs.read', 'team.ask'].includes(call.action)))) return false;
  if (change && toolCalls.findLastIndex(isPlanChange) !== offset) return false;
  const awaiting = offset > 0 && step.status === 'queued' && !step.revision;
  if (awaiting !== Boolean(state.evidence?.some(([id]) => id === index))) return false;
  if (step.refreshEvidence !== undefined) {
    const positions = step.refreshEvidence;
    if (state.version < 9 || !awaiting || !Array.isArray(positions) || !positions.length
        || new Set(positions).size !== positions.length
        || !positions.every(i => Number.isInteger(i) && i >= 0 && i < offset
          && toolCalls[i].sourceSteps?.length === 1 && step.waitForSources?.includes(toolCalls[i].sourceSteps[0]))) return false;
  }
  const linked = change?.action === 'team.depend';
  const delegated = change?.action === 'team.delegate';
  if (state.version >= 5) {
    const assignment = run.plan?.assignments?.[index];
    if (assignment?.secondReviewerId !== undefined && (state.version < 12 || !assignment.goalIds?.length
        || assignment.difficulty !== 'complex' || typeof assignment.secondReviewerId !== 'string'
        || !assignment.secondReviewerId || [step.agentId, assignment.reviewerId].includes(assignment.secondReviewerId))) return false;
    if (assignment?.goalIds && (state.version < 10 || parentIndex !== undefined || !Array.isArray(assignment.goalIds)
        || !assignment.reviewerId || assignment.reviewerId === step.agentId
        || (step.status === 'queued' && !state.pending.some(([i, item]) => i === index && item))
        || (step.status === 'completed' && !verifiedGoals(assignment, step)))) return false;
    if (!assignment || assignment.agentId !== step.agentId || assignment.parentIndex !== parentIndex
        || assignment.childIndex !== childIndex || !Array.isArray(assignment.dependsOn)
        || assignment.dependsOn.length !== dependsOn.length
        || !dependsOn.every((id, i) => assignment.dependsOn[i] === id)) return false;
  }
  if (parentIndex !== undefined) {
    if (state.version < 5 || !Number.isInteger(parentIndex) || parentIndex >= index
        || run.steps[parentIndex]?.childIndex !== index || dependsOn.length !== Number(childIndex !== undefined)
        || (step.status === 'completed' && step.verification?.status !== 'passed')
        || (step.status === 'queued' && !state.pending.some(([i, item]) => i === index && item?.encrypted))) return false;
    const branch = lineage(run.steps, step);
    if (branch.length > MAX_DELEGATION_DEPTH + 1 || new Set(branch.map(s => s.agentId)).size !== branch.length) return false;
  }
  if (childIndex !== undefined) {
    if (state.version < 5 || (parentIndex !== undefined && state.version < 6)
        || !Number.isInteger(childIndex) || childIndex <= index || !dependsOn.includes(childIndex)
        || run.steps[childIndex]?.parentIndex !== index || !delegated) return false;
  }
  if (step.replacement && !validReplacement(run, step, state)) return false;
  if (linked && (state.version < 6 || parentIndex !== undefined || !Array.isArray(change.sourceSteps)
      || !change.sourceSteps.length || !change.sourceSteps.every(id => dependsOn.includes(id)))) return false;
  if ((linked || delegated) && (change.status !== 'completed' || !step.toolRounds)) return false;
  if (delegated !== (childIndex !== undefined)
      || dependsOn.some(id => run.steps[id]?.parentIndex !== undefined && id !== childIndex)) return false;
  if (step.status === 'completed') return dependsOn.every(id => run.steps[id]?.status === 'completed');
  if (step.status !== 'queued' || step.startedAt) return false;
  if (step.writeRecovery) {
    const last = toolCalls.at(-1);
    return last?.action === 'fs.write' && last.status === 'interrupted' && last.code === 'verify_write'
      && step.toolRounds === toolCalls.length && step.attemptId === step.writeRecovery
      && state.writes?.some(file => file.index === index && file.codex && fingerprint(file.path) === last.artifactKey);
  }
  if (step.revision) return state.version >= 3 && step.revisionStart === toolCalls.length;
  if (step.replacement) return toolCalls.length === step.replacement.callCount;
  return toolCalls.length === offset + 1 && (!awaiting || step.toolRounds === toolCalls.length);
}

// 保留当时的分段结果，恢复时只核对位置与责任归属，不按新规则重新分词。
function validGoalPlan(run, state) {
  const { goalParts, goalLines, assignments } = run.plan || {};
  if (state.version < 10) return !goalLines && !goalParts;
  if (!Array.isArray(assignments) || assignments.length !== run.steps.length) return false;
  let count = 0;
  if (state.version === 13) {
    if (!run.steps.some(step => step?.replacement && step.parentIndex === undefined)) return false;
  } else if ((state.version === 12) !== assignments.some(item => item?.secondReviewerId !== undefined)) return false;
  if (state.version === 10 || (state.version >= 12 && goalLines)) {
    if (goalParts || !Array.isArray(goalLines)) return false;
    count = goalLines.length;
  } else {
    if (goalLines || !Array.isArray(goalParts) || typeof run.goal !== 'string') return false;
    let offset = 0;
    for (const part of goalParts) {
      if (!Number.isInteger(part?.start) || !Number.isInteger(part.end) || part.start < offset
          || part.end <= part.start || part.end > run.goal.length
          || !['goal', 'constraint', 'context'].includes(part.role)) return false;
      offset = part.end;
      if (part.role === 'goal') count++;
    }
  }
  const ids = assignments.flatMap(step => step?.goalIds ?? []);
  return count >= 2 && ids.length === count && new Set(ids).size === count
    && ids.every(id => Number.isInteger(id) && id > 0 && id <= count);
}

function validProgress(run, state) {
  const supported = state?.version === 1 ? state.decisions === undefined
    : [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].includes(state?.version) && Array.isArray(state.decisions)
      && (state.version >= 5 || state.decisions.length > 0);
  return Boolean(supported && Array.isArray(run.steps) && run.steps.length && run.steps.length <= MAX_ASSIGNMENTS
    && !run.finalMessageId && Array.isArray(state.pending)
    && validGoalPlan(run, state)
    && (state.version < 10 || run.steps.filter(step => step?.replacement).length <= 1)
    && (state.version !== 8 || run.steps.filter(step => step?.replacement).length === 1)
    && (state.version !== 9 || (run.steps.some(step => step?.refreshEvidence)
      && run.steps.filter(step => step?.replacement).length <= 1))
    && (state.evidence === undefined || (state.version >= 7 && Array.isArray(state.evidence)
      && state.evidence.every(item => Array.isArray(item) && Number.isInteger(item[0]) && run.steps[item[0]]
        && typeof item[1] === 'string' && item[1].length)
      && new Set(state.evidence.map(([index]) => index)).size === state.evidence.length))
    && run.steps.every((step, index) => validStep(run, state, step, index)) && validDependencies(run.steps));
}

function validPoint(run, point) {
  return !!point?.state && point.key === progressKey(run, point.state) && validProgress(run, point.state);
}

// 提交前仅记录获批文本的指纹。中断后先还原同一份待核对快照，任何步骤变化都会使摘要失效。
function writeRecoveryRun(run, index, path) {
  if (!Array.isArray(run.steps) || !Number.isSafeInteger(index)) return null;
  const target = run.steps[index];
  const last = target?.toolCalls?.at(-1);
  if (target?.status !== 'running' || !target.attemptId || last?.action !== 'fs.write'
      || last.status !== 'running' || last.code || typeof path !== 'string') return null;
  const steps = [];
  for (const step of run.steps) {
    if (step.status !== 'running') {
      steps.push(step);
      continue;
    }
    if (step.rework || step.revision || step.replacement || step.verification || step.parentIndex !== undefined
        || step.childIndex !== undefined || step.attemptNo !== 1) return null;
    // 绝不把另一项在途操作或旧命令重新排入队列。
    if (step !== target && step.toolCalls.length) return null;
    if (step.toolCalls.slice(0, -1).some(call => call.status !== 'completed'
        || !['fs.read', 'fs.list', 'fs.search', 'fs.write'].includes(call.action))) return null;
    const queued = { ...step, status: 'queued', startedAt: null, content: '' };
    if (step === target) {
      queued.writeRecovery = step.attemptId;
      queued.toolRounds = step.toolCalls.length;
      queued.toolCalls = [...step.toolCalls.slice(0, -1),
        { ...last, status: 'interrupted', code: 'verify_write', artifactKey: fingerprint(path) }];
    }
    steps.push(queued);
  }
  return { ...run, steps };
}

function saveWritePoint(store, run, options, index, path, content) {
  const candidate = writeRecoveryRun(run, index, path);
  if (!candidate) return;
  const writes = new Map(options.writes);
  writes.set(normalizeFolderPath(path), { path, index, digest: fingerprint(content), chars: content.length, codex: true });
  const point = makePoint(candidate, { ...options, writes });
  if (!point) return;
  try {
    store.saveBoundary(run, { ...point, pendingWrite: { index, path } });
  } catch {
    throw Object.assign(new Error('无法保存写入核对信息，未提交文件。'), { code: 'CHECKPOINT_WRITE_FAILED' });
  }
}

function recoverPoint(run, point) {
  if (!point?.pendingWrite) return validPoint(run, point);
  const { index, path } = point.pendingWrite;
  const candidate = writeRecoveryRun(run, index, path);
  if (!candidate || !validPoint(candidate, point)) return false;
  run.steps = candidate.steps;
  delete point.pendingWrite;
  return true;
}

async function protect(storage, value) {
  try {
    if (!await storage?.isAsyncEncryptionAvailable()
        || (process.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text')) return null;
    const encrypted = await storage.encryptStringAsync(JSON.stringify(value));
    return encrypted.length ? encrypted.toString('base64') : null;
  } catch {
    return null;
  }
}

async function unprotect(storage, encrypted) {
  const { result } = await storage.decryptStringAsync(Buffer.from(encrypted, 'base64'));
  return JSON.parse(result);
}

async function prepareCriteria(storage, runId, validations) {
  const criteria = new Map();
  for (const [index, { spec }] of validations) {
    if (!spec.checks.length && !spec.review) {
      criteria.set(index, { files: spec.files });
      continue;
    }
    const encrypted = await protect(storage, { runId, index, spec });
    criteria.set(index, encrypted ? { encrypted } : null);
  }
  return criteria;
}

async function openCriteria(storage, runId, criteria) {
  const specs = new Map();
  for (const [index, item] of criteria) {
    if (!item.encrypted) {
      specs.set(index, { spec: { files: item.files, checks: [], review: '' } });
      continue;
    }
    try {
      const saved = await unprotect(storage, item.encrypted);
      if (saved.runId !== runId || saved.index !== index) throw new Error();
      specs.set(index, { spec: saved.spec });
    } catch {
      throw new Error('无法读取受保护的验收要求，请使用原系统账户恢复。');
    }
  }
  return specs;
}

// 仅当旧版无法正确恢复当前计划或决定范围时才升级格式。
function checkpointVersion(steps, decisions, hasSubjects) {
  if (steps.some(step => step.refreshEvidence)) return 9;
  if (steps.some(step => step.replacement)) return 8;
  if (steps.some(step => step.toolCalls.findIndex(isPlanChange) > 0)) return 7;
  if (steps.some(step => step.toolCalls[0]?.action === 'team.depend'
      || (step.parentIndex !== undefined && step.childIndex !== undefined))) return 6;
  if (steps.some(step => step.parentIndex !== undefined)) return 5;
  if (hasSubjects) return 4;
  if (steps.some(step => step.revision)) return 3;
  return decisions.length ? 2 : 1;
}

// 只在没有在途步骤时保存。未执行的验收要求与渲染层可见的计划分开存放。
function makePoint(run, { scope, history, criteria, writes, decisions = [], hasSubjects = false, evidence = [] }) {
  if (run.steps.some(step => step.status !== 'completed' && (step.status !== 'queued' || step.startedAt))) return null;
  if (run.steps.some(step => step.toolCalls.some(call => call.uncertain))) return null;
  const pending = [...criteria].filter(([i]) => run.steps[i].status === 'queued');
  const completedCriteria = [...criteria].filter(([i, spec]) => spec && run.steps[i].status === 'completed');
  if (pending.some(([, spec]) => !spec) || decisions.includes(null)) return null;
  const version = run.steps.some(step => step.replacement && step.parentIndex === undefined) ? 13
    : run.plan?.assignments?.some(step => step.secondReviewerId) ? 12
    : run.plan?.goalParts?.length ? 11 : run.plan?.goalLines?.length ? 10
    : checkpointVersion(run.steps, decisions, hasSubjects);
  const state = {
    version,
    ...(evidence.length && { evidence }),
    ...(version >= 2 && { decisions: [...decisions] }),
    ...(completedCriteria.length && { completedCriteria }),
    scope, historyIds: history.map(item => item.id), writes: [...writes.values()], pending,
    calls: run.usage?.calls ?? 0, cost: run.usage?.cost ?? 0
  };
  return validProgress(run, state) ? { key: progressKey(run, state), state } : null;
}

// 仅重排尚未产出正文、未调用工具的首次推理及其被阻塞的下游。恢复仍需用户手动触发。
function interruptedBranchPoint(run, progress) {
  if (!run.steps.some(step => step.status === 'failed')
      || !run.steps.some(step => step.status === 'completed' && step.verification?.status === 'passed')) return null;
  const steps = [];
  for (const step of run.steps) {
    if (step.status === 'completed' || step.status === 'queued') {
      steps.push(step);
      continue;
    }
    if (step.content || step.toolCalls.length || step.rework || step.replacement || step.revision
        || step.parentIndex !== undefined || step.childIndex !== undefined) return null;
    const failed = step.status === 'failed';
    if (failed) {
      if (step.attemptNo !== 1 || !['unavailable', 'rate_limited'].includes(step.errorCategory)) return null;
    } else if (step.status !== 'skipped' || step.startedAt || !dependenciesOf(step).some(index =>
      ['failed', 'skipped'].includes(run.steps[index]?.status))) return null;
    const { attemptId, verification, startedAt, endedAt, error, errorCategory, ...rest } = step;
    steps.push({ ...rest, status: 'queued', startedAt: null, endedAt: null, error: null, errorCategory: null,
      ...(failed && { interruption: { attemptId, startedAt, endedAt, error, errorCategory } }) });
  }
  const point = makePoint({ ...run, steps }, progress);
  return point && { steps, point };
}

function readPoint(store, run, usageStore) {
  const point = store.data.checkpoints[run.id];
  if (!validPoint(run, point)) throw new Error('任务进度记录已失效，无法安全继续。');
  const state = point.state;
  const usage = usageStore?.runTotals(run.id);
  if (state.calls !== (usage?.calls ?? 0) || state.cost !== (usage?.cost ?? 0) || usage?.reservedCost) {
    throw new Error('本次任务的用量账本与检查点不一致，请核实费用。');
  }
  const messages = store.listMessages(run.groupId);
  const original = messages.find(item => item.runId === run.id && item.role === 'user' && item.thread === 'main');
  if (!original || original.content !== run.goal || messages.some(m => m.runId === run.id && m.kind === 'final-answer')) {
    throw new Error('原始任务已变化或已经交付，无法继续。');
  }
  const history = state.historyIds.map(id => messages.find(m => m.id === id));
  if (history.some(item => !item)) throw new Error('任务依赖的历史消息已删除，无法继续。');
  return { ...state, history, original };
}

async function verifyWrites(writes, runner, context, signal) {
  for (const { path, digest, index, codex } of writes.values()) {
    signal.throwIfAborted();
    const result = await runner?.execute({ action: 'fs.read', args: { path } },
      { ...context, codex, nonInteractive: true }, signal);
    if (!result?.ok || result.path !== path || typeof result.content !== 'string' || fingerprint(result.content) !== digest) {
      throw Object.assign(new Error(`第 ${index + 1} 步写入的文件已变化或无法读取，请核实：${path}`),
        { code: 'TEAM_ARTIFACT_CHANGED', stepIndex: index });
    }
    signal.throwIfAborted();
  }
}

function isEffect(action) {
  return ['fs.mkdir', 'fs.write', 'mcp.call', 'shell.exec'].includes(action);
}

function saveApprovalState(store, run, step, waiting) {
  const call = step.toolCalls.at(-1);
  if (!isEffect(call?.action)) return false;
  call.code = waiting ? 'awaiting_approval' : null;
  // 放行前先清除等待标记。保存失败时不能继续提交。
  try {
    store.saveBoundary(run, null);
    return true;
  } catch {
    throw Object.assign(new Error('无法保存成员审批状态，已停止操作。'), { code: 'CHECKPOINT_WRITE_FAILED' });
  }
}

function recordEffect(writes, step, action, result, codex = false) {
  const kind = action.action;
  const call = step.toolCalls.at(-1);
  if (kind === 'fs.read' && result.ok && result.path) {
    const writer = writes.get(normalizeFolderPath(result.path));
    if (writer) call.artifactKey = fingerprint(writer.path);
    if (writer && writer.index !== step.index) call.sourceSteps = [writer.index];
  }
  if (!isEffect(kind)) return;
  if (kind === 'shell.exec') {
    if (Number.isInteger(result.code)) call.exitCode = result.code;
    if (result.timedOut) call.timedOut = true;
  }
  if (!result.ok && (call.code === 'awaiting_approval' || isRejectedAction(result.code)
      || ['tools_unavailable', 'rework_blocked', 'invalid_tool_call', 'read_required'].includes(result.code))) return;
  const uncertain = kind === 'shell.exec'
    ? result.timedOut || result.signal || !Number.isInteger(result.code)
    : !result.ok || (kind.startsWith('fs.') && !result.path);
  if (uncertain) {
    call.uncertain = true;
    return;
  }
  if (kind !== 'fs.write') return;
  call.artifactKey = fingerprint(result.path);
  if (result.created === true) call.created = true;
  const key = normalizeFolderPath(result.path);
  const { content } = action.args;
  writes.set(key, { path: result.path, index: step.index, digest: fingerprint(content), chars: content.length,
    ...(codex && { codex: true }) });
}

module.exports = { protect, unprotect, prepareCriteria, openCriteria, memberScope, teamScope, makePoint, interruptedBranchPoint, saveWritePoint, readPoint, validPoint, recoverPoint, isEffect, recordEffect, verifyWrites, saveApprovalState };

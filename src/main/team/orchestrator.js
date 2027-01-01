'use strict';

const { makePoint, interruptedBranchPoint, saveWritePoint, readPoint, teamScope, verifyWrites, isEffect, recordEffect, prepareCriteria, openCriteria, saveApprovalState } = require('./checkpoint');
const { normalizeFolderPath } = require('../permissions/permission-store');
const { goalLines, numberedGoal, proseParts, annotateParts, goalCount, verifiedGoals } = require('./goal-list');
const { reviewDelivery, verifiedFileDelivery } = require('./delivery-review');
const { workingFiles } = require('./working-files');
const { configuredRoute } = require('./routing');
const { createAcceptance, acceptancePrompt, createStepVerifier, countReworks, isTestCommand } = require('./acceptance');
const { createConsultations } = require('./consultation');
const { createPlanChanges, delegationPrompt, childPrompt, planOptions } = require('./delegation');
const { collectEvidence, saveEvidence, restoreEvidence, readEvidence, appendEvidence } = require('./plan-evidence');
const { dependenciesOf, remainingRounds } = require('./step-graph');
const { createDecisions, restoreDecisions } = require('./decisions');
const { inspectDecision, reviseDecision } = require('./decision-revision');
const { revisionRunner } = require('./file-revision');
const { directChat, streamChat } = require('../adapters/model-direct');
const codex = require('../adapters/codex-native');
const { resolveAgentConfig } = require('./member-config');
const { isCodex, createCodexMembers, projectAccess, memberTools } = require('./codex-members');
const { modelWaitHandlers } = require('../adapters/model-retry');
const { createId, isAgentThreadMessage } = require('./team-store');
const { normalizeRunCostLimit } = require('../services/usage-store');
const { traceText } = require('../services/trace-redaction');
const { classifyModelError } = require('../services/model-error');
const {
  extractJsonObject,
  completePlan,
  fallbackPlan,
  buildPlannerMessages,
  buildTeamHistory,
  memberSystemPrompt,
  buildAgentMessages,
  buildSynthesisMessages,
  buildContextBlock
} = require('./plan-utils');
const { AgentToolRunner, extractToolAction } = require('../permissions/agent-tool-runner');
const { TEAM_WRITE } = require('../permissions/file-tools');
const {
  runToolChat,
  requireModelContent,
  visibleToolChatContent,
  describeToolAction
} = require('../permissions/tool-chat-loop');
const { extractConversationFacts } = require('../memory/memory-intelligence');

const { teamBudget, teamRequest, TEAM_OUTPUT_LIMIT, DIRECT_TIMEOUT_MS } = require('./request-budget');
const { callTeamApi } = require('./request-continuation');
const { LONG_TASK_POLICY } = require('../services/tool-round-budget');
const { fingerprint } = require('../services/craft-checkpoint');

function attemptFields(step) {
  if (!step) return {};
  const { taskId, attemptId, attemptNo } = step;
  return { taskId, attemptId, attemptNo };
}

// TeamStore 原地更新工作群。等待账号目录时，引用相同也可能已更换目录或预算。
function groupBinding(group) {
  return fingerprint([group.projectId, group.coordinatorId, group.memberIds, group.runCostLimit]);
}

// 一个执行尝试可以包含多轮工具调用。每轮结束后立即撤销旧流的回调。
async function streamStep(step, stream, config, payload, onWait, onDelta, onToolProgress) {
  const { signal } = payload;
  const attemptId = step.attemptId;
  let open = true;
  let nextProgress = 0;
  let reported = 0;
  const current = () => open && !signal.aborted && step.status === 'running' && step.attemptId === attemptId;
  try {
    return await stream(config, payload, {
      signal,
      ...modelWaitHandlers(signal, wait => { if (current()) onWait(wait); }),
      onDelta: (_delta, full) => {
        if (!current() || !full) return;
        const visible = visibleModelContent(full);
        if (visible) {
          if (visible.trimStart()) onDelta(visible);
          return;
        }
        // 工具正文不进 IPC 或历史。按轮限频，不挂定时器，以免迟到的进度覆盖审批状态。
        const now = Date.now();
        if (now < nextProgress) return;
        const start = full.indexOf('{');
        if (start < 0) return;
        const json = full.slice(start).trimEnd();
        const close = 'MA_TOOL_CALL_END>>>';
        const size = json.endsWith(close) ? json.slice(0, -close.length).trimEnd().length : json.length;
        if (size <= reported) return;
        nextProgress = now + 1000;
        reported = size;
        onToolProgress(size);
      }
    });
  } finally {
    open = false;
  }
}

function visibleModelContent(text) {
 return visibleToolChatContent(text);
}

function describeToolCall(action, members) {
  if (action.action === 'shell.exec') return '执行命令';
  if (action.action === 'mcp.call') return '调用 MCP 工具';
  if (action.action !== 'team.ask') return describeToolAction(action);
  const name = members?.get(action.args.agentId)?.name;
  return name ? `向${name}咨询` : '成员咨询';
}

class TeamOrchestrator {
  constructor({
    store,
    projectStore = null,
    getConfig,
    resolveConfig,
    usageStore,
    directChatImpl,
    streamChatImpl,
    codexClient = codex,
    memoryStore = null,
    skillStore = null,
    fileTools = null,
    commandTools = null,
    mcpManager = null,
    permissionService = null,
    maxToolRounds = LONG_TASK_POLICY.maxToolRounds,
    maxParallelAgents = 4,
    maxOutputTokens = TEAM_OUTPUT_LIMIT,
    agentTimeoutMs = 10 * 60 * 1000
  }) {
    this.store = store;
    this.projectStore = projectStore;
    this.memoryStore = memoryStore;
    this.skillStore = skillStore;
    this.fileTools = fileTools;
    this.commandTools = commandTools;
    this.mcpManager = mcpManager;
    this.permissionService = permissionService
      || fileTools?.permissions
      || commandTools?.permissions
      || mcpManager?.permissions
      || null;
    this.toolRunner = (fileTools || commandTools || mcpManager)
      ? new AgentToolRunner({ fileTools, commandTools, mcpManager })
      : null;
    this.maxToolRounds = maxToolRounds;
    this.maxParallelAgents = Math.max(1, Number(maxParallelAgents) || 4);
    this.maxOutputTokens = Math.max(1, Math.floor(Number(maxOutputTokens)) || TEAM_OUTPUT_LIMIT);
    this.agentTimeoutMs = Math.max(180000, Number(agentTimeoutMs) || 600000);
    this.getConfig = getConfig;
    this.resolveConfig = resolveConfig;
    this.usageStore = usageStore;
    this.directChat = directChatImpl || directChat;
    this.streamChat = streamChatImpl || streamChat;
    this.native = createCodexMembers(codexClient, usageStore);
    this.activeRuns = new Map();
    this.activeAgentThreads = new Map();
  }

  resolveAgentConfig(agent, override = null) {
    return resolveAgentConfig(agent, override, this.getConfig, this.resolveConfig);
  }

  clientFor(config, direct = false) {
    if (isCodex(config)) return this.native.chat;
    const client = direct ? this.directChat : this.streamChat;
    return (current, payload, handlers) => callTeamApi(client, current, payload, handlers);
  }

  contextFor(agent, query, skills = this.skillStore?.enabledContent(agent?.skillIds)) {
    if (!agent) return '';
    const memories = this.memoryStore
      ? this.memoryStore.search(query, { agentId: agent.id, limit: 6 })
      : [];
    this.memoryStore?.touch(memories.map(item => item.id));
    return buildContextBlock({ memories, skills });
  }

  memberSession(agent, query, config, runner) {
    const budget = teamBudget(config, this.maxOutputTokens);
    const session = this.skillStore?.session(agent.skillIds, {
      inputTokens: budget.inputTokens,
      isBound: id => {
        const current = this.store.getAgent(agent.id);
        return current && current.enabled !== false && current.skillIds?.includes(id);
      }
    });
    return {
      budget,
      context: this.contextFor(agent, query, session?.content || ''),
      runner: session ? session.withRunner(runner) : runner
    };
  }

  pause(runId) {
    const active = this.activeRuns.get(runId);
    if (!active?.canPause || active.controller.signal.aborted) {
      return { ok: false, error: '当前任务无法暂停。仅手动派发的任务可在汇总前暂停。' };
    }
    active.run.pauseRequested = true;
    this.store.upsertRun(active.run);
    return { ok: true };
  }

  async previewDecision(runId, id) {
    return (await inspectDecision(this, runId, id)).preview;
  }

  reviseDecision(input) {
    return reviseDecision(this, input);
  }

  async resume(runId, emit) {
    const saved = this.store.data.runs.find(item => item.id === runId);
    if (saved?.status !== 'paused' || this.hasActiveRunForGroup(saved.groupId)) {
      throw new Error('任务未暂停或工作群正在运行，请勿重复继续。');
    }
    const point = readPoint(this.store, saved, this.usageStore);
    return this.start({ groupId: saved.groupId, text: saved.goal }, emit, {
      resume: { saved: structuredClone(saved), point }
    });
  }

  cancel(runId) {
    const active = this.activeRuns.get(runId);
    if (!active) return { ok: false, error: '任务不存在或已结束。' };
    active.controller.abort();
    this.permissionService?.cancelRun?.(active.scopeId, '团队任务已停止');
    return { ok: true };
  }

  cancelStep(runId, stepIndex, attemptId) {
    const active = this.activeRuns.get(runId);
    const step = Number.isInteger(stepIndex) && active?.run.steps[stepIndex];
    const attempt = active?.nativeAttempts.get(attemptId);
    if (!attempt || attempt.signal.aborted || active.controller.signal.aborted
        || step?.status !== 'running' || step.attemptId !== attemptId) {
      return { ok: false, error: '该执行已结束或已进入复核，请刷新运行监控。' };
    }
    attempt.abort();
    return { ok: true };
  }

  isRunActive(runId) {
    return this.activeRuns.has(runId);
  }

  hasActiveRunForGroup(groupId) {
    const id = String(groupId || '');
    for (const active of this.activeRuns.values()) {
      if (active.run.groupId === id) return true;
    }
    return false;
  }

  isThreadActive(threadKey) {
    return this.activeAgentThreads.has(String(threadKey || ''));
  }

  hasActiveReply({ groupId, runId }) {
    return [...this.activeAgentThreads.values()].some(reply =>
      (groupId && reply.groupId === groupId) || (runId && reply.runId === runId));
  }

  async toolRunnerFor(group, signal) {
    const workspace = await this.projectStore.workspace(group.projectId, this.permissionService, signal);
    signal?.throwIfAborted();
    if (this.store.getGroup(group.id) !== group || group.projectId !== workspace.id) {
      throw new Error('目录核对期间工作群已变化，请重新提交。');
    }
    return new AgentToolRunner({
      workspace, fileTools: this.fileTools, commandTools: this.commandTools, mcpManager: this.mcpManager
    });
  }

  async start({ groupId, text, runCostLimit: requestedLimit, shareReviewDocuments }, emit = () => {}, options = {}) {
    const goal = String(text || '').trim();
    const group = this.store.getGroup(groupId);
    if (!group) throw new Error('工作群不存在。');
    if (!goal) throw new Error('消息不能为空。');

    const groupLimit = normalizeRunCostLimit(group.runCostLimit);
    const initialBinding = groupBinding(group);
    const { saved, point } = options.resume || {};
    const previousLimit = normalizeRunCostLimit(saved?.runCostLimit);
    const runCostLimit = previousLimit ? Math.min(previousLimit, groupLimit ?? previousLimit)
      : normalizeRunCostLimit(requestedLimit) ?? groupLimit;
    if (groupLimit && runCostLimit > groupLimit) throw new Error(`本次费用上限不能超过工作群上限 ¥${groupLimit}。`);
    if (runCostLimit && (!this.usageStore?.reserve || this.directChat === directChat || this.streamChat === streamChat)) {
      throw new Error('计费服务不可用，无法核对单任务预算。');
    }
    let toolRunner = this.toolRunner;
    const writes = new Map((point?.writes || []).map(item => [normalizeFolderPath(item.path), item]));
    const writeOwners = new Map([...writes].map(([key, item]) => [key, item.index]));
    const versionsByStep = new Map();
    let releaseWrites;
    const rawOverride = options.modelOverride || null;
    const modelOverride = rawOverride && (rawOverride.providerId || rawOverride.model || rawOverride.reasoningEffort)
      ? {
        providerId: String(rawOverride.providerId || ''),
        model: String(rawOverride.model || ''),
        reasoningEffort: String(rawOverride.reasoningEffort || '')
      }
      : null;

    const runId = saved?.id || createId('trun');
    const scopeId = saved ? createId('team-resume') : runId;
    const controller = new AbortController();
    let userMessage = point?.original;

    const run = saved || {
      id: runId,
      runCostLimit,
      groupId: group.id,
      projectId: group.projectId || 'default',
      goal,
      status: 'planning',
      plan: null,
      steps: [],
      finalMessageId: null,
      error: null,
      origin: options.origin || 'user',
      automationId: options.automationId || null,
      createdAt: new Date().toISOString()
    };
    const manual = run.origin === 'user' && !modelOverride && !options.targetAgentId;
    const shareDocuments = manual && !saved && shareReviewDocuments === true;
    const active = { run, controller, scopeId, canPause: false, nativeAttempts: new Map() };
    this.activeRuns.set(runId, active);
    let started = false;
    const begin = () => {
      started = true;
      active.canPause = manual;
      run.runCostLimit = runCostLimit;
      run.pauseReason = null;
      run.pauseRequested = false;
      run.status = 'planning';
      if (!saved) this.store.saveBoundary(run, null);
      else this.store.upsertRun(run);
      emit('run-started', { runId, groupId: group.id, userMessage, run, resumed: Boolean(saved) });
    };

    const onUsageChange = () => {
      if (!this.usageStore) return;
      run.usage = this.usageStore.runTotals(runId);
      this.store.upsertRun(run);
      emit('run-usage', { runId, groupId: group.id, usage: run.usage });
    };
    const usageMeta = (phase, agent, stepIndex) => ({
      source: options.origin === 'automation' ? 'automation' : 'team-run',
      parallelSlots: Math.min(this.maxParallelAgents, run.steps.filter(step =>
        step.status === 'running' || (step.status === 'queued' && step.dependsOn.every(i => run.steps[i]?.status === 'completed'))).length),
      ...attemptFields(run.steps[stepIndex]),
      runId, runCostLimit, phase, stepIndex, agentId: agent.id, agentName: agent.name, onUsageChange
    });

    try {
      if (group.projectId && group.projectId !== 'default') {
        toolRunner = await this.toolRunnerFor(group, controller.signal);
      }
      releaseWrites = this.fileTools?.beginTeamWrites?.(writeOwners);
      if (!saved) {
        userMessage = this.store.appendMessage(group.id, { role: 'user', content: goal, runId });
        begin();
      }
      const readContext = { runId: scopeId, taskId: scopeId, conversationId: group.id };
      const pending = saved ? await openCriteria(this.store.storage, runId, point.pending) : new Map();
      const restored = saved ? await restoreDecisions(this.store.storage, run, point) : null;
      const evidence = await restoreEvidence(this.store.storage, run, point);
      const agents = group.memberIds
        .map(id => this.store.getAgent(id))
        .filter(Boolean)
        .filter(agent => agent.enabled !== false)
        .map(agent => ({ ...agent }));
      const members = new Map(agents.map(agent => [agent.id, agent]));
      const isActive = id => {
        const current = this.store.getAgent(id);
        return current && current.enabled !== false && this.store.getGroup(group.id)?.memberIds.includes(id);
      };
      if (agents.length === 0) throw new Error('工作群中没有启用的成员。');

      const coordinator = group.coordinatorId ? members.get(group.coordinatorId) : members.get('agent-coordinator') || agents[0];
      if (!coordinator) throw new Error('指定的总调度已不可用，请在工作群设置中重新选择。');
      run.coordinatorId = coordinator.id;

      const configs = new Map();
      for (const agent of agents) {
        const agentConfig = this.resolveAgentConfig(agent, modelOverride);
        configs.set(agent.id, agentConfig);
        if (!isCodex(agentConfig) && !agentConfig.apiKey) {
          throw new Error(`成员「${agent.name}」尚未配置可用 API Key，请在成员设置或“模型连接”完成配置。`);
        }
        if (!agentConfig.model) {
          throw new Error(`成员「${agent.name}」尚未选择模型。`);
        }
      }

      if (agents.some(agent => isCodex(configs.get(agent.id)))) {
        await this.native.prepare(agents, configs, runCostLimit, controller.signal);
        if (this.store.getGroup(group.id) !== group || groupBinding(group) !== initialBinding
            || agents.some(agent => !isActive(agent.id))) {
          throw new Error('核对 codex 期间工作群已变化，请重新提交。');
        }
      }

      if (saved) {
        // 账号目录查询可能长时间等待。查询后再复核本地成果及快照，失败时保留原暂停点。
        for (const [stepIndex, savedItems] of evidence) {
          await readEvidence(savedItems, toolRunner, { ...readContext, stepIndex }, controller.signal);
        }
        await verifyWrites(writes, toolRunner, readContext, controller.signal);
        if (toolRunner?.workspace) toolRunner = await this.toolRunnerFor(group, controller.signal);
        controller.signal.throwIfAborted();
        const current = this.store.data.runs.find(item => item.id === runId);
        if (current?.status !== 'paused' || normalizeRunCostLimit(group.runCostLimit) !== groupLimit) {
          throw new Error('核对期间任务状态或工作群费用上限已变化，请重新继续。');
        }
        if (this.store.getGroup(group.id) !== group || groupBinding(group) !== initialBinding
            || agents.some(agent => fingerprint(this.store.getAgent(agent.id)) !== fingerprint(agent))) {
          throw new Error('核对期间工作群或成员配置已变化，请重新继续。');
        }
        readPoint(this.store, current, this.usageStore);
      }

      const inMainChat = message => message.runId !== runId && !isAgentThreadMessage(message)
        && ['user', 'assistant'].includes(message.role);
      const history = point?.history || this.store.listMessages(group.id).filter(inMainChat).slice(-10);
      const codexAccess = projectAccess(toolRunner, this.permissionService, manual);
      const scope = teamScope({ group, agents, configs, toolRunner, permissions: this.permissionService, codexAccess,
        history, coordinatorId: coordinator.id });
      if (saved) {
        if (point.scope !== scope || run.projectId !== (group.projectId || 'default')) {
          throw new Error('项目权限、成员配置、模型或历史已变化，请核实后再继续。');
        }
        begin();
      }
      emit('run-status', { runId, groupId: group.id, status: 'planning' });

      const coordinatorConfig = configs.get(coordinator.id);
      const coordinatorBudget = teamBudget(coordinatorConfig, this.maxOutputTokens);
      let plan;
      const coordinatorContext = this.contextFor(coordinator, goal,
        this.skillStore?.enabledContent(coordinator.skillIds, coordinatorBudget.inputTokens));
      const targetAgent = options.targetAgentId
        ? agents.find(agent => agent.id === options.targetAgentId)
        : null;

      if (options.targetAgentId && !targetAgent) throw new Error('指定成员未启用或不属于当前工作群。');
      if (saved) {
        plan = run.plan;
      } else if (targetAgent) {
        plan = {
          summary: `自动任务指定「${targetAgent.name}」执行。`,
          assignments: [{ agentId: targetAgent.id, task: goal }]
        };
      } else {
        const extract = manual && members.size > 1;
        const indexes = extract ? goalLines(goal) : [];
        const parts = extract && !indexes.length ? proseParts(goal) : [];
        const required = parts.flatMap((part, i) => part.required ? [i + 1] : []);
        const messages = buildPlannerMessages({
          goal: parts.length ? annotateParts(goal, parts) : numberedGoal(goal, indexes),
          goalCount: indexes.length, partCount: parts.length, required, group, agents,
          codexAccess,
          workspace: toolRunner?.workspace?.path || (isCodex(coordinatorConfig) ? ''
            : this.commandTools?.sandboxDir || this.fileTools?.permissions?.sandboxDir),
          contextBlock: coordinatorContext
        });
        const request = async (phase, input) => {
          controller.signal.throwIfAborted();
          if (!isActive(coordinator.id)) throw Object.assign(new Error('总调度已不可用，未派发任务。'), { code: 'INVALID_TEAM_PLAN' });
          try {
            const result = await this.clientFor(coordinatorConfig, true)(coordinatorConfig, {
              __usageMeta: usageMeta(phase, coordinator),
              ...teamRequest(coordinatorBudget, input),
              signal: controller.signal, timeoutMs: DIRECT_TIMEOUT_MS
            });
            return extractJsonObject(requireModelContent(result, controller.signal));
          } catch (error) {
            const status = Number(error?.status || error?.statusCode);
            if (status !== 401 && status !== 403) throw error;
            const hint = status === 403 ? '可稍后重试，若持续出现请核对该连接的模型权限。' : '请检查该连接的 API 密钥。';
            throw Object.assign(new Error(`总调度模型「${coordinatorConfig.model}」请求被拒绝（${status}），未派发任务。${hint}`),
              { code: 'INVALID_TEAM_PLAN' });
          }
        };
        let parsed;
        try {
          parsed = await request('plan', messages);
        } catch (error) {
          if (isCodex(coordinatorConfig) || indexes.length || required.length || controller.signal.aborted ||
              ['CHAT_ABORTED', 'NETWORK_OFFLINE', 'INVALID_TEAM_PLAN', 'MODEL_BUDGET_EXCEEDED', 'CONTEXT_BUDGET_EXCEEDED'].includes(error?.code)) throw error;
          plan = fallbackPlan(goal, agents, coordinator.id);
          plan.fallbackReason = error.message;
        }
        plan ??= await completePlan(parsed, { goal, agents, coordinatorId: coordinator.id, indexes, parts, messages, request });
        controller.signal.throwIfAborted();
        if (!isActive(coordinator.id) || plan.assignments.some(step =>
          !isActive(step.agentId) || (step.reviewerId && !isActive(step.reviewerId))
          || (step.secondReviewerId && !isActive(step.secondReviewerId)))) {
          throw new Error('规划期间成员已停用或移出工作群，未派发任务。');
        }
      }

      const count = goalCount(plan);
      const labeledGoal = plan.goalParts ? annotateParts(goal, plan.goalParts) : numberedGoal(goal, plan.goalLines);
      const validations = new Map();
      plan.assignments = plan.assignments.map((item, index) => {
        const { acceptance = pending.get(index)?.spec, ...assignment } = item;
        if (isCodex(configs.get(item.agentId)) && ((acceptance?.files?.length && !codexAccess.write)
            || (acceptance?.checks?.length && !codexAccess.command))) {
          throw new Error(`成员「${members.get(item.agentId).name}」使用 codex，项目未绑定、只读或执行工具不可用。请绑定可写项目后手动派发。`);
        }
        if (saved) {
          run.steps[index].dependsOn ??= [];
          assignment.dependsOn ??= run.steps[index].dependsOn;
        }
        if (acceptance) validations.set(index, { spec: acceptance, evidence: createAcceptance(acceptance),
          goalIds: assignment.goalIds, reviewerId: assignment.reviewerId, secondReviewerId: assignment.secondReviewerId });
        if (!saved) {
          const id = assignment.agentId;
          assignment.routing = configuredRoute(members.get(id), configs.get(id), modelOverride);
        }
        return assignment;
      });
      run.plan = plan;
      if (!saved) run.steps = plan.assignments.map((assignment, index) => ({
        index,
        agentId: assignment.agentId,
        task: assignment.task,
        ...(assignment.routing ? { routing: assignment.routing, difficulty: assignment.difficulty } : {}),
        dependsOn: Array.isArray(assignment.dependsOn) ? assignment.dependsOn : [],
        status: 'queued',
        content: '',
        toolCalls: [],
        startedAt: null,
        endedAt: null,
        error: null,
        errorCategory: null
      }));
      // 旧检查点沿用原步骤编号和会话键，首次恢复时补齐标识。
      for (const step of run.steps) step.taskId ??= `${runId}:${step.index}`;
      const criteria = saved ? new Map([...(point.completedCriteria || []), ...point.pending]) : manual
        ? await prepareCriteria(this.store.storage, runId, validations) : new Map();
      const decisions = createDecisions({ storage: manual ? this.store.storage : null, runId, scope, restored });
      run.status = 'running';
      const progress = () => ({
        scope, history, criteria, writes, decisions: decisions.sealed, hasSubjects: decisions.hasSubjects,
        evidence: Array.from(evidence, ([index, data]) => [index, data.sealed])
      });
      const saveProgress = () => {
        if (!manual || run.steps.some(step => step.status === 'running')) return;
        this.store.saveBoundary(run, makePoint(run, progress()));
      };
      saveProgress();
      if (!manual) this.store.upsertRun(run);
      emit('plan-ready', { runId, groupId: group.id, plan, steps: run.steps, resumed: Boolean(saved) });

      const askMember = async (agentId, messages, signal, stepIndex, phase = 'consult') => {
        const config = configs.get(agentId);
        const request = teamRequest(teamBudget(config, this.maxOutputTokens, phase, run.usage), messages);
        try {
          return await this.clientFor(config, true)(config, {
            ...request, signal, __usageMeta: usageMeta(phase, members.get(agentId), stepIndex), timeoutMs: DIRECT_TIMEOUT_MS
          });
        } catch (error) {
          signal.throwIfAborted();
          if (error?.code !== 'OUTPUT_EXHAUSTED') throw error;
          const stage = phase === 'consult' ? '咨询' : '复核';
          throw Object.assign(new Error(`${stage}模型「${config.model}」达到本次 ${error.outputLimit ?? request.maxTokens} Tokens 输出上限，未采纳不完整答复。`),
            { code: error.code });
        }
      };
      const consultations = !targetAgent && members.size > 1 ? createConsultations({
        agents, steps: run.steps, goal, toolRunner, isActive, decisions, evidence, coordinatorId: coordinator.id,
        onFollowUp: (step, target, peer) => {
          const call = step.toolCalls.at(-1);
          call.viaName = peer.name;
          call.viaModel = configs.get(peer.id).model;
          emitActivity(step, members.get(step.agentId), {
            phase: 'consult', label: `${target.name}向${peer.name}求证`
          });
        },
        ask: askMember
      }) : null;
      // 旧检查点按原始历史核验，发给成员时仍须隔离旧版成员会话。
      const chatHistory = buildTeamHistory(point ? history.filter(inMainChat) : history, goal, members);
      const changes = manual && consultations && createPlanChanges({
        run, members, configs, isActive, validations, criteria, evidence, storage: this.store.storage, signal: controller.signal
      });
      const outputs = run.steps.map(step => step.status === 'completed' ? {
        agentId: step.agentId, agentName: members.get(step.agentId).name, content: step.content, evidence: step.verification
      } : null);
      const terminalStatuses = new Set(['completed', 'failed', 'canceled', 'skipped']);
      const failedDependencyStatuses = new Set(['failed', 'canceled', 'skipped']);
      const branchLimit = manual ? this.maxToolRounds : Math.min(this.maxToolRounds, LONG_TASK_POLICY.toolBatchSize);
      const roundsLeft = step => remainingRounds(run.steps, step, branchLimit, true);

      const emitActivity = (step, agent, activity) => {
        emit('step-activity', {
          ...attemptFields(step),
          runId,
          groupId: group.id,
          stepIndex: step.index,
          agentId: agent.id,
          agentName: agent.name,
          at: new Date().toISOString(),
          ...activity
        });
      };

      const skipStep = (step, reason) => {
        if (terminalStatuses.has(step.status)) return;
        if (step.rework) step.verification = { status: 'unverified', reason };
        step.status = 'skipped';
        step.error = reason;
        step.endedAt = new Date().toISOString();
        this.store.upsertRun(run);
        const agent = members.get(step.agentId);
        emit('step-skipped', {
          ...attemptFields(step),
          runId,
          groupId: group.id,
          stepIndex: step.index,
          agentId: agent.id,
          agentName: agent.name,
          error: reason
        });
      };

      const publishVerification = step => {
        if (['checking', 'reworking'].includes(step.verification.status)) this.store.saveBoundary(run, null);
        else this.store.upsertRun(run);
        emit('step-verification', {
          ...attemptFields(step),
          runId, groupId: group.id, stepIndex: step.index, agentId: step.agentId,
          agentName: members.get(step.agentId).name, routing: step.routing,
          verification: step.verification, rework: step.rework
        });
      };

      const requireActiveOwner = step => {
        if (!isActive(step.agentId)) throw new Error('执行成员已停用或移出工作群，未采纳交付。');
      };

      const review = async (messages, reviewerId = coordinator.id, stepIndex, phase = 'review') => {
        const pending = phase !== 'delivery' && run.steps[stepIndex];
        if (pending) requireActiveOwner(pending);
        const reviewer = members.get(reviewerId);
        if (!reviewer || !isActive(reviewerId)) throw new Error('验收所需的复核成员不可用。');
        controller.signal.throwIfAborted();
        const response = await askMember(reviewerId, messages, controller.signal, stepIndex, phase);
        if (pending) requireActiveOwner(pending);
        if (!isActive(reviewerId)) throw new Error('复核成员已停用或移出工作群，未采纳验收结果。');
        return requireModelContent(response, controller.signal);
      };
      const verifyStep = createStepVerifier({
        goal: labeledGoal, configs, members, isActive, signal: controller.signal,
        shareReviewDocuments: shareDocuments,
        priorReworks: run.steps.reduce((n, step) => n + countReworks(step), 0),
        decisionContext: decisions.instructionsFor,
        replanPeers: manual && consultations ? consultations.replanPeers : undefined,
        changes,
        onReplacement: step => {
          this.store.upsertRun(run);
          saveProgress();
          emit('step-reassigned', { runId, groupId: group.id, stepIndex: step.index,
            ...attemptFields(step),
            agentName: members.get(step.agentId).name, step, plan });
        },
        roundsLeft, publish: publishVerification, review
      });

      const executeStep = async stepIndex => {
        const step = run.steps[stepIndex];
        if (!step || step.status !== 'queued') return;
        if (!versionsByStep.has(stepIndex)) versionsByStep.set(stepIndex, new Map());
        const fileVersions = versionsByStep.get(stepIndex);
        if (!isActive(step.agentId)) return skipStep(step, '成员已停用或移出工作群，未执行此步骤。');

        const agent = members.get(step.agentId);
        step.attemptId = createId('attempt');
        step.attemptNo = (step.attemptNo ?? 0) + 1;
        const identity = { ...attemptFields(step), runId, groupId: group.id, stepIndex, agentId: agent.id, agentName: agent.name };
        step.status = 'running';
        step.startedAt ??= new Date().toISOString();
        step.endedAt = null;
        const config = configs.get(agent.id);
        const native = isCodex(config);
        const attempt = native ? new AbortController() : null;
        const stepSignal = attempt ? AbortSignal.any([controller.signal, attempt.signal]) : controller.signal;
        if (attempt) active.nativeAttempts.set(identity.attemptId, attempt);
        const assertMemberActive = () => {
          stepSignal.throwIfAborted();
          if (step.attemptId !== identity.attemptId || !isActive(agent.id)
              || this.store.getGroup(group.id) !== group || groupBinding(group) !== initialBinding
              || fingerprint(this.store.getAgent(agent.id)) !== fingerprint(agent)) {
            throw Object.assign(new Error('成员配置或工作群已变化，已停止操作。'), { code: 'policy_changed' });
          }
        };
        try {
          this.store.saveBoundary(run, null);
          emit('step-started', {
            ...identity,
            task: step.task,
            dependsOn: dependenciesOf(step)
          });
          emitActivity(step, agent, { phase: 'started', label: '开始执行' });
          let validation = validations.get(stepIndex);
          // resume 已核对目录、全部文件摘要、成员账号和权限。只重启未交付的推理。
          const recovered = step.writeRecovery ? [...writes.values()].filter(file => file.index === stepIndex) : [];
          if (step.writeRecovery) {
            if (!native || !recovered.length) throw new Error('文件恢复依据缺失，已停止。');
            validation?.evidence.restoreWrites(recovered);
            Object.assign(step.toolCalls.at(-1), { status: 'completed', code: 'write_verified', endedAt: new Date().toISOString() });
            delete step.writeRecovery;
          }
          const revision = step.revision ? revisionRunner(step, validation?.spec, writes, toolRunner) : null;
          const isChild = step.parentIndex !== undefined;
          const textOnly = !isChild && Boolean(step.replacement);
          if (textOnly && (!validation?.goalIds || validation.spec.files.length || validation.spec.checks.length
              || !isActive(validation.reviewerId) || (validation.secondReviewerId && !isActive(validation.secondReviewerId)))) {
            throw new Error('改派目标的验收条件或复核成员已变化，未交给接替成员。');
          }
          const planning = !native && changes && !step.rework && !step.revision && !step.replacement;
          const allowPlanChange = planning && !step.toolCalls.length;
          const collected = [];
          const executor = isChild || textOnly ? null : revision || toolRunner;
          const runner = textOnly ? null : consultations?.forStep(step, executor) ?? executor;
          const session = this.memberSession(agent, `${goal}\n${step.task}`, config,
            step.rework ? validation.evidence.restrictRework(runner, Boolean(step.rework.first)) : runner);
          const tools = native && memberTools(textOnly ? null : session.runner, {
            access: codexAccess, revision, rework: step.rework, spec: validation?.spec, recovered,
            workspace: !isChild && toolRunner?.workspace, askUser: this.fileTools?.permissions?.askUser, consult: consultations
          });
          const dependencyOutputs = step.dependsOn
            .filter(index => index !== step.childIndex)
            .map(index => outputs[index])
            .filter(Boolean);
          const files = !native && !textOnly && !isChild && !toolRunner?.workspace && workingFiles(
            this.fileTools?.permissions?.sandboxDir, [
              ...(validation?.spec.files || []),
              ...dependencyOutputs.flatMap(output => output.evidence?.verifiedFiles || [])
            ], validation?.spec.files, Boolean(step.rework && !validation.spec.checks.length));
          const requestMessages = buildAgentMessages({
            agent,
            goal: labeledGoal,
            task: [step.task, validation?.goalIds && `负责目标 ${validation.goalIds.join('、')}，按原文逐项自检。`,
              native && validation?.goalIds && '提交正文后平台会自动发起已安排的复核和交叉复核。请直接交付，不要通过 team_ask 重复送审。',
              validation?.goalIds?.length > 1 && '最终正文按目标分段，行首写【目标 1】这样的对应编号，不加前言。',
              acceptancePrompt(validation?.spec, native, recovered),
              files?.instructions,
              recovered.length > 0 && '上次任务中断。以下文件已由客户端重新读取核实，直接复用，不要重复写入。只继续未完成的工作。\n'
                + JSON.stringify(recovered.map(file => file.path)),
              !native && toolRunner?.workspace && validation?.spec.files.length
                && '修改项目已有文件前先用 fs.read 核对原文，保留用户改动。定位依赖时优先在相关子目录搜索。',
              step.replacement && '请独立分析并按原验收标准交付。核对关键依据，禁止再次派单。',
              planning && planOptions(run.steps, step)].filter(Boolean).join('\n\n'),
            decisionContext: decisions.instructionsFor(step),
            childOutput: outputs[step.childIndex],
            previousOutputs: dependencyOutputs,
            contextBlock: session.context,
            textOnly: textOnly || (native && !tools.actions.length),
            toolContext: native ? tools.context : textOnly ? '仅限文字交付，禁止调用工具、修改文件或再次派单。'
              : isChild ? childPrompt : revision?.instructions ?? toolRunner?.describeContext?.(),
            consultation: !textOnly && (native ? consultations?.nativeInstructions : consultations?.instructions),
            sharedModel: agents.some(other => {
              if (other.id === agent.id) return false;
              const peer = configs.get(other.id);
              return peer.providerId === config.providerId && peer.model === config.model;
            }),
            planningPrompt: planning && delegationPrompt
          });
          if (step.rework) {
            requestMessages.push(
              { role: 'assistant', content: step.rework.draft },
              { role: 'user', content: [
                '这是上次未通过验收的草稿。只修正以下缺口，交付完整修订稿。保留已有成果，修改前先读回原文件，不要重复已成功的操作。修改后须重新回读并复测。',
                step.rework.reason,
                JSON.stringify(step.rework.verification)
              ].join('\n') }
            );
          }
          const publishTool = (toolCall, label) => {
            const starting = toolCall.status === 'running';
            const event = starting ? 'tool-started' : 'tool-completed';
            step.content = starting ? '正在请求工具操作：' + label : label;
            if (isEffect(toolCall.action)) this.store.saveBoundary(run, null);
            else this.store.upsertRun(run);
            emitActivity(step, agent, {
              phase: toolCall.status === 'failed' ? 'tool-failed' : event, label, toolCall: { ...toolCall }
            });
            emit(event, { ...identity, toolCall: { ...toolCall } });
          };
          const consultOnce = (args, sourceIndex) => {
            if (!roundsLeft(step)) throw new Error('工具轮数不足，无法重新求证。');
            return consultations.consultOnce(step, args, stepSignal, (record, label) => {
              record.peerModel = configs.get(args.agentId).model;
              publishTool(record, label);
            }, sourceIndex);
          };
          if (evidence.has(stepIndex)) {
            const prior = await readEvidence(evidence.get(stepIndex), toolRunner, { ...readContext, stepIndex, fileVersions },
              stepSignal, { steps: run.steps, writes, consult: consultOnce });
            stepSignal.throwIfAborted();
            if (!isActive(step.agentId)) throw new Error('成员已不可用，未发送任务依据。');
            appendEvidence(requestMessages, prior, session.budget);
          }
          if (step.rework && validation?.reworkConsult) {
            const args = validation.reworkConsult;
            const answer = await consultOnce(args);
            appendEvidence(requestMessages, [{ member: args.agentId, question: args.question, content: answer }],
              session.budget, '返工前的补充求证，仅供核实，不授予操作权限。');
          }
          const [system, ...taskMessages] = requestMessages;
          const result = await runToolChat({
            contextBudget: session.budget,
            messages: [system, ...chatHistory, ...taskMessages],
            requiredTurn: taskMessages[0],
            toolRunner: textOnly ? null : session.runner,
            resolveToolAction: files?.resolve,
            parseDocument: files?.parseDocument,
            nativeTools: native,
            allowPlanChange,
            maxToolRounds: roundsLeft(step),
            toolBatchSize: LONG_TASK_POLICY.toolBatchSize,
            signal: stepSignal,
            executeContext: {
              taskId: scopeId, runId: scopeId, agentId: agent.id, conversationId: group.id, groupId: group.id,
              stepIndex, writeOwners, fileVersions, signal: stepSignal, codex: native,
              [TEAM_WRITE]: shareDocuments && Boolean(validation?.goalIds?.length && validation.reviewerId),
              ...(native && { attemptId: identity.attemptId, agentName: agent.name, groupName: group.name,
                previewWrites: true, assertMemberActive, allowResolved: tools.allowResolved,
                beforeCommitText: (path, content) => saveWritePoint(this.store, run, progress(), stepIndex, path, content),
                onApprovalState: waiting => {
                  if (!saveApprovalState(this.store, run, step, waiting)) return;
                  emitActivity(step, agent, { phase: 'approval', label: waiting ? '等待审批' : '已批准，核对执行条件' });
                }
              })
            },
            onModelActivity: ({ phase, toolRounds, context, reason }) => {
              if (context) revision?.prepare(context);
              if (phase === 'invalid-tool') {
                step.invalidToolRounds = (step.invalidToolRounds || 0) + 1;
                emitActivity(step, agent, { phase: 'tool-failed', label: '工具请求未执行，等待修正。' + traceText(reason) });
                return;
              }
              if (phase !== 'start') return;
              emitActivity(step, agent, {
                phase: toolRounds ? 'tool-observation' : 'model',
                label: toolRounds ? '正在根据工具结果继续分析' : '模型推理中'
              });
            },
            onToolStart: (action, record) => {
              const toolCall = { action: record.action, status: 'running', startedAt: record.startedAt };
              if (action.action.startsWith('fs.')) toolCall.path = traceText(record.path);
              if (action.action === 'team.ask') {
                toolCall.peerName = members.get(action.args.agentId)?.name;
                toolCall.peerModel = configs.get(action.args.agentId)?.model;
              }
              step.toolCalls.push(toolCall);
              publishTool(toolCall, describeToolCall(action, members));
            },
            onToolComplete: (action, observation, record) => {
              if (allowPlanChange) collected.push(collectEvidence(action, observation));
              if (!validation && ((action.action === 'shell.exec' && isTestCommand(action.args.command))
                  || (action.action === 'fs.write' && observation.code === 'read_required'))) {
                const spec = { files: [], checks: [], review: '' };
                validation = { spec, evidence: createAcceptance(spec), implicit: true };
                validations.set(stepIndex, validation);
              }
              recordEffect(writes, step, action, observation, native);
              validation?.evidence.observe(action, observation, Boolean(step.rework));
              const toolCall = step.toolCalls.at(-1);
              toolCall.status = toolCall.uncertain ? 'failed' : record.status;
              toolCall.code = typeof record.code === 'string' ? traceText(record.code) : record.code;
              toolCall.endedAt = record.endedAt;
              const label = toolCall.uncertain ? '操作结果未核实，已停止当前步骤。'
                : observation.ok ? '已完成工具操作：' + describeToolCall(action, members)
                  : action.action === 'team.ask' && toolCall.code === 'OUTPUT_EXHAUSTED'
                    ? '咨询答复超出输出上限，未采纳，继续当前步骤'
                    : '工具操作未完成：' + (toolCall.code || '未知错误');
              publishTool(toolCall, label);
              if (toolCall.uncertain && !observation.terminal) throw new Error(label);
            },
            callModel: ({ messages, signal, estimatedTokens, reduced, invokeTool }) => streamStep(
              step, this.clientFor(config), config,
              { ...teamRequest(session.budget, messages, estimatedTokens, reduced), signal,
                ...(native && tools.payload(invokeTool)),
                __usageMeta: usageMeta(step.rework || step.replacement ? 'rework' : 'work', agent, stepIndex), timeoutMs: this.agentTimeoutMs },
              wait => {
                const label = wait ? { network: '等待网络恢复', queued: '等待模型空位', retry: '等待模型重试' }[wait] : '模型推理中';
                emitActivity(step, agent, { phase: 'model', wait, label });
              },
              content => {
                step.content = content;
                emit('agent-delta', { ...identity, content: step.content });
              },
              size => emitActivity(step, agent, { phase: 'model', label: `正在生成工具参数 · ${size} 字符` })
            )
          });
          active.nativeAttempts.delete(identity.attemptId);
          stepSignal.throwIfAborted();
          step.toolRounds = (step.toolRounds || 0) + result.toolRounds;
          requireActiveOwner(step);
          if (result.planChange) {
            const prior = await saveEvidence(this.store.storage, runId, scope, step, collected);
            const child = await changes.request(step, result.planChange, prior);
            if (child) child.taskId = `${runId}:${child.index}`;
            this.store.upsertRun(run);
            saveProgress();
            if (child) emit('step-delegated', { ...identity, parent: step, child, plan });
            else emit('step-dependencies', { ...identity, step, plan });
            return;
          }
          const content = requireModelContent(result, controller.signal);
          if (textOnly && extractToolAction(content)) throw new Error('接替成员仅可交付文字，未执行工具请求。');
          evidence.delete(stepIndex);
          delete step.refreshEvidence;
          step.content = content;
          revision?.verifySources();
          if (validation) {
            if (!(await verifyStep(step, validation))) return;
            requireActiveOwner(step);
          }
          controller.signal.throwIfAborted();
          step.status = 'completed';
          step.endedAt = new Date().toISOString();

          const saved = this.store.appendMessage(group.id, {
            runId,
            role: 'assistant',
            agentId: agent.id,
            content,
            kind: 'agent-result',
            stepRevision: step.revision,
            thread: 'agent',
            threadKey: `${runId}:${step.index}`,
            stepIndex: step.index
          });
          step.messageId = saved.id;
          outputs[step.index] = { agentId: agent.id, agentName: agent.name, content, evidence: step.verification };

          this.store.upsertRun(run);
          saveProgress();
          emit('step-completed', {
            ...identity,
            message: saved,
            content
          });
        } catch (error) {
          step.endedAt = new Date().toISOString();
          const validation = validations.get(step.index);
          if (validation && !['failed', 'unverified'].includes(step.verification?.status)) {
            step.verification = { ...validation.evidence.snapshot(), status: 'unverified', reason: '验收未完成。' };
            publishVerification(step);
          }
          if (error?.partialContent) step.content = visibleModelContent(error.partialContent);
          if (stepSignal.aborted || error?.code === 'CHAT_ABORTED') {
            step.status = 'canceled';
            step.error = '已取消';
            this.store.upsertRun(run);
            if (attempt?.signal.aborted && !controller.signal.aborted) {
              outputs[step.index] = null;
              saveProgress();
              emit('step-canceled', { ...identity, error: step.error });
            }
            return;
          }

          step.status = 'failed';
          step.error = error.message || '成员执行失败';
          step.errorCategory = error?.code === 'MODEL_BUDGET_EXCEEDED' ? 'budget'
            : error?.code === 'NETWORK_OFFLINE' ? 'unavailable' : classifyModelError(error);
          this.store.upsertRun(run);
          emit('step-failed', {
            ...identity,
            error: step.error,
            errorCategory: step.errorCategory
          });
          outputs[step.index] = null;
        } finally {
          active.nativeAttempts.delete(identity.attemptId);
        }
      };

      await new Promise(resolveScheduler => {
        let activeCount = 0;
        let settled = false;

        const finishIfDrained = () => {
          if (settled || activeCount > 0) return;
          if (run.pauseRequested || run.steps.every(step => terminalStatuses.has(step.status))) {
            settled = true;
            resolveScheduler();
          }
        };

        const schedule = () => {
          if (settled) return;

          if (controller.signal.aborted) {
            for (const step of run.steps) {
              if (step.status === 'queued') {
                step.status = 'canceled';
                step.error = '任务已停止，未开始执行。';
                if (step.rework) step.verification = { status: 'unverified', reason: '返工前已取消。' };
                step.endedAt = new Date().toISOString();
              }
            }
            this.store.upsertRun(run);
            finishIfDrained();
            return;
          }

          let changed = true;
          while (changed && activeCount < this.maxParallelAgents) {
            changed = false;

            for (const step of run.steps) {
              if (step.status !== 'queued' || (run.pauseRequested && !step.rework)) continue;

              // 咨询来源只约束执行顺序。完整正文仍只发给计划里明确依赖它的步骤。
              const dependencies = dependenciesOf(step);
              const dependencySteps = dependencies
                .map(index => run.steps[index])
                .filter(Boolean);

              if (dependencySteps.length !== dependencies.length) {
                skipStep(step, '依赖的任务不存在，已跳过。');
                changed = true;
                continue;
              }

              const failedDependency = dependencySteps.find(item =>
                failedDependencyStatuses.has(item.status));
              if (failedDependency) {
                skipStep(step, step.childIndex === failedDependency.index
                  ? '子任务未通过，已停止原步骤。' + (failedDependency.error || failedDependency.verification?.reason || '')
                  : `前置任务未成功完成，已跳过：${failedDependency.task}`);
                changed = true;
                continue;
              }

              if (dependencies.every(index => run.steps[index]?.status === 'completed')) {
                if (activeCount >= this.maxParallelAgents) break;
                activeCount += 1;
                changed = true;
                void executeStep(step.index).finally(() => {
                  activeCount -= 1;
                  schedule();
                });
              }
            }
          }

          finishIfDrained();
        };

        schedule();
      });

      if (controller.signal.aborted) {
        throw Object.assign(new Error('任务已取消'), { code: 'RUN_CANCELED' });
      }

      active.canPause = false;
      const interrupted = manual && interruptedBranchPoint(run, progress());
      if (run.pauseRequested || interrupted) {
        if (decisions.sealed.includes(null)) {
          throw new Error('系统安全存储无法保存团队决定，已停止派发。已完成的成果保留在运行记录中。');
        }
        const checkpoint = interrupted?.point || this.store.data.checkpoints[runId];
        if (!checkpoint) {
          throw new Error('有未核实的步骤或验收要求无法安全保存，已停止派发。请检查运行记录。');
        }
        run.status = 'paused';
        run.pauseRequested = false;
        if (interrupted) {
          run.steps = interrupted.steps;
          run.pauseReason = '成员连接中断或限流。已保留通过验收的成果，继续时核对文件并补齐剩余步骤。';
        } else {
          run.pauseReason = decisions.sealed.length
            ? `已保存 ${decisions.sealed.length} 项团队决定，继续时会重新核对权限和文件。`
            : '已保存进度，继续时会重新核对权限和文件。';
        }
        this.store.saveBoundary(run, checkpoint);
        emit('run-paused', { runId, groupId: group.id, run });
        return { ok: false, paused: true, runId };
      }

      // 子任务是交给父步骤的依据，不能在父步骤失败时单独充当最终交付。
      const roots = run.steps.filter(step => step.parentIndex === undefined);
      const completed = roots.filter(step => step.status === 'completed' && outputs[step.index]?.content?.trim());
      const deliverables = completed.filter(step => {
        if (!count) return true;
        const assignment = plan.assignments[step.index];
        if (!assignment.goalIds) return false;
        if (!verifiedGoals(assignment, step)) throw new Error(`步骤 ${step.index + 1} 缺少目标复核记录，无法交付。`);
        return true;
      });
      const memberOutputs = deliverables.map(step => outputs[step.index]);
      if (!memberOutputs.length) {
       const firstFailure = run.steps.find(step => step.status === 'failed');
       if (!firstFailure && run.steps.some(step => step.status === 'canceled')) {
       throw Object.assign(new Error('团队任务已停止。'), { code: 'RUN_CANCELED' });
       }
       throw new Error('没有成员成功交付。' + (firstFailure?.error || '请检查任务依赖。'));
      }
      let partial = completed.length !== roots.length;

      const onlyCoordinator = memberOutputs.length === 1 && memberOutputs[0].agentId === coordinator.id;
      let finalContent = memberOutputs
        .map(item => `### ${item.agentName}\n\n${item.content}`)
        .join('\n\n---\n\n');
      let finalAgentId = coordinator.id;
      const fileDelivery = !partial && verifiedFileDelivery(deliverables, count);

      if (partial) {
       run.error = '团队部分完成：' + completed.length + '/' + roots.length + ' 个步骤成功，其余步骤未完成。';
       const pending = roots.filter(step => step.status !== 'completed').flatMap(step => plan.assignments[step.index].goalIds ?? []);
       if (pending.length) run.error += `目标 ${pending.join('、')} 尚未通过复核。`;
       const gaps = run.steps.filter(step => step.status !== 'completed').map(step =>
         `- 步骤 ${step.index + 1}（${members.get(step.agentId).name}）${step.errorCategory === 'budget' ? step.error : step.verification?.reason || (step.status === 'skipped' ? '前置步骤未完成' : '未完成，详见运行记录')}`);
       finalContent = [run.error, gaps.join('\n'), finalContent].join('\n\n');
      } else if (fileDelivery) {
        if (!isActive(coordinator.id)) throw new Error('总调度已停用或移出工作群，成员成果已保留。');
        finalContent = fileDelivery;
      } else if (roots.length === 1 && roots[0].difficulty === 'simple') {
        finalContent = memberOutputs[0].content;
        finalAgentId = memberOutputs[0].agentId;
      } else if (!onlyCoordinator) {
        if (!isActive(coordinator.id)) throw new Error('总调度已停用或移出工作群，成员成果已保留。');
        run.status = 'synthesizing';
        this.store.saveBoundary(run, null);
        emit('synthesis-started', { runId, groupId: group.id, agentId: coordinator.id });

        try {
          const synthesis = await this.clientFor(coordinatorConfig)(
            coordinatorConfig,
            {
              __usageMeta: usageMeta('summary', coordinator),
              ...teamRequest(coordinatorBudget, buildSynthesisMessages({
                goal: labeledGoal,
                plan,
                outputs: memberOutputs,
                contextBlock: coordinatorContext
              })),
              signal: controller.signal,
              timeoutMs: this.agentTimeoutMs
            },
            {
              signal: controller.signal,
              onDelta: (_delta, full) => {
                if (count) return;
                emit('synthesis-delta', {
                  runId,
                  groupId: group.id,
                  agentId: coordinator.id,
                  content: full
                });
              }
            }
          );
          const answer = requireModelContent(synthesis, controller.signal);
          const gap = count && await reviewDelivery(answer, {
            goal: labeledGoal, count, steps: deliverables, review, isActive,
            reviewCriteria: async index => {
              if (validations.has(index)) return validations.get(index).spec.review;
              const sealed = criteria.get(index);
              if (!sealed) return null;
              const opened = await openCriteria(this.store.storage, runId, [[index, sealed]]);
              return opened.get(index).spec.review;
            },
            decisionContext: decisions.instructionsFor, signal: controller.signal
          });
          if (gap) {
            partial = true;
            run.error = gap + '以下为已复核的成员成果。';
            finalContent = [run.error, finalContent].join('\n\n');
          } else finalContent = answer;
        } catch (error) {
          const noSummary = count && ['EMPTY_STREAM', 'MODEL_RESULT_INCOMPLETE', 'CONTEXT_BUDGET_EXCEEDED'].includes(error?.code);
          if (!noSummary && error?.code !== 'MODEL_BUDGET_EXCEEDED') throw error;
          partial = true;
          run.error = noSummary ? '汇总未能完整生成，以下为已复核的目标成果。' + error.message
            : '成员已完成，预算不足以继续汇总。' + error.message;
          finalContent = [run.error, finalContent].join('\n\n');
        }
      }

      if (controller.signal.aborted) throw Object.assign(new Error('任务已取消'), { code: 'RUN_CANCELED' });
      // 显式验收由 verifyCurrent 核对，其余写入也必须与本次任务最后一次写入一致。
      const retained = [...writes.values()].filter(({ index, path }) => {
        const check = run.steps[index].verification;
        return !validations.has(index) || check?.status !== 'passed' || !check.verifiedFiles?.includes(path);
      });
      await verifyWrites(retained, toolRunner, readContext, controller.signal);
      for (const [index, validation] of validations) {
        const step = run.steps[index];
        if (step.verification?.status !== 'passed' || !step.verification.verifiedFiles?.length) continue;
        try {
          await validation.evidence.verifyCurrent(path => {
            controller.signal.throwIfAborted();
            return toolRunner.execute({ action: 'fs.read', args: { path } }, {
              ...readContext, agentId: step.agentId, codex: isCodex(configs.get(step.agentId)), nonInteractive: true
            }, controller.signal);
          });
        } catch (error) {
          step.verification = { ...validation.evidence.snapshot(), status: 'unverified', reason: error.message };
          step.status = 'failed';
          throw error;
        }
      }
      controller.signal.throwIfAborted();
      const finalMessage = this.store.appendMessage(group.id, {
        runId,
        role: 'assistant',
        agentId: finalAgentId,
        content: finalContent,
        kind: partial ? 'partial-answer' : 'final-answer'
      });
      run.status = partial ? 'partial' : 'completed';
      run.finalMessageId = finalMessage.id;
      run.endedAt = new Date().toISOString();
      this.store.saveBoundary(run, null);

      if (!partial && !isCodex(coordinatorConfig) && isActive(coordinator.id) && this.memoryStore && this.memoryStore.data.autoExtract !== false) {
        try {
          const facts = await extractConversationFacts({
            chat: this.directChat,
            usageMeta: usageMeta('memory', coordinator),
            signal: controller.signal,
            runId,
            config: coordinatorConfig,
            source: 'team-run',
            userText: goal,
            assistantText: finalContent
          });
          this.memoryStore.addMany(facts, {
            scope: 'global',
            source: 'auto-run',
            groupId: group.id,
            runId
          });
        } catch {
          // 记忆提取失败不影响主任务结果。
        }
      }

      if (this.usageStore) run.usage = this.usageStore.runTotals(runId);
      this.store.upsertRun(run);
      emit(partial ? 'run-partial' : 'run-completed', {
        runId,
        groupId: group.id,
        run,
        finalMessage
      });
      return partial ? { ok: false, partial: true, runId, finalContent, error: run.error }
       : { ok: true, runId, finalContent };
    } catch (error) {
      if (!started) throw error;
      delete this.store.data.checkpoints[runId];
      if (error?.code === 'TEAM_ARTIFACT_CHANGED') {
        const step = run.steps[error.stepIndex];
        step.status = 'failed';
        step.error = error.message;
        step.verification = { status: 'unverified', reason: error.message };
      }
      const canceled = controller.signal.aborted || ['RUN_CANCELED', 'CHAT_ABORTED'].includes(error?.code);
      run.pauseRequested = false;
      run.status = canceled ? 'canceled' : 'failed';
      if (this.usageStore) run.usage = this.usageStore.runTotals(runId);
      run.error = canceled ? '任务已停止' : (error.message || '团队执行失败');
      run.endedAt = new Date().toISOString();
      this.store.upsertRun(run);

      const systemMessage = this.store.appendMessage(group.id, {
        runId,
        role: 'system',
        content: canceled ? '团队任务已停止。' : `团队任务失败：${run.error}`,
        kind: canceled ? 'canceled' : 'error'
      });

      emit(canceled ? 'run-canceled' : 'run-failed', {
        runId,
        groupId: group.id,
        run,
        message: systemMessage,
        error: canceled ? undefined : run.error
      });
      return { ok: false, runId, canceled, error: run.error };
    } finally {
      releaseWrites?.();
      this.activeRuns.delete(runId);
      if (this.permissionService?.cancelRun) this.permissionService.cancelRun(scopeId, '团队任务已结束');
      else this.permissionService?.clearRunGrants?.(scopeId);
      this.store.finalize();
    }
  }

  async chatWithAgent(payload = {}, emit = () => {}) {
    const groupId = payload.groupId;
    const agentId = payload.agentId;
    const text = String(payload.text || '').trim();
    const runId = payload.runId || null;
    const stepIndex = Number.isInteger(payload.stepIndex) ? payload.stepIndex : null;
    const stepKey = runId && stepIndex !== null ? `${runId}:${stepIndex}` : null;
    if (stepKey && payload.threadKey && stepKey !== payload.threadKey) {
      return { ok: false, error: '会话与任务步骤不匹配，请重新选择成员。' };
    }
    const threadKey = stepKey || payload.threadKey
      || (runId ? `${runId}:${agentId}` : `direct:${agentId}:${Date.now()}`);
    if (this.isThreadActive(threadKey)) return { ok: false, error: '该会话正在回复，请稍后再发送。' };

    const group = this.store.getGroup(groupId);
    if (!group) return { ok: false, error: '工作群不存在。' };
    if (!text) return { ok: false, error: '消息不能为空。' };

    const agent = this.store.getAgent(agentId);
    if (!agent) return { ok: false, error: '成员不存在。' };

    let config;
    try {
      config = this.resolveAgentConfig(agent, payload.modelOverride || null);
    } catch (error) {
      return { ok: false, error: error.message };
    }
    if (!isCodex(config) && !config.apiKey) return { ok: false, error: `成员「${agent.name}」尚未配置可用 API Key。` };
    if (!config.model) return { ok: false, error: `成员「${agent.name}」尚未选择模型。` };

    const run = runId ? this.store.data.runs.find(item => item.id === runId) : null;
    if (runId && (run?.groupId !== group.id || (run.projectId || 'default') !== (group.projectId || 'default'))) {
      return { ok: false, error: '原任务与当前项目不匹配，请新建会话。' };
    }
    const step = stepKey ? run?.steps.find(item => item.index === stepIndex) : null;
    if (stepKey && step?.agentId !== agent.id) {
      return { ok: false, error: '当前步骤的执行成员已变化，请重新选择会话。' };
    }
    this.activeAgentThreads.set(threadKey, { groupId, runId });
    try {
      const binding = groupBinding(group);
      const agentBinding = isCodex(config) && fingerprint(agent);
      if (isCodex(config)) {
        if (agent.enabled === false || !group.memberIds.includes(agent.id)) return { ok: false, error: '该成员未启用或不在当前工作群。' };
        try {
          await this.native.prepare([agent], new Map([[agent.id, config]]), group.runCostLimit || run?.runCostLimit);
        } catch (error) {
          return { ok: false, error: error.message };
        }
        if (this.store.getGroup(group.id) !== group || groupBinding(group) !== binding) {
          return { ok: false, error: '工作群已变化，请重新选择。' };
        }
      }
      return await this.#replyInThread({ group, binding, agent, agentBinding, config, text, runId, run, stepIndex, step, threadKey }, emit);
    } finally {
      this.activeAgentThreads.delete(threadKey);
    }
  }

  async #replyInThread({ group, binding, agent, agentBinding, config, text, runId, run, stepIndex, step, threadKey }, emit) {
    const toolRunner = group.projectId && group.projectId !== 'default' ? await this.toolRunnerFor(group) : this.toolRunner;
    if (this.store.getAgent(agent.id) !== agent || (run && !this.store.data.runs.includes(run))
        || (isCodex(config) && (groupBinding(group) !== binding || agent.enabled === false
          || !group.memberIds.includes(agent.id) || agentBinding !== fingerprint(agent)))) {
      return { ok: false, error: '成员或任务已变化，请重新选择。' };
    }
    const userMessage = this.store.appendMessage(group.id, {
      runId,
      role: 'user',
      agentId: agent.id,
      content: text,
      kind: 'agent-user',
      stepRevision: step?.revision,
      thread: 'agent',
      threadKey,
      stepIndex
    });

    emit('agent-message-started', {
      groupId: group.id,
      runId,
      stepIndex,
      threadKey,
      agentId: agent.id,
      agentName: agent.name,
      userMessage
    });

    const task = String(step?.task || '').trim();
    const session = this.memberSession(agent, `${run?.goal || ''}\n${task}\n${text}`, config, toolRunner);

    const history = this.store.listMessages(group.id)
      .filter(message => message.threadKey === threadKey && (message.stepRevision || 0) === (step?.revision || 0))
      .filter(message => ['agent-user', 'agent-result', 'agent-direct-result'].includes(message.kind))
      .slice(-30)
      .map(message => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: String(message.content || '')
      }));

    const native = isCodex(config);
    const tools = native && memberTools(session.runner, {
      workspace: toolRunner?.workspace, askUser: this.fileTools?.permissions?.askUser
    });
    const systemContent = memberSystemPrompt({
      agent, toolContext: native ? tools.context : toolRunner?.describeContext?.(), contextBlock: session.context,
      modePrompt: '你正在专家团队的独立成员会话中。请直接回应用户的追问、补充要求或修正意见；若需要其他成员协作，说明需要总调度官重新编排，不要冒充其他成员发言。'
    });

    const requestMessages = [
      { role: 'system', content: systemContent },
      ...(task ? [{ role: 'user', content: `你在本次团队任务中的原始分配是：\n${task}` }] : []),
      ...history
    ];

    const emitThreadActivity = (phase, label, toolCall = null) => {
      emit('agent-message-activity', {
        groupId: group.id,
        runId,
        stepIndex,
        threadKey,
        agentId: agent.id,
        agentName: agent.name,
        phase,
        label,
        toolCall: toolCall && {
          action: toolCall.action, status: toolCall.status,
          startedAt: toolCall.startedAt, endedAt: toolCall.endedAt,
          path: toolCall.action.startsWith('fs.') ? traceText(toolCall.path) : undefined
        }
      });
    };

    let content = '';
    try {
      const result = await runToolChat({
        contextBudget: session.budget,
        messages: requestMessages,
        toolRunner: session.runner,
        nativeTools: native,
        maxToolRounds: Math.min(this.maxToolRounds, LONG_TASK_POLICY.toolBatchSize),
        executeContext: {
          codex: native,
          agentName: agent.name,
          groupName: group.name,
          taskId: runId || threadKey,
          runId: runId || undefined,
          agentId: agent.id,
          conversationId: group.id,
          groupId: group.id,
          threadKey,
          stepIndex
        },
        onModelActivity: ({ toolRounds = 0 } = {}) => {
          emitThreadActivity(
            toolRounds > 0 ? 'model-synthesis' : 'model-thinking',
            toolRounds > 0 ? '工具结果已返回，正在整理答复…' : '正在分析问题并生成回复…'
          );
        },
        onToolStart: (action, toolCall) => {
          const label = describeToolAction(action);
          content = `正在请求工具操作：${label}`;
          emitThreadActivity('tool-started', label, toolCall);
          emit('agent-message-delta', {
            groupId: group.id,
            runId,
            stepIndex,
            threadKey,
            agentId: agent.id,
            agentName: agent.name,
            content
          });
        },
        onToolComplete: (action, observation, toolCall) => {
          const label = observation.ok
            ? `已完成工具操作：${describeToolAction(action)}，正在整理结果…`
            : `工具操作未完成：${traceText(observation.error) || traceText(observation.code) || '未知错误'}`;
          content = label;
          emitThreadActivity(observation.ok ? 'tool-completed' : 'tool-failed', label, toolCall);
          emit('agent-message-delta', {
            groupId: group.id,
            runId,
            stepIndex,
            threadKey,
            agentId: agent.id,
            agentName: agent.name,
            content
          });
        },
        callModel: ({ messages: modelMessages, estimatedTokens, reduced, invokeTool }) => this.clientFor(config)(
          config,
          {
            __usageMeta: { source: 'agent-chat', runId, agentId: agent.id, agentName: agent.name, stepIndex },
            ...(native && tools.payload(invokeTool)),
            ...teamRequest(session.budget, modelMessages, estimatedTokens, reduced),
            timeoutMs: this.agentTimeoutMs
          },
          {
            onDelta: (_delta, full) => {
              content = visibleToolChatContent(full);
              emit('agent-message-delta', {
                groupId: group.id,
                runId,
                stepIndex,
                threadKey,
                agentId: agent.id,
                agentName: agent.name,
                content
              });
            }
          }
        )
      });

      content = result.content || content || '成员已完成处理，但未返回文本结果。';
      const saved = this.store.appendMessage(group.id, {
        runId,
        role: 'assistant',
        agentId: agent.id,
        content,
        kind: 'agent-direct-result',
        stepRevision: step?.revision,
        thread: 'agent',
        threadKey,
        stepIndex
      });
      this.store.finalize();

      emit('agent-message-completed', {
        groupId: group.id,
        runId,
        stepIndex,
        threadKey,
        agentId: agent.id,
        agentName: agent.name,
        message: saved,
        content
      });

      return { ok: true, message: saved, content };
    } catch (error) {
      const errorText = error?.message || '成员会话调用失败。';
      const saved = this.store.appendMessage(group.id, {
        runId,
        role: 'system',
        agentId: agent.id,
        content: errorText,
        kind: 'error',
        thread: 'agent',
        threadKey,
        stepIndex
      });
      this.store.finalize();

      emit('agent-message-failed', {
        groupId: group.id,
        runId,
        stepIndex,
        threadKey,
        agentId: agent.id,
        agentName: agent.name,
        message: saved,
        error: errorText
      });
      return { ok: false, error: errorText, message: saved };
    }
  }
}

module.exports = { TeamOrchestrator, visibleModelContent, describeToolCall };

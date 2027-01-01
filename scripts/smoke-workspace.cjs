'use strict';

// 在临时目录构建并加载真实渲染层，所有数据和模型调用均为离线测试用例。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

async function launch() {
  const { build } = await import('vite');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-ui-'));
  try {
    const streaming = process.argv.includes('--stream-bench');
    await build({ build: { outDir: path.join(root, 'renderer') }, logLevel: 'warn',
      plugins: streaming ? [require('./bench-stream.cjs').counter] : [] });
    const env = { ...process.env };
    if (streaming) env.MA_STREAM_BENCH = '1';
    if (process.argv.includes('--history-bench')) env.MA_HISTORY_BENCH = '1';
    if (process.argv.includes('--team-history-bench')) env.MA_TEAM_HISTORY_BENCH = '1';
    if (process.argv.includes('--activity-bench')) env.MA_ACTIVITY_BENCH = '1';
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawnSync(require('electron'), [__filename, ...(process.argv.includes('--codex-catalog') ? ['--codex-catalog'] : []), root], {
      env, stdio: 'inherit', windowsHide: true, timeout: 120000
    });
    if (child.error) throw child.error;
    assert.equal(child.status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function exercise() {
  const { app, ipcMain, BrowserWindow, nativeTheme } = require('electron');
  const root = process.argv.at(-1);
  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  await app.whenReady();
  nativeTheme.themeSource = 'light';
  const { ProjectChatStore, conversationSummary } = require('../src/main/services/project-store');
  const { createProjectRun, startModelStep, startToolStep, completeToolStep, tracePatch, readTrace } =
    require('../src/main/services/project-run-trace');
  const store = new ProjectChatStore(path.join(root, 'test.json'));
  const task = store.createConversation({ mode: 'craft' });
  store.appendMessage(task.id, { role: 'user', mode: 'craft', content: '检查项目目录，整理发布前的验证记录。' });
  const steps = Array.from({ length: 96 }, (_, index) => ({
    id: String(index), round: index + 1, type: 'tool', action: 'fs.read', label: '读取文件 · module-' + index + '.ts',
    args: { path: 'src/modules/module-' + index + '.ts' }, observation: { size: 2460 },
    status: 'completed', durationMs: 15
  }));
  steps.at(-1).observation.content = 'API_KEY=demo-trace-secret\n检查完成';
  const { UsageStore } = require('../src/main/services/usage-store');
  const ledger = new UsageStore(path.join(root, 'usage.json'));
  ledger.updateBudget({ enabled: true, monthlyCostLimit: 10, hardStop: true });
  for (let i = 0; i < 97; i++) ledger.record({
    providerId: 'offline', model: 'offline-model', source: 'project-chat',
    pricing: { input: 2, output: 10, cacheRead: 0.2 },
    usage: { prompt_tokens: 10000, prompt_cache_hit_tokens: 7500, completion_tokens: 1000 }
  });
  store.appendMessage(task.id, { role: 'assistant', content: '已整理检查记录。点击执行记录，可查看每一次文件读取的详细信息。',
    run: { id: 'test-run', startedAt: new Date().toISOString(), durationMs: 22000,
      status: 'completed', model: 'offline-model', mode: 'craft', steps, artifacts: [],
      taskUsage: ledger.summary().totals,
      toolRounds: 96, modelRounds: 97, context: { historyCount: 1, attachmentCount: 1, toolsEnabled: true, toolActions: ['fs.read', 'fs.list', 'fs.write', 'fs.mkdir'],
        diagnostics: { contextWindow: 32768, inputTokens: 26050, outputReserve: 4096, estimatedWindow: true, toolContext: {
        toolRounds: 96, appendedPrefixTokens: 17100, estimatedTokens: 17440, inputTokens: 26050, summarizedRounds: 72,
        originalTokens: 32041, breakdown: { rules: 1500, goal: 140, history: 800, attachments: 2000, tools: 13000 },
        batch: { limit: 96, maxToolRounds: 96, batchSize: 32, reason: 'hard_limit' }
      } } } }
  });
  const empty = store.createConversation({ mode: 'ask', title: '新任务' });
  store.setPinned(empty.id, true);
  const benchmark = process.env.MA_HISTORY_BENCH === '1';
  if (benchmark) {
    store.getConversation(task.id).messages = Array.from({ length: 1000 }, (_, index) => ({
      id: 'history-' + index, createdAt: new Date().toISOString(),
      role: index % 2 ? 'assistant' : 'user', mode: 'ask',
      content: index % 2
        ? `第 ${index + 1} 条消息。**运行检查**\n\n- 已核对项目文件\n- 已完成回归测试\n\n下一步检查发布记录。`
        : `第 ${index + 1} 条消息。请核对本轮变更，并列出下一步计划。`
    }));
  }
  let queue = { revision: 1, requests: [] };
  let response;
  ipcMain.handle('permissions:pending', () => queue);
  ipcMain.handle('permissions:resolve', (event, payload) => {
    response = payload;
    assert.equal(payload.id, queue.requests[0].id);
    queue = { revision: queue.revision + 1, requests: queue.requests.slice(payload.replies?.length || 1) };
    event.sender.send('permissions:pending-changed', queue);
    return { ok: true };
  });
  const settings = {
    model: { model: 'offline-model', apiKeyConfigured: true },
    activeProviderId: 'offline', providers: [{
      id: 'offline', label: '本地测试通道', selectedModel: 'offline-model', apiKeyConfigured: true,
      baseUrl: 'https://offline.invalid', protocol: 'chat', reasoningEffort: 'medium',
      reasoningSupported: true, models: [{ id: 'offline-model', input: 2, output: 10, cacheRead: 0.2, discoveredLimits: { contextWindow: 65536 } }]
    }]
  };
  ipcMain.handle('settings:get', () => settings);
  const { ConfigStore } = require('../src/main/services/config-store');
  const priceStore = new ConfigStore(path.join(root, 'model-settings'));
  await priceStore.saveProvider(settings.providers[0]);
  priceStore.setProviderFetchedModels('offline', [{ id: 'offline-model', context_window: 65536 }]);
  ipcMain.handle('providers:setPricing', (_, input) => {
    const provider = settings.providers.find(item => item.id === input.providerId);
    const result = priceStore.setModelPricing(input);
    provider.models = result.providers.find(item => item.id === input.providerId).models;
    return settings;
  });
  const { applyDesktopSettings } = require('../src/main/services/desktop-settings');
  ipcMain.handle('settings:update', ({ sender }, patch) => {
    settings.ui = { ...settings.ui, ...patch.ui };
    applyDesktopSettings(sender, settings.ui);
    return settings;
  });
  const catalogReads = [];
  const openedUrls = [];
  ipcMain.handle('catalog:list', (_, kind) => {
    catalogReads.push(kind);
    return ['review-note', 'research'].map(name => ({ name, description: '', url: 'https://github.com/example/' + name }));
  });
  ipcMain.handle('shell:openExternal', (_, url) => { openedUrls.push(url); return { ok: true }; });
  const openGate = Promise.withResolvers();
  let directoryRequests = 0;
  ipcMain.handle('skills:openDir', () => ++directoryRequests === 1 ? openGate.promise : { ok: true });
  ipcMain.handle('permissions:openSandbox', () => ({ ok: false, error: '沙箱目录不可用' }));
  ipcMain.handle('app:info', () => ({ userData: root, version: require('../package.json').version }));
  ipcMain.handle('shell:openPath', (_, directory) => {
    assert.equal(directory, root);
    return { ok: false, error: '数据目录不可用' };
  });
  ipcMain.handle('providers:save', (_, input) => {
    const provider = settings.providers.find(item => item.id === input.id);
    provider.models[0].limits = input.limits;
    if (input.apiKey === 'offline-replacement') {
      provider.apiKeyUnavailable = false;
      provider.apiKeyConfigured = true;
    }
    return settings;
  });
  const reads = { usage: 0, bots: 0, team: 0 };
  ipcMain.handle('usage:summary', () => { reads.usage++; return ledger.summary(); });
  let level = 'scoped';
  ipcMain.handle('permissions:get', () => ({ folders: [], level }));
  ipcMain.handle('permissions:setLevel', (_event, input) => {
    level = input.level;
    return { folders: [], level };
  });
  ipcMain.handle('automations:list', () => { reads.bots++; return { rules: [], runs: [], active: [] }; });
  let skillReads = 0;
  ipcMain.handle('skills:list', () => { skillReads++; return []; });
  let autoExtract = false;
  ipcMain.handle('memories:settings', () => ({ autoExtract }));
  ipcMain.handle('memories:auto', (_, { enabled }) => {
    autoExtract = enabled;
    return { autoExtract };
  });
  ipcMain.handle('memories:list', () => [{
    id: 'review', source: 'manual', scope: 'global', updatedAt: new Date().toISOString(),
    content: '发布前核对验收记录。'
  }]);
  let skillSource;
  ipcMain.handle('skills:import', (_event, source) => {
    skillSource = source;
    if (source === 'codex') return { canceled: true, ok: false };
    throw new Error('存在多个技能，请直接选择要导入的技能目录。');
  });
  const member = { id: 'expert', name: '核验成员', role: '校对', tags: [], enabled: true, model: 'offline-model' };
  const roster = [member];
  const group = { id: 'offline', name: '版本验收', projectId: 'default', memberIds: [member.id] };
  const teamRuns = [];
  const teamMessages = [];
  const teamBench = process.env.MA_TEAM_HISTORY_BENCH === '1';
  if (teamBench) require('./bench-team-history.cjs').seed({ group, member, teamRuns, teamMessages });
  const { TeamStore } = require('../src/main/team/team-store');
  const teamStore = new TeamStore(path.join(root, 'team.json'));
  Object.assign(teamStore.data, { agents: roster, groups: [group], messages: { [group.id]: teamMessages }, runs: teamRuns });
  const replies = [];
  ipcMain.handle('team:agent-send', async ({ sender }, input) => {
    const { threadKey, agentId, groupId, stepIndex, runId, text } = input;
    const identity = { threadKey, agentId, groupId, stepIndex, runId };
    const reply = Promise.withResolvers();
    replies.push({ ...input, reply });
    const emit = (type, extra) => sender.send('team:event', {
      ...identity, type: 'agent-message-' + type, agentName: roster.find(agent => agent.id === agentId).name, ...extra
    });
    const append = (kind, role, content) => {
      const message = { ...identity, id: 'msg-' + teamMessages.length, thread: 'agent',
        kind, role, content, createdAt: new Date().toISOString() };
      teamMessages.push(message);
      return message;
    };
    if (text === '模拟拒绝') return reply.promise;
    emit('started', { userMessage: append('agent-user', 'user', text) });
    emit('delta', { content: stepIndex === 0 ? '正在复查质量数据' : '正在逐项核对失败原因' });
    const content = await reply.promise;
    const message = append('agent-direct-result', 'assistant', content);
    emit('completed', { message, content });
    return { ok: true, message, content };
  });
  const teamReply = Promise.withResolvers();
  ipcMain.handle('team:send', async ({ sender }, { groupId, text, runCostLimit }) => {
    const run = { id: 'demo', groupId, goal: text, runCostLimit, steps: [], status: 'running',
      createdAt: new Date().toISOString(), coordinatorId: member.id };
    teamRuns.push(run);
    const emit = type => sender.send('team:event', { type, run, runId: run.id, groupId, usage: run.usage });
    emit('run-started');
    const plan = { phase: 'plan', agentId: member.id, agentName: member.name, model: member.model, calls: 1, totalTokens: 1000,
      pricedCalls: 1, cost: 0.03, cacheReportedCalls: 1, cacheHitRatio: 0.65 };
    const rework = { ...plan, phase: 'rework', cost: 0.01, cacheReportedCalls: 0, cacheHitRatio: null };
    const replan = { ...plan, phase: 'replan', cost: 0.02 };
    const evidence = { ...plan, phase: 'evidence', cost: 0.01 };
    const totals = { calls: 4, cost: 0.07, totalTokens: 4000, pricedCalls: 4, cacheReportedCalls: 3, cacheHitRatio: 0.65 };
    run.usage = { ...totals, reservedCost: 0.1, breakdown: [plan, replan, evidence, rework],
      byModel: [{ ...plan, calls: 3, pricedCalls: 3, cacheReportedCalls: 3, totalTokens: 3000, cost: 0.06, providerId: 'alpha', providerLabel: '主连接' },
        { ...rework, providerId: 'beta', providerLabel: '备用连接' }],
      byMember: [{ ...totals, agentId: member.id, agentName: member.name, models: [member.model], rework }],
      reservations: [0.03, 0.02, 0.05].map((cost, i) => ({
        phase: i === 2 ? 'consult' : 'work', agentId: i === 2 ? 'peer' : member.id,
        agentName: i === 2 ? '协作成员' : member.name, stepIndex: i, priced: true, totalTokens: 1200,
        model: member.model, providerId: i === 2 ? 'beta' : 'alpha', providerLabel: i === 2 ? '备用连接' : '主连接', cost
      })) };
    emit('run-usage');
    await teamReply.promise;
    run.status = 'paused';
    run.usage.reservedCost = 0;
    delete run.usage.reservations;
    run.pauseRequested = false;
    const assignment = { agentId: member.id, task: '核对费用', difficulty: 'simple', routing: {
      model: member.model, reason: '已比较缓存与返工成本', referenceCost: 0.03,
      alternative: { model: 'offline-routine', referenceCost: 0.006,
        estimate: { samples: 3, passed: 0, cost: 0.036, cacheHitRatio: null, reworkCost: 0.03 } }
    } };
    const entries = [
      ['汇总调用费用', [{ action: 'user.ask', decisionId: 1 }, { action: 'fs.write' }]],
      ['整理报告附录', [{ action: 'user.ask', decisionId: 2 }, { action: 'fs.write' }, { action: 'fs.read' }]],
      ['复核月度明细', [{ action: 'user.ask', decisionId: 1, reusedFrom: 0 }]],
      ['核对费用', [{ action: 'fs.read', sourceSteps: [0] }]]
    ];
    const assignments = entries.map(([task], index) => index === 3 ? assignment : { task, agentId: member.id });
    run.plan = { summary: '核对费用', assignments };
    run.steps = entries.map(([, calls], index) => ({
      ...assignments[index], index, status: 'completed', content: '核对完成',
      toolCalls: calls.map(call => ({ ...call, status: 'completed', startedAt: run.createdAt }))
    }));
    emit('run-paused');
    return { ok: false, paused: true, runId: run.id };
  });
  ipcMain.handle('team:pause', (_, { runId }) => {
    assert.equal(runId, teamRuns[0].id);
    teamRuns[0].pauseRequested = true;
    return { ok: true };
  });
  let revisedLayout = '';
  ipcMain.handle('team:decision-preview', (_, { runId, id }) => {
    assert.equal(teamRuns[0].id, runId);
    assert.equal(teamRuns[0].status, 'paused');
    const { decisionImpact } = require('../src/main/team/decisions');
    return { id, stepIndex: id - 1, steps: decisionImpact(teamRuns[0].steps, id),
      version: revisedLayout ? 2 : 1, checkpointKey: 'preview', redoCount: 1,
      fileCount: id === 1 ? 0 : 1,
      refreshCount: id === 1 ? 0 : 1,
      blocked: id === 1 ? '涉及未核实的文件或外部工具，暂不能自动重做。' : null,
      options: id === 1 ? [] : ['单栏排版', '双栏排版'],
      subject: id === 1 ? '费用明细' : '报告附录',
      question: id === 1 ? '按什么周期汇总？' : '采用哪种版式？',
      answer: id === 1 ? '按月汇总' : revisedLayout || '双栏排版' };
  });
  ipcMain.handle('team:decision-revise', (_, { runId, id, checkpointKey, answer }) => {
    assert.equal(teamRuns[0].id, runId);
    assert.equal(teamRuns[0].status, 'paused');
    assert.equal(id, 2);
    assert.equal(checkpointKey, 'preview');
    revisedLayout = answer;
    return { version: 2, requeued: [1] };
  });
  ipcMain.handle('team:resume', ({ sender }, { runId }) => {
    const run = teamRuns[0];
    assert.equal(runId, run.id);
    assert.equal(run.status, 'paused');
    run.status = 'completed';
    teamRuns.push({
      id: 'interrupted', groupId: group.id, goal: '整理版本报告并核对测试结果',
      createdAt: new Date(Date.now() + 1000).toISOString(), status: 'failed', interruptedPhase: 'running',
      steps: [
        { index: 0, task: '整理报告', agentId: member.id, status: 'failed', interruptedPhase: 'work', toolCalls: [
          { action: 'shell.exec', status: 'completed', exitCode: 0, startedAt: run.createdAt },
          { action: 'fs.write', status: 'interrupted', uncertain: true, startedAt: run.createdAt,
            path: 'docs/' + 'report-'.repeat(14) + '.md' }
        ] },
        { index: 1, task: '核对测试结果', agentId: member.id, status: 'skipped', interruptedPhase: 'queued', dependsOn: [0] }
      ]
    });
    sender.send('team:event', { type: 'run-completed', run, runId, groupId: group.id });
    return { ok: true, runId: run.id };
  });
  ipcMain.handle('team:group-save', (_, data) => teamStore.saveGroup(data));
  const teamPages = [];
  let pendingTeamPage;
  ipcMain.handle('team:snapshot', () => { reads.team++; return teamStore.snapshot(); });
  ipcMain.handle('team:delivery', (_, { groupId, runId }) => teamStore.readDelivery(groupId, runId));
  ipcMain.handle('team:messages', async (_, { groupId, threadKey, options }) => {
    const page = teamStore.readMessages(groupId, threadKey, options);
    if (pendingTeamPage && options.beforeId) {
      const pending = pendingTeamPage;
      pendingTeamPage = null;
      await pending.promise;
      return page;
    }
    if (teamBench) teamPages.push({ threadKey, count: page.messages.length, size: bytes(page) });
    return page;
  });
  ipcMain.handle('team:agent-save', (_, data) => teamStore.saveAgent(data));
  ipcMain.handle('team:agent-delete', (_, { id }) => teamStore.deleteAgent(id));
  const server = { id: 'test', command: 'node', args: ['a b'], name: 'test', envConfigured: true };
  ipcMain.handle('mcp:list', () => ({ servers: [server], tools: [], statuses: [] }));
  let saved;
  ipcMain.handle('mcp:save', (_, payload) => {
    saved = payload.server;
    server.enabled = saved.enabled;
    return server;
  });
  const workspace = { id: 'project-test', name: '示例项目', path: path.join(root, '示例项目') };
  const second = { ...workspace, id: 'project-second', path: path.join(root, 'archive', workspace.name) };
  ipcMain.handle('workspaces:list', () => [workspace, second]);
  ipcMain.handle('workspaces:pick', () => workspace);
  const locatedFiles = [];
  ipcMain.handle('workspaces:artifact', (_, input) => { locatedFiles.push(input); });
  const bytes = value => Buffer.byteLength(JSON.stringify(value));
  let listBytes = 0;
  const pages = [];
  let holdPage;
  ipcMain.handle('project-chat:bind', (_, input) => conversationSummary(store.bindProject(input.id, input.projectId)));
  const liveCatalog = process.argv.includes('--codex-catalog');
  const codexCatalog = liveCatalog ? await require('../src/main/adapters/codex-native').listModels() : {
    models: [{ id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', isDefault: true,
      effortOptions: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], defaultReasoningEffort: 'high' },
      { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', isDefault: false, effortOptions: ['minimal', 'high', 'custom'] },
      { id: 'auto', name: 'Auto', isDefault: false }]
  };
  ipcMain.handle('project-chat:codex-models', () => codexCatalog);
  ipcMain.handle('project-chat:create', (_, input) => conversationSummary(store.createConversation(input)));
  ipcMain.handle('project-chat:list', (_, projectId) => {
    const items = store.listConversations(projectId).map(conversationSummary);
    if (benchmark) listBytes = bytes(items);
    return items;
  });
  ipcMain.handle('project-chat:search', (_, text, projectId) => store.searchConversations(text, projectId));
  ipcMain.handle('project-chat:artifacts', (_, text, projectId, offset) => store.searchArtifacts(text, projectId, offset));
  ipcMain.handle('project-chat:messages', async (_, { id, options }) => {
    const result = store.readMessages(id, options);
    if (benchmark) pages.push({ count: result.messages.length, bytes: bytes(result) });
    if (holdPage) await holdPage;
    return result;
  });
  ipcMain.handle('project-chat:update', (_, { id, patch }) => conversationSummary(store.updateConversation(id, patch)));
  let sends = 0;
  let attachmentTimeouts = 0;
  let liveRun;
  const traceReads = [];
  ipcMain.handle('project-chat:trace', (_, { conversationId, assistantMessageId, runId, stepId }) => {
    const run = liveRun?.id === runId ? liveRun : store.getConversation(conversationId).messages
      .find(message => message.id === assistantMessageId)?.run;
    assert.equal(run.id, runId);
    traceReads.push(stepId ?? 'summary');
    return readTrace(run, stepId);
  });
  let showProgress;
  let showWait;
  const resumeGate = Promise.withResolvers();
  let complete;
  const release = new Promise(resolve => { complete = resolve; });
  const streamBench = process.env.MA_STREAM_BENCH === '1';
  let sendText;
  let codexRequest;
  ipcMain.handle('project-chat:send', async (event, payload) => {
    if (payload.providerId === 'codex-native') {
      codexRequest = payload;
      return { ok: true, requestId: payload.requestId };
    }
    if (payload.attachments?.[0]?.part === 2048) {
      attachmentTimeouts++;
      return { ok: false, unsent: true, requestId: payload.requestId, error: '附件读取超时' };
    }
    sends++;
    const { conversationId, requestId, text } = payload;
    if (payload.resumeId) {
      await resumeGate.promise;
      delete store.getConversation(conversationId).checkpoint;
    } else {
      store.appendMessage(conversationId, { role: 'user', content: text });
    }
    const identity = { requestId, conversationId, assistantMessageId: 'live-' + requestId };
    const send = (type, delta, replace = false) => event.sender.send('project-chat:event', { type, ...identity, delta, replace });
    showWait = (wait, overrides) => event.sender.send('project-chat:event', {
      ...identity, type: 'wait-changed', wait, ...overrides
    });
    send('started');
    liveRun = createProjectRun({ ...identity, mode: 'craft', context: {} });
    liveRun.completedRounds = 0;
    event.sender.send('project-chat:event', { ...identity, type: 'run-ready', run: liveRun });
    const publish = type => event.sender.send('project-chat:event', { ...identity, type, patch: tracePatch(liveRun, type) });
    const action = { action: 'fs.read', args: { path: 'private.ts' } };
    function startRead() {
      startToolStep(liveRun, action, { label: '读取文件：private.ts' });
      publish('tool-started');
    }
    showProgress = (completed, limit, phase = 'model') => {
      for (let n = liveRun.modelRounds; n <= completed; n++) {
        if (n > 0) {
          if (liveRun.steps.at(-1).type === 'model') startRead();
          completeToolStep(liveRun, action, { ok: true, content: '结果 ' + n });
          liveRun.completedRounds = n;
          publish('tool-completed');
        }
        liveRun.context.diagnostics = { toolContext: {
          toolRounds: n, estimatedTokens: 17440, inputTokens: 26050, summarizedRounds: 0,
          batch: { limit: Math.min(limit, 32 * (1 + Math.floor(n / 32))), maxToolRounds: 96, batchSize: 32,
            reason: n === 96 ? 'hard_limit' : 'active' }
        } };
        startModelStep(liveRun);
        publish('run-updated');
      }
      if (phase === 'tool') startRead();
      if (phase === 'retry') {
        liveRun.context.diagnostics.toolContext.retry = true;
        publish('run-updated');
      }
    };
    if (streamBench) {
      sendText = (text, replace) => send('delta', text, replace);
    } else {
      send('delta', 'discarded draft', true);
      for (let i = 0; i < 100; i++) send('delta', 'stream-' + i + ' ', i === 0);
    }
    const finalText = await release;
    const result = store.appendMessage(conversationId, { role: 'assistant', content: finalText || 'offline-done' });
    send('done');
    return { ...result, conversation: conversationSummary(result.conversation), ok: true, requestId };
  });
  const win = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, show: false,
    webPreferences: { preload: path.resolve(__dirname, '../src/preload/preload.js'), sandbox: true,
      nodeIntegration: false, contextIsolation: true, offscreen: true, backgroundThrottling: false }
  });
  win.webContents.on('render-process-gone', (_, details) => console.error('Renderer exited', details));
  win.webContents.on('console-message', event => {
    if (event.level === 'error') console.error(event.message.slice(0, 220));
  });
  const js = code => win.webContents.executeJavaScript(code);
  const settle = () => js('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))');
  const click = async selector => {
    await js('document.querySelector(' + JSON.stringify(selector) + ').click()');
    await settle();
  };
  const fill = async (selector, value) => {
    await js(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value').set.call(element, ${JSON.stringify(value)});
      element.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await settle();
  };
  const waitFor = async expression => {
    const end = Date.now() + 4500;
    while (!await js(expression)) {
      if (Date.now() > end) throw Error('等待界面超时 ' + expression);
      await settle();
    }
  };
  const switchProject = async (id, count) => {
    await js(`(() => {
      const select = document.querySelector('.task-scope select');
      select.value = ${JSON.stringify(id)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await waitFor(`document.querySelector('.task-scope select').value === ${JSON.stringify(id)}
      && document.querySelectorAll('.task-row').length === ${count}
      && !document.querySelector('.new-task').disabled`);
    await settle();
  };
  const inspect = async name => {
    await settle();
    await js('Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished)).then(() => true)');
    await settle();
    if (process.env.MA_UI_PREVIEWS) {
      await win.webContents.capturePage();
      await new Promise(resolve => setTimeout(resolve, 250));
      const screenshot = (await win.webContents.capturePage()).resize({ width: win.getContentSize()[0] });
      fs.writeFileSync(path.join(process.env.MA_UI_PREVIEWS, name + '.png'), screenshot.toPNG());
    }
    const overflow = await js(`[...document.querySelectorAll('.dock,.route-layer.active,.route-layer.active > .page-scroll,.task-workspace,.task-column,.task-composer,.task-inspector,.message-scroll,.task-header,.workspace-dialog,.team-editor,.team-editor-body,.roster-list,.workspace-field,.team-runs-history-scroll,.run-interruption,.run-interruption code,.execution-graph,.graph-steps,.graph-detail,.team-agent-thread,.team-agent-thread-body,.team-agent-thread .composer-bar')]
      .filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1).map(e => [e.className, e.scrollWidth - e.clientWidth])`);
    assert.deepEqual(overflow, [], name + ' 横向溢出 ' + overflow);
    console.log('Layout OK', name);
  };
  const resize = async (selector, key, shiftKey = false) => {
    const target = `document.querySelector(${JSON.stringify(selector)})`;
    await js(`${target}.focus(); ${target}.dispatchEvent(new KeyboardEvent('keydown', {
      key: ${JSON.stringify(key)}, shiftKey: ${shiftKey}, bubbles: true, cancelable: true
    }))`);
    await settle();
    return js(`Number(${target}.getAttribute('aria-valuenow'))`);
  };
  await win.loadFile(path.join(root, 'renderer/index.html'));
  await waitFor('document.querySelectorAll(".task-row").length === 2');
  await waitFor('document.documentElement.dataset.theme === "light"');
  if (process.env.MA_ACTIVITY_BENCH === '1') {
    await require('./bench-activity.cjs')({ win, js, click, fill, waitFor, settle, reads, group, member, teamRuns, teamStore });
    teamStore.finalize();
    store.finalize();
    return;
  }
  if (!streamBench && !teamBench) {
    queue = { revision: 2, requests: [{ kind: 'question', id: 'decision', context: {},
      title: '撰写专家 · 团队内同一对象共享', subject: '报告正文',
      reason: '要保留哪些内容？', options: ['结论和关键数据', '完整分析过程'] }] };
    win.webContents.send('permissions:pending-changed', queue);
    await waitFor('!!document.querySelector(".task-question[open]")');
    assert.equal(await js('document.querySelector("#question-title").textContent'), '报告正文 · 要保留哪些内容？');
    await inspect('task-question');
    await click('.task-question label:nth-child(2)');
    await js('document.querySelector(".task-question textarea").focus()');
    await fill('.task-question textarea', '仅保留结论');
    await click('.task-question .primary');
    await waitFor('!document.querySelector(".task-question")');
    assert.deepEqual(response, { id: 'decision', approved: true, answer: '仅保留结论' });
    const body = { id: 'body', kind: 'question', context: {}, subject: '报告正文', title: '撰写专家',
      reason: '采用哪种版式？', options: ['单栏', '双栏'] };
    queue = { revision: 4, requests: [body] };
    win.webContents.send('permissions:pending-changed', queue);
    await waitFor('document.querySelector("#question-title")?.textContent.includes("采用哪种版式")');
    await click('.task-question label:nth-child(2)');
    const origin = { codex: true, groupId: 'team', groupName: '研发组', runId: 'r1',
      agentId: 'dev', agentName: '开发成员', stepIndex: 0 };
    queue = { revision: 5, questionCount: 2, requests: [body,
      { ...body, id: 'appendix', subject: '数据附表', context: origin, title: '团队内同一对象共享', options: ['横向', '纵向'] },
      { id: 'approval', kind: 'file', operation: 'write', reason: '独立写入授权', context: origin,
        allowSession: false, allowRun: false, targetPath: 'project/src/app.ts',
        preview: { before: 0, after: 10, rows: [{ sign: '+', line: 1, text: 'export {}', ending: 'LF' }] } },
      { id: 'verify', kind: 'command', reason: '本机运行', command: 'npm test', cwd: 'project',
        context: { ...origin, agentId: 'qa', agentName: '测试成员', stepIndex: 1 }, allowSession: false, allowRun: false }] };
    win.webContents.send('permissions:pending-changed', queue);
    await waitFor('document.querySelectorAll(".question-list section").length === 2');
    assert.equal(await js('document.querySelector(".task-question .primary").disabled'), true);
    assert.equal(await js('document.querySelector(".question-list input[name=body]:checked").parentElement.textContent'), '双栏');
    assert.equal(await js('document.querySelector(".task-question").textContent.includes("独立写入授权")'), false);
    assert.ok(await js('document.querySelector(".task-question").textContent.includes("研发组 · 开发成员 · 步骤 1")'));
    await click('.question-list section:last-child label:last-of-type');
    await fill('.question-list textarea', '按表格宽度调整');
    await click('.question-list section:first-child label:first-child');
    await inspect('team-questions');
    await click('.task-question .primary');
    await waitFor('!document.querySelector(".task-question")');
    assert.deepEqual(response, { id: 'body', approved: true,
      replies: [{ id: 'body', choice: 0 }, { id: 'appendix', answer: '按表格宽度调整' }] });
    await waitFor('document.activeElement.matches("dialog.permission-modal .danger-button")');
    assert.equal(await js('document.querySelector("#permission-origin").textContent'), '研发组 · 开发成员 · 步骤 1');
    assert.equal(await js('document.querySelector(".write-preview code").textContent'), 'export {}');
    assert.equal(await js('document.querySelectorAll(".permission-modal footer button").length'), 2);
    await inspect('team-codex-write');
    await click('.permission-modal .primary');
    await waitFor('document.querySelector("#permission-origin")?.textContent === "研发组 · 测试成员 · 步骤 2"');
    assert.equal(response.id, 'approval');
    assert.equal(response.approved, true);
    assert.equal(response.remember, 'once');
    await waitFor('document.activeElement.matches("dialog.permission-modal .danger-button")');
    assert.equal(await js('document.querySelector(".permission-request-path code").textContent'), 'npm test');
    assert.equal(await js('document.querySelectorAll(".permission-modal footer button").length'), 2);
    await inspect('team-codex-command');
    await click('.permission-modal .danger-button');
    await waitFor('!document.querySelector(".permission-modal")');
    assert.equal(response.id, 'verify');
    assert.equal(response.approved, false);
    queue = { revision: queue.revision + 1, requests: [{ id: 'command-review', kind: 'command', risk: 'high',
      reason: '需要确认命令的影响范围。', command: 'npm run deploy', cwd: 'project', context: {}, allowSession: false }] };
    win.webContents.send('permissions:pending-changed', queue);
    await waitFor('document.activeElement.matches("dialog.permission-modal .danger-button")');
    assert.equal(await js('document.querySelectorAll(".permission-modal footer button").length'), 2);
    await inspect('permission-command');
    await js('document.querySelector(".permission-modal").requestClose()');
    await waitFor('!document.querySelector(".permission-modal")');
    assert.equal(response.id, 'command-review');
    assert.equal(response.approved, false);
    queue = { revision: queue.revision + 1, requests: [{ id: 'file-review', kind: 'file', operation: 'write', risk: 'high',
      reason: '修改项目配置需要单次确认。', targetPath: 'project/.vscode/settings.json', context: {}, allowSession: false,
      preview: { before: 38, after: 37, rows: [
        { sign: '-', line: 2, text: '  "editor.formatOnSave": false', ending: 'LF' },
        { sign: '+', line: 2, text: '  "editor.formatOnSave": true', ending: 'LF' }
      ] } }] };
    win.webContents.send('permissions:pending-changed', queue);
    await waitFor('document.activeElement.matches("dialog.permission-modal .danger-button")');
    assert.equal(await js('document.querySelector(".permission-modal .danger-badge").textContent'), '高风险操作 · 写入');
    assert.equal(await js('document.querySelectorAll(".permission-modal footer button").length'), 2);
    assert.equal(await js('document.querySelectorAll(".write-preview code").length'), 2);
    await inspect('permission-file');
    await click('.permission-modal .primary');
    await waitFor('!document.querySelector(".permission-modal")');
    assert.equal(response.id, 'file-review');
    assert.equal(response.approved, true);
    assert.equal(response.remember, 'once');
    queue = { revision: queue.revision + 1, requests: [{ id: 'codex-choice', kind: 'question', title: 'codex 提问',
      reason: '交付文档用哪种格式？', options: ['Markdown', 'Word'], context: {},
      presentation: { explicit: true, descriptions: ['便于版本管理', '适合团队审阅'] } }] };
    win.webContents.send('permissions:pending-changed', queue);
    await waitFor('!!document.querySelector(".task-question[open]")');
    assert.equal(await js('document.querySelector(".task-question .primary").disabled'), true);
    await click('.task-question label:nth-child(2)');
    await inspect('codex-question');
    await click('.task-question .primary');
    await waitFor('!document.querySelector(".task-question")');
    assert.deepEqual(response, { id: 'codex-choice', approved: true, choice: 1 });
  }
  if (streamBench) {
    await require('./bench-stream.cjs').measure({
      win, js, settle, waitFor, fill, click, complete, send: (...args) => sendText(...args)
    });
    store.finalize();
    return;
  }
  if (teamBench) {
    const summary = bytes(teamStore.snapshot());
    const oldSize = bytes({ agents: roster, groups: [group], runs: teamRuns, messages: teamStore.data.messages });
    assert.equal(teamPages.length, 0);
    await require('./bench-team-history.cjs').measure({
      win, js, waitFor, click, settle, pages: teamPages,
      holdEarlier: () => {
        pendingTeamPage = Promise.withResolvers();
        return pendingTeamPage.resolve;
      },
      appendReply: () => teamStore.appendMessage(group.id, {
        thread: 'agent', threadKey: 'offline-long:0', kind: 'agent-direct-result', role: 'assistant', content: '后台结果已保存'
      })
    });
    teamStore.finalize();
    const initial = summary + teamPages[0].size;
    assert.ok(initial < oldSize);
    console.log('Team JSON bytes', { oldSize, summary, first: teamPages[0].size,
      initial, both: initial + teamPages[1].size });
    store.finalize();
    return;
  }
  const lensCount = 'document.querySelectorAll("filter[id^=lg-filter-]").length';
  if (benchmark) {
    assert.equal(pages.length, 0, '空任务不应加载其他任务的消息');
    const inspector = win.webContents.debugger;
    inspector.attach();
    await inspector.sendCommand('Performance.enable');
    const switchTask = () => js(`(async () => {
      const start = performance.now();
      const opening = !document.querySelector('.message-list .message');
      document.querySelector('.task-row:not(.selected) .task-link').click();
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      while (opening && !document.querySelector('.message-list .message')) {
        if (performance.now() - start > 3000) throw Error('等待当前任务消息超时');
        await new Promise(done => requestAnimationFrame(done));
      }
      return Math.round((performance.now() - start) * 10) / 10;
    })()`);
    const sampleSwitches = async () => {
      const samples = [];
      for (let i = 0; i < 5; i++) {
        if (i) await switchTask();
        samples.push(await switchTask());
        assert.ok(await js('document.querySelector(".message-list").textContent.includes("第 1000 条消息")'));
      }
      return samples;
    };
    const samples = await sampleSwitches();
    await inspector.sendCommand('HeapProfiler.collectGarbage');
    const { metrics } = await inspector.sendCommand('Performance.getMetrics');
    const heap = metrics.find(metric => metric.name === 'JSHeapUsedSize').value;
    const mounted = await js('document.querySelectorAll(".message-list .message").length');
    const fullBytes = bytes(store.listConversations());
    const pageBytes = pages[0].bytes;
    assert.ok(pages.every(page => page.count === 60));
    assert.ok(listBytes + pageBytes < fullBytes / 10);
    console.log('History benchmark', JSON.stringify({ total: 1000, mounted, samples, fullBytes, listBytes, pageBytes,
      medianMs: [...samples].sort((a, b) => a - b)[2], heapMiB: +(heap / 1048576).toFixed(2) }));
    assert.equal(mounted, 60);
    // 同一个窗口交叉测量，隔离首次挂载和机器负载变化的影响。
    const timings = { glass: [], opaque: [] };
    for (const mode of ['glass', 'opaque', 'opaque', 'glass']) {
      await switchTask();
      await inspector.sendCommand('Emulation.setEmulatedMedia', { features: [
        { name: 'prefers-reduced-transparency', value: mode === 'opaque' ? 'reduce' : 'no-preference' }
      ] });
      await waitFor(lensCount + (mode === 'opaque' ? ' === 0' : ' === 1'));
      await settle();
      timings[mode].push(...await sampleSwitches());
    }
    inspector.detach();
    for (const [mode, values] of Object.entries(timings)) {
      const sorted = [...values].sort((a, b) => a - b);
      const mid = sorted.length / 2;
      console.log('History materials', JSON.stringify({ mode, samples: values,
        medianMs: +((sorted[mid - 1] + sorted[mid]) / 2).toFixed(2) }));
    }
    await fill('.task-search input', '第 1 条消息');
    await waitFor('document.querySelectorAll(".task-row").length === 1');
    await fill('.task-search input', '');
    await js('document.querySelector(".message-scroll").scrollTop = 0');
    await settle();
    const firstTop = await js('document.querySelector(".message-list .message").getBoundingClientRect().top');
    await click('.history-earlier button');
    await waitFor('document.querySelectorAll(".message-list .message").length === 120');
    assert.equal(pages.at(-1).count, 60);
    const oldTop = await js('document.querySelectorAll(".message-list .message")[60].getBoundingClientRect().top');
    assert.ok(Math.abs(firstTop - oldTop) <= 2, JSON.stringify({ firstTop, oldTop }));
    await switchTask();
    await switchTask();
    await waitFor('document.querySelectorAll(".message-list .message").length === 120');
    await settle();
    const restored = await js('document.querySelectorAll(".message-list .message")[60].getBoundingClientRect().top');
    assert.ok(Math.abs(restored - firstTop) <= 2, JSON.stringify({ restored, firstTop }));
    await js('document.querySelector(".history-earlier button:last-child").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))');
    await click('.history-earlier button:last-child');
    await waitFor('document.querySelectorAll(".message-list .message").length === 1000');
    assert.equal(pages.at(-1).count, 880);
    assert.ok(await js('document.querySelector(".message-list .message").textContent.includes("第 1 条消息")'));
    await js('document.querySelector(".message-scroll").scrollTop = document.querySelector(".message-scroll").scrollHeight');
    await settle();
    await settle();
    const remaining = await js('(() => { const el = document.querySelector(".message-scroll"); return el.scrollHeight - el.clientHeight - el.scrollTop; })()');
    assert.ok(remaining <= 2, '未回到底部，剩余 ' + remaining + ' px');
    await switchTask();
    await switchTask();
    assert.equal(await js('document.querySelectorAll(".message-list .message").length'), 60);
    let releasePage;
    holdPage = new Promise(resolve => { releasePage = resolve; });
    await click('.history-earlier button');
    await waitFor('document.querySelector(".history-earlier button").disabled');
    await click('.task-row:not(.selected) .task-link');
    releasePage();
    holdPage = null;
    await settle();
    assert.equal(await js('document.querySelectorAll(".message-list .message").length'), 0);
    await switchTask();
    assert.equal(await js('document.querySelectorAll(".message-list .message").length'), 60);
    console.log('History search, prepend, restore, full transcript, return to latest and late response isolation OK');
    store.finalize();
    return;
  }
  await inspect('workspace-light');
  assert.ok(await js('document.querySelector(".task-welcome .workspace-toggle")?.offsetWidth > 0'));
  assert.equal(await js('document.querySelectorAll(".workspace-toggle").length'), 1);
  assert.equal(await js('document.querySelector(".task-composer textarea").placeholder'), '输入问题');
  const assertSelection = async () => {
    await waitFor('document.querySelector(".dock-selection").getAnimations().length === 0');
    assert.ok(await js(`(() => {
      const marker = document.querySelector('.dock-selection').getBoundingClientRect();
      const current = document.querySelector('.dock-item[aria-current=page]').getBoundingClientRect();
      return ['left', 'top', 'width', 'height'].every(key => Math.abs(marker[key] - current[key]) < 1);
    })()`), '导航选中条应与当前链接对齐');
  };
  await assertSelection();
  assert.equal(await js(lensCount), 1);
  const shortcut = key => js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    ctrlKey: true, key: ${JSON.stringify(key)}, bubbles: true, cancelable: true
  }))`);
  const moveFocus = async key => {
    await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
      key: ${JSON.stringify(key)}, bubbles: true, cancelable: true
    }))`);
    await settle();
  };
  const jump = async term => {
    await shortcut('k');
    await waitFor('document.activeElement.matches(".quick-access input")');
    await fill('.quick-access input', term);
    await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',bubbles:true}))");
    await waitFor('!document.querySelector(".quick-access")');
  };
  assert.equal(await js('document.querySelectorAll(".dock-items").length'), 2);
  await js('document.querySelector(".task-composer textarea").focus()');
  await shortcut('k');
  await waitFor('document.activeElement.matches(".quick-access input")');
  await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown',bubbles:true}))");
  await waitFor('document.activeElement.getAttribute("aria-activedescendant") === "jump-1"');
  await inspect('dock-quick-access');
  await moveFocus('End');
  assert.ok(await js('document.querySelector("#quick-list").lastElementChild.matches("[aria-selected=true]")'));
  await moveFocus('Home');
  assert.equal(await js('document.activeElement.getAttribute("aria-activedescendant")'), 'jump-0');
  await fill('.quick-access input', 'MCP');
  assert.equal(await js('document.querySelector("#quick-list [aria-selected=true] span").innerText'), 'MCP 服务');
  await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter',isComposing:true,bubbles:true}))");
  await shortcut('Enter');
  await inspect('dock-quick-search');
  await js('document.querySelector(".quick-access").requestClose()');
  await waitFor('document.activeElement.matches(".task-composer textarea")');
  await js('document.querySelector(".dock-items .dock-item").focus()');
  await moveFocus('ArrowDown');
  assert.ok(await js('document.activeElement.hash === "#/team" && location.hash === "#/projects"'));
  await js('document.querySelector(".task-composer textarea").focus()');
  assert.equal(await js('document.querySelector("filter[id^=lg-filter-]").getAttribute("color-interpolation-filters")'), 'sRGB');
  assert.match(await js('getComputedStyle(document.querySelector(".dock-selection")).backdropFilter'), /lg-filter-/);
  await require('./smoke-attachments.cjs')({ root, js, click, fill, waitFor, inspect });
  assert.equal(attachmentTimeouts, 1);
  assert.equal(sends, 0);
  const sidebar = '.dock .column-resizer';
  assert.equal(await resize(sidebar, 'ArrowRight'), 274);
  assert.equal(await js('document.querySelector(".dock").offsetWidth'), 274);
  assert.equal(await resize(sidebar, 'ArrowLeft', true), 273);
  assert.equal(await resize(sidebar, 'Home'), 224);
  assert.equal(await resize(sidebar, 'Enter'), 264);
  assert.equal(await js('document.querySelector(".task-inspector").hidden'), true);
  await click('.dock-brand button');
  assert.equal(await js('document.querySelector("#task-history").hidden'), true);
  await inspect('workspace-compact');
  await assertSelection();
  await click('.dock-brand button');
  await click('.selected .task-more');
  await js('document.querySelector(".task-actions button").focus()');
  const escape = () => js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  await escape();
  assert.ok(await js('document.activeElement.matches(".selected .task-more")'));
  await click('.selected .task-more');
  await click('.task-actions button:nth-child(2)');
  await waitFor('document.activeElement.matches("dialog[open] input")');
  await shortcut('k');
  assert.ok(await js('!document.querySelector(".quick-access")'));
  await js("document.querySelector('dialog').dispatchEvent(new Event('cancel', { cancelable: true }))");
  await waitFor('document.activeElement.matches(".selected .task-more")');
  await click('.add-menu-trigger');
  await js('document.querySelector(".add-menu-popover button").focus()');
  assert.equal(await js(lensCount), 2);
  await inspect('workspace-attachments');
  await escape();
  assert.ok(await js('document.activeElement.matches(".add-menu-trigger")'));
  await waitFor(lensCount + ' === 1');
  const changeChoice = async (selector, value) => {
    await js(`(() => {
      const select = document.querySelector(${JSON.stringify(selector)});
      select.value = ${JSON.stringify(value)};
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await settle();
  };
  assert.equal(await js('document.querySelectorAll(".dock:not([hidden]) .dock-item").length'), 4);
  await changeChoice('.task-mode select', 'plan');
  await waitFor('document.querySelector(".task-composer textarea").placeholder === "描述目标与约束"');
  await changeChoice('.task-mode select', 'craft');
  await waitFor('document.querySelector(".task-mode").dataset.mode === "craft"');
  assert.equal(await js('document.querySelector(".task-composer textarea").placeholder'), '描述要完成的任务');
  assert.ok(await js('document.querySelector(".composer-mode-row > span").innerText.includes("授权")'));
  await inspect('conversation-execute');
  const inspectPicker = async (selector, name, option) => {
    const control = 'document.querySelector(' + JSON.stringify(selector) + ')';
    const mouse = win.webContents.debugger;
    mouse.attach();
    const press = async expression => {
      const [x, y] = await js(`(() => {
        const box = ${expression}.getBoundingClientRect();
        return [box.left + box.width / 2, box.top + box.height / 2];
      })()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await mouse.sendCommand('Input.dispatchMouseEvent', { type, button: 'left', x, y, clickCount: 1 });
      }
    };
    try {
      assert.equal(await js(`getComputedStyle(${control}).appearance`), 'base-select');
      await press(control);
      await waitFor(`${control}.matches(':open')`);
      await inspect(name);
      await press(`${control}.querySelector('${option}')`);
      await waitFor(`!${control}.matches(':open')`);
    } finally {
      mouse.detach();
    }
  };
  await inspectPicker('.task-mode select', 'conversation-mode-picker', 'option[value=ask]');
  await waitFor('document.querySelector(".task-mode").dataset.mode === "ask"');
  await inspectPicker('.composer-model-controls select[aria-label="选择模型"]', 'conversation-model-picker', 'option:checked');
  const providerPicker = '.composer-model-controls select[aria-label="选择模型供应商"]';
  const modelPicker = '.composer-model-controls select[aria-label="选择模型"]';
  const effortPicker = '.composer-model-controls select[aria-label="推理强度"]';
  const effortControl = 'document.querySelector(' + JSON.stringify(effortPicker) + ')';
  await changeChoice(providerPicker, 'codex-native');
  const defaultModel = codexCatalog.models.find(item => item.isDefault);
  const otherModel = codexCatalog.models.find(item => !item.isDefault);
  const pickedName = 'document.querySelector(\'.composer-model-controls [aria-label="选择模型"]\').selectedOptions[0]?.textContent';
  await waitFor(pickedName + ' === ' + JSON.stringify(defaultModel.name));
  assert.equal(await js('document.querySelector(\'.composer-model-controls [aria-label="选择模型供应商"]\').selectedOptions[0].textContent'), 'codex');
  const checkEfforts = async model => {
    await waitFor(pickedName + ' === ' + JSON.stringify(model.name));
    if (!model.effortOptions?.length) {
      assert.ok(!await js(effortControl));
      return;
    }
    const expected = model.defaultReasoningEffort ? model.effortOptions : ['', ...model.effortOptions];
    assert.deepEqual(await js(`Array.from(${effortControl}.options, option => option.value)`), expected, model.id);
    assert.equal(await js(effortControl + '.value'), model.defaultReasoningEffort ?? '', model.id);
  };
  await checkEfforts(defaultModel);
  const chosenEffort = defaultModel.effortOptions?.find(value => value !== defaultModel.defaultReasoningEffort);
  assert.ok(chosenEffort, '默认模型需支持一个可切换档位');
  await inspectPicker(effortPicker, 'conversation-codex-effort', 'option[value="' + chosenEffort + '"]');
  const chosen = effortControl + '?.value === ' + JSON.stringify(chosenEffort);
  await waitFor(chosen);
  assert.equal(store.getConversation(empty.id).codexEffort, chosenEffort);
  await click('.task-row:not(.selected) .task-link');
  await waitFor('document.querySelector(".task-mode").dataset.mode === "craft"');
  await click('.task-row:not(.selected) .task-link');
  await waitFor(chosen);
  await fill('.task-composer textarea', '仅检查发送参数');
  await click('.task-composer .send-button');
  await waitFor('!document.querySelector(".task-composer textarea").value');
  assert.equal(codexRequest?.model, defaultModel.id);
  assert.equal(codexRequest?.codexEffort, chosenEffort);
  assert.ok(!('reasoningEffort' in codexRequest));
  for (const model of codexCatalog.models.filter(item => item.id !== defaultModel.id)) {
    await changeChoice(modelPicker, model.id);
    await checkEfforts(model);
  }
  await changeChoice(modelPicker, defaultModel.id);
  await checkEfforts(defaultModel);
  console.log('codex model efforts and conversation restore OK', codexCatalog.models.length);
  assert.ok(!await js('document.querySelector(".task-mode option[value=craft]").disabled'));
  await changeChoice('.task-mode select', 'craft');
  await waitFor('document.querySelector(".composer-mode-row").innerText.includes("请先选择项目目录")');
  await fill('.task-composer textarea', '等待目录');
  assert.ok(await js('document.querySelector(".task-composer .send-button").disabled'));
  await inspect('codex-execution-unbound');
  await fill('.task-composer textarea', '');
  await changeChoice('.task-mode select', 'ask');
  await changeChoice(modelPicker, otherModel.id);
  await waitFor(pickedName + ' === ' + JSON.stringify(otherModel.name));
  if (!liveCatalog) {
    await changeChoice(effortPicker, 'custom');
    await waitFor(effortControl + '?.value === "custom"');
  }
  await inspect('conversation-codex-native');
  await inspectPicker(modelPicker, 'conversation-codex-list', 'option:checked');
  await click('.dock-item[href="#/settings"]');
  await click('[data-section=providers]');
  await click('.codex-provider');
  await waitFor('!!document.querySelector(".codex-choices input")');
  if (!liveCatalog) {
    delete otherModel.effortOptions;
    await click('.models-detail:has(.codex-choices) button.secondary');
  }
  await js('Array.from(document.querySelectorAll(".codex-choices input")).find(el => el.value === ' + JSON.stringify(otherModel.id) + ').click()');
  await click('.settings-back');
  await waitFor(pickedName + ' === "请重新选择模型"');
  assert.ok(!await js('Array.from(document.querySelectorAll(\'.composer-model-controls [aria-label="选择模型"] option\')).some(el => el.value === ' + JSON.stringify(otherModel.id) + ')'));
  await click('.composer-mode-row .link-button');
  await waitFor('!!document.querySelector(".codex-choices input:not(:checked)")');
  await click('.codex-choices input:not(:checked)');
  await click('.settings-back');
  await waitFor(pickedName + ' === ' + JSON.stringify(otherModel.name));
  if (!liveCatalog) {
    await fill('.task-composer textarea', '档位失效');
    await waitFor(effortControl + '?.getAttribute("aria-invalid") === "true"');
    assert.ok(await js('document.querySelector(".task-composer .send-button").disabled'));
    await changeChoice(effortPicker, '');
    await waitFor('!document.querySelector(".task-composer .send-button").disabled');
    assert.equal(store.getConversation(empty.id).codexEffort, null);
    assert.ok(!await js(effortControl));
    await fill('.task-composer textarea', '');
  }
  await changeChoice(providerPicker, 'offline');
  await waitFor('document.querySelector(\'.composer-model-controls [aria-label="选择模型"]\').value === "offline-model"');
  assert.ok(!await js('document.querySelector(".task-mode option[value=craft]").disabled'));
  console.log('Sidebar, focus return, mode switch and reverse OK');
  await click('.task-starters button');
  const editorHeight = () => js('document.querySelector(".task-composer textarea").clientHeight');
  const firstHeight = await editorHeight();
  await click('.task-starters button');
  await click('.task-starters button');
  await click('.task-starters button');
  assert.ok((await editorHeight()) > firstHeight, '多行输入应自动增高');
  const draft = await js('document.activeElement.value');
  assert.ok(draft.includes('核心结论'));
  const enter = composing => js(`document.querySelector('.task-composer textarea').dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', bubbles: true, cancelable: true, isComposing: ${composing}
  }))`);
  await enter(true);
  await settle();
  assert.equal(sends, 0);
  await click('.task-row:not(.selected) .task-link');
  await waitFor('!!document.querySelector(".trace-disclosure")');
  await waitFor('document.querySelectorAll(".project-step").length === 10');
  assert.deepEqual(traceReads, ['summary']);
  assert.ok(await js('!document.body.innerText.includes("module-95.ts")'));
  nativeTheme.themeSource = 'dark';
  await waitFor('document.documentElement.dataset.theme === "dark"');
  await waitFor('document.querySelector(".task-inspector").innerText.includes("75.0%")');
  assert.equal(await js('document.querySelector(".craft-progress progress").value'), 96);
  assert.ok(await js('document.querySelector(".craft-progress").innerText.includes("轮数已用完")'));
  await inspect('workspace-trace');
  await inspectPicker('.task-mode select', 'conversation-mode-dark', 'option:checked');
  await click('.trace-disclosure button');
  assert.equal(await js('document.querySelectorAll(".message-list .project-step").length'), 10);
  assert.deepEqual(traceReads, ['summary']);
  await click('.message-list .project-tool-step summary');
  await waitFor('document.querySelector(".message-list .project-tool-step").innerText.includes("module-95.ts")');
  await click('.inspector-panel .project-tool-step summary');
  await waitFor('document.querySelector(".inspector-panel .project-tool-step pre")?.innerText.includes("2460")');
  assert.deepEqual(traceReads, ['summary', '95']);
  assert.equal(await js('document.querySelectorAll(".project-tool-step pre").length'), 2);
  assert.ok(await js('document.body.innerText.includes("[已隐藏]") && !document.body.innerText.includes("demo-trace-secret")'));
  await inspect('workspace-step');
  await click('.trace-disclosure button');
  await click('.inspector-panel .project-tool-step summary');
  await waitFor('!document.querySelector(".project-tool-step pre")');
  await settle();
  await click('.inspector-panel .project-tool-step summary');
  await waitFor('document.querySelector(".inspector-panel .project-tool-step pre")?.innerText.includes("检查完成")');
  assert.deepEqual(traceReads, ['summary', '95', '95']);
  await jump('模型连接');
  await waitFor('!document.querySelector(".project-tool-step pre")');
  await click('.settings-back');
  await waitFor('!!document.querySelector(".inspector-panel .project-tool-step:not([open])")');
  assert.equal(await js('document.querySelectorAll(".project-tool-step[open]").length'), 0);
  console.log('Masked tool details, concurrent reuse, close and route cleanup OK');
  await click('.inspector-panel .full-width-secondary');
  assert.equal(await js('document.querySelectorAll(".project-step").length'), 30);
  win.setContentSize(1120, 720);
  await waitFor('window.innerWidth === 1120');
  await click('.inspector-tabs button:nth-child(2)');
  await waitFor('document.body.innerText.includes("32,768 Tokens")');
  await waitFor('document.body.innerText.includes("沿用前缀")');
  await inspect('workspace-narrow');
  assert.ok(await js('!document.querySelector(".context-usage").open'));
  await click('.context-usage summary');
  assert.deepEqual(await js('[...document.querySelectorAll(".context-usage progress")].map(el => el.value)'), [1500, 140, 800, 2000, 13000]);
  assert.ok(await js('document.querySelector(".context-usage").innerText.includes("32,041 → 17,440")'));
  await js('document.querySelector(".context-usage").scrollIntoView({block:"nearest"})');
  await inspect('context-usage');
  await click('.context-usage summary');
  await assertSelection();
  const details = '.task-workspace .column-resizer.right';
  assert.equal(await resize(details, 'ArrowRight'), 322);
  assert.equal(await js('document.querySelector(".task-inspector").offsetWidth'), 322);
  assert.equal(await resize(details, 'End'), 336);
  assert.equal(await resize(details, 'ArrowLeft'), 336);
  assert.equal(await resize(details, 'Enter'), 332);
  assert.equal(await js('document.querySelector("#task-history").hidden'), false);
  win.webContents.debugger.attach();
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
    { name: 'prefers-reduced-motion', value: 'reduce' },
    { name: 'prefers-reduced-transparency', value: 'reduce' }
  ] });
  await js('document.documentElement.style.fontSize = "20px"');
  await click('.add-menu-trigger');
  await waitFor(lensCount + ' === 0');
  assert.equal(await js('getComputedStyle(document.querySelector(".dock-selection")).transitionDuration'), '0s');
  assert.equal(await js('getComputedStyle(document.querySelector(".task-tools")).backdropFilter'), 'none');
  assert.equal(await js('getComputedStyle(document.querySelector(".add-menu-popover")).backdropFilter'), 'none');
  assert.equal(await js('getComputedStyle(document.querySelector(".task-views"), "::before").transitionDuration'), '0s');
  await escape();
  await inspect('workspace-large-type');
  await click('.selected .task-more');
  await click('.task-actions button:nth-child(2)');
  await waitFor('!!document.querySelector("dialog[open]")');
  assert.equal(await js('getComputedStyle(document.querySelector("dialog[open]"), "::backdrop").backdropFilter'), 'none');
  assert.equal(await js('getComputedStyle(document.querySelector("dialog[open]")).animationName'), 'none');
  assert.equal(await js('getComputedStyle(document.querySelector(".route-layer.active")).animationName'), 'none');
  await js('document.querySelector("dialog[open]").dispatchEvent(new Event("cancel", { cancelable: true }))');
  await settle();
  await js('document.documentElement.style.removeProperty("font-size")');
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
  await waitFor(lensCount + ' === 1');
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-contrast', value: 'more' }]
  });
  await waitFor(lensCount + ' === 0');
  assert.equal(await js('getComputedStyle(document.querySelector(".dock-selection")).backgroundImage'), 'none');
  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
  await waitFor(lensCount + ' === 1');
  console.log('Glass navigation, menu cleanup and accessible fallbacks OK');
  win.webContents.debugger.detach();
  await click('.inspector-toggle');
  await click('.task-row:not(.selected) .task-link');
  assert.equal(await js('document.querySelector(".task-composer textarea").value'), draft);
  await changeChoice('.task-mode select', 'craft');
  await waitFor('document.querySelector(".task-mode").dataset.mode === "craft"');
  await enter(false);
  await waitFor('document.querySelector(".streaming")?.innerText.includes("stream-99")');
  assert.equal(await js('document.querySelector(".streaming .message-content").innerText.trim()'),
    Array.from({ length: 100 }, (_, i) => 'stream-' + i).join(' '));
  assert.ok(await js('document.querySelector(".composer-model-controls select").disabled'));
  const liveTrace = 'document.querySelector(".streaming .trace-disclosure button")?.innerText';
  const status = 'document.querySelector(".task-state").innerText';
  const sidebarStatus = 'document.querySelector(".task-row.selected .task-link small").innerText';
  assert.ok(await js(`${status}.includes("生成中")`));
  showProgress(0, 32);
  showWait('queued');
  await waitFor(`${status}.includes("模型排队中")`);
  assert.ok(await js(`${sidebarStatus}.includes("模型排队中")`));
  showWait('approval', { assistantMessageId: 'earlier-reply' });
  showWait(null, { requestId: 'canceled' });
  await settle();
  assert.ok(await js(`${status}.includes("模型排队中")`));
  showWait(null);
  await waitFor(`${status}.includes("请求模型")`);
  showWait('retry');
  await waitFor(`${status}.includes("等待重试")`);
  showWait('network');
  await waitFor(`${status}.includes("等待网络恢复")`);
  showWait(null);
  showProgress(31, 32, 'tool');
  await waitFor(`${liveTrace}?.includes("读取文件")`);
  showWait('approval');
  await waitFor(`${status}.includes("等待授权")`);
  assert.equal(await js('document.querySelector(".task-composer .stop-button").innerText'), '停止');
  assert.equal(await js('document.querySelector(".streaming .message-meta").innerText'), 'MiracleAgents');
  await inspect('craft-awaiting-approval');
  showWait(null);
  await waitFor(`${status}.includes("工具执行中")`);
  assert.ok(await js(`!${liveTrace}.includes("private.ts")`));
  assert.ok(await js(`${liveTrace}.includes("工具 31 / 96 轮")`));
  for (const completed of [32, 64]) {
    showProgress(completed, completed + 32);
    await waitFor(`${liveTrace}?.includes("第 ${completed / 32 + 1} 批")`);
    assert.ok(await js(`${liveTrace}.includes("工具 ${completed} / 96 轮")`));
  }
  await click('.task-row:not(.selected) .task-link');
  showWait('queued');
  await waitFor('document.querySelector(".task-row:not(.selected) .task-link small").innerText.includes("模型排队中")');
  assert.ok(await js(`!${status}.includes("模型排队中")`));
  showWait(null);
  showProgress(70, 96, 'retry');
  await settle();
  assert.equal(await js('document.querySelectorAll(".streaming").length'), 0);
  await click('.composer-bar > button');
  await waitFor('document.querySelector(".streaming")?.innerText.includes("stream-99")');
  await waitFor(`${liveTrace}?.includes("工具 70 / 96 轮")`);
  assert.ok(await js('document.querySelector(".task-state").innerText.includes("缩减后重试")'));
  await switchProject(workspace.id, 0);
  assert.equal(await js('document.querySelectorAll(".streaming").length'), 0);
  assert.equal(await js('document.querySelector(".task-state").innerText'), '');
  await click('.composer-bar > button');
  await waitFor('document.querySelector(".task-scope select").value === "default" && !!document.querySelector(".streaming")');
  await switchProject('', 2);
  await waitFor(`${liveTrace}?.includes("工具 70 / 96 轮")`);
  showProgress(96, 96);
  await waitFor('document.querySelector(".task-state").innerText.includes("生成答复")');
  await click('.streaming .trace-disclosure button');
  assert.equal(await js('document.querySelector(".streaming .craft-progress progress").value'), 96);
  assert.equal(await js('document.querySelectorAll(".streaming .project-step").length'), 10);
  assert.ok(await js('document.querySelector(".streaming .full-width-secondary").innerText.includes("183")'));
  await click('.streaming .project-tool-step summary');
  await waitFor('document.querySelector(".streaming .project-tool-step pre")?.innerText.includes("结果 96")');
  assert.equal(traceReads.at(-1), 'tool-96');
  await click('.streaming .project-tool-step summary');
  await inspect('craft-live-budget');
  complete();
  await waitFor('document.body.innerText.includes("offline-done")');
  showWait('queued');
  await settle();
  assert.ok(await js(`${status}.includes("已完成")`));
  assert.equal(sends, 1);
  assert.equal(await js('document.querySelectorAll(".streaming").length'), 0);
  await click('.dock-item[href="#/settings"]');
  await waitFor('!!document.querySelector(".preferences-dock")');
  await js('document.querySelector("[data-section=general]").focus()');
  await moveFocus('End');
  assert.equal(await js('document.activeElement.dataset.section'), 'discover');
  await moveFocus('Home');
  await moveFocus('ArrowDown');
  assert.equal(await js('document.activeElement.dataset.section'), 'permissions');
  assert.equal(await js('document.querySelector(".preferences-dock [aria-current=page]").dataset.section'), 'general');
  await js('document.activeElement.click()');
  await waitFor('document.activeElement.matches("[data-section=permissions][aria-current=page]")');
  await click('[data-section=providers]');
  await waitFor('!!document.querySelector(".models-detail")');
  await click('.provider-row:not(.codex-provider)');
  await waitFor('!!document.querySelector(".models-detail .price-table")');
  await inspect('workspace-providers');
  const editPrice = '.price-actions button[aria-label="编辑 offline-model 单价"]';
  await click(editPrice);
  await waitFor('!!document.querySelector(".model-price-editor[open]")');
  await fill('.model-price-editor input[name=input]', '-1');
  assert.ok(await js('document.querySelector(".model-price-editor .primary").disabled'));
  await fill('.model-price-editor input[name=input]', '1.5');
  assert.equal(await js('document.querySelector(".model-price-editor .primary").disabled'), false);
  await click('.model-price-editor footer .primary');
  await waitFor('document.querySelector(".models-detail .price-table").innerText.includes("¥1.5")');
  await click(editPrice);
  await click('.model-price-editor footer .link-button');
  await waitFor('!document.querySelector(".model-price-editor")');
  assert.equal(settings.providers[0].models[0].input, 2);
  await fill('.models-detail input[placeholder*="65536"]', '128000');
  await js('document.querySelector(".models-page").scrollTop = 100');
  await settle();
  const modelScroll = await js('document.querySelector(".models-page").scrollTop');
  assert.ok(modelScroll > 0);
  await click('[data-section=billing]');
  await waitFor('document.querySelector(".usage-card")?.innerText.includes("75.0%")');
  assert.equal(await js('document.querySelector(".models-page").scrollTop'), 0);
  await waitFor('document.querySelector(".budget-status")?.innerText.includes("费用已用")');
  assert.equal(await js('document.querySelectorAll(".budget-meter-grid label").length'), 1);
  await inspect('workspace-billing');
  assert.ok(await js('!document.querySelector(".usage-method").open'));
  assert.ok(await js('document.querySelector(".budget-note").innerText.includes("未定价模型暂停调用")'));
  await click('.usage-method summary');
  assert.ok(await js('document.querySelector(".usage-method[open]").innerText.includes("仅统计已上报缓存数据")'));
  await click('.usage-method summary');
  await click('[data-section=providers]');
  assert.equal(await js('document.querySelector(".models-page").scrollTop'), modelScroll);
  assert.equal(await js(`document.querySelector('.models-detail input[placeholder*="65536"]').value`), '128000');
  await click('.models-detail .button-row .primary');
  await waitFor('document.body.innerText.includes("配置已保存")');
  assert.equal(settings.providers[0].models[0].limits.contextWindow, 128000);
  await click('.codex-provider');
  await waitFor('document.querySelectorAll(".codex-choices input:checked").length === ' + codexCatalog.models.length);
  await click('.codex-choices input');
  assert.equal(await js('document.querySelectorAll(".codex-choices input:checked").length'), codexCatalog.models.length - 1);
  await click('.codex-choices input');
  await inspect('codex-model-choices');
  await click('.codex-resume input');
  await waitFor('document.querySelector(".codex-resume input").checked');
  await click('.codex-resume input');
  await click('#codex-preview');
  await waitFor('document.querySelector("[aria-describedby=codex-preview]").checked');
  await click('#codex-preview');
  await click('.provider-row:not(.codex-provider)');
  await click('[data-section=skills]');
  const directory = '.skills-grid .card-actions button';
  await waitFor('!!document.querySelector(".skills-grid .capability-toolbar")');
  await click(directory);
  await waitFor(`document.querySelector("${directory}").disabled`);
  await click(directory);
  assert.equal(directoryRequests, 1);
  openGate.resolve({ ok: false, error: '技能目录不可用' });
  await waitFor(`document.querySelector("${directory}").title === "技能目录不可用"`);
  await inspect('directory-retry');
  await click(directory);
  await waitFor(`!document.querySelector("${directory}").disabled && !document.querySelector("${directory}").title`);
  assert.equal(directoryRequests, 2);
  await click('.skills-grid [aria-label="从 Codex 导入技能"]');
  assert.equal(skillSource, 'codex');
  await click('.skills-grid .capability-toolbar button:nth-child(2)');
  await waitFor('document.querySelector(".skills-grid [role=alert]")?.innerText.startsWith("存在多个技能")');
  await inspect('skill-import-feedback');
  await click('[data-section=tools]');
  await waitFor('!!document.querySelector(".mcp-item button")');
  await click('.mcp-item button');
  await waitFor('document.body.innerText.includes("整组替换")');
  assert.equal(await js('document.querySelector(".tools-grid textarea[autocomplete=off]").value'), '');
  assert.ok(await js('document.querySelector(".mcp-item button").matches("[aria-pressed=true]")'));
  await inspect('workspace-capabilities');
  assert.ok(await js('(() => { const el = document.querySelector(".tools-grid .capability-form"); return el.scrollHeight <= el.clientHeight + 1; })()'), '授权说明需要滚动');
  assert.ok(await js('document.querySelector(".mcp-editor .capability-actions .primary").getBoundingClientRect().bottom < innerHeight'));
  await click('.tools-grid .capability-actions .primary');
  await waitFor('document.body.innerText.includes("已保存")');
  assert.equal('envText' in saved, false);
  assert.deepEqual(saved.args, ['a b']);
  await click('.mcp-editor .capability-actions input');
  await click('.mcp-editor .capability-actions .primary');
  await waitFor('document.querySelector(".mcp-item .capability-item span")?.innerText === "已停用"');
  assert.ok(await js('document.querySelector(".mcp-item-actions .primary").disabled'));
  assert.ok(await js('[...document.querySelectorAll(".mcp-editor .capability-actions button")].find(button => button.textContent === "连接测试")?.disabled'));
  await inspect('mcp-disabled');
  await fill('.mcp-editor textarea', '一份未保存的参数');
  await click('.tools-grid .discover-mcp');
  await waitFor('document.querySelector(".tab-layer.active .catalog-bar .active")?.innerText === "MCP"');
  await click('.catalog-source a');
  await waitFor('document.querySelector(".tab-layer.active .mcp-editor textarea")?.value === "一份未保存的参数"');
  await click('.tools-grid .card-actions button');
  await waitFor('document.querySelector(".preferences-dock [aria-current=page]")?.dataset.section === "permissions"');
  await waitFor('!!document.querySelector(".permission-level:not(:disabled)")');
  const previousLevel = level;
  await js('document.querySelector(".permission-level").focus()');
  await moveFocus('ArrowDown');
  assert.ok(await js('document.activeElement.matches(".permission-level:nth-child(3)")'));
  await moveFocus('ArrowRight');
  assert.ok(await js('document.activeElement.matches(".permission-level:nth-child(4)") && !document.querySelector(".action-dialog")'));
  assert.equal(level, previousLevel);
  await click('.permission-level:nth-child(3)');
  await waitFor('document.querySelector(".permission-level.active b")?.innerText === "自动"');
  assert.equal(level, 'auto');
  await inspect('dock-permissions');
  assert.ok(await js(`[...document.querySelectorAll(".permission-level")].every(button =>
    button.querySelector("b").getBoundingClientRect().left - button.getBoundingClientRect().left < 20)`));
  await click('.permission-level:nth-child(4)');
  await waitFor('document.activeElement.matches(".action-dialog footer button:first-child")');
  assert.equal(level, 'auto');
  await inspect('permission-full-confirm');
  await click('.action-dialog footer button:first-child');
  assert.equal(level, 'auto');
  await click('.permission-level:nth-child(4)');
  await click('.action-dialog .primary');
  await waitFor('document.querySelector(".permission-level.active b")?.innerText === "完全访问"');
  assert.equal(level, 'full');
  await click('.permission-level:nth-child(3)');
  await waitFor('document.querySelector(".permission-level.active b")?.innerText === "自动"');
  await click('.route-layer.active .page-title button');
  await waitFor('location.hash === "#/capabilities"');
  assert.ok(await js('document.querySelector(".preferences-dock [aria-current=page]").dataset.section === "tools"'));
  assert.equal(await js('document.querySelector(".mcp-editor textarea").value'), '一份未保存的参数');
  assert.ok(await js('document.querySelector(".mcp-item-actions .primary").disabled'));
  await click('.mcp-editor .capability-actions button:first-of-type');
  const echoPath = path.join(root, 'local tools', 'local-echo.cjs');
  await fill('.mcp-editor textarea', echoPath + '\n\n--offline');
  await click('.mcp-editor .capability-actions .primary');
  assert.deepEqual(saved.args, [echoPath, '--offline']);
  console.log('Model window and MCP form OK');
  assert.ok(await js('document.querySelector("#task-history").hidden'));
  await click('[data-section=discover]');
  await waitFor('!!document.querySelector(".catalog-fetch")');
  assert.deepEqual(catalogReads, []);
  await click('.catalog-bar .segments button:first-child');
  await click('.catalog-fetch');
  await waitFor('document.querySelectorAll(".catalog-list button").length === 2');
  await fill('.extension-browser input', 'review');
  await click('.catalog-list button');
  assert.deepEqual(openedUrls, ['https://github.com/example/review-note']);
  await inspect('settings-catalog');
  await click('.catalog-bar .segments button:last-child');
  await click('.catalog-source h2 button');
  assert.equal(openedUrls.at(-1), 'https://github.com/topics/cli');
  await click('.catalog-bar .segments button:first-child');
  assert.deepEqual(catalogReads, ['skills']);
  await click('.settings-back');
  for (const route of ['settings', 'team', 'bots']) {
    if (route === 'team') {
      teamRuns.push({
        id: 'existing-run', groupId: group.id, origin: 'automation', status: 'running',
        goal: '既有后台任务', createdAt: new Date().toISOString(), coordinatorId: member.id,
        plan: { summary: '正在处理既有任务', assignments: [] },
        steps: [{ index: 0, agentId: member.id, task: '复核记录', status: 'running' }]
      });
    }
    await click(`.dock-item[href="#/${route}"]`);
    await waitFor('document.querySelector(".route-layer.active")?.innerText.length > 5');
    if (route !== 'settings') await assertSelection();
    if (route === 'settings') {
      await click('[data-section=billing]');
      await shortcut(',');
      await waitFor('document.querySelector(".preferences-dock [aria-current=page]").dataset.section === "general"');
      await js('document.querySelector(".theme-option").focus()');
      await moveFocus('ArrowRight');
      await waitFor('document.documentElement.dataset.theme === "light" && document.activeElement.matches(".theme-option.active")');
      await inspect('desktop-general-light');
      await win.webContents.capturePage();
      await new Promise(resolve => setTimeout(resolve, 300));
      win.webContents.debugger.attach();
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [
        { name: 'prefers-reduced-motion', value: 'reduce' },
        { name: 'forced-colors', value: 'active' }
      ] });
      await waitFor('matchMedia("(forced-colors: active)").matches');
      console.log('Forced colours active');
      assert.equal(await js('getComputedStyle(document.querySelector(".desktop-options input"), "::before").transitionDuration'), '0s');
      assert.equal(await js('getComputedStyle(document.querySelector(".desktop-options input")).appearance'), 'auto');
      await inspect('desktop-contrast');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
      await waitFor('!matchMedia("(forced-colors: active)").matches');
      win.webContents.debugger.detach();
      await moveFocus('End');
      await waitFor('document.documentElement.dataset.theme === "dark"');
      await moveFocus('Home');
      assert.ok(await js('document.querySelector(".theme-option").matches("[aria-pressed=true]")'));
      await changeChoice('.desktop-options select', 'normal');
      assert.equal(settings.ui.startMaximized, false);
      await js('document.querySelector(".desktop-options input").focus()');
      await click('.desktop-options input');
      assert.equal(win.webContents.session.isSpellCheckerEnabled(), false);
      assert.ok(await js('document.activeElement.matches(".desktop-options [role=switch]:not(:checked)")'));
      assert.ok(await js('document.activeElement.offsetWidth > document.activeElement.offsetHeight'));
      await click('.desktop-options input');
      assert.equal(await js('document.querySelector(".desktop-options label:last-child input").checked'), false);
      await click('.desktop-options label:last-child input');
      assert.equal(settings.ui.notifyCompletion, true);
      const initialPixelRatio = await js('devicePixelRatio');
      await changeChoice('.desktop-options label:nth-child(2) select', '110');
      assert.equal(win.webContents.getZoomFactor(), 1.1);
      await inspect('desktop-zoom');
      await changeChoice('.desktop-options label:nth-child(2) select', '100');
      await waitFor('devicePixelRatio === ' + initialPixelRatio);
      await inspect('desktop-general');
      await click('.settings-action-row button');
      await click('[data-section=permissions]');
      await click('.settings-page .card-actions button');
      await waitFor('document.querySelector(".settings-page .card-actions button")?.title === "沙箱目录不可用"');
      await waitFor('document.querySelector(".settings-action-row button")?.title === "数据目录不可用"');
      await inspect('settings-directories');
      await click('[data-section=general]');
    }
    if (route === 'team') {
      const initialSkillReads = skillReads;
      await waitFor('!!document.querySelector(".team-group-link")');
      await waitFor('document.querySelector(".team-live")?.innerText.includes("正在处理既有任务")');
      const existing = teamRuns.pop();
      const identity = { groupId: group.id, runId: existing.id, agentId: member.id };
      win.webContents.send('team:event', { type: 'synthesis-started', ...identity });
      win.webContents.send('team:event', { type: 'synthesis-delta', ...identity, content: '后台汇总已接入' });
      await waitFor('document.querySelector(".team-live")?.innerText.includes("后台汇总已接入")');
      win.webContents.send('team:event', { type: 'run-completed', ...identity, run: { ...existing, status: 'completed' } });
      await waitFor('!document.querySelector(".team-live") && !!document.querySelector(".team-main-scroll .welcome")');
      console.log('Already-running team task adopted without dispatch or replay OK');
      assert.equal(await js('document.querySelector(".team-main-scroll .welcome").innerText.trim()'), '希望团队完成什么？');
      assert.equal(await js('document.querySelector(".team-chat-column textarea").getAttribute("aria-label")'), '团队任务');
      assert.ok(await js('document.querySelector(".team-sidebar .primary-icon svg").getBoundingClientRect().width >= 16'));
      assert.ok(await js('document.querySelector(".member-toggle").ariaExpanded === "false" && !document.querySelector(".team-member-chip")'));
      await inspect('team-folded-members');
      await click('.team-panel-toggle');
      await waitFor('!document.querySelector(".team-sidebar").offsetWidth && !document.querySelector(".team-workspace .column-resizer").offsetWidth');
      await inspect('team-focus-mode');
      await click('.team-panel-toggle');
      await waitFor('document.querySelector(".team-sidebar").offsetWidth > 0');
      await click('.member-actions [aria-label="搜索团队成员"]');
      await waitFor('document.activeElement.matches(".member-search")');
      await js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
      await waitFor('document.activeElement.matches(".member-actions button")');
      await js('document.querySelector(".team-member-chip").focus()');
      await js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
      await waitFor('document.activeElement.matches(".member-toggle") && !document.querySelector(".team-member-chip")');
      await click('.member-toggle');
      await js('document.querySelector(".team-member-chip").focus()');
      await click('.team-member-chip');
      const ability = '.team-agent-editor select:has(option[value="advanced"])';
      await waitFor(`!!document.querySelector('${ability}')`);
      assert.equal(await js(`document.querySelector('${ability}').value`), 'standard');
      assert.equal(await js('document.activeElement.name'), 'name');
      await inspectPicker(ability, 'team-capability-picker', 'option:checked');
      assert.equal(await js('document.querySelectorAll(".team-member-chip .member-avatar").length'), 0);
      await js('document.querySelector(".editor-delete").focus()');
      await click('.editor-delete');
      await waitFor('document.activeElement.matches(".action-dialog footer button:first-child")');
      await inspect('team-delete-confirm');
      await js('document.querySelector(".action-dialog").requestClose()');
      await waitFor('document.activeElement.matches(".editor-delete")');
      assert.ok(await js('!document.querySelector(".team-editor-error")'));
      await click('.editor-delete');
      await click('.action-dialog .danger-button');
      await waitFor('document.querySelector(".team-editor-error")?.innerText === "至少保留一个团队成员。"');
      await click('.team-agent-editor header button');
      await waitFor('document.activeElement.matches(".team-member-chip")');
      await click('.team-member-chip');
      await changeChoice(ability, 'advanced');
      await changeChoice('.team-agent-editor select[name=provider]', 'offline');
      assert.ok(await js('document.querySelector(".model-preview").innerText.includes("输入 ¥2.00")'));
      assert.ok(await js('document.querySelector(".model-preview").innerText.includes("缓存读取 Tokens · ¥0.20")'));
      const modelChoice = '.team-agent-editor select[name=model]';
      assert.equal(await js('document.querySelector(".team-agent-editor select[name=model]").value'), '');
      await changeChoice(modelChoice, '__manual__');
      assert.ok(await js('document.querySelector(".team-agent-editor footer .primary").disabled'));
      await fill('.team-agent-editor input[name=modelId]', 'manual-pro');
      await changeChoice('.team-agent-editor select[name=effort]', 'high');
      await changeChoice('.team-agent-editor select[name=provider]', '');
      assert.equal(await js('document.querySelector(".team-agent-editor select[name=model]").value'), 'offline-model');
      await changeChoice('.team-agent-editor select[name=provider]', 'offline');
      assert.equal(await js('document.querySelector(".team-agent-editor input[name=modelId]").value'), 'manual-pro');
      assert.equal(await js('document.querySelector(".team-agent-editor select[name=effort]").value'), 'high');
      assert.ok(await js('document.querySelector(".model-preview").innerText.includes("manual-pro")'));
      await inspect('team-custom-model');
      await click('.team-agent-editor footer .primary');
      await waitFor('!document.querySelector(".team-agent-editor")');
      assert.equal(member.model, 'manual-pro');
      await fill('.team-chat-column .composer textarea', '保留这条草稿');
      const priceHint = '.team-chat-column .team-price-notice button.link-button';
      await waitFor('document.querySelector(' + JSON.stringify(priceHint) + ')?.innerText.includes("manual-pro")');
      await click(priceHint);
      await waitFor('!!document.querySelector(".model-price-editor[open]")');
      await fill('.model-price-editor input[name=input]', '1.25');
      assert.ok(await js('document.querySelector(".model-price-editor .primary").disabled'));
      await fill('.model-price-editor input[name=output]', '5');
      await fill('.model-price-editor input[name=cacheRead]', '0');
      await inspect('team-model-pricing');
      await click('.model-price-editor footer .primary');
      await waitFor('!document.querySelector(".model-price-editor") && !document.querySelector(".team-chat-column .team-price-notice")');
      assert.equal(settings.providers[0].selectedModel, 'offline-model');
      assert.equal(settings.providers[0].models.find(item => item.id === 'manual-pro').cacheRead, 0);
      assert.equal(await js('document.querySelector(".team-chat-column .composer textarea").value'), '保留这条草稿');
      await fill('.team-chat-column .composer textarea', '');
      await click('.team-member-chip');
      await waitFor('document.querySelector(".team-agent-editor select[name=model]")?.value === "manual-pro"');
      await changeChoice(modelChoice, 'offline-model');
      assert.ok(await js('document.querySelector(".model-preview").innerText.includes("执行和返工")'));
      await inspect('team-model-routing');
      await click('.team-agent-editor footer .primary');
      await waitFor('!document.querySelector(".team-agent-editor")');
      assert.equal(member.capability, 'advanced');
      assert.equal(member.providerId, 'offline');
      assert.equal(member.model, 'offline-model');
      const agentProvider = '.team-agent-editor select[name=provider]';
      const agentEffort = '.team-agent-editor select[name=effort]';
      const saveAgent = '.team-agent-editor footer .primary';
      await click('.team-member-chip');
      await changeChoice(agentProvider, 'codex-native');
      await waitFor('document.querySelector(".team-agent-editor select[name=model]")?.value === ' + JSON.stringify(defaultModel.id));
      assert.deepEqual(await js('Array.from(document.querySelector(".team-agent-editor select[name=model]").options, o => o.textContent)'),
        codexCatalog.models.map(m => m.name));
      assert.deepEqual(await js('Array.from(document.querySelector(".team-agent-editor select[name=effort]").options, o => o.value)'),
        ['', ...defaultModel.effortOptions]);
      assert.ok(await js('document.querySelector(".model-preview").innerText.includes("写入和命令逐次确认。追问与自动任务只读")'));
      await changeChoice(agentEffort, chosenEffort);
      await changeChoice(modelChoice, otherModel.id);
      assert.equal(await js('document.querySelector(".team-agent-editor select[name=effort]").value'), '');
      if (!liveCatalog) assert.ok(await js('document.querySelector(".team-agent-editor select[name=effort]").disabled'));
      await changeChoice(modelChoice, defaultModel.id);
      await inspectPicker(agentEffort, 'team-codex-effort', 'option[value="' + chosenEffort + '"]');
      await click(saveAgent);
      await waitFor('!document.querySelector(".team-agent-editor")');
      assert.equal(member.providerId, 'codex-native');
      assert.equal(member.model, defaultModel.id);
      assert.equal(member.codexEffort, chosenEffort);
      assert.ok(!member.reasoningEffort);
      await waitFor('document.querySelector(".team-member-chip").title.includes("codex")');
      assert.doesNotMatch(await js('document.querySelector(".team-member-chip").title'), /缺 Key|供应商不可用/);
      await fill('.team-chat-column .composer textarea', '验证预算保护');
      await waitFor('document.querySelector(".team-cost-warning")?.innerText.includes("未定价")');
      assert.ok(await js('document.querySelector(".team-chat-column .composer .send-button").disabled'));
      await fill('.team-chat-column .composer textarea', '');
      await click('.team-group-item .conversation-actions button');
      await waitFor('document.querySelector(".team-group-editor")?.innerText.includes("codex 未定价")');
      assert.ok(await js('document.querySelector(".team-group-editor select[name=coordinator]").textContent.includes("codex")'));
      await click('.team-group-editor header button');
      await waitFor('!document.querySelector(".team-group-editor")');
      await click('.team-member-chip');
      await waitFor('document.querySelector(".team-agent-editor select[name=effort]")?.value === ' + JSON.stringify(chosenEffort));
      if (!liveCatalog) {
        const models = codexCatalog.models;
        codexCatalog.models = models.filter(model => model.id !== defaultModel.id);
        await click('.team-agent-editor .model-preview button');
        await waitFor('document.querySelector(".team-agent-editor select[name=model]").getAttribute("aria-invalid") === "true"');
        assert.ok(await js('document.querySelector(".team-agent-editor footer .primary").disabled'));
        assert.equal(await js('document.querySelector(".team-agent-editor select[name=model]").value'), '');
        codexCatalog.models = models;
        const original = defaultModel.effortOptions;
        defaultModel.effortOptions = original.filter(value => value !== chosenEffort);
        await click('.team-agent-editor .model-preview button');
        await waitFor('document.querySelector(".team-agent-editor select[name=effort]").getAttribute("aria-invalid") === "true"');
        assert.ok(await js('document.querySelector(".team-agent-editor footer .primary").disabled'));
        await changeChoice(agentEffort, '');
        assert.ok(!await js('document.querySelector(".team-agent-editor footer .primary").disabled'));
        defaultModel.effortOptions = original;
        await click('.team-agent-editor .model-preview button');
      }
      await changeChoice(agentProvider, 'offline');
      await changeChoice(modelChoice, 'offline-model');
      await changeChoice(agentEffort, 'high');
      await click(saveAgent);
      await waitFor('!document.querySelector(".team-agent-editor")');
      assert.equal(member.providerId, 'offline');
      assert.ok(!member.codexEffort);
      console.log('Team codex model, effort, budget and provider switching OK');
      await click('.team-group-item .conversation-actions button');
      await waitFor('!!document.querySelector(".team-group-editor[open]")');
      await click('.team-group-editor input[type="checkbox"]');
      assert.equal(await js('document.querySelector(".team-group-editor .primary").disabled'), true);
      await click('.team-group-editor input[type="checkbox"]');
      assert.equal(await js('document.querySelector(".team-group-editor .primary").disabled'), false);
      await click('.workspace-field button');
      await waitFor('document.querySelector(".workspace-field select").value === "project-test"');
      await fill('.team-group-editor input[inputmode="decimal"]', '-1');
      assert.equal(await js('document.querySelector(".team-group-editor .primary").disabled'), true);
      await fill('.team-group-editor input[inputmode="decimal"]', '1.5');
      await inspect('team-group-editor');
      await click('.team-group-editor footer .primary');
      await waitFor('document.querySelector(".team-project-name")?.innerText === "示例项目"');
      assert.equal(group.projectId, workspace.id);
      assert.equal(group.runCostLimit, 1.5);
      await fill('.team-chat-column .composer textarea', '核对测试费用');
      await fill('.team-cost-input input', '2');
      assert.equal(await js('document.querySelector(".team-chat-column .send-button").disabled'), true);
      await fill('.team-cost-input input', '0.65');
      await click('.team-chat-column .send-button');
      await waitFor('document.querySelector(".team-cost-line")?.innerText.includes("预占")');
      assert.equal(teamRuns[0].runCostLimit, 0.65);
      await inspect('team-cost-live');
      await click('.team-detail-switch button:last-child');
      await waitFor('document.querySelector(".run-cost-meter")?.innerText.includes("¥0.48")');
      const reservations = () => js('[...document.querySelectorAll(".run-reservation")].map(e => [e.closest(".run-cost-row").querySelector("strong").innerText, e.innerText])');
      assert.deepEqual(await reservations(), [['执行 · 核验成员', '预占 ¥0.05'], ['咨询 · 协作成员', '预占 ¥0.05']]);
      await click('.run-cost-switch button:nth-child(2)');
      assert.deepEqual(await reservations(), [['核验成员', '预占 ¥0.05'], ['协作成员', '预占 ¥0.05']]);
      await waitFor('document.querySelector(".run-reservation")?.getBoundingClientRect().bottom <= document.querySelector(".team-detail-scroll").getBoundingClientRect().bottom + 1');
      await inspect('team-cost-reservations');
      assert.ok(await js('[...document.querySelectorAll(".run-cost-row")].every(row => row.scrollWidth <= row.clientWidth + 1)'));
      await click('.run-cost-switch button:last-child');
      assert.equal((await reservations()).length, 2);
      assert.equal(await js('document.querySelectorAll(".run-cost-row").length'), 2);
      await click('.run-cost-switch button:first-child');
      await click('.team-detail-switch button:first-child');
      await click('.team-chat-column .run-continuation button');
      await waitFor('document.querySelector(".team-chat-column .run-continuation button")?.disabled');
      teamReply.resolve();
      await waitFor('document.querySelector(".team-paused")?.innerText.includes("4/4")');
      assert.equal(await js('document.querySelector(".team-chat-column .composer textarea").value'), '');
      await inspect('team-paused');
      const previewTrigger = '.team-paused button[aria-haspopup="dialog"]';
      await js(`document.querySelector('${previewTrigger}').focus()`);
      await click(previewTrigger);
      await waitFor('document.querySelector(".decision-preview[open]")?.innerText.includes("按月汇总")');
      assert.ok(await js('document.querySelector(".decision-body").innerText.includes("读取文件 · 步骤 1")'));
      assert.ok(await js('document.querySelector(".decision-body").innerText.includes("写入文件 · 变更前核实")'));
      await inspect('team-decision-preview');
      assert.equal(await js('document.querySelector(".decision-answer button")'), null);
      await js('const selectDecision = document.querySelector(".decision-preview select"); selectDecision.value="2"; selectDecision.dispatchEvent(new Event("change",{bubbles:true}))');
      await waitFor('document.querySelector(".decision-answer")?.innerText.includes("双栏排版")');
      assert.equal(await js('document.querySelector(".decision-answer h3").textContent'), '报告附录 · 采用哪种版式？');
      assert.equal(await js('document.querySelectorAll(".decision-body [aria-label=关联下游]").length'), 0);
      assert.equal(await js('document.body.textContent.includes("按月汇总")'), false);
      await click('.decision-value button');
      assert.equal(await js('document.querySelector(".decision-edit .primary").disabled'), true);
      assert.ok(await js('document.querySelector(".decision-edit").innerText.includes("核对 1 个文件")'));
      assert.ok(await js('document.querySelector(".decision-edit").innerText.includes("更新 1 项依据")'));
      await click('.decision-edit [role=group] button:first-child');
      assert.equal(await js('document.querySelector(".decision-edit textarea").value'), '单栏排版');
      await inspect('team-decision-revise');
      await click('.decision-edit .decision-value button:not(.primary)');
      assert.equal(revisedLayout, '');
      await click('.decision-value button');
      await fill('.decision-edit textarea', '窄版排版');
      await click('.decision-edit .primary');
      await waitFor('!document.querySelector(".decision-preview")');
      assert.equal(revisedLayout, '窄版排版');
      assert.equal(await js('document.body.textContent.includes("双栏排版")'), false);
      assert.equal(await js(`document.activeElement === document.querySelector('${previewTrigger}')`), true);
      assert.ok(await js('document.querySelector(".team-view-switch button:last-child").innerText.startsWith("运行监控")'));
      await js('document.querySelector(".team-view-switch [aria-pressed=true]").focus()');
      await moveFocus('ArrowRight');
      await waitFor('!!document.querySelector(".team-runs-mode")');
      assert.ok(await js('document.activeElement.matches(".team-view-switch button:last-child[aria-pressed=true]")'));
      await moveFocus('Home');
      await waitFor('document.activeElement.matches(".team-view-switch button:first-child[aria-pressed=true]")');
      await moveFocus('End');
      await waitFor('document.activeElement.matches(".team-view-switch button:last-child[aria-pressed=true]")');
      await waitFor('document.querySelector(".graph-overview")?.innerText.includes("已暂停 · 完成 4/4 步")');
      await click('.graph-resume-link');
      assert.ok(await js('document.activeElement.matches(".run-record-card.selected .run-continuation button.primary")'));
      assert.equal(teamRuns[0].status, 'paused');
      await click('.run-record-card button[aria-haspopup="dialog"]');
      await waitFor('document.querySelector(".decision-answer")?.innerText.includes("按月汇总")');
      await click('.decision-preview header button');
      await click('.team-detail-switch button:last-child');
      assert.ok(await js('!!document.querySelector(".team-sidebar .run-budget") && !!document.querySelector(".execution-graph")'));
      const toGantt = '.graph-switch button:last-child';
      const toFlow = '.graph-switch button:first-child';
      await click(toGantt);
      assert.equal(await js('document.querySelectorAll(".gantt-bar").length'), 0);
      assert.equal(await js('document.querySelectorAll(".gantt-missing").length'), 4);
      await click(toFlow);
      const sideSplit = '.team-sidebar-split > .split-handle';
      const runSplit = '.team-runs-split > .split-handle';
      const stepSplit = '.graph-body > .split-handle';
      const paneSize = selector => js(`Number(document.querySelector("${selector}").getAttribute("aria-valuenow"))`);
      const sideHeight = await paneSize(sideSplit);
      assert.equal(await resize(sideSplit, 'ArrowUp'), sideHeight - 10);
      assert.equal(await resize(sideSplit, 'Enter'), sideHeight);
      const graphHeight = await paneSize(runSplit);
      const handle = await js(`(() => {
        const box = document.querySelector("${runSplit}").getBoundingClientRect();
        return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
      })()`);
      const mouse = win.webContents.debugger;
      mouse.attach();
      try {
        await mouse.sendCommand('Input.dispatchMouseEvent', { ...handle, type: 'mousePressed', button: 'left', buttons: 1, clickCount: 1 });
        await mouse.sendCommand('Input.dispatchMouseEvent', { ...handle, y: handle.y + 40, type: 'mouseMoved', button: 'left', buttons: 1 });
        await mouse.sendCommand('Input.dispatchMouseEvent', { ...handle, y: handle.y + 40, type: 'mouseReleased', button: 'left', clickCount: 1 });
      } finally {
        mouse.detach();
      }
      await settle();
      assert.equal(await paneSize(runSplit), graphHeight + 40);
      assert.equal(await js('document.querySelector(".team-runs-graph-pane").offsetHeight'), graphHeight + 40);
      await click('.team-view-switch button:first-child');
      assert.ok(await js('!!document.querySelector(".run-budget")'));
      await click('.team-view-switch button:last-child');
      await waitFor(`document.querySelector("${runSplit}")?.getAttribute("aria-valuenow") === "${graphHeight + 40}"`);
      assert.equal(await resize(runSplit, 'Enter'), graphHeight);
      await waitFor('document.querySelector(".run-cost-row strong")?.innerText === "规划 · 核验成员"');
      assert.equal(await js('document.querySelectorAll(".run-reservation").length'), 0);
      assert.equal(await js('document.querySelectorAll(".run-cost-row strong")[1].innerText'), '补规划 · 核验成员');
      assert.equal(await js('document.querySelectorAll(".run-cost-row strong")[2].innerText'), '分歧求证 · 核验成员');
      assert.ok(await js('document.querySelector(".run-budget").innerText.includes("65.0%")'));
      await inspect('team-cost-detail');
      await click('.run-cost-switch button:last-child');
      await waitFor('document.querySelector(".run-cost-row")?.innerText.includes("主连接")');
      assert.equal(await js('document.querySelector(".run-cost-switch [aria-pressed=true]").textContent'), '模型');
      assert.ok(await js('document.querySelector(".run-cost-row").innerText.includes("65.0%")'));
      assert.ok(await js('document.querySelector(".run-cost-row:last-of-type").innerText.includes("备用连接")'));
      assert.ok(await js('document.querySelector(".run-cost-row:last-of-type").innerText.includes("未上报")'));
      await inspect('team-cost-models');
      await click('.run-cost-switch button:nth-child(2)');
      await waitFor('document.querySelector(".run-cost-row")?.innerText.includes("返工调用 1 次 · ¥0.01")');
      assert.equal(await js('document.querySelectorAll(".run-cost-row").length'), 1);
      assert.ok(await js('document.querySelector(".run-cost-row").innerText.includes("3/4 次上报")'));
      await inspect('team-cost-members');
      await js('document.querySelector(".run-cost-row small:last-child").scrollIntoView({block:"nearest"})');
      assert.ok(await js('document.querySelector(".run-cost-row small:last-child").getBoundingClientRect().bottom <= document.querySelector(".team-detail-scroll").getBoundingClientRect().bottom + 1'));
      await click('.run-cost-switch button:first-child');
      assert.equal(await js('document.querySelectorAll(".run-cost-row").length'), 4);
      assert.ok(await js('document.querySelector(".run-cost-row:last-of-type").innerText.includes("未上报")'));
      await click('.run-record-card .run-continuation button');
      await waitFor('!document.querySelector(".run-record-card .run-continuation")');
      assert.equal(teamRuns[0].status, 'completed');
      await waitFor('document.querySelector(".run-interruption")?.innerText.includes("1 项操作待核实")');
      assert.ok(await js('document.querySelector(".run-interruption").closest("article").innerText.includes("未派发")'));
      await click('.team-detail-switch button:first-child');
      await click('.run-record-card:last-child');
      await waitFor('document.querySelector(".run-timeline")?.innerText.includes("核对费用")');
      assert.ok(await js('document.querySelector(".team-monitor-board").innerText.includes("核对费用")'));
      await click('.run-timeline > details > summary');
      await click('.run-timeline .team-routing-details summary');
      await waitFor('document.querySelector(".run-timeline .team-routing-details[open]")?.innerText.includes("首次验收通过 0/3 次")');
      assert.ok(await js('document.querySelector(".run-timeline .team-routing-details").innerText.includes("¥0.036")'));
      await js('document.querySelector(".run-timeline .team-routing-details").scrollIntoView({block:"nearest"})');
      await inspect('team-history-routing');
      await click('.run-timeline .team-routing-details summary');
      await js('document.querySelector(".run-interruption summary").focus()');
      await click('.run-interruption summary');
      await waitFor('document.querySelector(".run-interruption details[open]")?.innerText.includes("退出码 0")');
      await waitFor('document.querySelector(".run-timeline")?.innerText.includes("执行中断")');
      assert.ok(await js('document.querySelector(".run-timeline").innerText.includes("写入文件 · 结果未知")'));
      assert.ok(await js('document.querySelector(".team-monitor-board").innerText.includes("未派发")'));
      assert.ok(await js('!document.querySelector(".run-timeline").innerText.includes("核对费用")'));
      assert.equal(await js('document.querySelectorAll(".run-interruption .uncertain").length'), 1);
      await js('document.querySelector(".run-interruption").scrollIntoView({block:"start"})');
      await inspect('team-interrupted-dark');
      nativeTheme.themeSource = 'light';
      await waitFor('document.documentElement.dataset.theme === "light"');
      win.setContentSize(1360, 920);
      await inspect('team-interrupted-light');
      await click('.run-interruption summary');
      assert.ok(await js('document.activeElement.matches(".run-interruption summary") && !document.querySelector(".run-interruption details").open'));
      await click('.team-detail-switch button:first-child');
      assert.ok(await js('!document.querySelector(".run-timeline") && !document.querySelector(".team-sidebar-split > .split-handle")'));
      win.setContentSize(880, 720);
      await click('.team-detail-switch button:first-child');
      await waitFor('document.querySelector(".team-detail-scroll").clientHeight > 0 && document.querySelector(".team-sidebar-main").clientHeight === 0');
      await click('.team-narrow-toggle');
      await waitFor('document.querySelector(".team-sidebar-main").clientHeight > 0 && !!document.querySelector(".team-member-chip")');
      await click('.team-narrow-toggle');
      await waitFor('document.querySelector(".team-sidebar-main").clientHeight === 0');
      await inspect('team-timeline-compact');
      await click('.team-detail-switch button:first-child');
      win.setContentSize(1360, 920);
      await settle();
      await waitFor('document.querySelector(".graph-overview")?.innerText.includes("协作中断")');
      assert.ok(await js('document.querySelector(".step-outcomes").innerText.includes("待核实 1") && !document.querySelector(".step-outcomes").innerText.includes("失败")'));
      assert.ok(await js('document.querySelector(".graph-detail").innerText.includes("避免重复执行")'));
      assert.ok(await js('document.querySelector(".step-links").innerText.includes("未派发")'));
      assert.ok(await js('!document.querySelector(".graph-resume-link")'));
      await click('.step-check-operation');
      assert.ok(await js('document.activeElement.matches(".run-record-card.selected .run-interruption details[open] li") && document.activeElement.innerText.includes("写入文件")'));
      await click('.run-interruption summary');
      roster.push({ ...member, id: 'qa', name: '质量专员', model: 'qa-model' },
        { ...member, id: 'editor', name: '发布负责人', model: 'report-model' });
      group.memberIds = roster.map(agent => agent.id);
      const start = Date.now() - 62000;
      const stamp = seconds => new Date(start + seconds * 1000).toISOString();
      const run = { id: 'parallel', goal: '新版本待发布。核对导出文件，检查回归结果。', groupId: group.id, coordinatorId: 'editor',
        status: 'running', createdAt: new Date(Date.now() + 2000).toISOString(), steps: [
          { index: 2, task: '整理验收结论与待办', agentId: 'editor', dependsOn: [0, 1], status: 'queued' },
          { index: 1, task: '核查失败用例及影响范围', agentId: member.id, status: 'running', startedAt: stamp(9),
            routing: { provider: 'codex', model: 'review-model', codexEffort: 'xhigh' } },
          { index: 0, task: '汇总回归测试数据', agentId: 'qa', status: 'completed', startedAt: stamp(0), endedAt: stamp(28),
            content: '回归数据已保存', verification: { status: 'passed', exitCodes: [0, 0], reviewerName: '核验成员',
              verifiedFiles: ['internal.txt', 'reports/export.csv'],
              goals: [{ id: 1, passed: true, feedback: '导出文件回读一致', fileRefs: [2] },
                { id: 2, passed: true, feedback: '两项检查已通过', checkRefs: [1, 2] }] },
            rework: { agentId: 'qa', agentName: '质量专员', model: 'qa-model', reason: '目标 2 需补充测试范围。',
              draft: '已修正导出格式', verification: { status: 'failed', pending: ['目标 2'], exitCodes: [0, 0],
                reviewerName: '核验成员', secondReviewerName: '总调度', goals: [{ id: 2, passed: false, opinions: [
                  { id: 2, passed: true, feedback: '回归通过' }, { id: 2, passed: false, feedback: '补充测试范围' }
                ] }] },
              first: { draft: '已生成导出文件', verification: { status: 'failed', pending: ['检查 1', '检查 2'], exitCodes: [1, 1] } } } }
        ] };
      teamRuns.push(run);
      const event = (type, extra) => win.webContents.send('team:event', {
        type, runId: run.id, groupId: group.id, agentName: member.name, agentId: member.id, stepIndex: 1, ...extra
      });
      event('run-started', { run });
      win.setContentSize(950, 640);
      assert.equal(await resize('.team-workspace .column-resizer', 'Home'), 232);
      const fullPlan = Array.from({ length: 12 }, (_, index) => ({
        index, agentId: roster[index % roster.length].id, task: `核对第 ${index + 1} 项回归结果与发布清单`,
        status: index < 2 ? 'running' : 'queued', dependsOn: index === 11 ? [0, 1, 5, 10] : []
      }));
      event('plan-ready', { plan: { summary: run.goal, assignments: [] }, steps: fullPlan });
      await waitFor('document.querySelectorAll(".team-monitor-row").length === 12');
      await js('document.querySelector(".team-monitor-row:first-child").focus()');
      await moveFocus('End');
      assert.equal(await js('document.activeElement.dataset.step'), '11');
      await inspect('team-parallel-narrow');
      assert.ok(await js(`(() => {
        const list = document.querySelector(".team-side-monitor-body");
        const members = document.querySelector(".team-member-chip-grid");
        const last = list.lastElementChild;
        return members.scrollHeight === members.clientHeight &&
          list.scrollWidth === list.clientWidth && list.scrollTop > 0 &&
          last.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1 &&
          last.title.includes("核对第 12 项") && last.title.includes("、11");
      })()`));
      await resize('.team-workspace .column-resizer', 'Enter');
      win.setContentSize(1600, 920);
      const branches = [
        { index: 0, agentId: 'editor', task: '整理发布范围', status: 'completed', startedAt: stamp(0), endedAt: stamp(10) },
        { index: 1, agentId: 'qa', task: '核对回归结果', status: 'running', dependsOn: [0], startedAt: stamp(10) },
        { index: 2, agentId: member.id, task: '核实依赖变更', status: 'running', dependsOn: [0], startedAt: stamp(15) },
        { index: 3, agentId: 'editor', task: '汇总发布建议', status: 'queued', dependsOn: [1, 2] }
      ];
      event('plan-ready', { plan: { summary: run.goal, assignments: [] }, steps: branches });
      await waitFor('document.querySelectorAll(".step-connections path[data-active]").length === 2');
      assert.equal(await js('document.querySelectorAll(".flow-canvas [data-live]").length'), 2);
      assert.deepEqual(await js(`[...document.querySelectorAll(".step-direction")].map(arrow =>
        [arrow.parentNode.dataset.from, arrow.parentNode.dataset.to])`), [['1','3'], ['2','3']]);
      assert.ok(await js(`(() => {
        if (matchMedia("(prefers-reduced-motion: reduce)").matches) return true;
        const icon = document.querySelector(".flow-canvas [data-live] .step-number");
        if (getComputedStyle(icon, "::after").animationName !== "step-breathe") return false;
        return [...document.querySelectorAll(".step-direction")].every(arrow => {
          const motion = arrow.getAnimations()[0];
          if (motion?.animationName !== "step-travel" || motion.effect.getTiming().iterations !== Infinity) return false;
          motion.pause();
          const path = arrow.previousElementSibling;
          return [.25, .75, .5].every(fraction => {
            motion.currentTime = fraction * motion.effect.getTiming().duration;
            const at = path.getPointAtLength(path.getTotalLength() * (.04 + .9 * fraction)).matrixTransform(path.getScreenCTM());
            const tip = new DOMPoint().matrixTransform(arrow.getScreenCTM());
            return Math.hypot(tip.x - at.x, tip.y - at.y) < 3;
          });
        });
      })()`), '流向箭头应位于执行中节点的出线上');
      await inspect('team-flow-parallel');
      if (process.env.MA_UI_PREVIEWS) {
        // 仅导出离线样例的流程图，沿用实际组件的节点、主题和动效。
        const { graph, theme } = await js(`(() => {
          const flow = document.querySelector('.graph-viewport.flow');
          const style = getComputedStyle(flow);
          const vars = ['text', 'muted', 'accent', 'accent-soft', 'on-accent', 'success', 'surface-soft',
            'surface-solid', 'border', 'border-strong'].map(key => '--' + key + ':' + style.getPropertyValue('--' + key));
          const copy = flow.cloneNode(true);
          copy.querySelector('.flow-canvas').inert = true;
          return { graph: copy.outerHTML, theme: vars.join(';') };
        })()`);
        const css = fs.readFileSync(path.join(__dirname, '../src/renderer/src/features/team/TeamExecutionGraph.css'), 'utf8');
        fs.writeFileSync(path.join(process.env.MA_UI_PREVIEWS, 'team-flow-parallel.html'), `<!doctype html>
          <html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
          <title>MiracleAgents · 运行监控</title><style>
          :root{${theme}}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;
          background:var(--surface-soft);font:16px system-ui;color:var(--text)}
          main{width:min(96vw,850px);padding:22px;border:1px solid var(--border);background:var(--surface-solid);border-radius:22px}
          header{display:flex;align-items:center;justify-content:space-between;margin-bottom:18px}
          small{color:var(--muted)}button{font:inherit;color:inherit}
          ${css}
          .graph-steps{height:320px;flex:none}
          </style><main class="execution-graph" data-visible="true">
          <header><strong>运行监控</strong><small>并行执行 · 2 步</small></header>
          <div class="graph-steps">${graph}</div></main></html>`);
      }
      await click(toGantt);
      assert.equal(await js('document.querySelectorAll(".gantt-bar.live").length'), 2);
      const elapsed = await js('document.querySelector(".gantt-bar.live").parentElement.nextElementSibling.innerText');
      await waitFor(`document.querySelector(".gantt-bar.live").parentElement.nextElementSibling.innerText !== ${JSON.stringify(elapsed)}`);
      await inspect('team-gantt-parallel');
      await click(toFlow);
      const waitingSteps = () => js('[...document.querySelectorAll(".team-monitor-row[data-status=waiting] .parallel-status")].map(node => node.innerText)');
      const question = { action: 'user.ask', status: 'running', startedAt: stamp(17) };
      event('step-activity', { phase: 'model', wait: 'network', label: '等待网络恢复' });
      await waitFor('document.querySelector(".flow-canvas [aria-pressed=true]")?.dataset.step === "2"');
      assert.equal(await js('document.querySelectorAll(".step-direction").length'), 0);
      assert.equal(await js('document.querySelectorAll(".flow-canvas [data-live]").length'), 1);
      event('tool-started', { stepIndex: 2, toolCall: question });
      await waitFor('document.querySelector(".step-outcomes button")?.innerText === "等待 2"');
      assert.deepEqual(await waitingSteps(), ['等待网络', '等你回答']);
      assert.equal(await js('document.querySelectorAll(".run-record-card.selected .run-step-chip.waiting").length'), 2);
      assert.ok(await js('document.querySelector(".run-record-card.selected .run-record-actions").innerText.includes("等待中")'));
      assert.equal(await js('document.querySelectorAll(".flow-canvas [data-live]").length'), 0);
      await click('.step-outcomes button');
      assert.equal(await js('document.activeElement.dataset.step'), '2');
      await click('.step-outcomes button');
      assert.equal(await js('document.activeElement.dataset.step'), '1');
      await waitFor('document.querySelector(".step-current")?.innerText === "等待网络恢复"');
      await inspect('team-parallel-waits');
      win.setContentSize(950, 720);
      await js('document.documentElement.style.fontSize = "20px"');
      win.webContents.debugger.attach();
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }]
      });
      await waitFor(lensCount + ' === 0');
      await inspect('team-parallel-waits-compact');
      assert.ok(await js(`[...document.querySelectorAll('.flow-canvas button strong, .flow-canvas .step-state-label')]
        .every(node => node.scrollWidth <= node.clientWidth + 1)`), '窄窗口应完整显示示例成员名和等待原因');
      assert.ok(await js('document.querySelector(".graph-viewport").scrollWidth <= document.querySelector(".graph-viewport").clientWidth + 1'));
      const ax = await win.webContents.debugger.sendCommand('Accessibility.getFullAXTree');
      assert.ok(ax.nodes.some(node => node.role.value === 'StaticText' && node.name?.value.includes('2 步等待')));
      assert.ok(ax.nodes.some(node => node.role.value === 'button' && node.name?.value.includes('质量专员 · 等待网络')));
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
      win.webContents.debugger.detach();
      await js('document.documentElement.style.removeProperty("font-size")');
      win.setContentSize(1600, 920);
      await js('document.querySelector(".graph-switch button:first-child").focus()');
      await moveFocus('ArrowRight');
      await waitFor('document.querySelectorAll(".gantt-chart [data-status=waiting]").length === 2');
      assert.equal(await js('getComputedStyle(document.querySelector(".gantt-bar.live")).animationName'), 'none');
      event('tool-completed', { stepIndex: 2, toolCall: { ...question, status: 'completed' } });
      event('step-activity', { phase: 'model', wait: 'queued', label: '等待模型空位' });
      await waitFor('document.querySelector(".gantt-chart [data-status=waiting] .step-state-label")?.innerText === "模型排队"');
      assert.deepEqual(await waitingSteps(), ['模型排队']);
      event('step-activity', { phase: 'model', wait: null, label: '模型推理中' });
      await waitFor('!document.querySelector(".step-outcomes")');
      await click(toFlow);
      await waitFor('document.querySelectorAll(".step-direction").length === 2');
      event('step-failed', { error: '模拟连接失败', at: stamp(19) });
      event('step-skipped', { stepIndex: 3, error: '前置未完成', at: stamp(20) });
      await waitFor('document.querySelector(".step-outcomes")?.innerText.includes("被阻塞 1")');
      assert.equal(await js('document.querySelector(".flow-canvas [data-live]").dataset.step'), '2');
      await click('.step-outcomes button:last-child');
      await waitFor('document.querySelector(".step-links")?.innerText.includes("受阻于")');
      await click('.graph-follow');
      await waitFor('document.activeElement.matches(".flow-canvas [aria-pressed=true]") && document.activeElement.dataset.step === "2"');
      event('plan-ready', { plan: { summary: run.goal, assignments: [] }, steps: branches });
      await waitFor('document.querySelectorAll(".step-direction").length === 2');
      const waiting = { ...branches[2], status: 'queued', startedAt: null, dependsOn: [0, 1],
        toolCalls: [
          { action: 'team.ask', status: 'completed', startedAt: stamp(15), endedAt: stamp(18) },
          { action: 'team.depend', sourceSteps: [1], status: 'completed', startedAt: stamp(15), endedAt: stamp(22) }
        ] };
      event('step-dependencies', { stepIndex: 2, step: waiting, plan: { summary: run.goal, assignments: [] } });
      await waitFor(`document.querySelector('.flow-canvas [data-step="2"] .step-state-label')?.innerText === '等待步骤 2'`);
      assert.equal(await js('document.querySelectorAll(".step-connections path").length'), 5);
      await click('.team-detail-switch button:first-child');
      await waitFor('document.querySelector(".team-interaction-feed")?.innerText.includes("步骤 3 补充依赖 · 步骤 2")');
      await inspect('team-dependencies-dynamic');
      await click('.team-detail-switch button:first-child');
      await click(toGantt);
      await waitFor('document.querySelectorAll(".gantt-bar.linked").length === 1');
      assert.equal(await js('document.querySelectorAll(".gantt-bar.live").length'), 1);
      await click(toFlow);
      win.setContentSize(1360, 920);
      event('plan-ready', { plan: { summary: run.goal, assignments: [] }, steps: run.steps });
      const ask = { action: 'team.ask', peerName: '质量专员', peerModel: 'qa-model', startedAt: run.createdAt };
      event('tool-started', { toolCall: { ...ask, status: 'running' } });
      await waitFor('document.querySelector(".graph-detail")?.innerText.includes("咨询质量专员 · qa-model · 等待答复")');
      await waitFor('document.querySelector(".step-links")?.innerText.includes("发布负责人（等待步骤 2）")');
      assert.equal(await js(`document.querySelector('.graph-steps [data-step="2"] .step-state-label').innerText`), '等待步骤 2');
      assert.equal(await js('document.querySelectorAll(".step-connections path").length'), 2);
      assert.equal(await js('document.querySelector(".step-model").innerText'), 'codex · review-model · 推理超高');
      await inspect('team-dependencies-light');
      assert.ok(await js(`(() => {
        const [a, b, c] = [...document.querySelectorAll(".flow-canvas button")].map(node => node.getBoundingClientRect());
        return a.left === b.left && a.bottom < b.top && b.right < c.left && c.top > a.top && c.top < b.top;
      })()`));
      await click(toGantt);
      assert.equal(await js('document.querySelectorAll(".gantt-bar").length'), 2);
      assert.equal(await js('document.querySelectorAll(".gantt-bar.live").length'), 1);
      assert.ok(await js('document.querySelector(".gantt-chart [aria-pressed=true]").title.includes("核查失败用例")'));
      assert.ok(await js('document.querySelector(".gantt-bar.live").getBoundingClientRect().left < document.querySelector(".gantt-bar.finished").getBoundingClientRect().right'));
      await inspect('team-gantt-light');
      await click(toFlow);
      const stepWidth = await paneSize(stepSplit);
      assert.equal(await resize(stepSplit, 'ArrowRight'), stepWidth + 10);
      assert.equal(await js('document.querySelector(".graph-steps").offsetWidth'), stepWidth + 10);
      await click('.step-links button');
      assert.equal(await js('document.activeElement.dataset.step'), '2');
      assert.equal(await js('document.querySelectorAll(".step-links button").length'), 2);
      event('tool-completed', { toolCall: { ...ask, status: 'completed' } });
      await settle();
      assert.equal(await js('document.querySelector(".graph-steps [aria-pressed=true]").dataset.step'), '2');
      await click('.step-links button');
      await click('.graph-detail > details > summary');
      await waitFor('document.querySelector(".graph-detail")?.innerText.includes("回归数据已保存")');
      await click('.step-links button');
      assert.equal(await js('document.querySelector(".graph-steps [aria-pressed=true]").dataset.step'), '2');
      await js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowUp", bubbles:true}))');
      await waitFor('document.querySelector(".graph-detail")?.innerText.includes("已答复")');
      assert.equal(await js('document.querySelectorAll(".graph-detail .team-routing-note").length'), 1);
      assert.equal(await js('document.activeElement.dataset.step'), '1');
      nativeTheme.themeSource = 'dark';
      win.setContentSize(1120, 720);
      await waitFor('document.documentElement.dataset.theme === "dark"');
      await inspect('team-dependencies-dark');
      for (let i = 1; i <= 13; i++) {
        const read = { action: 'fs.read', startedAt: new Date(Date.parse(run.createdAt) + i).toISOString() };
        event('tool-started', { toolCall: { ...read, status: 'running' } });
        event('tool-completed', { toolCall: { ...read, status: 'completed' } });
      }
      event('step-activity', { phase: 'model', label: '正在核查报告' });
      await waitFor('document.querySelector(".step-current")?.innerText === "正在核查报告"');
      assert.ok(await js('document.querySelector(".graph-detail").innerText.includes("已答复")'));
      win.setContentSize(950, 720);
      win.webContents.debugger.attach();
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
      });
      await js('document.documentElement.style.fontSize = "20px"');
      await waitFor('document.querySelector(".execution-graph").clientWidth < 590');
      await inspect('team-dependencies-compact');
      assert.ok(await js('document.querySelector(".graph-viewport").scrollHeight <= document.querySelector(".graph-viewport").clientHeight + 1'));
      const stepHeight = await paneSize(stepSplit);
      assert.equal(await resize(stepSplit, 'ArrowDown', true), stepHeight + 1);
      assert.equal(await resize(stepSplit, 'Enter'), stepHeight);
      assert.ok(await js(`[...document.querySelectorAll(".team-monitor-row")].every(row =>
        row.scrollWidth <= row.clientWidth && row.querySelector(".parallel-task").clientWidth > 0)`));
      assert.equal(await js('getComputedStyle(document.querySelector(".graph-detail")).animationName'), 'none');
      assert.equal(await js('getComputedStyle(document.querySelector(".flow-canvas [data-live] .step-number"), "::after").animationName'), 'none');
      assert.equal(await js('getComputedStyle(document.querySelector(".step-direction")).animationName'), 'none');
      assert.ok(await js('document.querySelector(".graph-steps").getBoundingClientRect().bottom <= document.querySelector(".graph-detail").getBoundingClientRect().top'));
      await js('document.documentElement.style.removeProperty("font-size")');
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
      win.webContents.debugger.detach();
      win.setContentSize(1120, 720);
      await click('.graph-follow');
      event('step-completed', { at: stamp(36), content: '核查完成' });
      await waitFor('document.querySelector(".graph-steps [aria-pressed=true]")?.dataset.step === "2"');
      assert.equal(await js('document.querySelector(".graph-steps [aria-pressed=true] .step-state-label").innerText'), '排队中');
      assert.equal(await js('document.querySelectorAll(".step-direction, .flow-canvas [data-live]").length'), 0);
      const child = { index: 3, parentIndex: 2, agentId: 'qa', task: '独立核对回归范围', dependsOn: [],
        routing: { provider: '本地测试', model: 'qa-model' }, status: 'queued', toolCalls: [] };
      const parent = { ...run.steps[0], childIndex: 3, dependsOn: [0, 1, 3], toolRounds: 1,
        toolCalls: [{ action: 'team.delegate', status: 'completed', startedAt: stamp(36), endedAt: stamp(44) }] };
      event('step-delegated', { stepIndex: 2, parent, child, plan: { summary: run.goal, assignments: [] } });
      event('step-started', { stepIndex: 3, at: stamp(44), agentId: child.agentId, agentName: '质量专员', task: child.task });
      await waitFor('document.querySelector(\'.graph-steps [data-step="2"] .step-state-label\')?.innerText === "等待子任务"');
      await click('.graph-steps [data-step="3"]');
      await waitFor('document.querySelector(".graph-detail")?.innerText.includes("步骤 3 的子任务")');
      assert.equal(await js('document.querySelectorAll(".step-connections path").length'), 3);
      await waitFor('document.querySelector(".run-record-card.selected footer")?.innerText.includes("完成 2/4 步")');
      await click('.team-detail-switch button:first-child');
      await waitFor('document.querySelector(".team-interaction-feed")?.innerText.includes("拆出子任务")');
      assert.equal(await js('document.querySelector(".graph-steps [aria-pressed=true]").dataset.step'), '3');
      await inspect('team-delegation-timeline');
      await click('.team-detail-switch button:first-child');
      await inspect('team-delegation');
      await click(toGantt);
      assert.equal(await js('document.querySelector(".gantt-chart [aria-pressed=true]").dataset.step'), '3');
      assert.equal(await js('document.querySelectorAll(".gantt-bar.delegated").length'), 1);
      assert.equal(await js('document.querySelector(".gantt-bar.delegated").parentElement.nextElementSibling.innerText'), '8秒');
      assert.equal(await js('document.querySelectorAll(".gantt-bar.live").length'), 1);
      await inspect('team-gantt-dark');
      const replacement = { ...child, agentId: member.id, routing: { provider: '本地测试', model: member.model },
        replacement: { startedAt: stamp(44), endedAt: stamp(54), callCount: 0, reason: '复评缺少运行证据', draft: '未通过的修订稿',
          rework: { agentId: child.agentId, agentName: '质量专员', model: 'qa-model', reason: '遗漏一个分支', draft: '未通过的初稿' } } };
      const textPlan = { summary: run.goal, assignments: [{ goalIds: [1, 2] }],
        goalParts: [{ start: 0, end: 7, role: 'context' }, { start: 7, end: 14, role: 'goal' },
          { start: 14, end: run.goal.length, role: 'goal' }] };
      event('step-reassigned', { stepIndex: 3, step: replacement, plan: textPlan });
      await waitFor('document.querySelector(".graph-detail")?.innerText.includes("接替质量专员")');
      assert.equal(await js('document.querySelector(".gantt-chart [aria-pressed=true] .step-state-label").innerText'), '待接手');
      assert.equal(await js('document.querySelectorAll(".gantt-bar.live").length'), 0);
      event('step-started', { stepIndex: 3, at: stamp(57), task: child.task, dependsOn: [] });
      await waitFor(`!!document.querySelector('.gantt-chart [data-step="3"] .gantt-bar.live')`);
      assert.equal(await js('document.querySelectorAll(".gantt-bar.reassigned").length'), 1);
      assert.ok(await js('document.querySelector(".graph-detail").innerText.includes("核验成员")'));
      await click('.graph-detail .team-verification summary');
      assert.ok(await js('document.querySelector(".graph-detail").innerText.includes("复评缺少运行证据")'));
      await inspect('team-reassignment');
      await click('.graph-detail .team-verification summary');
      await click('.gantt-chart [data-step="2"]');
      assert.ok(await js('document.querySelector(".graph-detail").innerText.includes("整理验收结论")'));
      await click(toFlow);
      assert.equal(await js('document.querySelector(".flow-canvas [aria-pressed=true]").dataset.step'), '2');
      await click('.flow-canvas [data-step="3"]');
      const boardHeight = () => js('document.querySelector(".team-monitor-board").offsetHeight');
      const expandedHeight = await boardHeight();
      assert.deepEqual(await js('[...document.querySelectorAll(".team-monitor-row")].map(row => row.dataset.step)'), ['0', '1', '2', '3']);
      assert.ok(await js('document.querySelector(".team-monitor-toggle").innerText.includes("2/4 完成")'));
      assert.ok(await js('document.querySelector(".team-monitor-row[aria-current=step]").title.includes("独立核对回归范围")'));
      assert.ok(expandedHeight <= 192 && await js('document.querySelector(".team-side-monitor-body").scrollHeight <= document.querySelector(".team-side-monitor-body").clientHeight'));
      await click('.team-monitor-toggle');
      const collapsedHeight = await boardHeight();
      assert.ok(collapsedHeight <= 48 && await js('document.querySelector(".team-side-monitor-body").hidden'));
      console.log('Parallel panel (4 steps) expanded / collapsed', expandedHeight, collapsedHeight);
      await click('.team-monitor-toggle');
      await click('.team-view-switch button:first-child');
      await waitFor('!!document.querySelector(".team-chat-column")');
      await click('.team-monitor-row[data-step="0"]');
      await waitFor('document.activeElement.matches(".graph-steps [aria-pressed=true]") && document.activeElement.dataset.step === "0"');
      assert.ok(await js('document.querySelector(".graph-detail").innerText.includes("汇总回归测试数据")'));
      await waitFor('document.querySelector(".graph-detail .team-verification")?.innerText.includes("第 2 次返工")');
      assert.equal(await js('document.querySelector(".graph-detail .team-verification details").open'), false);
      await click('.graph-detail .team-verification summary');
      assert.deepEqual(await js('[...document.querySelectorAll(".graph-detail .team-verification pre")].map(el => el.innerText)'),
        ['已生成导出文件', '已修正导出格式']);
      assert.match(await js('document.querySelector(".graph-detail .team-verification details").innerText'),
        /核验成员 · 通过 回归通过[\s\S]*总调度 · 退回 补充测试范围/);
      await inspect('team-rework');
      await click('.graph-detail .team-verification summary');
      const originalStep = run.steps.find(step => step.index === 0);
      const rejection = reason => ({ status: 'failed', reviewerName: '核验成员', secondReviewerName: '总调度',
        goals: [{ id: 2, passed: false, opinions: [{ id: 2, passed: false, feedback: reason },
          { id: 2, passed: false, feedback: '补齐回归范围' }] }] });
      event('step-reassigned', { stepIndex: 0, agentName: '质量专员', plan: textPlan,
        step: { index: 0, agentId: 'qa', task: '汇总回归测试数据', status: 'queued', dependsOn: [], toolCalls: [],
          replacement: { draft: '修订版测试摘要', verification: rejection('仍缺失败用例'),
            rework: { agentName: '文档成员', model: 'writer-model', draft: '初版测试摘要', verification: rejection('未列失败用例') } } } });
      await waitFor('document.querySelector(".graph-detail .team-verification summary")?.innerText.includes("改派前")');
      await click('.graph-detail .team-verification summary');
      assert.match(await js('document.querySelector(".graph-detail .team-verification").innerText'),
        /初审 · 目标 2 · 退回[\s\S]*未列失败用例[\s\S]*初版测试摘要[\s\S]*复评 · 目标 2 · 退回[\s\S]*仍缺失败用例[\s\S]*修订版测试摘要/);
      await inspect('team-goal-reassigned');
      await click('.graph-detail .team-verification summary');
      event('step-dependencies', { stepIndex: 0, step: originalStep, plan: textPlan });
      await waitFor('!!document.querySelector(".graph-detail .goal-review")');
      const goalDetails = '.graph-detail .goal-review';
      assert.equal(await js('document.querySelector(".graph-detail .goal-review").open'), false);
      await click(goalDetails + ' summary');
      const review = await js('document.querySelector(".graph-detail .goal-review").innerText');
      assert.match(review, /核验成员复核 · 2\/2 通过/);
      assert.match(review, /目标 1 · 通过 导出文件回读一致[\s\S]*目标 2 · 通过 两项检查已通过/);
      assert.deepEqual(await js('[...document.querySelectorAll(".graph-detail .goal-source")].map(el => el.innerText)'),
        ['核对导出文件，', '检查回归结果。']);
      assert.doesNotMatch(review, /新版本待发布/);
      await inspect('team-goals');
      await click(goalDetails + ' summary');
      event('run-usage', { usage: { calls: 7, cost: 2, pricedCalls: 6, byStep: [
        { stepIndex: 0, calls: 4, pricedCalls: 3, cost: 0.25, cacheHitRatio: 0.75 }
      ] } });
      const flowWidth = await paneSize(stepSplit);
      await click('.graph-switch button:nth-child(2)');
      await waitFor('document.querySelector(".goal-detail")?.innerText.includes("步骤费用 ¥0.25（部分）")');
      const firstGoal = await js('document.querySelector(".goal-detail").innerText');
      assert.match(firstGoal, /质量专员 · 核验成员复核[\s\S]*reports\/export.csv[\s\S]*完成于[\s\S]*4 次调用 · 缓存命中 75\.0%/);
      assert.doesNotMatch(firstGoal, /internal.txt|退出码|新版本待发布/);
      await inspect('team-goal-trace');
      const goalWidth = await paneSize(stepSplit);
      assert.ok(goalWidth < flowWidth);
      assert.equal(await resize(stepSplit, 'ArrowLeft'), goalWidth - 10);
      await click('.goal-detail .team-verification button');
      assert.deepEqual(locatedFiles, [{ runId: run.id, stepIndex: 0, fileIndex: 1 }]);
      await js(`document.querySelector('.goal-list button').focus();
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown',bubbles:true}))`);
      await waitFor('document.activeElement.dataset.goal === "2"');
      const secondGoal = await js('document.querySelector(".goal-detail").innerText');
      assert.match(secondGoal, /目标 2 · 通过[\s\S]*检查 1 · 退出码 0[\s\S]*检查 2 · 退出码 0/);
      assert.doesNotMatch(secondGoal, /export.csv|internal.txt/);
      const traceSize = win.getContentSize();
      win.setContentSize(950, 640);
      await inspect('team-goal-trace-compact');
      assert.ok(await js('document.querySelector(".goal-detail").scrollHeight <= document.querySelector(".goal-detail").clientHeight + 1'));
      const audited = originalStep;
      const showReview = verification => event('step-verification', { stepIndex: 0, agentId: 'qa', verification, rework: audited.rework });
      event('step-failed', { stepIndex: 0, agentId: 'qa', agentName: '质量专员', error: '复核有分歧' });
      showReview({ ...audited.verification, status: 'failed', secondReviewerId: 'editor', secondReviewerName: '总调度',
        goals: audited.verification.goals.map(item => ({ ...item, passed: item.id !== 2, opinions: [item,
          { id: item.id, passed: item.id !== 2, feedback: item.id === 2 ? '请核对执行范围' : '文件已核对' }] })) });
      await waitFor('document.querySelectorAll(".goal-detail .goal-opinion").length === 2');
      assert.match(await js('document.querySelector(".goal-detail").innerText'),
        /目标 2 · 未通过[\s\S]*交叉复核[\s\S]*核验成员 · 通过 两项检查已通过[\s\S]*总调度 · 退回 请核对执行范围/);
      event('step-completed', { stepIndex: 0, agentId: 'qa', agentName: '质量专员', content: audited.content, at: audited.endedAt });
      showReview({ ...audited.verification, secondReviewerId: 'editor', secondReviewerName: '总调度',
        goals: audited.verification.goals.map(item => ({ ...item, opinions: [item,
          { id: item.id, passed: true, feedback: item.id === 2 ? '测试范围已核实' : '文件已核对' }] })) });
      await waitFor('document.querySelector(".goal-detail")?.innerText.includes("测试范围已核实")');
      await inspect('team-goal-cross-review');
      assert.ok(await js('document.querySelector(".goal-detail").scrollHeight <= document.querySelector(".goal-detail").clientHeight + 1'));
      showReview({ ...audited.verification, secondReviewerId: 'editor', secondReviewerName: '总调度',
        goals: audited.verification.goals.map(item => item.id !== 2 ? item : { ...item, opinions: [item,
          { id: 2, passed: true, feedback: '两项回归均通过', checkRefs: [1, 2],
            prior: { id: 2, passed: false, gap: 'evidence', feedback: '未找到回归结果' } }] }) });
      const evidenceRow = '.goal-detail details.goal-opinion';
      await waitFor('document.querySelector("' + evidenceRow + '")?.innerText.includes("求证后通过")');
      assert.equal(await js('document.querySelector("' + evidenceRow + '").open'), false);
      await click(evidenceRow + ' summary');
      assert.match(await js('document.querySelector("' + evidenceRow + '").innerText'),
        /初审 · 未找到回归结果[\s\S]*检查 · 1、2[\s\S]*复核 · 两项回归均通过/);
      await inspect('team-goal-evidence');
      await click(evidenceRow + ' summary');
      showReview(audited.verification);
      await waitFor('!document.querySelector(".goal-detail .goal-opinion")');
      win.setContentSize(...traceSize);
      await settle();
      await click('.goal-step button');
      await waitFor('document.activeElement.matches(".flow-canvas [aria-pressed=true]") && document.activeElement.dataset.step === "0"');
      await settle();
      assert.equal(await paneSize(stepSplit), flowWidth);
      const historyStep = '.run-record-card.selected .run-step-chip';
      await click('.graph-switch button:nth-child(2)');
      await waitFor('!!document.querySelector(".goal-detail")');
      assert.deepEqual(await js(`[...document.querySelectorAll('${historyStep}')].map(row => Number(row.dataset.index))`), [0, 1, 2, 3]);
      await js(`document.querySelector('${historyStep}').focus()`);
      await moveFocus('End');
      assert.equal(await js('document.activeElement.dataset.index'), '3');
      await moveFocus('ArrowUp');
      assert.equal(await js('document.activeElement.dataset.index'), '2');
      await moveFocus('Home');
      assert.ok(await js('document.activeElement.innerText.includes("2 文件 · 2 检查")'));
      const recordScroll = 'document.querySelector(".team-runs-history-scroll").scrollTop';
      const beforeEvidence = await js(recordScroll);
      await js('document.activeElement.click()');
      await waitFor('document.activeElement.matches(".graph-detail .team-verification")');
      assert.equal(await js('document.activeElement.getAttribute("aria-label")'), '第 1 步验收记录');
      assert.match(await js('document.activeElement.innerText'), /检查退出码 · 0 \/ 0[\s\S]*internal.txt[\s\S]*reports\/export.csv/);
      assert.equal(await js(recordScroll), beforeEvidence);
      await inspect('team-step-evidence');
      await click('.graph-detail .team-verification button');
      assert.deepEqual(locatedFiles.at(-1), { runId: run.id, stepIndex: 0, fileIndex: 0 });
      await escape();
      await waitFor(`document.activeElement.matches('${historyStep}[aria-current=step][data-index="0"]')`);
      await click('.graph-switch button:last-child');
      await click(historyStep + '[data-index="3"]');
      await waitFor('document.activeElement.matches(".graph-detail .team-verification") && document.querySelector(".graph-viewport.gantt [aria-pressed=true]")?.dataset.step === "3"');
      assert.match(await js('document.activeElement.innerText'), /接替质量专员/);
      await escape();
      assert.equal(await js('document.activeElement.dataset.index'), '3');
      await click('.graph-switch button:first-child');
      await click('.team-monitor-row[data-step="2"]');
      assert.equal(await js('document.activeElement.dataset.step'), '2');
      await click('.graph-follow');
      await waitFor('document.querySelector(".graph-steps [aria-pressed=true]")?.dataset.step === "3"');
      assert.ok(await js('!document.querySelector(".team-monitor-row[aria-current]")'));
      await click('.run-record-card:last-child');
      await waitFor('document.querySelector(".graph-detail")?.innerText.includes("核对费用")');
      assert.equal(await js('document.querySelectorAll(".step-connections path").length'), 0);
      await click('.team-view-switch button:first-child');
      await waitFor('document.querySelectorAll(".thread-switcher button").length === 5');
      await click('.thread-switcher button:last-child');
      await waitFor('document.querySelector(".team-agent-thread")?.getAttribute("aria-label") === "第 4 步成员会话"');
      event('step-completed', { stepIndex: 3, agentId: child.agentId, agentName: '质量专员', content: '子任务已核实' });
      await waitFor('document.querySelector(".team-agent-thread-body")?.innerText.includes("子任务已核实")');
      await click('.thread-switcher button:first-child');
      const memberInput = '.team-agent-thread textarea';
      const submit = '.team-agent-thread .send-button';
      await fill('.team-chat-column .composer textarea', '保留总调度草稿');
      await click('.thread-switcher button:nth-child(2)');
      await waitFor('document.querySelector(".team-agent-thread-body")?.innerText.includes("回归数据已保存")');
      assert.ok(await js('document.querySelector(".team-agent-thread header small").innerText.includes("追问使用")'));
      await fill(memberInput, '保留质量专员草稿');
      await js('document.querySelector(".team-agent-thread textarea").focus(); document.activeElement.setSelectionRange(2, 5)');
      await shortcut(',');
      await waitFor('document.activeElement.matches(".route-layer.active .page-heading h1")');
      await click('.preferences-dock [data-section="permissions"]');
      await waitFor('document.querySelector(".route-layer.active .page-heading h1")?.innerText === "权限与安全"');
      await click('.settings-back');
      await waitFor('document.activeElement.matches(".team-agent-thread textarea")');
      assert.deepEqual(await js('[document.activeElement.value, document.activeElement.selectionStart, document.activeElement.selectionEnd]'),
        ['保留质量专员草稿', 2, 5]);
      console.log('Team keyboard view switch, graph, opaque mode, accessibility tree and draft selection return OK');
      await js(`const tab = document.querySelector('.thread-switcher [aria-pressed=true]');
        tab.focus(); tab.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}))`);
      await waitFor('document.querySelector(".team-agent-thread header")?.innerText.includes("核验成员")');
      assert.equal(await js('document.querySelector(".team-agent-thread textarea").value'), '');
      assert.ok(await js('!!document.querySelector(".team-agent-thread .stop-button")'));
      await fill(memberInput, '请核对回归结果中的失败原因');
      await click(submit);
      await waitFor('document.querySelector(".team-agent-thread-body")?.innerText.includes("正在逐项核对失败原因")');
      assert.equal(replies[0].threadKey, 'parallel:1');
      assert.equal(replies[0].agentId, member.id);
      await click('.thread-switcher button:nth-child(2)');
      assert.equal(await js('document.querySelector(".team-agent-thread textarea").value'), '保留质量专员草稿');
      assert.ok(await js('!document.querySelector(".team-agent-thread-body").innerText.includes("正在逐项核对失败原因")'));
      assert.equal(await js('document.querySelectorAll(".team-agent-thread").length'), 1);
      assert.ok(await js('document.querySelector(".thread-switcher").innerText.includes("回复中")'));
      await click(submit);
      await waitFor('document.querySelector(".team-agent-thread-body")?.innerText.includes("正在复查质量数据")');
      assert.equal(replies[1].threadKey, 'parallel:0');
      assert.equal(await js('document.querySelectorAll(".thread-switcher [data-status=running]").length'), 2);
      await click('.thread-switcher button:nth-child(3)');
      assert.ok(await js('document.querySelector(".team-agent-thread-body").innerText.includes("正在逐项核对失败原因")'));
      assert.ok(await js('!document.querySelector(".team-agent-thread-body").innerText.includes("正在复查质量数据")'));
      replies[1].reply.resolve('质量数据已重新统计');
      await waitFor('document.querySelectorAll(".thread-switcher [data-status=running]").length === 1');
      await fill(memberInput, '这是下一条草稿');
      assert.equal(await js('document.querySelector(".team-agent-thread .send-button").disabled'), true);
      assert.equal(await js('document.querySelectorAll(".agent-bubble.streaming").length'), 1);
      await inspect('team-thread-stream');
      const stream = content => event('agent-message-delta', { threadKey: 'parallel:1', content });
      const rows = Array.from({ length: 100 }, (_, i) => `第 ${i + 1} 项检查通过`).join('\n\n');
      for (let length = 1; length <= 100; length++) stream(rows.slice(0, length));
      stream(rows);
      const threadBody = 'document.querySelector(".team-agent-thread-body")';
      await waitFor(`${threadBody}.innerText.includes("第 100 项检查通过") && ${threadBody}.scrollTop > 300`);
      await js(`${threadBody}.dispatchEvent(new WheelEvent("wheel")); ${threadBody}.scrollTop = 150`);
      await waitFor('!!document.querySelector(".thread-latest")');
      stream(rows + '\n\n等待最终复核');
      await waitFor(`${threadBody}.innerText.includes("等待最终复核")`);
      await settle();
      assert.ok(Math.abs(await js(`${threadBody}.scrollTop`) - 150) < 2);
      await click('.thread-switcher button:nth-child(2)');
      await click('.thread-switcher button:nth-child(3)');
      await waitFor(`Math.abs(${threadBody}.scrollTop - 150) < 2`);
      await click('.thread-latest');
      await waitFor(`${threadBody}.scrollHeight - ${threadBody}.clientHeight - ${threadBody}.scrollTop < 2`);
      assert.equal(replies.length, 2);
      stream('最后一个临时片段');
      replies[0].reply.resolve('复核完成。两条失败用例已定位到测试环境配置，修复后回归通过。');
      await waitFor('document.querySelector(".agent-direct-result")?.innerText.includes("修复后回归通过")');
      await settle();
      assert.ok(!await js(`${threadBody}.innerText.includes("最后一个临时片段")`));
      assert.equal(await js('document.querySelectorAll(".agent-bubble.streaming").length'), 0);
      assert.equal(await js('document.querySelector(".team-agent-thread textarea").value'), '这是下一条草稿');
      nativeTheme.themeSource = 'light';
      await waitFor('document.documentElement.dataset.theme === "light"');
      await inspect('team-thread-reply');
      await fill(memberInput, '模拟拒绝');
      await click(submit);
      await waitFor('document.querySelector(".team-agent-thread .send-button").disabled');
      await fill(memberInput, '保留新输入');
      replies[2].reply.resolve({ ok: false, error: '离线模拟未发送' });
      await waitFor('document.querySelector(".team-agent-thread [role=alert]")?.innerText.includes("离线模拟未发送")');
      assert.equal(await js('document.querySelector(".team-agent-thread textarea").value'), '保留新输入');
      await click('.thread-switcher button:nth-child(2)');
      await waitFor('document.querySelector(".team-agent-thread-body")?.innerText.includes("质量数据已重新统计")');
      await js(`document.querySelector('.thread-switcher [aria-pressed=true]').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))`);
      await waitFor('!!document.querySelector(".team-main-scroll")');
      assert.equal(await js('document.querySelector(".team-chat-column textarea").value'), '保留总调度草稿');
      assert.ok(await js('!document.querySelector(".team-main-scroll").innerText.includes("修复后回归通过")'));
      const stopStep = '.team-thread-stop-step';
      const stopCalls = [];
      const stopGate = Promise.withResolvers();
      ipcMain.handle('team:cancel-step', (_event, payload) => {
        stopCalls.push(payload);
        return stopCalls.length === 1 ? { ok: false, error: '该执行已过期' } : stopGate.promise;
      });
      const nativeStep = { index: 1, agentId: member.id, task: '检查项目', status: 'running', attemptId: 'attempt-1', attemptNo: 1,
        routing: { provider: 'codex', model: 'review-model', codexEffort: 'xhigh' } };
      event('plan-ready', { steps: [{ index: 0, status: 'running', agentId: 'qa', task: '独立验证' }, nativeStep] });
      await waitFor('document.querySelectorAll(".thread-switcher button").length === 3');
      await click('.thread-switcher button:nth-child(2)');
      assert.ok(await js('!document.querySelector(".team-thread-stop-step")'));
      await click('.thread-switcher button:nth-child(3)');
      await waitFor('document.querySelector(".team-agent-thread .agent-task-bubble")?.innerText.includes("推理超高")');
      await click(stopStep);
      await waitFor('document.querySelector(".team-agent-thread [role=alert]")?.innerText.includes("该执行已过期")');
      event('step-verification', { attemptId: 'attempt-1', verification: { status: 'checking' } });
      await waitFor('!document.querySelector(".team-thread-stop-step")');
      event('step-verification', { attemptId: 'attempt-1', verification: { status: 'reworking' } });
      event('step-started', { attemptId: 'attempt-2', attemptNo: 2, task: nativeStep.task });
      await waitFor('!!document.querySelector(".team-thread-stop-step")');
      assert.ok(await js('!document.querySelector(".team-agent-thread [role=alert]")'));
      await js('document.querySelector(".team-thread-stop-step").click();document.querySelector(".team-thread-stop-step").click()');
      await waitFor('document.querySelector(".team-thread-stop-step").disabled');
      assert.deepEqual(stopCalls, ['attempt-1', 'attempt-2'].map(attemptId => ({ runId: run.id, stepIndex: 1, attemptId })));
      await inspect('team-stop-step');
      stopGate.resolve({ ok: true });
      event('step-canceled', { attemptId: 'attempt-2', error: '已取消' });
      await waitFor('document.querySelector(".thread-switcher button:nth-child(3)").dataset.status === "canceled"');
      event('agent-delta', { attemptId: 'attempt-2', content: '过期片段' });
      event('step-completed', { attemptId: 'attempt-2', content: '过期结果' });
      await settle();
      assert.equal(await js('document.querySelector(".thread-switcher button:nth-child(3)").dataset.status'), 'canceled');
      assert.equal(await js('document.querySelector(".thread-switcher button:nth-child(2)").dataset.status'), 'running');
      assert.ok(await js('!document.querySelector(".team-thread-stop-step")'));
      await click('.thread-switcher button:first-child');
      console.log('Team codex step cancellation, stale attempts and late events OK');
      nativeTheme.themeSource = 'dark';
      run.status = 'canceled';
      event('run-canceled', { run });
      await waitFor('!document.querySelector(".team-chat-column .stop-button")');
      const addMember = '.team-member-head [aria-label="新增成员"]';
      const saveMember = '.team-agent-editor footer .primary';
      await click(addMember);
      await fill('.team-editor input[name=name]', '需求分析师');
      await click('.team-editor input[name=joinGroup]');
      await changeChoice(agentProvider, 'codex-native');
      await waitFor('document.querySelector(".team-agent-editor select[name=model]").value === ' + JSON.stringify(defaultModel.id));
      await changeChoice(agentEffort, chosenEffort);
      await click(saveMember);
      await waitFor('document.querySelector(".member-scope").innerText.includes("全部 4")');
      const analyst = roster.find(agent => agent.name === '需求分析师');
      assert.equal(analyst.providerId, 'codex-native');
      assert.equal(analyst.codexEffort, chosenEffort);
      assert.equal(await js('document.querySelectorAll(".team-member-chip").length'), 3);
      await click('.member-scope button:last-child');
      assert.equal(await js('document.querySelectorAll(".team-member-chip").length'), 4);
      await click('.member-actions [aria-label="搜索团队成员"]');
      await fill('.member-search', '需求分析师');
      assert.equal(await js('document.querySelectorAll(".team-member-chip").length'), 1);
      // 后续多群用例启用费用上限，将新成员切回带单价的离线模型。
      await click('.team-member-chip');
      await waitFor('document.querySelector(".team-agent-editor select[name=provider]")?.value === "codex-native"');
      await changeChoice(agentProvider, 'offline');
      await changeChoice(modelChoice, 'offline-model');
      await click(saveMember);
      await waitFor('!document.querySelector(".team-agent-editor")');
      assert.ok(!analyst.codexEffort);
      await click('.member-scope button:first-child');
      assert.equal(await js('document.querySelectorAll(".team-member-chip").length'), 0);
      await fill('.member-search', 'REPORT-MODEL');
      assert.equal(await js('document.querySelector(".team-member-chip b").innerText'), '发布负责人');
      await js('document.querySelector(".member-search").focus()');
      await escape();
      assert.ok(await js('document.activeElement.matches(".member-actions [aria-label=搜索团队成员]")'));
      assert.equal(await js('document.querySelectorAll(".team-member-chip").length'), 3);
      const reviewSharing = '.team-chat-column .composer-bar input[role=switch]';
      const shareControl = `document.querySelector('${reviewSharing}')`;
      assert.equal(await js(`${shareControl}?.checked`), false);
      assert.match(await js(`${shareControl}.getAttribute('aria-description')`), /本次派发.*跨模型服务/);
      await click(reviewSharing);
      assert.equal(await js(`${shareControl}.checked`), true);
      await click(addMember);
      await fill('.team-editor input[name=name]', '报告助理');
      await changeChoice(ability, 'routine');
      assert.equal(await js('document.querySelector("input[name=joinGroup]").checked'), true);
      await click(saveMember);
      await waitFor('document.querySelectorAll(".team-member-chip").length === 4');
      await waitFor(`${shareControl}?.checked === false`);
      const assistant = roster.find(agent => agent.name === '报告助理');
      assert.ok(group.memberIds.includes(assistant.id));
      assert.equal(assistant.capability, 'routine');
      nativeTheme.themeSource = 'light';
      await waitFor('document.documentElement.dataset.theme === "light"');
      await click('.team-group-item .conversation-actions button');
      await waitFor('document.querySelector(".team-group-editor .workspace-field select")?.disabled');
      await changeChoice('.team-group-editor select[name=coordinator]', 'editor');
      await fill('.editor-roster input[type=search]', 'report-model');
      assert.equal(await js('document.querySelectorAll(".roster-list label").length'), 1);
      await click('.roster-list input');
      assert.ok(await js('document.querySelector(".team-editor-error").innerText.includes("总调度")'));
      assert.equal(await js('document.querySelector(".team-group-editor .primary").disabled'), true);
      await click('.roster-list input');
      await fill('.editor-roster input[type=search]', '');
      await inspect('team-roster-light');
      win.setContentSize(650, 680);
      await js('document.documentElement.style.fontSize = "19px"');
      await inspect('team-roster-compact');
      assert.ok(await js('document.querySelector(".team-editor footer").getBoundingClientRect().bottom <= innerHeight'));
      await js('document.documentElement.style.removeProperty("font-size")');
      win.setContentSize(1120, 720);
      await click('.team-group-editor footer .primary');
      await waitFor('!document.querySelector(".team-group-editor")');
      assert.equal(group.coordinatorId, 'editor');
      assert.equal(group.memberIds.length, 4);
      await click('.team-member-chip:last-child');
      assert.equal(skillReads, initialSkillReads);
      await click('.editor-rules summary');
      await waitFor('!document.querySelector(".editor-rules [role=status]")');
      assert.equal(skillReads, initialSkillReads + 1);
      await fill('.editor-rules textarea', '临时规则');
      await js('document.querySelector(".team-agent-editor").dispatchEvent(new Event("cancel", {cancelable:true}))');
      await waitFor('!document.querySelector(".team-agent-editor")');
      assert.notEqual(assistant.systemPrompt, '临时规则');
      await click('.team-member-chip[aria-label^="发布负责人"]');
      await click('.team-agent-editor .editor-check input');
      assert.ok(await js('document.querySelector(".team-agent-editor [role=alert]").innerText.includes("需要重新指定总调度")'));
      await click(saveMember);
      await waitFor('document.querySelector(".team-cost-warning")?.innerText.includes("指定的总调度")');
      assert.equal(await js('document.querySelector(".team-chat-column .send-button").disabled'), true);
      await click('.team-cost-warning button');
      await changeChoice('.team-group-editor select[name=coordinator]', 'expert');
      await click('.team-group-editor footer .primary');
      await waitFor('!document.querySelector(".team-cost-warning") && !document.querySelector(".team-chat-column .send-button").disabled');
      assert.equal(group.coordinatorId, member.id);
      assert.equal(await js('document.querySelector(".team-chat-column textarea").value'), '保留总调度草稿');
      await click(reviewSharing);
      assert.equal(await js(`${shareControl}.checked`), true);
      await click('.team-sidebar .primary-icon');
      await fill('.team-group-editor input[name=name]', '文档工作群');
      await changeChoice('.team-group-editor select[name=coordinator]', 'qa');
      await click('.team-group-editor footer .primary');
      await waitFor('document.querySelector(".team-chat-column h1")?.innerText === "文档工作群"');
      assert.equal(await js(`${shareControl}?.checked`), false);
      assert.equal(await js('document.querySelector(".team-chat-column textarea").value'), '');
      assert.equal(await js('document.querySelector(".member-toggle").ariaExpanded'), 'false');
      await click('.member-toggle');
      assert.ok(await js('document.querySelector(".team-member-chip[aria-label^=质量专员]").title.includes("总调度")'));
      await fill('.team-chat-column textarea', '新群独立草稿');
      await click('.member-actions [aria-label="搜索团队成员"]');
      await fill('.member-search', 'qa-model');
      await inspect('team-directory');
      await click('.team-view-switch button:last-child');
      await waitFor('document.querySelector(".team-runs-history-head em")?.innerText === "0 条"');
      assert.equal(await js('document.querySelectorAll(".run-record-card").length'), 0);
      assert.equal(await js('!!document.querySelector(".team-header-subtitle")'), false);
      await click('.team-runs-history-head button:last-child');
      await waitFor(`document.querySelectorAll(".run-record-card").length === ${teamRuns.length}`);
      const keyboard = win.webContents.debugger;
      keyboard.attach();
      try {
        await keyboard.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
        await js('document.querySelector(".run-record-card:last-child h3 button").focus()');
        assert.ok(await js('document.activeElement.matches(".run-record-card:last-child h3 button")'));
        const enterKey = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
        await keyboard.sendCommand('Input.dispatchKeyEvent', { ...enterKey, type: 'keyDown', text: '\r' });
        await keyboard.sendCommand('Input.dispatchKeyEvent', { ...enterKey, type: 'keyUp' });
      } finally {
        keyboard.detach();
      }
      await waitFor('document.querySelector(".run-record-card:last-child h3 button").getAttribute("aria-pressed") === "true"');
      assert.equal(await js('document.querySelector(".team-header-subtitle").innerText'),
        group.name + ' · ' + await js('document.querySelector(".run-record-card:last-child h3 button").innerText'));
      assert.equal(await js('document.querySelector(".team-monitor-board")'), null);
      assert.ok(await js('document.querySelector(".execution-graph").innerText.includes("核对费用")'));
      await inspect('team-run-scope');
      await click('.team-detail-switch button:first-child');
      assert.equal(await js('document.querySelector(".team-detail-scroll > strong").innerText'), group.name);
      assert.ok(await js('document.querySelector(".run-timeline").innerText.includes("核对费用")'));
      await click('.team-detail-switch button:first-child');
      await click('.team-runs-history-head button:first-child');
      await waitFor('!document.querySelector(".run-record-card") && !document.querySelector(".team-header-subtitle")');
      await click('.team-detail-switch button:first-child');
      assert.equal(await js('document.querySelector(".team-detail-scroll").innerText'), '暂无运行记录');
      await click('.team-detail-switch button:first-child');
      assert.equal(await js('document.querySelectorAll(".team-monitor-scroll .inspector-block").length'), 1);
      await click('.team-group-link:not([aria-current])');
      await waitFor(`document.querySelectorAll(".run-record-card").length === ${teamRuns.length}`);
      await click('.team-view-switch button:first-child');
      await waitFor('document.querySelector(".team-chat-column textarea").value === "保留总调度草稿"');
      assert.equal(await js('!!document.querySelector(".member-search")'), false);
      assert.ok(await js('document.querySelector(".team-member-chip[aria-label^=核验成员]").title.includes("总调度")'));
      assert.equal(member.model, 'offline-model');
      assert.equal(group.runCostLimit, 1.5);
      console.log('Team directory, model drafts, lazy skills, coordinator and independent group drafts OK');
      await require('./smoke-team-runtime.cjs')({ ipcMain, store: teamStore, js, click, fill, waitFor, inspect });
      await require('./smoke-team-outcomes.cjs')({ ipcMain, store: teamStore, win, nativeTheme, js, click, waitFor, inspect, locatedFiles });
      nativeTheme.themeSource = 'dark';
    }
    if (route === 'bots') {
      await waitFor('!!document.querySelector("#bot-prompt")');
      assert.ok(await js('document.querySelector(".bot-composer-actions .primary").getBoundingClientRect().bottom < innerHeight'));
      assert.ok(await js('!document.querySelector(".bot-model-options").open'));
      await click('.bot-examples button');
      assert.ok(await js('document.querySelector("#bot-prompt").value.startsWith("每天早上")'));
      await click('.bot-model-options summary');
      assert.ok(await js('document.querySelector("#planner-model-model-select").offsetWidth > 0'));
      await fill('#execution-model-model-select', 'offline-model');
      await js('document.querySelector("#execution-model-model-select").dispatchEvent(new Event("change", { bubbles: true }))');
      await inspect('bot-models');
      await click('.bot-model-options summary');
      assert.equal(await js('document.querySelector("#execution-model-model-select").value'), 'offline-model');
      await js('document.querySelector(".bot-feedback-grid").scrollIntoView({ block: "center" })');
      await inspect('bot-feedback');
      await js('document.querySelector(".automations-page").scrollTop = 0');
      const botLayout = () => js(`(() => {
        const cards = [...document.querySelectorAll(".bot-grid > .card")].map(card => card.getBoundingClientRect());
        return { columns: new Set(cards.map(card => card.left)).size, gap: cards[2].top - cards[0].bottom,
          feedback: cards[2].left, rules: cards[0].left, width: cards[0].width };
      })()`);
      const layout = await botLayout();
      assert.equal(layout.columns, 2);
      assert.equal(layout.feedback, layout.rules);
      assert.equal(layout.gap, 14);
      const botWidth = await resize('.bot-grid .column-resizer.left', 'End');
      assert.equal((await botLayout()).width, botWidth);
      await resize('.bot-grid .column-resizer.left', 'Enter');
      const windowSize = win.getContentSize();
      win.setContentSize(1550, 900);
      await inspect('bot-wide');
      assert.equal((await botLayout()).columns, 3);
      win.setContentSize(850, 680);
      await inspect('bot-narrow');
      assert.equal((await botLayout()).columns, 1);
      win.setContentSize(...windowSize);
      assert.ok(await js('document.querySelector("#bot-prompt").value.startsWith("每天早上")'));
    }
    await inspect('workspace-' + route);
    if (route === 'settings') await click('.settings-back');
  }
  await jump('团队运行监控');
  await waitFor('location.hash === "#/team" && !!document.querySelector(".team-runs-mode")');
  await jump('记忆');
  await waitFor('location.hash === "#/capabilities" && document.querySelector(".memory-grid")?.offsetWidth > 0');
  await waitFor('document.querySelector(".memory-item p")?.innerText === "发布前核对验收记录。"');
  await click('.memory-auto-toggle [role=switch]');
  await waitFor('document.querySelector(".memory-auto-toggle input").checked');
  assert.equal(autoExtract, true);
  await inspect('dock-memory');
  await click('.memory-auto-toggle input');
  await waitFor('!document.querySelector(".memory-auto-toggle input").checked');
  assert.equal(autoExtract, false);
  await jump('Bot');
  await waitFor('location.hash === "#/bots"');
  assert.ok(await js('document.querySelector("#bot-prompt").value.startsWith("每天早上")'));
  await click('.dock-item[href="#/projects"]');
  await waitFor('!document.querySelector("#task-history").hidden');
  await jump('预算');
  await waitFor('location.hash === "#/models" && document.querySelector(".models-page h1").innerText === "用量与预算"');
  await waitFor('document.activeElement.matches(".models-page h1")');
  await jump('供应商');
  await waitFor('document.querySelector(".models-page h1").innerText === "模型连接"');
  await jump('未命中标题和消息');
  await waitFor('location.hash === "#/projects" && document.querySelector(".task-search input").value === "未命中标题和消息"');
  await click('.task-search button');
  assert.equal(await js('document.querySelectorAll(".task-row").length'), 2);
  await click('.workspace-toggle');
  await waitFor('!!document.querySelector("#workspace-title")');
  await click('.workspace-field button');
  await waitFor('document.querySelector(".workspace-field select").value === "project-test"');
  await inspect('project-directory-picker');
  await click('.workspace-dialog footer .primary');
  await waitFor('document.querySelector(".workspace-toggle").innerText.includes("示例项目")');
  const created = store.listConversations().filter(item => item.id !== task.id && item.id !== empty.id);
  assert.equal(created.length, 1);
  assert.equal(created[0].projectId, workspace.id);
  assert.equal(store.getConversation(empty.id).projectId, 'default');
  assert.equal(store.getConversation(task.id).projectId, 'default');
  await inspect('project-directory-bound');
  await click('.workspace-toggle');
  await js(`(() => {
    const select = document.querySelector(".workspace-field select");
    select.value = 'default';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await click('.workspace-dialog footer .primary');
  await waitFor('document.querySelector(".workspace-toggle").innerText.includes("项目目录")');
  assert.equal(store.listConversations().length, 3);
  assert.equal(store.getConversation(created[0].id).projectId, 'default');

  const paused = store.createConversation({ mode: 'craft', providerId: 'locked', model: 'offline-model' });
  store.setPinned(empty.id, false);
  store.setPinned(paused.id, true);
  store.appendMessage(paused.id, { role: 'user', content: '核对已完成的步骤并继续。' });
  paused.checkpoint = { id: 'saved', completedRounds: 32, maxToolRounds: 96, recovery: 'resume' };
  settings.providers.push({ ...structuredClone(settings.providers[0]), id: 'locked', label: '受限通道',
    apiKeyConfigured: false, apiKeyUnavailable: true });
  await click('.dock-brand button');
  await win.loadFile(path.join(root, 'renderer/index.html'));
  await waitFor('document.querySelectorAll(".task-row").length === 4');
  assert.ok(await js('document.querySelector("#task-history").hidden'));
  await jump('搜索任务');
  await waitFor('document.activeElement.matches(".task-search input") && !document.querySelector("#task-history").hidden');
  await click('.task-row .task-link');
  await waitFor('document.querySelector(".craft-checkpoint")?.innerText.includes("检查点已保留")');
  await jump('预算');
  await click('.settings-back');
  await inspect('checkpoint-credential');
  await click('.craft-checkpoint button');
  await waitFor('document.activeElement?.getAttribute("aria-describedby") === "provider-key-help"');
  assert.ok(await js('document.querySelector(".provider-row.active").innerText.includes("受限通道")'));
  await inspect('provider-credential');
  assert.ok(await js('document.querySelector(".settings-back").getBoundingClientRect().top >= 0'));
  await fill('.models-detail input[type="password"]', 'offline-replacement');
  await click('.models-detail .button-row .primary');
  await waitFor('!document.querySelector("#provider-key-help")');
  await click('.settings-back');
  await waitFor('location.hash === "#/projects"');
  await waitFor('document.querySelector(".craft-checkpoint button")?.innerText.includes("从检查点继续")');
  assert.equal(sends, 1);
  await click('.craft-checkpoint button');
  await waitFor(`${status}.includes("恢复中")`);
  assert.ok(await js(`${sidebarStatus}.includes("恢复中")`));
  resumeGate.resolve();
  await waitFor(`${status}.includes("已完成")`);
  assert.equal(sends, 2);
  assert.equal(paused.messages.filter(message => message.role === 'user').length, 1);
  console.log('Project queue, approval, retry, resume and late events OK');
  const editor = '.task-composer textarea';
  const text = () => js('document.querySelector(".task-composer textarea").value');
  await switchProject(workspace.id, 0);
  await fill(editor, '项目一的草稿');
  await click('.add-menu-trigger');
  await click('.add-menu-popover button');
  await waitFor('document.querySelector(".attachment-chip b")?.innerText === "项目说明.md"');
  await switchProject(second.id, 0);
  assert.equal(await text(), '');
  assert.equal(await js('document.querySelectorAll(".attachment-chip").length'), 0);
  await fill(editor, '同名项目的草稿');
  await switchProject(workspace.id, 0);
  assert.equal(await text(), '项目一的草稿');
  await click('.new-task');
  await waitFor('document.querySelectorAll(".task-row").length === 1');
  assert.equal(await text(), '项目一的草稿');
  assert.equal(await js('document.querySelector(".attachment-chip b").innerText'), '项目说明.md');
  const [first] = store.listConversations(workspace.id);
  assert.equal(first.projectId, workspace.id);
  await click('.new-task');
  await waitFor('document.querySelectorAll(".task-row").length === 2');
  assert.equal(await text(), '');
  await click('.task-row:not(.selected) .task-link');
  assert.equal(await text(), '项目一的草稿');
  await fill('.task-search input', paused.messages[0].content);
  await waitFor('document.querySelector(".conversation-list").innerText.includes("没有匹配任务")');
  await switchProject('default', 4);
  assert.equal(await js('document.querySelector(".task-search input").value'), '');
  await fill('.task-search input', paused.messages[0].content);
  await waitFor('document.querySelectorAll(".task-row").length === 1');
  await switchProject(workspace.id, 2);
  assert.equal(await text(), '项目一的草稿');
  await inspect('project-scope');
  await inspectPicker('.task-scope select', 'project-scope-picker', 'option:checked');
  await win.loadFile(path.join(root, 'renderer/index.html'));
  await waitFor('document.querySelectorAll(".task-row").length === 2');
  assert.equal(await js('document.querySelector(".task-scope select").value'), workspace.id);
  assert.equal(await text(), '项目一的草稿');
  await switchProject(second.id, 0);
  assert.equal(await text(), '同名项目的草稿');
  await click('.add-menu-trigger');
  await click('.add-menu-popover button');
  await waitFor('document.querySelector(".attachment-chip b")?.innerText === "界面预览.png"');
  await switchProject(workspace.id, 2);
  assert.equal(await js('document.querySelectorAll(".attachment-chip").length'), 0);
  await click('.workspace-toggle');
  await fill('.workspace-field select', second.id);
  await js('document.querySelector(".workspace-field select").dispatchEvent(new Event("change", { bubbles: true }))');
  await click('.workspace-dialog footer .primary');
  await waitFor('document.querySelector(".task-scope select").value === "project-second" && !!document.querySelector(".selected")');
  assert.equal(store.getConversation(first.id).projectId, workspace.id);
  assert.equal(store.listConversations(second.id).length, 1);
  assert.equal(await text(), '同名项目的草稿');
  assert.equal(await js('document.querySelector(".attachment-chip b").innerText'), '界面预览.png');
  await switchProject(workspace.id, 2);
  assert.equal(await text(), '项目一的草稿');
  await switchProject('', 7);
  store.renameConversation(first.id, '整理交付记录');
  store.appendMessage(first.id, { role: 'assistant', content: '已整理交付记录。', run: {
    id: 'scope-run', mode: 'craft', status: 'completed', steps: [],
    artifacts: [{ id: 'file', type: 'file', path: 'docs/验收记录.md', name: '验收记录.md', updatedAt: new Date().toISOString() }]
  } });
  const [interrupted] = store.listConversations(second.id);
  const otherTask = store.listConversations(workspace.id).find(item => item.id !== first.id);
  store.renameConversation(otherTask.id, '归档发布资料');
  const reports = Array.from({ length: 50 }, (_, index) => ({
    type: 'file', id: 'report-' + index, path: 'reports/' + index + '.md', name: index + '.md'
  }));
  store.appendMessage(otherTask.id, { role: 'assistant', content: '已归档。', run: {
    id: 'archive-run', mode: 'craft', status: 'completed', steps: [],
    artifacts: [...reports, { type: 'file', id: 'file', path: 'archive/验收记录.md', name: '验收记录.md' }]
  } });
  store.setMode(interrupted.id, 'craft');
  store.appendMessage(interrupted.id, { role: 'user', content: '检查归档文件。' });
  interrupted.checkpoint = { id: 'archive', completedRounds: 64, maxToolRounds: 96, recovery: 'resume' };
  await switchProject(workspace.id, 2);
  if (await js('document.querySelector(".task-inspector").hidden')) await click('.inspector-toggle');
  await click('.inspector-tabs button:last-child');
  const artifactVisible = 'document.querySelector(".artifact-card b")?.innerText === "验收记录.md"';
  await waitFor(artifactVisible);
  await inspect('project-scope-artifacts');
  await switchProject(second.id, 1);
  await waitFor('document.querySelector(".craft-checkpoint")?.innerText.includes("64 / 96")');
  assert.equal(await js('document.querySelectorAll(".artifact-card").length'), 0);
  await switchProject(workspace.id, 2);
  await waitFor(artifactVisible);
  assert.equal(await js('document.querySelectorAll(".craft-checkpoint").length'), 0);
  await click('.task-views button:nth-child(2)');
  await waitFor('document.querySelectorAll(".conversation-list .task-row").length === 50');
  await click('.conversation-list > button');
  await waitFor('document.querySelectorAll(".conversation-list .task-row").length === 52');
  await fill('.task-search input', '验收记录');
  await waitFor('document.querySelectorAll(".conversation-list .task-row").length === 2');
  await click('.task-link[title="archive/验收记录.md"]');
  await waitFor('document.querySelector(".artifact-card[aria-current] b")?.title === "archive/验收记录.md"');
  const hitVisible = `(() => {
    const card = document.querySelector('.artifact-card[aria-current]').getBoundingClientRect();
    const panel = document.querySelector('.inspector-panel').getBoundingClientRect();
    const tabs = document.querySelector('.inspector-tabs').getBoundingClientRect();
    return panel.top >= tabs.bottom && card.top >= panel.top && card.bottom <= panel.bottom;
  })()`;
  await waitFor(hitVisible);
  await js('document.querySelector(".inspector-panel").scrollTop = 0');
  await click('.task-link[title="archive/验收记录.md"]');
  await waitFor(hitVisible);
  assert.equal(await js('document.querySelector(".task-header h1").innerText'), '归档发布资料');
  assert.equal(await text(), '');
  await inspect('project-artifact-search');
  await fill('.task-search input', 'DOCS/');
  await waitFor('document.querySelectorAll(".conversation-list .task-row").length === 1');
  await click('.task-link[title="docs/验收记录.md"]');
  await waitFor('document.querySelector(".artifact-card[aria-current] b")?.title === "docs/验收记录.md"');
  assert.equal(await text(), '项目一的草稿');
  await switchProject(second.id, 0);
  await waitFor('document.querySelector(".conversation-list").innerText.includes("暂无产物")');
  await click('.task-views button:last-child');
  await waitFor('document.querySelector(".task-link small")?.innerText.includes("64/96")');
  await switchProject(workspace.id, 0);
  await waitFor('document.querySelector(".conversation-list").innerText.includes("暂无待处理任务")');
  await switchProject('', 1);
  await fill('.task-search input', '检查归档文件');
  await waitFor('document.querySelector(".task-link small")?.innerText.includes("可恢复")');
  await click('.task-link');
  await waitFor('document.querySelector(".craft-checkpoint button")?.innerText.includes("从检查点继续")');
  assert.equal(await text(), '同名项目的草稿');
  assert.equal(await js('document.querySelector(".inspector-tabs .active").innerText'), '运行');
  await inspect('project-pending');
  store.setMode(empty.id, 'craft');
  store.setMode(created[0].id, 'craft');
  store.getConversation(empty.id).checkpoint = {
    id: 'unverified', completedRounds: 3, maxToolRounds: 96, recovery: 'verify', path: 'docs/状态.md'
  };
  store.getConversation(created[0].id).checkpoint = {
    id: 'stopped', completedRounds: 96, maxToolRounds: 96, recovery: 'blocked', reason: 'TOOL_ROUND_LIMIT'
  };
  await switchProject('default', 2);
  const chooseCheckpoint = label => js(`[...document.querySelectorAll('.task-link')].find(
    button => button.innerText.includes(${JSON.stringify(label)})).click()`);
  await chooseCheckpoint('需核对');
  await waitFor('document.querySelector(".craft-checkpoint")?.innerText.includes("先只读核对 docs/状态.md")');
  await chooseCheckpoint('已阻止');
  await waitFor('document.querySelector(".craft-checkpoint")?.innerText.includes("工具轮数已达上限")');
  assert.equal(await js('document.querySelectorAll(".craft-checkpoint button").length'), 0);
  assert.equal(sends, 2);
  console.log('Paged artifact browser, exact file selection and checkpoint navigation without sending OK');
  console.log('Project scopes, message search, drafts, reload, directory switch, artifacts and checkpoint isolation OK');
  store.finalize();
  console.log('Draft, IME, stream, inspector and history OK');
}

if (process.versions.electron) {
  const { app } = require('electron');
  exercise().then(() => app.exit(0), error => { console.error(error); setTimeout(() => app.exit(1), 300); });
} else {
  launch().catch(error => { console.error(error); process.exitCode = 1; });
}

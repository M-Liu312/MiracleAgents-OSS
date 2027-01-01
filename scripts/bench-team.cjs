'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { TeamStore } = require('../src/main/team/team-store');
const { UsageStore } = require('../src/main/services/usage-store');
const { ConfigStore } = require('../src/main/services/config-store');
const { createMeteredModelClient } = require('../src/main/services/model-meter');
const { estimateMessagesTokens, estimateTextTokens } = require('../src/main/services/context-budget');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { FileTools } = require('../src/main/permissions/file-tools');
const { ProjectChatStore } = require('../src/main/services/project-store');
const { teamCases, respond } = require('./team-cases.cjs');

const prices = {
  routine: { input: 1, output: 2 },
  standard: { input: 5, output: 10 },
  advanced: { input: 12, output: 24 }
};
const roster = {
  'agent-coordinator': 'advanced', 'agent-writer': 'routine',
  'agent-engineer': 'standard', 'agent-reviewer': 'advanced'
};
const money = n => Number(n.toFixed(8));

// 仅统计先前同模型请求中完全相同的前导消息。估算值不写入网关缓存字段，也不抵扣费用。
function sharedTokens(previous, messages) {
  let longest = 0;
  for (const prior of previous) {
    const end = messages.findIndex((m, i) => prior[i]?.role !== m.role || prior[i]?.content !== m.content);
    longest = Math.max(longest, end === -1 ? messages.length : end);
  }
  return estimateMessagesTokens(messages.slice(0, longest));
}

function runCase(id, policy, reply = respond, priorRuns = 0, bindings) {
  return runScenario(root => teamCases(path.join(root, 'inventory.txt')).find(item => item.id === id),
    policy, reply, priorRuns, bindings);
}

async function runScenario(createTask, policy, reply, priorRuns = 0, bindings) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-bench-')));
  const store = new TeamStore(path.join(root, 'team.json'));
  let projectStore;
  try {
    const task = createTask(root);
    const { id } = task;
    const groupId = store.getGroup().id;
    for (const [agentId, capability] of Object.entries(roster)) {
      const binding = bindings?.find(item => item.agentId === agentId);
      if (policy === 'configured' && (!binding?.providerId || !binding.model)) throw new Error('评测缺少已绑定的模型。');
      const model = binding?.model ?? (policy === 'advanced' ? 'advanced' : capability);
      store.saveAgent({ ...store.getAgent(agentId), model, capability, providerId: binding?.providerId ?? 'offline' });
    }
    store.saveGroup({ id: groupId, memberIds: Object.keys(roster) });
    const permissions = new PermissionService({
      store: new PermissionStore(path.join(root, 'permissions.json')), sandboxDir: root, homeDir: root
    });
    if (task.workspace) {
      projectStore = new ProjectChatStore(path.join(root, 'projects.json'));
      const project = await projectStore.registerProject(task.workspace, permissions);
      store.saveGroup({ id: groupId, projectId: project.id });
    }
    let questions = 0;
    permissions.on('request', request => {
      const expected = request.kind === 'question' && request.subject === '导出清单' && request.options[0] === 'CSV';
      if (expected) questions++;
      const approved = request.kind === 'command' && task.approveCommand?.(request) === true;
      permissions.resolveHead(request.id, expected ? { approved: true, choice: 0 } : { approved });
    });
    const usageStore = new UsageStore(path.join(root, 'usage.json'));
    const resolvePricing = (providerId, model) => bindings
      ? bindings.find(item => item.providerId === providerId && item.model === model)?.prices : prices[model];
    const previous = new Map();
    let prefixTokens = 0;
    let attempt = 1;
    const request = async ({ providerId, model }, { messages }) => {
      const content = reply(task, messages, model, attempt);
      const key = JSON.stringify([providerId, model]);
      if (!previous.has(key)) previous.set(key, []);
      const history = previous.get(key);
      prefixTokens += sharedTokens(history, messages);
      history.push(messages.slice());
      return { content, usage: {
        prompt_tokens: estimateMessagesTokens(messages), completion_tokens: estimateTextTokens(content)
      } };
    };
    const client = createMeteredModelClient({ usageStore, resolvePricing, directImpl: request, streamImpl: request });
    const orchestrator = new TeamOrchestrator({
      store, usageStore, projectStore, fileTools: new FileTools({ permissions }), commandTools: task.createCommands?.(permissions),
      getConfig: () => ({ model: 'advanced', apiKey: 'offline' }),
      resolveConfig: input => ({ ...input, apiKey: 'offline' }),
      directChatImpl: client.directChat, streamChatImpl: client.streamChat
    });
    const dispatch = () => orchestrator.start({ groupId, text: task.goal, runCostLimit: 1 });
    const priorModels = [];
    for (; attempt <= priorRuns; attempt++) {
      const prior = await dispatch();
      const run = store.data.runs[0];
      if (!prior.ok || !task.verify(run, prior.finalContent, true)) throw new Error('历史样本未通过验收');
      priorModels.push(run.plan.assignments[0].routing.model);
    }
    previous.clear();
    prefixTokens = 0;
    const start = performance.now();
    const result = await dispatch();
    const elapsedMs = Number((performance.now() - start).toFixed(2));
    const run = store.data.runs.find(row => row.id === result.runId);
    const usage = usageStore.runTotals(run.id);
    const calls = run.steps.flatMap(step => step.toolCalls);
    const completed = action => calls.filter(call => call.action === action && call.status === 'completed').length;
    const collaboration = {
      delegated: completed('team.delegate'), dependencies: completed('team.depend'),
      consultations: completed('team.ask'), questions, reused: calls.filter(call => call.reusedFrom != null).length,
      writes: completed('fs.write')
    };
    const assessment = task.assess?.(run, result, collaboration);
    const passed = result.ok && run.status === 'completed' && run.steps.length === task.steps.length + (task.children?.length ?? 0)
      && (id !== 'export' || (questions === 1 && collaboration.writes === 1))
      && run.steps.every(step => step.status === 'completed')
      && (assessment ? assessment.passed : task.verify(run, result.finalContent, priorRuns > 0));
    return {
      id, policy, passed: Boolean(passed), elapsedMs, prefixTokens, usage, collaboration,
      ...(assessment && { assessment }),
      ...(priorRuns ? { priorModels, initialModel: run.plan.assignments[0].routing.model } : {}),
      reworks: run.steps.filter(step => step.rework).length,
      reworkCost: money(usage.byMember.reduce((n, m) => n + (m.rework?.cost ?? 0), 0)),
      ...(!passed ? { reason: result.error || '交付未通过固定验收条件' } : {})
    };
  } finally {
    projectStore?.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// 只导入四个评测角色的绑定和单价。禁止用缺省评测模型替代缺席的成员。
async function profileBenchmark(directory) {
  if (!directory || !path.isAbsolute(directory)) throw new Error('请指定客户端数据目录的绝对路径。');
  const read = file => {
    try {
      return JSON.parse(fs.readFileSync(path.join(directory, file), 'utf8'));
    } catch {
      throw new Error(`无法读取 ${file}，请检查数据目录和文件格式。`);
    }
  };
  const { agents, groups } = read('team.json');
  const { activeProviderId, providers } = read('ma-ng-settings.json');
  const group = groups.find(item => item.id === 'group-default');
  const bindings = Object.keys(roster).map(agentId => {
    const agent = agents.find(item => item.id === agentId);
    if (!agent || agent.enabled === false || !group?.memberIds.includes(agentId)) {
      return { agentId, issue: '默认群缺少启用的评测成员' };
    }
    if (agentId === 'agent-coordinator' && group.coordinatorId && group.coordinatorId !== agentId) {
      return { agentId, issue: '默认群已指定其他总调度' };
    }
    const providerId = agent.providerId || activeProviderId;
    const provider = providers[providerId];
    if (!provider || provider.enabled === false) return { agentId, providerId, issue: '供应商不可用' };
    const models = ConfigStore.mergeProviderModels(provider);
    const model = agent.model || provider.selectedModel || models[0]?.id;
    const { input, output, cacheRead, cacheWrite } = models.find(item => item.id === model) || {};
    if (!model || ![input, output].every(value => Number.isFinite(value) && value >= 0)) {
      return { agentId, providerId, model, issue: '缺少模型或输入输出单价' };
    }
    return { agentId, providerId, model, prices: { input, output, cacheRead, cacheWrite } };
  });
  const report = { mode: 'offline-profile', bindings, eligible: false };
  if (bindings.some(item => item.issue)) return report;
  const result = await runCase('export', 'configured', respond, 0, bindings);
  return { ...report, result, eligible: comparable(result) };
}

function comparable({ passed, usage }) {
  return passed && usage.calls > 0 && usage.calls === usage.pricedCalls
    && usage.unknownCalls === 0 && usage.reservedCost === 0 && Number.isFinite(usage.cost) && usage.cost >= 0;
}

function compare(advanced, mixed) {
  if (advanced.id !== mixed.id || advanced.policy !== 'advanced' || mixed.policy !== 'mixed') {
    throw new Error('只能对比相同任务的两种调度配置');
  }
  const eligible = comparable(advanced) && comparable(mixed);
  return { id: advanced.id, advanced, mixed, eligible,
    saved: eligible ? money(advanced.usage.cost - mixed.usage.cost) : null };
}

async function historyBenchmark(scenario = 'rework') {
  if (!['rework', 'stable', 'recovered'].includes(scenario)) throw new Error('未知历史对照场景');
  const reply = (task, messages, model, attempt) => {
    const correct = scenario === 'stable' || (scenario === 'recovered' && attempt === 4);
    if (model === 'routine' && correct) return '90 分钟';
    return respond(task, messages);
  };
  const result = await runCase('revision', 'mixed', reply, 3);
  const assigned = roster['agent-writer'];
  const fixed = [...result.priorModels, result.initialModel].every(model => model === assigned)
    && result.usage.breakdown.filter(row => row.phase === 'work' || row.phase === 'rework')
      .every(row => row.agentId === 'agent-writer' && row.model === assigned);
  return { mode: 'offline', scenario, assigned, result, fixed, eligible: comparable(result) && fixed };
}

async function benchmark() {
  const pairs = [];
  for (const { id } of teamCases()) {
    const advanced = await runCase(id, 'advanced');
    const mixed = await runCase(id, 'mixed');
    pairs.push(compare(advanced, mixed));
  }
  const totals = policy => {
    const rows = pairs.map(pair => pair[policy]);
    const sum = read => rows.reduce((total, row) => total + read(row), 0);
    return {
      tasks: rows.length, passed: rows.filter(row => row.passed).length,
      calls: sum(row => row.usage.calls), pricedCalls: sum(row => row.usage.pricedCalls),
      cost: money(sum(row => row.usage.cost)), reworkCost: money(sum(row => row.reworkCost)),
      reworks: sum(row => row.reworks), elapsedMs: Number(sum(row => row.elapsedMs).toFixed(2)),
      inputTokens: sum(row => row.usage.inputTokens), prefixTokens: sum(row => row.prefixTokens)
    };
  };
  const advanced = totals('advanced');
  const mixed = totals('mixed');
  const eligible = pairs.length > 0 && pairs.every(pair => pair.eligible);
  const saved = eligible ? money(advanced.cost - mixed.cost) : null;
  return {
    mode: 'offline', pricesPerMillionCNY: prices, cacheDiscount: false, advanced, mixed, eligible, saved,
    savingsRatio: eligible && advanced.cost > 0 ? saved / advanced.cost : null, pairs
  };
}

function print(report) {
  console.log('离线模拟 · 固定答复与示例单价 · 本地耗时不含网络 · 相同前缀不折算缓存优惠');
  console.table(report.pairs.flatMap(pair => [pair.advanced, pair.mixed]).map(row => ({
    任务: row.id, 配置: row.policy === 'advanced' ? '全高能力' : '混合',
    验收: row.passed ? '通过' : '未通过', 调用: row.usage.calls, 模拟费用: row.usage.cost,
    毫秒: row.elapsedMs, 返工: row.reworks, 返工费用: row.reworkCost,
    输入Tokens: row.usage.inputTokens, 相同前缀Tokens: row.prefixTokens
  })));
  for (const [label, row] of [['全高能力', report.advanced], ['混合', report.mixed]]) {
    console.log(`${label}通过 ${row.passed}/${row.tasks} 项，${row.pricedCalls}/${row.calls} 次调用已计价，模拟合计 ¥${row.cost}。`);
  }
  if (!report.eligible) console.log('存在验收失败或计费不完整的任务，未计算总体差额。');
  else console.log('全高能力减混合的模拟费用差额（元）', report.saved);
}

if (require.main === module) {
  const profileIndex = process.argv.indexOf('--profile');
  const index = process.argv.indexOf('--history');
  const history = index !== -1;
  const scenario = process.argv[index + 1];
  const evaluation = profileIndex !== -1 ? profileBenchmark(process.argv[profileIndex + 1])
    : history ? historyBenchmark(scenario?.startsWith('--') ? undefined : scenario) : benchmark();
  evaluation.then(report => {
    if (profileIndex !== -1 || history || process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
    else print(report);
    if (!report.eligible) process.exitCode = 1;
  }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { benchmark, historyBenchmark, profileBenchmark, runCase, runScenario, compare };

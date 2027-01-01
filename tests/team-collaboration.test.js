'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TeamStore } = require('../src/main/team/team-store');
const { SkillStore } = require('../src/main/skills/skill-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { teamRequest, teamBudget } = require('../src/main/team/request-budget');
const { callTeamApi } = require('../src/main/team/request-continuation');
const { createHttpError } = require('../src/main/adapters/model-retry');
const { estimateMessagesTokens } = require('../src/main/services/context-budget');
const { createMeteredModelClient } = require('../src/main/services/model-meter');
const { UsageStore } = require('../src/main/services/usage-store');
const { FileTools } = require('../src/main/permissions/file-tools');
const { CommandTools } = require('../src/main/permissions/command-tools');
const { extractToolAction } = require('../src/main/permissions/agent-tool-runner');
const { buildAgentMessages, normalizePlan } = require('../src/main/team/plan-utils');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { ProjectChatStore } = require('../src/main/services/project-store');

const lead = 'agent-coordinator';
const writer = 'agent-writer';
const engineer = 'agent-engineer';
const reviewer = 'agent-reviewer';
const groupId = 'group-default';
const text = '整理文档并验证方案';
const simple = { agentId: writer, candidates: [engineer], difficulty: 'simple', task: '整理目录' };
const ask = (agentId, question) => '<<<MA_TOOL_CALL\n'
  + JSON.stringify({ action: 'team.ask', args: { agentId, question } }) + '\nMA_TOOL_CALL_END>>>';

function fixture(t, assignments, respond, { usageFor, pricingFor, goalRoles, ...tools } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-team-collab-'));
  const store = new TeamStore(path.join(root, 'team.json'));
  const usageStore = new UsageStore(path.join(root, 'usage.json'));
  t.after(() => {
    store.finalize();
    usageStore.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const set = (id, capability, model) => store.saveAgent({ ...store.getAgent(id), providerId: id, capability, model });
  set(lead, 'advanced', 'lead');
  set(writer, 'routine', 'cheap');
  set(engineer, 'standard', 'normal');
  set(reviewer, 'advanced', 'strong');
  store.saveGroup({ id: groupId, memberIds: [lead, engineer, reviewer, writer] });
  const events = [];
  const requests = [];
  const prices = { cheap: 1, normal: 5, strong: 10, lead: 12 };
  const resolvePricing = pricingFor ?? ((_, model) => ({ input: prices[model], output: prices[model] * 2 }));
  const request = async (config, payload, handlers) => {
    const system = payload.messages[0].content;
    const kind = system.includes('并行任务规划器') ? (payload.messages.length > 2 ? 'replan' : 'plan') : system.includes('综合各成员结果') ? 'summary'
      : system.includes('本次仅提供专业答复') ? 'consult' : system.includes('团队验收员') ? 'review' : 'work';
    const call = { kind, model: config.model, ...payload };
    requests.push(call);
    const content = kind === 'plan' ? JSON.stringify({ assignments, goalRoles }) : await respond(call, requests, handlers);
    if (kind === 'summary') handlers?.onDelta?.(content, content);
    return { content, usage: usageFor?.(call) ?? { prompt_tokens: 4000, completion_tokens: 1000 } };
  };
  const client = createMeteredModelClient({ usageStore, resolvePricing, directImpl: request, streamImpl: request });
  const orchestrator = new TeamOrchestrator({
    store, usageStore, ...tools,
    getConfig: () => ({ model: 'lead', apiKey: 'secret-test' }),
    resolveConfig: input => ({ ...input, apiKey: 'secret-test' }),
    directChatImpl: client.directChat, streamChatImpl: client.streamChat
  });
  return {
    store, usageStore, requests, events, orchestrator,
    run: (options, input) => orchestrator.start({ groupId, text, ...input }, (type, data) => events.push({ type, data }), options),
    latest: () => store.snapshot().runs[0]
  };
}

test('总调度鉴权失败时提示模型和状态码，不向成员降级派单或保存上游正文', async t => {
  for (const status of [401, 403]) {
    const f = fixture(t, [simple], () => '不应执行');
    f.orchestrator.directChat = async () => { throw createHttpError(status, '私密响应正文'); };
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.match(result.error, new RegExp('总调度模型「lead」.*' + status + '.*未派发'));
    assert.equal(f.latest().steps.length, 0);
    assert.equal(f.requests.length, 0);
    assert.doesNotMatch(JSON.stringify(f.store.data), /私密响应正文/);
  }
});

test('总调度等待联网超时后停止，不继续向离线成员派单', async t => {
  const f = fixture(t, [simple], () => '不应执行');
  f.orchestrator.directChat = async () => { throw Object.assign(Error('网络仍未连接'), { code: 'NETWORK_OFFLINE' }); };
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /网络仍未连接/);
  assert.equal(f.latest().steps.length, 0);
  assert.equal(f.requests.length, 0);
});

test('成员重试、断网、排队按步骤上报，立即放行不闪烁，等待状态不进历史', async t => {
  const f = fixture(t, [simple], () => '目录已整理');
  const stream = f.orchestrator.streamChat;
  f.orchestrator.streamChat = async (config, payload, handlers) => {
    if (config.model === 'cheap') {
      handlers.onSchedule({ phase: 'queued' });
      handlers.onSchedule({ phase: 'running' });
      await Promise.resolve();
      handlers.onRetry({ kind: 'transient', delayMs: 500 });
      handlers.onSchedule({ phase: 'running' });
      handlers.onRetry({ kind: 'offline', delayMs: 0 });
      handlers.onSchedule({ phase: 'queued' });
      await Promise.resolve();
      handlers.onSchedule({ phase: 'running' });
    }
    return stream(config, payload, handlers);
  };
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const changes = f.events.filter(e => e.type === 'step-activity' && 'wait' in e.data);
  assert.deepEqual(changes.map(e => e.data.wait), ['retry', null, 'network', 'queued', null]);
  assert.ok(changes.every(e => e.data.stepIndex === 0 && e.data.agentId === writer));
  assert.equal('wait' in f.latest().steps[0], false);
});

test('当前目标本身超出总调度预算时明确停止，不按关键词降级', async t => {
  const f = fixture(t, [simple], () => '不应执行');
  f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'secret-test', contextWindow: 32768 });
  const goal = '任务说明'.repeat(4800);
  const result = await f.run({}, { text: goal });
  assert.equal(result.ok, false);
  assert.match(result.error, /必要上下文.*26050/);
  assert.equal(f.latest().goal, goal);
  assert.equal(f.latest().steps.length, 0);
  assert.equal(f.requests.length, 0);
});

test('长目标超过原输入预算时规划和成员均能保留原文，每次请求仍留足安全余量', async t => {
  const f = fixture(t, [simple], () => '交付');
  f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'secret-test', contextWindow: 32768 });
  const goal = '任务说明'.repeat(3200) + '保留最后一句';
  const result = await f.run({}, { text: goal });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work']);
  for (const call of f.requests) {
    const used = estimateMessagesTokens(call.messages);
    assert.ok(used > 18146 && call.maxTokens >= 4096);
    assert.equal(used + call.maxTokens + Math.ceil(32768 * 0.08), 32768);
    assert.ok(call.messages.some(m => m.content.includes(goal)));
  }
});

test('未声明窗口的 API 成员扩大输入空间并保留原文，超过新预算时停止', async t => {
  const f = fixture(t, [simple], () => '交付');
  const goal = '任务说明'.repeat(4900) + '保留最后一句';
  const result = await f.run({}, { text: goal });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(call => call.kind), ['plan', 'work']);
  for (const call of f.requests) {
    const used = estimateMessagesTokens(call.messages);
    assert.ok(used > 26050 && used + call.maxTokens + Math.ceil(65536 * 0.08) <= 65536);
    assert.ok(call.messages.some(m => m.content.includes(goal)));
  }
  const blocked = await f.run({}, { text: goal.repeat(2) });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /必要上下文.*56197/);
  assert.equal(f.requests.length, 2);
});

test('推测窗口被网关明确拒绝时仅降一次额度，无输出无用量才允许重试', async t => {
  for (const status of [400, 422]) {
    const f = fixture(t, [simple], (_call, requests) => {
      if (requests.length === 2) throw createHttpError(status, status === 400 ? 'context_length_exceeded' : 'max_tokens too large');
      return '完成';
    });
    const result = await f.run();
    assert.ok(result.ok, result.error);
    assert.deepEqual(f.requests.map(r => [r.kind, r.maxTokens]), [['plan', 32768], ['work', 32768], ['work', 16384]]);
    assert.deepEqual(f.requests[1].messages, f.requests[2].messages);
    assert.equal(f.latest().usage.calls, 2);
  }
  for (const details of [{ usage: { prompt_tokens: 100, completion_tokens: 5 } }, { partialContent: '有输出' }]) {
    const f = fixture(t, [simple], () => {
      throw Object.assign(createHttpError(400, 'max_tokens too large'), details);
    });
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work']);
  }
});

test('大窗口扩展规划、执行和汇总，咨询与规划允许等待五分钟', async t => {
  const f = fixture(t, [simple, { agentId: engineer, task: '开发说明', dependsOn: [0] }], call => {
    if (call.kind === 'consult') return '确认完成';
    if (call.model === 'cheap' && call.messages.length === 2) return ask(reviewer, '确认依据');
    return '已交付';
  });
  f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'secret-test', contextWindow: 131072 });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => [r.kind, r.maxTokens]), [
    ['plan', 65536], ['work', 65536], ['consult', 16384], ['work', 65536], ['work', 65536], ['summary', 65536]
  ]);
  assert.ok(f.requests.every(r => r.timeoutMs === (['plan', 'consult'].includes(r.kind) ? 300000 : 600000)));
});

test('模型明确允许大输出时可超过半窗，仍服从任务限额、缩窗重试和实际剩余空间', () => {
  const config = { contextWindow: 65536, maxOutputTokens: 48000 };
  const messages = [{ role: 'user', content: '输出完整的开发文档' }];
  const budget = teamBudget(config);
  assert.equal(teamRequest(budget, messages).maxTokens, 48000);
  assert.equal(teamRequest(teamBudget(config, 35000), messages).maxTokens, 35000);
  assert.equal(teamRequest(budget, messages, undefined, true).maxTokens, 12000);
  assert.equal(teamRequest(teamBudget({ contextWindow: 65536 }), messages).maxTokens, 32768);
  messages[0].content = '设计'.repeat(9500);
  const room = config.contextWindow - Math.ceil(config.contextWindow * 0.08) - estimateMessagesTokens(messages);
  assert.ok(room > 12000 && room < 48000);
  assert.equal(teamRequest(budget, messages).maxTokens, room);
});

test('仅声明模型输入上限时可容纳旧窗口放不下的原文，到达声明边界后仍拒绝超限', () => {
  const messages = [{ role: 'user', content: '财务'.repeat(20000) + '最后一条要求' }];
  const input = estimateMessagesTokens(messages);
  assert.ok(input > 56197);
  assert.throws(() => teamRequest(teamBudget({}), messages), { code: 'CONTEXT_BUDGET_EXCEEDED' });
  const budget = teamBudget({ maxInputTokens: input });
  const request = teamRequest(budget, messages);
  assert.ok(request.maxTokens >= 4096);
  assert.ok(input + request.maxTokens + budget.safetyReserve <= budget.contextWindow);
  messages[0].content += '补充';
  assert.throws(() => teamRequest(budget, messages), { code: 'CONTEXT_BUDGET_EXCEEDED' });
});

test('大窗口团队请求受月度 Token 硬上限约束，无法预占时拒绝发出请求', async t => {
  const f = fixture(t, [simple], () => '已完成');
  f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'secret-test', contextWindow: 131072 });
  f.usageStore.updateBudget({ enabled: true, hardStop: true, monthlyTokenLimit: 30000 });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => [r.kind, r.maxTokens]), [['plan', 12000], ['work', 12000]]);
  f.usageStore.updateBudget({ monthlyTokenLimit: 11000 });
  const blocked = await f.run();
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /预算|预占/);
  assert.equal(f.requests.length, 2);
  assert.equal(f.usageStore.reservations.size, 0);
});

for (const [scenario, limits, expected] of [
  ['月度费用充足', { monthlyCostLimit: 10 }, 32768],
  ['月度费用紧张', { monthlyCostLimit: 0.10 }, 16384],
  ['月度 Token 充足', { monthlyTokenLimit: 200000 }, 32768],
  ['月度 Token 紧张', { monthlyTokenLimit: 49000 }, 16384]
]) {
  test(`未声明窗口的两位并行成员在${scenario}时预占 ${expected}，按响应结算且不突破硬上限`, async t => {
    const f = fixture(t, [simple, { agentId: engineer, task: '核对数据' }], async call => {
      if (call.kind === 'work') await new Promise(resolve => setImmediate(resolve));
      return '已完成';
    }, { pricingFor: () => ({ input: 1, output: 2 }) });
    f.usageStore.updateBudget({ enabled: true, hardStop: true, ...limits });
    const result = await f.run();
    assert.ok(result.ok, result.error);
    const work = f.requests.filter(call => call.kind === 'work');
    assert.deepEqual(work.map(call => call.maxTokens), [expected, expected]);
    const held = f.events.find(event => event.type === 'run-usage' && event.data.usage.reservations?.length === 2);
    assert.ok(held, '工作请求应同时持有两笔预占');
    const { reservations, cost, totalTokens, reservedCost } = held.data.usage;
    if (limits.monthlyTokenLimit) assert.ok(reservations.reduce((sum, r) => sum + r.totalTokens, totalTokens) <= limits.monthlyTokenLimit);
    if (limits.monthlyCostLimit) assert.ok(cost + reservedCost <= limits.monthlyCostLimit);
    const run = f.latest();
    assert.equal(run.usage.calls, 4);
    assert.equal(run.usage.totalTokens, 20000);
    assert.equal(run.usage.cost, 0.024);
    assert.equal(run.usage.reservedCost, 0);
    assert.equal(f.usageStore.reservations.size, 0);
    f.usageStore.updateBudget({ monthlyTokenLimit: 20001 });
    assert.equal((await f.run()).ok, false);
    assert.equal(f.requests.length, 4);
  });
}

test('扩展额度超出费用上限时只在发送前核算基础额度，无重复请求、计费或预占', async t => {
  const f = fixture(t, [simple], () => '已完成');
  const result = await f.run({}, { runCostLimit: 0.34 });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => [r.kind, r.maxTokens]), [['plan', 12000], ['work', 32768]]);
  assert.equal(f.latest().usage.calls, 2);
  assert.equal(f.usageStore.reservations.size, 0);
  assert.ok(f.requests.every(r => !('__baseMaxTokens' in r)));
});

test('工作群隔离缺少 thread 的旧成员记录，连续重试只发送一次当前目标', async t => {
  const f = fixture(t, [simple], () => '交付');
  const records = f.store.data.messages[groupId] = [
    { id: 'original', role: 'user', content: '继续沿用简体中文' },
    ...Array.from({ length: 4 }, (_, i) => ({ id: 'legacy' + i, kind: 'agent-result',
      role: 'assistant', content: '私有结果'.repeat(5000) })),
    { id: 'private', role: 'user', kind: 'agent-user', content: '私有问题' },
    { id: 'answer', role: 'assistant', kind: 'agent-direct-result', content: '私有回答' },
    { id: 'step', role: 'user', threadKey: 'old:0', content: '私有步骤' },
    { id: 'retry1', role: 'user', content: text },
    { id: 'retry2', role: 'user', content: text }
  ];
  const original = structuredClone(records);
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.doesNotMatch(JSON.stringify(f.requests), /私有/);
  const work = f.requests.find(call => call.kind === 'work');
  assert.equal(work.messages[1].content, '继续沿用简体中文');
  assert.equal(JSON.stringify(work.messages).split(text).length, 2);
  assert.ok(estimateMessagesTokens(work.messages) < 18146);
  assert.deepEqual(f.store.listMessages(groupId).slice(0, original.length), original);
});

test('长群聊按成员输入预算取舍整轮历史，当前目标与派单保持完整', async t => {
  const f = fixture(t, [simple], () => '交付');
  f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'secret-test', contextWindow: 32768 });
  for (let i = 0; i < 5; i++) {
    f.store.appendMessage(groupId, { role: 'user', content: '问题' + i + '背'.repeat(1600) });
    f.store.appendMessage(groupId, { role: 'assistant', content: '回复' + i + '答'.repeat(9000) });
  }
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const { messages } = f.requests.find(call => call.kind === 'work');
  assert.ok(estimateMessagesTokens(messages) <= 18146);
  assert.doesNotMatch(JSON.stringify(messages), /问题0|回复0/);
  assert.match(messages.at(-3).content, /^问题4/);
  assert.match(messages.at(-2).content, /回复4/);
  assert.ok(messages.at(-1).content.includes(text) && messages.at(-1).content.includes(simple.task));
});

test('专家分工与单独追问共用稳定技能前缀，第四项技能按需读取且不向调度或其他成员泄露', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-skill-team-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillStore = new SkillStore(root);
  const ids = Array.from({ length: 4 }, (_, i) => skillStore.create({ name: '规则' + i }).id);
  skillStore.saveMarkdown(ids[3], '---\nname: 长文规范\ndescription: 交付复核\n---\n' + '正文'.repeat(8000) + '完成标志');
  fs.writeFileSync(path.join(skillStore.skillDir(ids[3]), 'guide.md'), '只有负责人可读的参考资料');
  const f = fixture(t, [simple], ({ messages }) => {
    if (!messages[0].content.includes('长文规范')) return '无绑定';
    if (messages.at(-1).content.includes('只有负责人可读的参考资料')) return '已复核';
    return '<<<MA_TOOL_CALL\n' + JSON.stringify({ action: 'skill.read', args: { skill: 4, path: 'guide.md' } }) + '\nMA_TOOL_CALL_END>>>';
  }, { skillStore });
  f.store.saveAgent({ ...f.store.getAgent(writer), skillIds: ids });
  assert.ok((await f.run()).ok);
  const work = f.requests.filter(item => item.kind === 'work');
  assert.equal(work.length, 2);
  assert.match(work[0].messages[0].content, /长文规范.*按需/);
  assert.doesNotMatch(work[0].messages[0].content, /完成标志|只有负责人可读/);
  assert.deepEqual(work[1].messages.slice(0, work[0].messages.length), work[0].messages);
  assert.doesNotMatch(JSON.stringify(f.requests[0].messages), /长文规范|只有负责人可读/);
  assert.equal(f.latest().steps[0].toolCalls[0].action, 'skill.read');
  assert.doesNotMatch(JSON.stringify(f.latest().steps), /只有负责人可读/);
  const direct = agentId => f.orchestrator.chatWithAgent({ agentId, groupId, text: '继续复核' });
  const reply = await direct(writer);
  assert.ok(reply.ok, reply.error);
  const thread = f.requests.at(-1).messages[0].content;
  const prefix = thread.split('\n\n你正在专家团队的独立成员会话中')[0];
  assert.match(prefix, /长文规范/);
  assert.ok(work[0].messages[0].content.startsWith(prefix));
  assert.doesNotMatch(thread, /team\.ask|team\.delegate/);
  assert.match(f.requests.at(-1).messages.at(-1).content, /只有负责人可读/);
  assert.ok((await direct(engineer)).ok);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /长文规范|只有负责人可读|skill\.read/);
});

test('专家前缀：不同供应商的同名模型复用各自职责和技能，单独追问重新选取记忆', async t => {
  const { projectId, tools } = await workspaceFixture(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-prefix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillStore = new SkillStore(root);
  const { id } = skillStore.create({ name: '验收用技能' });
  skillStore.saveMarkdown(id, '---\nname: 稿件规则\ndescription: 格式\n---\n' + '文档格式要求'.repeat(300) + '私有规则末尾');
  const f = fixture(t, [simple], () => '交付目录', { ...tools, skillStore, memoryStore: {
    data: { autoExtract: false }, touch() {},
    search: query => [{ content: query.includes('追问') ? '追问专属记忆' : '派单专属记忆' }]
  } });
  f.store.saveGroup({ id: groupId, projectId });
  f.store.saveAgent({ ...f.store.getAgent(writer), skillIds: [id] });
  f.store.saveAgent({ ...f.store.getAgent(engineer), model: 'cheap' });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const reply = await f.orchestrator.chatWithAgent({ groupId, agentId: writer, text: '追问目录' });
  assert.ok(reply.ok, reply.error);
  const [work, direct] = f.requests.filter(c => c.kind === 'work').map(c => c.messages[0].content);
  const prefix = direct.split('长期记忆：')[0];
  assert.match(prefix, /私有规则末尾/);
  let same = 0;
  while (same < direct.length && work[same] === direct[same]) same++;
  t.diagnostic('派单与追问相同前缀字符数 ' + same + '，工具、职责和技能共 ' + prefix.length);
  assert.ok(work.startsWith(prefix));
  assert.match(work, /派单专属记忆/);
  assert.match(work, /team\.ask/);
  assert.doesNotMatch(work, /追问专属记忆/);
  assert.match(direct, /追问专属记忆/);
  assert.doesNotMatch(direct, /派单专属记忆|team\.ask|team\.delegate/);
});

test('简单步骤按主责成员的配置执行，跳过二次汇总，运行费用与账本一致', async t => {
  const f = fixture(t, [simple], () => '交付目录');
  const result = await f.run();
  assert.equal(result.finalContent, '交付目录');
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap']);
  assert.equal(f.store.listMessages(groupId).at(-1).agentId, writer);
  const run = f.latest();
  assert.equal(run.steps[0].routing.reason, '使用成员指定模型');
  assert.equal(run.steps[0].routing.alternative, undefined);
  assert.equal(run.usage.calls, 2);
  assert.equal(run.usage.cost, 0.078);
  assert.equal(run.usage.cost, f.usageStore.totals().cost);
  assert.doesNotMatch(JSON.stringify(run), /secret-test/);
  const reopened = new TeamStore(f.store.filePath);
  assert.equal(reopened.getAgent(writer).capability, 'routine');
  assert.equal(reopened.snapshot().runs[0].steps[0].routing.model, 'cheap');
  reopened.finalize();
});

test('两个工作群并发时独立暂停和恢复，复用本群上下文且分别计费', { timeout: 10000 }, async t => {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture(t, [simple, { agentId: engineer, task: '复核目录', dependsOn: [0] }], async call => {
    const first = JSON.stringify(call.messages).includes('验收群专属目标');
    if (call.kind === 'summary') return first ? '验收群最终交付' : '文档群最终交付';
    if (first && call.model === 'cheap') {
      ready.resolve();
      await release.promise;
    }
    return first ? '验收群目录' : '文档群目录';
  });
  const other = f.store.saveGroup({ name: '文档群', memberIds: [lead, writer, engineer, reviewer] });
  const pending = f.run({}, { text: '验收群专属目标' });
  await ready.promise;
  const firstId = f.events.find(event => event.type === 'run-started').data.runId;
  assert.equal(f.orchestrator.pause(firstId).ok, true);
  const second = await f.run({}, { groupId: other.id, text: '文档群专属目标' });
  release.resolve();
  const paused = await pending;
  assert.equal(paused.paused, true);
  assert.equal(second.finalContent, '文档群最终交付');
  const secondUsage = f.usageStore.runTotals(second.runId);
  assert.equal(secondUsage.calls, 4);
  assert.equal(f.usageStore.runTotals(firstId).calls, 2);
  const resumed = await f.orchestrator.resume(firstId, (type, data) => f.events.push({ type, data }));
  assert.equal(resumed.finalContent, '验收群最终交付');
  assert.equal(resumed.runId, firstId);
  assert.equal(f.usageStore.runTotals(firstId).calls, 4);
  assert.deepEqual(f.usageStore.runTotals(second.runId), secondUsage);
  const work = f.requests.filter(call => call.kind === 'work');
  assert.deepEqual(work.map(call => call.model), ['cheap', 'cheap', 'normal', 'normal']);
  const prefix = work[0].messages[1].content.split('分配给你的任务')[0];
  assert.ok(prefix.includes('验收群专属目标') && work.at(-1).messages[1].content.startsWith(prefix));
  assert.doesNotMatch(JSON.stringify(work.at(-1).messages), /文档群/);
  assert.doesNotMatch(JSON.stringify(f.store.listMessages(other.id)), /验收群/);
  assert.doesNotMatch(JSON.stringify(f.store.listMessages(groupId)), /文档群/);
  for (const { data } of f.events) {
    assert.equal(data.groupId, data.runId === firstId ? groupId : other.id);
  }
});

test('跨暂停复用团队请求前缀，同模型成员仍隔离私有记忆和无关步骤结果', async t => {
  const history = '沿用已确认的目录结构。'.repeat(240);
  const f = fixture(t, [simple, { ...simple, task: '整理发布说明', dependsOn: [0] },
    { agentId: reviewer, task: '独立复核目录', dependsOn: [0] }], call => {
    if (call.kind === 'summary') return '汇总完成';
    if (call.messages.at(-1).content.includes('分配给你的任务：\n整理目录')) {
      f.orchestrator.pause(f.latest().id);
      return '目录产物';
    }
    return '独立产物';
  }, { maxParallelAgents: 1, memoryStore: {
    data: { autoExtract: false }, touch() {},
    search: (_, { agentId }) => [{ content: 'memory-' + agentId }]
  } });
  f.store.saveAgent({ ...f.store.getAgent(reviewer), model: 'cheap', providerId: writer });
  f.store.appendMessage(groupId, { role: 'user', content: history });
  const paused = await f.run();
  assert.ok(paused.paused);
  f.store.appendMessage(groupId, { role: 'user', content: '另一任务的补充' });
  const result = await f.orchestrator.resume(paused.runId);
  assert.ok(result.ok, result.error);
  const calls = f.requests.filter(request => request.kind === 'work');
  assert.deepEqual(calls.map(call => call.model), ['cheap', 'cheap', 'cheap']);
  const [first, next, peer] = calls.map(call => call.messages);
  assert.equal(first[0].content, next[0].content);
  assert.equal(first[1].content, history);
  assert.deepEqual(first[1], next[1]);
  const prefix = first[2].content.split('分配给你的任务')[0];
  assert.ok(prefix.includes(text) && next[2].content.startsWith(prefix));
  const sharedTools = first[0].content.split(f.store.getAgent(writer).systemPrompt)[0];
  assert.ok(sharedTools.includes('team.ask') && peer[0].content.startsWith(sharedTools));
  assert.match(peer[0].content, /memory-agent-reviewer/);
  assert.match(peer[2].content, /目录产物/);
  assert.doesNotMatch(JSON.stringify(peer), /独立产物|memory-agent-writer|另一任务的补充/);
  assert.doesNotMatch(JSON.stringify(next), /memory-agent-reviewer|另一任务的补充/);
});

function exhausted(partialContent, completion_tokens = 700) {
  return Object.assign(Error('模型输出达到上限'), {
    code: 'OUTPUT_EXHAUSTED', partialContent, usage: { prompt_tokens: 500, completion_tokens }
  });
}

test('普通正文达到输出上限后保留请求前缀和流式正文，续写计费归属原成员同一尝试', async t => {
  const segments = ['财务软件'.repeat(3307) + '。', '第二部分。', '末尾验收标准。'];
  const f = fixture(t, [simple], (_call, requests, handlers) => {
    const index = requests.length - 2;
    handlers.onDelta(segments[index], segments[index]);
    if (index < 2) throw exhausted(segments[index], index === 0 ? 12651 : 700);
    return segments[index];
  });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const [plan, first, second, third] = f.requests;
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'work', 'work']);
  assert.equal(plan.model, 'lead');
  for (const call of [second, third]) {
    assert.equal(call.model, first.model);
    assert.deepEqual(call.messages.slice(0, first.messages.length), first.messages);
    assert.ok(call.messages.slice(first.messages.length).some(m => m.role === 'assistant' && m.content.includes(segments[0])));
  }
  assert.equal(result.finalContent, segments.join(''));
  const stream = f.events.filter(e => e.type === 'agent-delta').map(e => e.data.content);
  assert.equal(stream.at(-1), result.finalContent);
  const [step] = f.latest().steps;
  const rows = f.usageStore.runRecords(result.runId).filter(row => row.phase === 'work');
  assert.equal(new Set(rows.map(row => row.id)).size, 3);
  assert.ok(rows.every(row => row.agentId === writer && row.attemptId === step.attemptId && row.stepIndex === 0));
  assert.equal(rows.reduce((sum, row) => sum + row.outputTokens, 0), 14351);
  assert.equal(step.toolCalls.length, 0);
});

test('续写边界逐字重复时流式和最终内容均去重，完全没有新正文则停止', async () => {
  const overlap = '0123456789abcdef';
  const first = '正文第一章\n' + overlap;
  const tail = '\n  第二章\n';
  const request = { timeoutMs: 90000, __usageMeta: { phase: 'work' }, maxTokens: 16384,
    messages: [{ role: 'user', content: '分章生成' }] };
  const deltas = [];
  let stale;
  const send = async (_config, payload, handlers) => {
    if (payload.messages.length === 1) {
      stale = handlers.onDelta;
      handlers.onDelta(first, first);
      throw exhausted(first);
    }
    stale('迟到内容', first + '迟到内容');
    handlers.onDelta(overlap, overlap);
    handlers.onDelta(tail, overlap + tail);
    return { content: overlap + tail };
  };
  const result = await callTeamApi(send, {}, request, { onDelta: (_, full) => deltas.push(full) });
  assert.equal(result.content, first + tail);
  assert.equal(deltas.at(-1), result.content);
  assert.ok(deltas.every(text => text === first || text === first + tail));
  const duplicate = async (_config, payload) => {
    if (payload.messages.length === 1) throw exhausted(first);
    return { content: first };
  };
  await assert.rejects(callTeamApi(duplicate, {}, request), { partialContent: first });
});

test('续写第二次响应为空、超时或工具片段时只保留已完成的正文，不重复拼接前缀', async () => {
  const prefix = '已生成的第一章。';
  for (const failure of [exhausted(''), exhausted('<<<MA_TOOL_CALL\n{"action":"fs.write"'), Error('请求超时')]) {
    const meta = { source: 'team-run', phase: 'work', attemptId: 'same-attempt' };
    const request = { timeoutMs: 90000, __usageMeta: meta, maxTokens: 16384,
      messages: [{ role: 'user', content: '生成文档' }] };
    let count = 0;
    const send = async (_config, payload) => {
      assert.deepEqual(payload.__usageMeta, meta);
      if (++count === 1) throw exhausted(prefix);
      throw failure;
    };
    await assert.rejects(callTeamApi(send, {}, request), { partialContent: prefix });
    assert.equal(count, 2);
  }
});

test('仅压缩续写时回发的草稿，保留最新结尾、原始用户要求和本地完整正文', async () => {
  const draft = '草稿'.repeat(4500) + '保留尾段'.repeat(20);
  const config = { contextWindow: 32768, maxInputTokens: 8000 };
  const messages = [{ role: 'system', content: '约束' }, { role: 'user', content: '原始目标' }];
  const request = { ...teamRequest(teamBudget(config), messages), __usageMeta: { phase: 'summary' }, timeoutMs: 90000 };
  const send = async (_config, payload) => {
    if (payload === request) throw exhausted(draft);
    assert.deepEqual(payload.messages.slice(0, 2), messages);
    assert.ok(estimateMessagesTokens(payload.messages) <= config.maxInputTokens);
    const prior = payload.messages.at(-2);
    assert.equal(prior.role, 'assistant');
    assert.ok(prior.content.length < draft.length && prior.content.endsWith(draft.slice(-64)));
    return { content: '剩余结论' };
  };
  assert.equal((await callTeamApi(send, config, request)).content, draft + '剩余结论');
});

test('有限续写遇反复截断、空正文、工具指令、取消或月度硬上限均停止，不执行或重放工具', async t => {
  for (const scenario of ['limit', 'empty', 'broken-tool', 'tool', 'cancel', 'budget']) {
    let attempts = 0;
    const f = fixture(t, [simple], () => {
      attempts++;
      if (scenario === 'cancel') f.orchestrator.cancel(f.latest().id);
      if (scenario === 'empty') throw exhausted('  ');
      if (scenario === 'broken-tool') throw exhausted('内容\n<<<MA_TOOL_CALL\n{"action":"fs.wri');
      if (scenario === 'tool' && attempts > 1) return ask(engineer, '禁止续写咨询');
      if (attempts > 3) return '禁止进入第四次请求';
      throw exhausted('文档部分' + attempts, scenario === 'budget' ? 14000 : 700);
    });
    if (scenario === 'budget') f.usageStore.updateBudget({ enabled: true, hardStop: true, monthlyTokenLimit: 27000 });
    const result = await f.run();
    assert.equal(result.ok, false, scenario);
    assert.equal(attempts, scenario === 'limit' ? 3 : scenario === 'tool' ? 2 : 1, scenario);
    assert.equal(f.latest().steps[0].toolCalls.length, 0, scenario);
    assert.equal(f.usageStore.reservations.size, 0);
    assert.ok(!f.latest().finalMessageId);
  }
});

test('咨询和复核提高基础额度，同一连接有推理用量时再扩展，尊重窗口、模型及任务上限', () => {
  const config = { providerId: 'a', model: 'test', contextWindow: 65536 };
  const usage = { byModel: [{ providerId: 'a', model: 'test', reasoningTokens: 1496 }] };
  const messages = [{ role: 'user', content: '请核对' }];
  const request = (overrides, phase = 'review', limit = 32768) =>
    teamRequest(teamBudget({ ...config, ...overrides }, limit, phase, usage), messages).maxTokens;
  assert.equal(request({}), 32768);
  assert.equal(request({}, 'delivery', 3500), 3500);
  assert.equal(request({ providerId: 'b' }), 16384);
  assert.equal(request({ model: 'other' }, 'consult'), 16384);
  assert.equal(request({ contextWindow: 32768 }), 16384);
  assert.equal(request({ contextWindow: 32768, model: 'other' }, 'consult'), 8192);
  assert.equal(request({ maxOutputTokens: 900 }, 'consult'), 900);
  assert.equal(request({ contextWindow: 4096 }), 2048);
  messages[0].content = '核对'.repeat(1800);
  const available = 8192 - Math.ceil(8192 * 0.08) - estimateMessagesTokens(messages);
  assert.ok(available > 1200 && available < 3500, String(available));
  assert.equal(request({ contextWindow: 8192 }, 'consult'), available);
  assert.throws(() => request({ maxInputTokens: 300 }), { code: 'CONTEXT_BUDGET_EXCEEDED' });
});

test('自主咨询截断保留失败和计费，丢弃残稿后继续撰写及依赖步骤，不重发同一问题', async t => {
  const question = ask(reviewer, '如何核对来源？');
  const replies = [question, question, '目录已整理，来源待确认'];
  const f = fixture(t, [simple, { agentId: engineer, task: '开发文档', dependsOn: [0] }], call => {
    if (call.kind === 'consult') {
      throw Object.assign(Error('上游私密错误'), {
        code: 'OUTPUT_EXHAUSTED', partialContent: '不完整答复片段',
        usage: { prompt_tokens: 435, completion_tokens: call.maxTokens }
      });
    }
    if (call.model === 'cheap') return replies.shift();
    return call.kind === 'summary' ? '合并成果' : '开发说明';
  });
  f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'secret-test', reasoningSupported: input.model === 'strong' });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.filter(r => r.kind === 'consult').map(r => r.maxTokens), [32768]);
  const continued = f.requests[3].messages.at(-1).content;
  assert.match(continued, /不要重复提问/);
  assert.doesNotMatch(continued, /修正参数后重试/);
  const run = f.latest();
  assert.deepEqual(run.steps.map(s => s.status), ['completed', 'completed']);
  assert.deepEqual(run.steps[0].toolCalls.map(c => [c.status, c.code, c.consultationCalls]),
    [['failed', 'OUTPUT_EXHAUSTED', 1], ['failed', 'consultation_limit', 0]]);
  assert.equal(run.usage.breakdown.find(r => r.phase === 'consult').outputTokens, 32768);
  assert.doesNotMatch(JSON.stringify([f.requests, run, f.events]), /上游私密错误|不完整答复片段/);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('必要复核达到推理模型上限仍拦截交付，说明模型和本次额度', async t => {
  const f = fixture(t, [releaseOwner], call => {
    if (call.kind === 'review') throw Object.assign(Error('截断'), { code: 'OUTPUT_EXHAUSTED' });
    return releaseSource;
  });
  f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'secret-test',
    reasoningSupported: true, maxOutputTokens: 4608 });
  const result = await f.run({}, { text: releaseGoal });
  assert.equal(result.ok, false);
  assert.match(result.error, /复核模型「strong」.*4608/);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'review']);
});

test('不同模型接力，复杂任务按规划交给审查员，咨询后继续执行，最终汇总全部成果', async t => {
  const f = fixture(t, [simple, {
    agentId: reviewer, candidates: [writer, engineer], difficulty: 'complex', task: '核对证据', dependsOn: [0]
  }], call => {
    if (call.kind === 'summary') return '最终交付';
    if (call.kind === 'consult') return '按版本号核实';
    if (call.model === 'cheap') return '目录已整理';
    return call.messages.length === 2 ? ask(engineer, '如何确认版本？') : '证据已核对';
  });
  f.store.appendMessage(groupId, { thread: 'agent', role: 'user', content: 'private-thread' });
  const result = await f.run();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.finalContent, '最终交付');
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'strong', 'normal', 'strong', 'lead']);
  assert.match(JSON.stringify(f.requests[2].messages), /目录已整理/);
  assert.match(JSON.stringify(f.requests[4].messages), /按版本号核实/);
  assert.match(JSON.stringify(f.requests[5].messages), /目录已整理.*证据已核对/);
  assert.doesNotMatch(JSON.stringify(f.requests), /private-thread/);
  assert.equal(f.requests[3].signal, f.requests[0].signal);
  assert.equal(f.requests[3].maxTokens, 16384);
  const run = f.latest();
  assert.equal(run.usage.calls, 6);
  const consult = run.usage.breakdown.find(row => row.phase === 'consult');
  assert.equal(consult.agentId, engineer);
  assert.equal(consult.model, 'normal');
  assert.equal(run.usage.breakdown.find(row => row.phase === 'summary').agentId, lead);
  assert.equal(run.usage.breakdown.reduce((sum, row) => sum + row.calls, 0), 6);
  assert.equal(run.steps[1].toolCalls[0].peerModel, 'normal');
  assert.equal(run.steps[1].toolCalls[0].status, 'completed');
  assert.doesNotMatch(JSON.stringify(run), /如何确认版本|按版本号核实/);
  assert.equal(f.usageStore.data.records.every(item => item.runId === result.runId), true);
});

test('总调度只能给成员分工，忽略返回的替代人、模型和供应商，难度不触发换人', async t => {
  const f = fixture(t, [
    { ...simple, agentId: engineer, candidates: [writer], model: 'cheap', providerId: writer },
    { ...simple, difficulty: 'complex', candidates: [reviewer], routing: { model: 'strong' }, dependsOn: [0] }
  ], () => '完成');
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(call => call.model), ['lead', 'normal', 'cheap', 'lead']);
  assert.deepEqual(f.latest().steps.map(step => step.agentId), [engineer, writer]);
  assert.ok(f.latest().plan.assignments.every(step => !('candidates' in step)));
  assert.doesNotMatch(f.requests[0].messages[0].content, /candidates|比较费用/);
});

test('显式供应商或模型失效时停止，不会把请求发送给默认通道', async t => {
  const f = fixture(t, [simple], () => '不应调用');
  for (const replacement of [{ providerId: 'other' }, { model: 'other' }]) {
    f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'test-key', ...replacement });
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.match(result.error, /指定的供应商或模型不可用/);
    assert.equal(f.requests.length, 0);
  }
});

test('修改成员信息保留模型，显式改选供应商时不把原通道模型带过去', t => {
  const { store } = fixture(t, [simple], () => '不应调用');
  store.saveAgent({ id: writer, model: 'custom/v2', reasoningEffort: 'high' });
  const updated = store.saveAgent({ id: writer, name: '新名字' });
  assert.equal(updated.providerId, writer);
  assert.equal(updated.model, 'custom/v2');
  assert.equal(updated.reasoningEffort, 'high');
  const changed = store.saveAgent({ id: writer, providerId: 'another' });
  assert.equal(changed.model, '');
  assert.equal(changed.reasoningEffort, '');
});

test('任务内保留启动配置，用户改选后追问使用新模型，历史记录保持原样', async t => {
  const f = fixture(t, [strict], call => {
    if (call.kind !== 'review') return '完成';
    const first = f.store.getAgent(writer).model === 'cheap';
    f.store.saveAgent({ ...f.store.getAgent(writer), model: 'manual-pro' });
    return review(!first);
  });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(call => call.model), ['lead', 'cheap', 'lead', 'cheap', 'lead']);
  const input = { groupId, runId: result.runId, stepIndex: 0, agentId: writer, text: '进一步核对' };
  const reply = await f.orchestrator.chatWithAgent(input);
  assert.ok(reply.ok, reply.error);
  assert.equal(f.requests.at(-1).model, 'manual-pro');
  assert.equal(f.latest().steps[0].routing.model, 'cheap');
  const before = f.requests.length;
  f.orchestrator.resolveConfig = () => ({ providerId: 'other', model: 'manual-pro', apiKey: 'other-key' });
  assert.match((await f.orchestrator.chatWithAgent(input)).error, /指定的供应商或模型不可用/);
  assert.equal(f.requests.length, before);
});

test('仅团队允许咨询，拒绝跨群、自问、重复问题和超过两次的咨询', async t => {
  const calls = [ask('other-group', '跨群'), ask(writer, '自问'), ask(engineer, '第一问'),
    ask(engineer, '第一问'), ask(engineer, '第二问'), ask(reviewer, '第三问')];
  assert.ok(extractToolAction(calls[0]).invalid);
  const f = fixture(t, [simple], call => call.kind === 'consult' ? '答复' : calls.shift() || '已完成');
  assert.equal((await f.run()).ok, true);
  assert.equal(f.requests.filter(item => item.kind === 'consult').length, 2);
  assert.deepEqual(f.latest().steps[0].toolCalls.map(item => item.code),
    ['invalid_peer', 'invalid_peer', null, 'consultation_limit', null, 'consultation_limit']);
});

test('专家主动转问，沿用各自模型与原始前缀，仅把核实后的答复传回执行者', async t => {
  const followUp = ask(reviewer, '核对发布日期');
  const queue = [ask(engineer, '初始版本疑点'), followUp, '内部线索 12 月', '已核实正式版', '完成'];
  const f = fixture(t, [simple], () => queue.shift());
  const result = await f.run({}, { runCostLimit: 1 });
  assert.ok(result.ok, result.error);
  const [, work, first, peer, answer, resume] = f.requests;
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'normal', 'strong', 'normal', 'cheap']);
  assert.deepEqual(answer.messages.slice(0, 2), first.messages);
  assert.deepEqual(answer.messages[2], { role: 'assistant', content: followUp });
  assert.match(answer.messages[3].content, /内部线索/);
  assert.match(peer.messages[1].content, /核对发布日期/);
  assert.doesNotMatch(JSON.stringify(peer.messages), /初始版本疑点|team.ask/);
  assert.match(JSON.stringify(resume.messages), /已核实正式版/);
  assert.doesNotMatch(JSON.stringify(resume.messages), /内部线索|核对发布日期/);
  assert.ok([first, peer, answer].every(r => r.signal === work.signal && r.maxTokens === 16384));
  const run = f.latest();
  assert.deepEqual(run.usage.breakdown.filter(r => r.phase === 'consult').map(r => [r.agentId, r.calls]),
    [[engineer, 2], [reviewer, 1]]);
  assert.equal(run.usage.calls, 6);
  assert.equal(run.steps[0].toolCalls.length, 1);
  const [record] = run.steps[0].toolCalls;
  assert.deepEqual([record.peerModel, record.viaModel, record.consultationCalls], ['normal', 'strong', 3]);
  assert.equal(record.viaName, f.store.getAgent(reviewer).name);
  assert.ok(f.events.some(e => e.type === 'step-activity' && e.data.label.includes('求证')));
  assert.doesNotMatch(JSON.stringify(run), /内部线索|初始版本疑点|核对发布日期/);
});

test('转问拒绝回问、自问、跨群及额外参数', async t => {
  for (const next of [ask(writer, '回问'), ask(engineer, '自问'), ask('foreign', '跨群'),
    ask(reviewer, '越权').replace('"question"', '"extra":true,"question"')]) {
    const queue = [ask(engineer, '核对'), next, '未核实'];
    const f = fixture(t, [simple], () => queue.shift());
    await f.run();
    assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'normal', 'cheap']);
    assert.equal(f.latest().steps[0].toolCalls[0].code, next.includes('extra') ? 'consultation_invalid' : 'invalid_peer');
  }
});

test('第三位成员和整理结论的成员都不能再请求工具，转问占用本步第二问', async t => {
  for (const replies of [[ask(lead, '再转问')], ['有效证据', ask(lead, '再转问')]]) {
    const queue = [ask(engineer, '核对'), ask(reviewer, '求证'), ...replies, ask(lead, '追加问题'), '标注缺口'];
    const f = fixture(t, [simple], () => queue.shift());
    assert.ok((await f.run()).ok);
    assert.equal(f.requests.filter(r => r.kind === 'consult').length, 1 + replies.length);
    assert.deepEqual(f.latest().steps[0].toolCalls.map(r => r.code), ['consultation_invalid', 'consultation_limit']);
  }
});

test('求证途中取消、移除成员或费用耗尽均不再请求整理结论，也不切换模型', async t => {
  for (const stop of ['cancel', 'remove', 'budget']) {
    const f = fixture(t, [simple], call => {
      if (call.kind === 'work') return ask(engineer, '核对');
      if (call.model === 'normal') return ask(reviewer, '求证');
      if (stop === 'cancel') f.orchestrator.cancel(f.latest().id);
      if (stop === 'remove') f.store.saveGroup({ id: groupId, memberIds: [lead, writer, reviewer] });
      if (stop === 'budget') f.usageStore.updateBudget({ enabled: true, hardStop: true, monthlyCostLimit: 0.001 });
      return '失效答复';
    });
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'normal', 'strong']);
    assert.equal(f.usageStore.reservations.size, 0);
    if (stop === 'cancel') assert.equal(result.canceled, true);
    if (stop === 'budget') assert.match(result.error, /预占|预算/);
  }
});

test('并行转问共同预留整理请求，暂停恢复后沿用已消耗的六次咨询额度', async t => {
  const tasks = [simple, { ...simple, task: '校对' }, { ...simple, task: '汇合', dependsOn: [0, 1] }];
  const f = fixture(t, tasks, call => {
    if (call.kind === 'summary') return '完成汇总';
    if (call.kind === 'work') return call.messages.length === 2 ? ask(engineer, '核对') : '已整理';
    if (call.model === 'strong') return '已核实';
    if (call.messages.length === 2) return ask(reviewer, '求证');
    if (!f.latest().pauseRequested) f.orchestrator.pause(f.latest().id);
    return '核实结论';
  });
  const paused = await f.run();
  assert.ok(paused.paused, paused.error);
  assert.equal(f.requests.filter(r => r.kind === 'consult').length, 6);
  const result = await f.orchestrator.resume(paused.runId);
  assert.ok(result.ok, result.error);
  assert.equal(f.requests.filter(r => r.kind === 'consult').length, 6);
  assert.equal(f.latest().steps[2].toolCalls[0].code, 'consultation_limit');
});

test('八个独立步骤并发咨询共用六次上限，受询成员不能执行文件工具', async t => {
  const f = fixture(t, Array.from({ length: 8 }, (_, index) => ({ ...simple, task: '整理' + index })), call => {
    if (call.kind === 'summary') return '汇总';
    if (call.kind === 'consult') return '<<<MA_TOOL_CALL\n{"action":"fs.write","args":{"path":"a","content":"b"}}\nMA_TOOL_CALL_END>>>';
    return call.messages.length === 2 ? ask(engineer, '核对') : '报告缺口';
  });
  const result = await f.run();
  assert.equal(result.ok, true, result.error);
  assert.equal(f.requests.filter(item => item.kind === 'consult').length, 6);
  assert.equal(f.latest().steps.filter(s => s.toolCalls[0].code === 'consultation_limit').length, 2);
  assert.equal(f.latest().steps.filter(s => s.toolCalls[0].code === 'consultation_invalid').length, 6);
});

test('咨询中取消不发起后续请求，保留已计量步骤', async t => {
  const f = fixture(t, [simple], call => {
    if (call.kind !== 'consult') return ask(engineer, '核对');
    f.orchestrator.cancel(f.latest().id);
    return '迟到答复';
  });
  const result = await f.run();
  assert.equal(result.canceled, true);
  assert.equal(f.latest().status, 'canceled');
  assert.equal(f.latest().usage.calls, 3);
  assert.equal(f.requests.length, 3);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('团队规划和咨询同样受预算硬上限控制，禁止超支后降级重跑', async t => {
  const f = fixture(t, [simple], () => ask(reviewer, '核对'));
  f.usageStore.updateBudget({ enabled: true, hardStop: true, monthlyCostLimit: 0.00001 });
  assert.equal((await f.run()).ok, false);
  assert.equal(f.requests.length, 0);
  f.usageStore.updateBudget({ monthlyCostLimit: 1 });
  f.orchestrator.streamChat = (original => async (...args) => {
    const result = await original(...args);
    f.usageStore.updateBudget({ monthlyCostLimit: 0.079 });
    return result;
  })(f.orchestrator.streamChat);
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /预占|预算/);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work']);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('群预算持久化，单次可调低但不能放宽，自动任务沿用群上限', async t => {
  const f = fixture(t, [simple], () => '完成');
  for (const invalid of [0, -1, '0.2', NaN, Infinity, 0.000000001]) {
    assert.throws(() => f.store.saveGroup({ id: groupId, runCostLimit: invalid }), /正数/);
    await assert.rejects(f.run({}, { runCostLimit: invalid }), /正数/);
  }
  f.store.saveGroup({ id: groupId, runCostLimit: 1 });
  assert.equal(new TeamStore(f.store.filePath).getGroup(groupId).runCostLimit, 1);
  await assert.rejects(f.run({}, { runCostLimit: 2 }), /工作群上限/);
  assert.equal(f.store.listMessages(groupId).length, 0);
  const blocked = await f.run({}, { runCostLimit: 0.0001 });
  assert.match(blocked.error, /本次任务上限/);
  assert.equal(f.requests.length, 0);
  assert.equal(f.latest().runCostLimit, 0.0001);
  assert.ok((await f.run({ origin: 'automation' })).ok);
  assert.equal(f.latest().runCostLimit, 1);
  assert.equal(f.latest().usage.reservedCost, 0);
  assert.ok(f.events.some(event => event.type === 'run-usage' && event.data.usage.reservedCost > 0));
  assert.equal(f.usageStore.data.records[0].source, 'automation');
  f.store.saveGroup({ id: groupId, runCostLimit: null });
  assert.equal(f.store.getGroup(groupId).runCostLimit, null);
});

test('成员已交付而汇总预算不足时保留成果，不重试或伪造完整答复', async t => {
  const f = fixture(t, [simple, { ...simple, task: '检查清单' }], () => '已核对清单');
  const result = await f.run({}, { runCostLimit: 0.34 });
  assert.equal(result.partial, true, result.error);
  assert.match(result.finalContent, /预算不足以继续汇总/);
  assert.match(result.finalContent, /已核对清单/);
  assert.deepEqual(f.requests.map(item => item.kind), ['plan', 'work', 'work']);
  assert.equal(f.latest().usage.cost, 0.084);
  assert.equal(f.latest().usage.reservedCost, 0);
  assert.equal(f.store.listMessages(groupId).at(-1).kind, 'partial-answer');
});

test('成员执行、咨询和记忆提取按实际调用成员分摊同一任务余额', async t => {
  const memoryStore = { data: {}, search: () => [], touch() {}, addMany() {} };
  const f = fixture(t, [simple], call => {
    if (call.messages[0].content.includes('提取值得长期复用')) return '{"memories":[]}';
    if (call.kind === 'consult') return '可以';
    return call.messages.length === 2 ? ask(reviewer, '请确认') : '完成';
  }, { memoryStore });
  const result = await f.run({}, { text: '记住这个项目的核心要求', runCostLimit: 1 });
  assert.equal(result.ok, true, result.error);
  const { breakdown, cost } = f.latest().usage;
  assert.deepEqual(breakdown.map(item => [item.phase, item.agentId, item.calls]), [
    ['plan', lead, 1], ['work', writer, 2], ['consult', reviewer, 1], ['memory', lead, 1]
  ]);
  assert.equal(Number(breakdown.reduce((sum, row) => sum + row.cost, 0).toFixed(8)), cost);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('新计划拒绝无效依赖、循环和超长步骤列表，不能静默截断', () => {
  const plan = assignments => normalizePlan({ assignments }, text, [{ id: writer }], writer);
  for (const items of [[{ ...simple, dependsOn: [8] }],
    [{ ...simple, dependsOn: [1] }, { ...simple, dependsOn: [0] }], Array(13).fill(simple)]) {
    assert.throws(() => plan(items), { code: 'INVALID_TEAM_PLAN' });
  }
});

test('成员移出工作群后不能接收新咨询或启动后续步骤，也不回退到其他工作群', async t => {
  const f = fixture(t, [simple, { agentId: engineer, difficulty: 'standard', task: '复核', dependsOn: [0] }], call => {
    if (call.messages.length === 2) {
      f.store.saveGroup({ id: groupId, memberIds: [lead, writer] });
      return ask(engineer, '核对');
    }
    return '仅完成整理';
  });
  const result = await f.run();
  assert.equal(result.partial, true);
  assert.equal(f.latest().steps[1].status, 'skipped');
  assert.equal(f.latest().steps[0].toolCalls[0].code, 'invalid_peer');
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'cheap']);
  await assert.rejects(f.orchestrator.start({ groupId: 'removed', text }), /工作群不存在/);
  assert.equal(f.requests.length, 3);
});

test('定向 Bot 不重新分配，不发起成员间咨询，禁用目标不会改派', async t => {
  const f = fixture(t, [simple], () => '定向交付');
  assert.equal((await f.run({ targetAgentId: engineer, origin: 'automation' })).ok, true);
  assert.doesNotMatch(JSON.stringify(f.requests[0].messages), /team\.ask/);
  assert.deepEqual(f.requests.map(item => item.model), ['normal', 'lead']);
  f.store.saveAgent({ ...f.store.getAgent(engineer), enabled: false });
  const result = await f.run({ targetAgentId: engineer, origin: 'automation' });
  assert.equal(result.ok, false);
  assert.equal(f.requests.length, 2);
});

test('工作群可以选入新专家担任总调度，规划和汇总使用该成员模型，停用后不自动改派', async t => {
  const f = fixture(t, [{ ...simple, agentId: engineer, difficulty: 'standard' }], () => '已核验');
  const newLead = f.store.saveAgent({ name: '专职调度', model: 'strong', providerId: 'other', capability: 'advanced' });
  assert.throws(() => f.store.saveGroup({ id: groupId, memberIds: [writer], coordinatorId: newLead.id }), /总调度/);
  assert.throws(() => f.store.saveGroup({ id: groupId, memberIds: [] }), /有效/);
  const group = f.store.saveGroup({
    id: groupId, memberIds: [engineer, writer, newLead.id, writer], coordinatorId: newLead.id
  });
  assert.equal(group.memberIds.length, 3);
  assert.equal((await f.run()).ok, true);
  assert.deepEqual(f.requests.map(r => r.model), ['strong', 'normal', 'strong']);
  assert.equal(f.latest().coordinatorId, newLead.id);
  f.store.saveAgent({ ...newLead, enabled: false });
  assert.match((await f.run()).error, /指定的总调度/);
  assert.equal(f.requests.length, 3);
});

const strict = { ...simple, acceptance: { review: '给出可执行的目录和版本号' } };
const tool = (action, args) => '<<<MA_TOOL_CALL\n' + JSON.stringify({ action, args }) + '\nMA_TOOL_CALL_END>>>';

test('专家追问只发送工具进度，命令和原始返回不进入界面事件', async t => {
  const command = 'npm test --token demo-command';
  const responses = [tool('shell.exec', { command }), '已复核'];
  const f = fixture(t, [simple], () => responses.shift(), {
    commandTools: { execute: async args => {
      assert.equal(args.command, command);
      return { ok: true, command, stdout: 'demo-private-output', exitCode: 0 };
    } }
  });
  const events = [];
  const result = await f.orchestrator.chatWithAgent({ groupId, agentId: writer, text: '检查测试' },
    (type, event) => events.push({ type, ...event }));
  assert.ok(result.ok, result.error);
  assert.match(JSON.stringify(f.requests.at(-1).messages), /demo-private-output/);
  assert.doesNotMatch(JSON.stringify(events), /demo-|npm test/);
  assert.deepEqual(events.filter(e => e.toolCall).map(e => e.toolCall.status), ['running', 'completed']);
});

async function workspaceFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-team-project-')));
  const projectStore = new ProjectChatStore(path.join(root, 'tasks.json'));
  const permissions = new PermissionService({
    store: new PermissionStore(path.join(root, 'permissions.json')), sandboxDir: root
  });
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir);
  const project = await projectStore.registerProject(dir, permissions);
  t.after(() => {
    projectStore.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    projectId: project.id, file: path.join(dir, 'result.txt'),
    tools: { projectStore, fileTools: new FileTools({ permissions }) }
  };
}

for (const mode of ['仅本次', '默认关闭', '字符串伪授权', '暂停重启']) {
  test(`跨供应商双文档原文只给本步骤指定的复核人 · ${mode}`, async t => {
    const { tools, projectId, file } = await workspaceFixture(t);
    tools.fileTools.permissions.store.setLevel('auto');
    const paths = ['需求文档.md', '开发文档.md'].map(name => path.join(path.dirname(file), name));
    const markers = ['仅供需求复核的正文', '仅供开发复核的正文'];
    const bodies = markers.map(tag => '# FR-01 项目\n' + tag + '文'.repeat(4200));
    const tasks = [writer, engineer].map((agentId, i) => ({
      agentId, task: '交付' + path.basename(paths[i]), dependsOn: i ? [0] : [], goalIds: [i + 1],
      reviewerId: i ? lead : reviewer, acceptance: { files: [paths[i]], review: '核对项目' }
    }));
    const work = paths.map((file, i) => [
      tool('fs.write', { path: file, content: bodies[i] }), tool('fs.read', { path: file }),
      path.basename(file) + '已交付'
    ]);
    const f = fixture(t, tasks, call => {
      if (call.kind !== 'review') return work[Number(call.model === 'normal')].shift();
      const { goalIds: [id] } = JSON.parse(call.messages.at(-1).content);
      if (mode === '暂停重启' && id === 1) f.orchestrator.pause(f.latest().id);
      return JSON.stringify({ goals: [{ id, passed: true, feedback: '已核实', fileRefs: [1] }] });
    }, tools);
    f.store.storage = testStorage;
    f.store.saveGroup({ id: groupId, projectId });
    const input = { text: '交付物：\n1. 需求文档\n2. 开发文档' };
    if (mode !== '默认关闭') input.shareReviewDocuments = mode === '字符串伪授权' ? 'true' : true;
    let result = await f.run({}, input);
    if (mode === '暂停重启') {
      assert.ok(result.paused, result.error);
      assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /shareReviewDocuments|仅供需求复核/);
      const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
      t.after(() => reopened.finalize());
      f.orchestrator.store = reopened;
      result = await f.orchestrator.resume(result.runId);
    }
    assert.ok(result.ok, result.error);
    const reviews = f.requests.filter(call => call.kind === 'review');
    assert.deepEqual(reviews.map(call => call.model), ['strong', 'lead']);
    const { steps } = f.orchestrator.store.snapshot().runs[0];
    for (const [i, call] of reviews.entries()) {
      const { evidence } = JSON.parse(call.messages.at(-1).content);
      const shared = mode === '仅本次' || (mode === '暂停重启' && i === 0);
      const content = fs.readFileSync(paths[i], 'utf8');
      assert.equal(content, bodies[i]);
      assert.equal(evidence.document, shared ? content : undefined);
      const digest = createHash('sha256').update(JSON.stringify(content)).digest('hex');
      assert.deepEqual(steps[i].verification.reviewedDocument, shared ? { chars: content.length, digest } : undefined);
      assert.ok(!JSON.stringify(call.messages).includes(markers[1 - i]));
      if (!shared) assert.equal(evidence.outline.numbered, 1);
    }
    for (const call of f.requests.filter(call => call.kind !== 'review')) {
      const sent = JSON.stringify(call.messages);
      if (call.model !== 'cheap') assert.doesNotMatch(sent, /仅供需求复核/);
      if (call.model !== 'normal') assert.doesNotMatch(sent, /仅供开发复核/);
    }
    assert.doesNotMatch(JSON.stringify(f.orchestrator.store.snapshot()), /shareReviewDocuments|仅供需求复核|仅供开发复核/);
    assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /shareReviewDocuments|仅供需求复核|仅供开发复核/);
    assert.doesNotMatch(result.finalContent, /仅供需求复核|仅供开发复核/);
  });
}

test('显式开启文档共享仍不向自动化或没有编号目标的普通评审转发 Markdown 原文', async t => {
  for (const options of [{}, { origin: 'automation' }]) {
    const { tools, projectId, file } = await workspaceFixture(t);
    tools.fileTools.permissions.store.setLevel('auto');
    const target = file + '.md';
    const queue = [
      tool('fs.write', { path: target, content: '# FR-01 内部原文' }), tool('fs.read', { path: target }),
      '已完成', JSON.stringify({ passed: true, feedback: '已核实' })
    ];
    const f = fixture(t, [{ ...simple, acceptance: { files: [target], review: '核对证据' } }], () => queue.shift(), tools);
    f.store.saveGroup({ id: groupId, projectId });
    const result = await f.run(options, { text: '整理资料', shareReviewDocuments: true });
    assert.ok(result.ok, result.error);
    const reviews = f.requests.filter(call => call.kind === 'review');
    assert.equal(reviews.length, 1);
    assert.doesNotMatch(JSON.stringify(reviews[0].messages), /内部原文/);
  }
});

test('团队手动派单跨过 32 和 64 轮，完成 96 次不同文件读取后正常交付', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  tools.fileTools.permissions.store.setLevel('auto');
  const files = Array.from({ length: 96 }, (_, i) => path.join(path.dirname(file), 'part-' + i + '.txt'));
  files.forEach((name, i) => fs.writeFileSync(name, '材料' + i));
  let index = 0;
  const f = fixture(t, [simple], () => index < files.length
    ? tool('fs.read', { path: files[index++] }) : '材料已核对', tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const step = f.latest().steps[0];
  assert.equal(step.toolRounds, 96);
  assert.equal(step.toolCalls.filter(r => r.status === 'completed').length, 96);
  assert.deepEqual(step.toolCalls.map(r => r.path), files);
  assert.equal(f.requests.filter(r => r.kind === 'work').length, 97);
  assert.match(f.requests.at(-1).messages.at(-1).content, /工具调用轮数已达上限/);
});

test('团队手动派单在批末连续重复同一读取时不进入下一批', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  tools.fileTools.permissions.store.setLevel('auto');
  fs.writeFileSync(file, '同一材料');
  const f = fixture(t, [simple], () => tool('fs.read', { path: file }), tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /连续重复请求/);
  assert.equal(f.latest().steps[0].toolCalls.length, 32);
});

const delegate = (agentId = engineer, task = '分析目录风险', review = '明确两项依据') =>
  tool('team.delegate', { agentId, task, review });
const accepted = JSON.stringify({ passed: true, feedback: '证据充分' });
const rejected = JSON.stringify({ passed: false, feedback: '缺少第二项依据' });

const checklist = '请交付报告。\n验收要求：\n1. 给出结论\n2. 标注来源';
const goalReview = (...ids) => JSON.stringify({ goals: ids.map(id => ({
  id: Math.abs(id), passed: id > 0, feedback: id > 0 ? '已核实' + id : '遗漏来源'
})) });

const prose = '上周新增了导出功能。请写一份使用说明，再列出兼容性风险，不要修改原文件。';
const proseRoles = ['context', 'goal', 'goal', 'constraint'];
const comparison = (...pairs) => JSON.stringify({ comparisons: pairs.map(([id, quote]) => ({
  id, verdict: quote ? 'supported' : 'conflict', quote
})) });
const proseTasks = [{ ...simple, goalIds: [1] },
  { agentId: engineer, task: '梳理风险', dependsOn: [0], goalIds: [2], reviewerId: reviewer }];

const financeGoal = '示例企业有多个网点，跨地区业务较多，主要是摄影器材租赁，采用分时计费。计划开发一套财务软件，给我一个需求文档和开发文档';

test('同一指令下的并列文档保留 UTF-16 原文位置，独立动词也能识别', () => {
  const { proseParts, annotateParts } = require('../src/main/team/goal-list');
  for (const [input, expected] of [
    [financeGoal, ['给我一个需求文档', '开发文档']],
    ['📂 资料如下。\r\n请输出一份需求文档、 一份开发文档 以及 测试报告。', ['请输出一份需求文档', '一份开发文档', '测试报告']],
    ['请生成需求文档，再给出开发文档。', ['请生成需求文档', '再给出开发文档']],
    ['请编写需求说明书并提供技术方案', ['请编写需求说明书', '并提供技术方案']],
    ['请分别给我需求文档与开发文档。', ['请分别给我需求文档', '开发文档']]
  ]) {
    const parts = proseParts(input);
    assert.deepEqual(parts.filter(p => p.required).map(p => input.slice(p.start, p.end)), expected);
    assert.equal(annotateParts(input, parts).replace(/【片段 \d+】/g, ''), input);
  }
});

test('背景、引用、条件、否定、二选一与比较不触发强制分工', () => {
  const { proseParts } = require('../src/main/team/goal-list');
  for (const input of [
    '已有需求文档和开发文档，请审阅。', '请比较需求文档和开发文档。', '请输出需求文档和开发文档的差异。',
    '请提供需求文档或开发文档。', '请提供需求文档，不要生成开发文档。', '不要生成报告并提供需求文档和开发文档。',
    '请输出需求文档和需求文档。',
    '如果审核通过，请输出需求文档和开发文档。', '参考“请输出需求文档和开发文档”，只列风险。',
    '> 请生成需求文档和开发文档\n~~~\n请输出需求文档和开发文档\n~~~\n请解释上文。'
  ]) assert.ok(!proseParts(input).some(p => p.required), input);
});

test('混元七片段对象分类可直接派发两份文档，保留原文顺序和独立验收', async t => {
  const goalRoles = [...Array.from({ length: 5 }, () => ({ role: 'context' })),
    { role: 'goal', goalId: 1 }, { role: 'goal', goalId: 2 }];
  const sequence = ['需求正文', goalReview(1), '开发正文', goalReview(2), '【目标 1】需求正文\n【目标 2】开发正文'];
  const f = fixture(t, proseTasks, () => sequence.shift(), { goalRoles });
  const result = await f.run({}, { text: financeGoal });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'review', 'work', 'review', 'summary']);
  assert.deepEqual(f.latest().plan.goalParts.map(p => p.role), goalRoles.map(p => p.role));
  assert.deepEqual(f.latest().plan.assignments.map(a => a.goalIds), [[1], [2]]);
  assert.equal(f.latest().goal, financeGoal);
  assert.match(f.requests[1].messages[1].content, /【目标 1】给我一个需求文档和【目标 2】开发文档/);
});

test('对象分类误标首份文档为背景时，已有分工仍归属第二份，再补第一份', async t => {
  const goalRoles = [{ role: 'context' }, { role: 'goal', goalId: 1 }];
  const sequence = [JSON.stringify({ assignments: [{ agentId: writer, task: '需求文档', goalIds: [1], dependsOn: [0] }] }),
    '开发正文', goalReview(2), '需求正文', goalReview(1), '【目标 1】需求正文\n【目标 2】开发正文'];
  const f = fixture(t, [{ agentId: engineer, task: '开发文档', goalIds: [1] }],
    () => sequence.shift(), { goalRoles });
  const result = await f.run({}, { text: '请写需求文档和开发文档。' });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.latest().plan.assignments.map(a => a.goalIds), [[2], [1]]);
  assert.deepEqual(JSON.parse(f.requests[1].messages[2].content).goalRoles, ['goal', 'goal']);
});

test('对象分类的非法编号、越权字段和约束冲突均在派单前拒绝', async t => {
  for (const role of [{ role: 'goal', goalId: 2 }, { role: 'goal', goalId: '1' },
    { role: 'context', goalId: 1 }, { role: 'goal', command: 'npm test' }, { role: 'constraint' },
    { role: 'publish' }, {}, null]) {
    const f = fixture(t, proseTasks, () => '禁止执行', { goalRoles: [role, { role: 'goal', goalId: 2 }] });
    const result = await f.run({}, { text: '请写需求文档和开发文档。' });
    assert.equal(result.ok, false);
    assert.deepEqual(f.requests.map(r => r.kind), ['plan']);
    assert.equal(f.latest().steps.length, 0);
  }
});

test('财务软件双文档被误标为背景时只补开发文档，复用原规划前缀并逐项验收', async t => {
  const sequence = [JSON.stringify({ assignments: [{ ...proseTasks[1], task: '编写开发文档' }] }),
    '需求正文', goalReview(1), '开发正文', goalReview(2), '【目标 1】需求正文\n【目标 2】开发正文'];
  const f = fixture(t, [{ ...proseTasks[0], task: '编写需求文档' }], () => sequence.shift(), {
    goalRoles: ['context', 'context', 'context', 'context', 'context', 'goal', 'context']
  });
  const result = await f.run({}, { text: financeGoal });
  assert.ok(result.ok, result.error);
  const [first, repair, work] = f.requests;
  assert.match(first.messages[1].content, /片段 6、7 须分别标为 goal/);
  assert.deepEqual(repair.messages.slice(0, 2), first.messages);
  assert.match(repair.messages.at(-1).content, /仅补齐未分配的目标 2/);
  assert.match(work.messages[1].content, /【目标 1】给我一个需求文档和【目标 2】开发文档/);
  assert.deepEqual(f.latest().plan.goalParts.filter(p => p.role === 'goal'), [
    { start: 46, end: 54, role: 'goal' }, { start: 55, end: 59, role: 'goal' }
  ]);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'replan', 'work', 'review', 'work', 'review', 'summary']);
});

test('漏掉前一项时按原片段保留后一项责任人和复核人，约束不参与编号', async t => {
  const sequence = [JSON.stringify({ assignments: [{ agentId: writer, task: '需求文档', goalIds: [1], dependsOn: [0] }] }),
    '开发正文', goalReview(2), '需求正文', goalReview(1), '【目标 1】需求正文\n【目标 2】开发正文'];
  const f = fixture(t, [{ agentId: engineer, task: '开发文档', reviewerId: reviewer, goalIds: [1] }],
    () => sequence.shift(), { goalRoles: ['context', 'goal', 'constraint'] });
  const result = await f.run({}, { text: '请输出需求文档和开发文档，不要写文件。' });
  assert.ok(result.ok, result.error);
  assert.match(f.requests[1].messages.at(-1).content, /仅补齐未分配的目标 1/);
  assert.match(f.requests[2].messages[1].content, /【约束】不要写文件/);
  assert.deepEqual(f.latest().plan.assignments.map(a => [a.agentId, a.goalIds, a.reviewerId]), [
    [engineer, [2], reviewer], [writer, [1], lead]
  ]);
});

test('纯双文档有编号但无分类时可直接核对，完整计划不增加请求', async t => {
  const sequence = ['需求正文', goalReview(1), '开发正文', goalReview(2), '【目标 1】需求正文\n【目标 2】开发正文'];
  const f = fixture(t, proseTasks, () => sequence.shift());
  const result = await f.run({}, { text: '请提供需求文档及开发文档。' });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'review', 'work', 'review', 'summary']);
});

test('明确多文档不降级为普通分工，分类冲突、旧编号越界或无人认领时不派单', async t => {
  for (const [goalRoles, goalIds] of [[['constraint', 'goal'], [1]], [['context', 'goal'], [2]],
    [['context', 'goal'], ['1']], [['context', 'goal'], [1, 1]], [undefined, []], [['goal'], [1]]]) {
    const f = fixture(t, [{ ...simple, goalIds }], () => '不应执行', { goalRoles });
    const result = await f.run({}, { text: '请提供需求文档与开发文档。' });
    assert.equal(result.ok, false);
    assert.deepEqual(f.requests.map(r => r.kind), ['plan']);
    assert.equal(f.latest().steps.length, 0);
  }
});

test('双文档规划服务异常不使用关键词分工', async t => {
  const f = fixture(t, [], () => '不应执行');
  f.orchestrator.directChat = async () => { throw new Error('规划服务临时不可用'); };
  const result = await f.run({}, { text: financeGoal });
  assert.equal(result.ok, false);
  assert.match(result.error, /规划服务临时不可用/);
  assert.equal(f.latest().steps.length, 0);
});

test('逐项目标只接受本步已有文件和检查的序号，旧记录不推断对应关系', () => {
  const { goalVerdict } = require('../src/main/team/goal-list');
  const evidence = { verifiedFiles: ['a', 'b'], exitCodes: [0] };
  const first = { id: 1, passed: true, feedback: '文件正确' };
  const second = { id: 2, passed: true, feedback: '回归通过', checkRefs: [1] };
  const verdict = fields => goalVerdict({ goals: [second, { ...first, ...fields }] }, [1, 2], evidence);
  assert.deepEqual(verdict({ fileRefs: [2] }).goals, [{ ...first, fileRefs: [2] }, second]);
  assert.deepEqual(verdict({}).goals[0], first);
  for (const fileRefs of [[0], [3], [-1], [1.5], [1, 1], ['1'], ['b'], 'a', null]) {
    assert.equal(verdict({ fileRefs }), null);
  }
  assert.equal(verdict({ checkRefs: [2] }), null);
});

test('原文片段保留文件名、数字、引用、代码和网址，不改写换行或字符位置', () => {
  const { proseParts, annotateParts } = require('../src/main/team/goal-list');
  const input = '📁 请生成 report.csv 并列出失败原因，不要覆盖 archive.zip。\r\n'
    + '参考“价格为 1,000.5，含税”和 `a,b.c`。\r\n```js\r\nlog("不要修改，输出内容");\r\n```\r\n'
    + '> 不应提取，引用内容\r\n请检查 https://example.org/v1.5?q=a,b，并分析历史数据。';
  const parts = proseParts(input);
  assert.deepEqual(parts.map(part => input.slice(part.start, part.end).trim()), [
    '📁 请生成 report.csv', '并列出失败原因，', '不要覆盖 archive.zip。', '参考“价格为 1,000.5，含税”和 `a,b.c`。',
    '请检查 https://example.org/v1.5?q=a,b，', '并分析历史数据。'
  ]);
  assert.equal(annotateParts(input, parts).replace(/【片段 \d+】/g, ''), input);
});

test('原文片段分隔中英文复合指令，避免把同一个路径和数字拆成多个目标', () => {
  const { proseParts } = require('../src/main/team/goal-list');
  for (const source of ['检查 v1.5.0.json 的格式。', '核实 1,200.50 元。', '查看 src/main/team/plan-utils.js']) {
    assert.deepEqual(proseParts(source), []);
  }
  for (const source of ['生成报告并分析历史数据', '整理说明并输出表格', 'Export report.csv and then list the risks.']) {
    assert.equal(proseParts(source).length, 2);
  }
});

test('自然语言目标在规划请求内分类，按原文顺序独立复核并保留约束', async t => {
  const sequence = ['说明初稿', goalReview(1), '兼容性风险清单', goalReview(2), '【目标 1】使用说明\n【目标 2】兼容性风险',
    comparison([1, '说明初稿']), comparison([2, '兼容性风险清单'])];
  const f = fixture(t, proseTasks, () => sequence.shift(), { goalRoles: proseRoles });
  const result = await f.run({}, { text: prose });
  assert.ok(result.ok, result.error);
  const [plan, first, audit, second, last, summary] = f.requests;
  assert.match(plan.messages[0].content, /goalRoles/);
  assert.match(plan.messages[1].content, /【片段 1】上周新增了导出功能。.*【片段 4】不要修改原文件。/);
  const annotated = '【背景】上周新增了导出功能。【目标 1】请写一份使用说明，【目标 2】再列出兼容性风险，【约束】不要修改原文件。';
  for (const request of [first, second, summary]) assert.ok(request.messages[1].content.includes(annotated));
  assert.deepEqual([audit, last].map(call => JSON.parse(call.messages[1].content).goal), [annotated, annotated]);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'lead', 'normal', 'strong', 'lead', 'lead', 'strong']);
  const checks = f.requests.slice(6).map(r => JSON.parse(r.messages[1].content));
  assert.deepEqual(checks.map(r => r.comparison), [[{ id: 1, text: '使用说明' }], [{ id: 2, text: '兼容性风险' }]]);
  assert.deepEqual(checks.map(r => r.content), ['说明初稿', '兼容性风险清单']);
  const audits = f.usageStore.runRecords(result.runId).filter(row => ['review', 'delivery'].includes(row.phase));
  assert.deepEqual(audits.map(row => row.phase), ['delivery', 'delivery', 'review', 'review']);
  assert.deepEqual(audits.map(row => [row.stepIndex, row.agentId]), [[1, reviewer], [0, lead], [1, reviewer], [0, lead]]);
  assert.equal(f.latest().goal, prose);
  assert.deepEqual(f.latest().plan.goalParts.map(part => part.role), proseRoles);
  assert.doesNotMatch(JSON.stringify(f.latest().plan.goalParts), /上周|使用说明|兼容性|原文件/);
  assert.equal(f.latest().usage.calls, 8);
});

test('自然语言目标分类缺项、超出原文、误把禁止操作当作交付、编号错配均在派单前拒绝', async t => {
  for (const goalRoles of [undefined, ['goal', 'goal'], [...proseRoles, 'goal'],
    ['context', 'goal', 'goal', 'goal'], ['context', 'goal', 'context', 'goal'],
    ['context', 'goal', 'goal', 'publish'], ['context', 'goal', 'context', 'constraint']]) {
    const f = fixture(t, proseTasks, () => '禁止执行', { goalRoles });
    const result = await f.run({}, { text: prose });
    assert.equal(result.ok, false);
    assert.match(result.error, /目标|约束|片段/);
    assert.deepEqual(f.requests.map(r => r.kind), ['plan']);
  }
});

test('自然语言目标暂停后从原文位置恢复，不重新规划或重复复核', async t => {
  const f = fixture(t, proseTasks, call => {
    if (call.kind === 'review' && call.model === 'lead') {
      f.orchestrator.pause(f.latest().id);
      return goalReview(1);
    }
    if (call.kind === 'review') return goalReview(2);
    if (call.kind === 'summary') return '【目标 1】原说明\n【目标 2】风险';
    return call.model === 'cheap' ? '原说明' : '风险';
  }, { goalRoles: proseRoles });
  const paused = await f.run({}, { text: prose });
  assert.ok(paused.paused, paused.error);
  assert.equal(f.store.data.checkpoints[paused.runId].state.version, 11);
  const { makePoint } = require('../src/main/team/checkpoint');
  const saved = f.store.data.checkpoints[paused.runId].state;
  const options = { history: [], writes: new Map(), criteria: new Map([...saved.completedCriteria, ...saved.pending]) };
  const damaged = structuredClone(f.store.data.runs[0]);
  assert.ok(makePoint(damaged, options));
  damaged.plan.goalParts[1].start = 0;
  assert.equal(makePoint(damaged, options), null);
  damaged.plan.goalParts = structuredClone(f.latest().plan.goalParts);
  damaged.plan.assignments[1].goalIds = [1];
  assert.equal(makePoint(damaged, options), null);
  const store = new TeamStore(f.store.filePath, f.usageStore);
  t.after(() => store.finalize());
  f.orchestrator.store = store;
  const result = await f.orchestrator.resume(paused.runId);
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(call => call.kind), ['plan', 'work', 'review', 'work', 'review', 'summary']);
  assert.match(f.requests[3].messages[1].content, /【目标 2】再列出兼容性风险，【约束】不要修改原文件/);
  assert.equal(store.data.checkpoints[paused.runId], undefined);
});

test('交付核对按需恢复已完成步骤的验收要求，解密失败不发送缺少条件的请求', async t => {
  for (const readable of [true, false]) {
    const assignments = [{ ...proseTasks[0], acceptance: { review: '须注明适用版本' } }, proseTasks[1]];
    const f = fixture(t, assignments, call => {
      if (call.kind === 'work') return call.model === 'cheap' ? '适用版本 3' : '风险';
      if (call.kind === 'summary') return '【目标 1】适用于版本 3\n【目标 2】风险';
      if (JSON.parse(call.messages[1].content).comparison) return comparison([1, '适用版本 3']);
      if (call.model === 'strong') return goalReview(2);
      f.orchestrator.pause(f.latest().id);
      return goalReview(1);
    }, { goalRoles: proseRoles });
    f.store.storage = testStorage;
    const paused = await f.run({}, { text: prose });
    assert.ok(paused.paused, paused.error);
    const store = new TeamStore(f.store.filePath, f.usageStore);
    t.after(() => store.finalize());
    store.storage = readable ? testStorage : undefined;
    f.orchestrator.store = store;
    const result = await f.orchestrator.resume(paused.runId);
    assert.equal(result.ok, readable, result.error);
    assert.equal(f.requests.length, readable ? 7 : 6);
    if (readable) {
      const { comparison, ...restored } = JSON.parse(f.requests.at(-1).messages[1].content);
      assert.equal(restored.criteria, '须注明适用版本');
      assert.deepEqual(restored, JSON.parse(f.requests[2].messages[1].content));
    } else {
      assert.ok(result.partial);
      assert.match(result.finalContent, /验收要求.*\n[\s\S]*适用版本 3/);
    }
  }
});

test('自然语言目标返工保持复核前缀，更新正文后复评再汇总', async t => {
  const revised = '【目标 1】说明\n【目标 2】风险';
  const sequence = ['初稿', goalReview(1, -2), revised, goalReview(1, 2), revised];
  const f = fixture(t, [{ ...simple, difficulty: 'complex', goalIds: [1, 2] }], () => sequence.shift(), {
    goalRoles: proseRoles
  });
  const result = await f.run({}, { text: prose });
  assert.ok(result.ok, result.error);
  const [first, second] = f.requests.filter(r => r.kind === 'review');
  assert.deepEqual(first.messages[0], second.messages[0]);
  const { peers, failedIds, rule, ...body } = JSON.parse(second.messages[1].content);
  assert.equal(first.messages[1].content.replace('"初稿"', JSON.stringify(revised)), JSON.stringify(body));
  assert.ok(second.messages[1].content.startsWith(first.messages[1].content.split('"初稿"')[0]));
  assert.deepEqual(failedIds, [2]);
  assert.deepEqual(peers.map(peer => peer.id), [engineer, reviewer]);
  assert.match(rule, /replacement/);
  assert.match(second.messages[1].content, /【约束】不要修改原文件/);
  assert.doesNotMatch(f.requests.at(-1).messages[1].content, /初稿/);
  assert.equal(f.requests.length, 6);
});

test('自然语言目标的单一交付保留普通分工，原始描述和模型调用次数不变', async t => {
  const source = '这是本周数据，请整理成表格。';
  for (const goalRoles of [undefined, ['context', 'goal']]) {
    const f = fixture(t, [simple], () => '已整理', { goalRoles });
    const result = await f.run({}, { text: source });
    assert.equal(result.finalContent, '已整理');
    assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work']);
    assert.ok(f.requests[1].messages[1].content.includes(source));
    assert.equal(f.latest().plan.goalParts, undefined);
  }
});

test('清单漏分时复用规划前缀并只追加缺失目标，按原定模型执行和复核', async t => {
  const sequence = [
    JSON.stringify({ assignments: [proseTasks[1]] }), '结论正文', goalReview(1), '资料来源', goalReview(2),
    '【目标 1】结论正文\n【目标 2】资料来源'
  ];
  const f = fixture(t, [proseTasks[0]], () => sequence.shift());
  const result = await f.run({}, { text: checklist });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => [r.kind, r.model]), [
    ['plan', 'lead'], ['replan', 'lead'], ['work', 'cheap'], ['review', 'lead'],
    ['work', 'normal'], ['review', 'strong'], ['summary', 'lead']
  ]);
  const [first, repair] = f.requests;
  assert.deepEqual(repair.messages.slice(0, 2), first.messages);
  assert.match(repair.messages.at(-1).content, /仅补齐未分配的目标 2。/);
  assert.deepEqual(f.latest().plan.assignments.map(a => [a.agentId, a.goalIds, a.dependsOn, a.task]), [
    [writer, [1], [], simple.task], [engineer, [2], [0], '梳理风险']
  ]);
  assert.equal(f.events.filter(e => e.type === 'plan-ready').length, 1);
  assert.match(f.latest().plan.summary, /已补齐目标 2/);
  assert.deepEqual(f.latest().usage.breakdown.slice(0, 2).map(r => [r.phase, r.calls, r.agentId]),
    [['plan', 1, lead], ['replan', 1, lead]]);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('补规划只精简已排步骤的回传副本，当前输入预算不足则不发送第二次请求', async t => {
  const task = '核验开头' + '待核对材料'.repeat(1000) + '保留末项';
  const initial = [{ ...proseTasks[0], task }];
  const f = fixture(t, initial, call => {
    if (call.kind === 'replan') return JSON.stringify({ assignments: [proseTasks[1]] });
    if (call.kind === 'review') return goalReview(call.model === 'lead' ? 1 : 2);
    if (call.kind === 'summary') return '【目标 1】结论\n【目标 2】来源';
    return call.model === 'cheap' ? '结论' : '来源';
  });
  const result = await f.run({}, { text: checklist });
  assert.ok(result.ok, result.error);
  assert.equal(f.latest().plan.assignments[0].task, task);
  const copy = JSON.parse(f.requests[1].messages[2].content).assignments[0];
  assert.match(copy.task, /^核验开头.*已省略.*保留末项$/s);
  assert.ok(copy.task.length < task.length);
  const limited = fixture(t, initial, () => '不可执行');
  const cap = estimateMessagesTokens(f.requests[0].messages);
  limited.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'test-key', maxInputTokens: cap });
  const blocked = await limited.run({}, { text: checklist });
  assert.match(blocked.error, /输入预算/);
  assert.deepEqual(limited.requests.map(r => r.kind), ['plan']);
  assert.equal(limited.latest().steps.length, 0);
});

test('自然语言补规划后暂停重启沿用原片段与验收证据，不再补派或重复已通过步骤', async t => {
  const f = fixture(t, [proseTasks[0]], call => {
    if (call.kind === 'replan') {
      assert.deepEqual(JSON.parse(call.messages[2].content).goalRoles, proseRoles);
      return JSON.stringify({ assignments: [proseTasks[1]] });
    }
    if (call.kind === 'review' && call.model === 'lead') {
      f.orchestrator.pause(f.latest().id);
      return goalReview(1);
    }
    if (call.kind === 'review') return goalReview(2);
    if (call.kind === 'summary') return '【目标 1】说明书\n【目标 2】风险';
    return call.model === 'cheap' ? '说明书' : '风险';
  }, { goalRoles: proseRoles });
  const paused = await f.run({}, { text: prose });
  assert.ok(paused.paused, paused.error);
  assert.equal(f.store.data.checkpoints[paused.runId].state.version, 11);
  const store = new TeamStore(f.store.filePath, f.usageStore);
  t.after(() => store.finalize());
  f.orchestrator.store = store;
  const result = await f.orchestrator.resume(paused.runId);
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(call => call.kind), ['plan', 'replan', 'work', 'review', 'work', 'review', 'summary']);
  assert.match(f.requests[4].messages[1].content, /【目标 2】再列出兼容性风险，【约束】不要修改原文件/);
});

test('补规划禁止改写已分配目标、模型和原文分类，非法依赖与无效复核人均不派单', async t => {
  const second = proseTasks[1];
  const patches = [
    null, {}, { assignments: [] }, { assignments: [second], goalRoles: ['goal', 'goal'] },
    ...[{ goalIds: [] }, { goalIds: [1, 2] }, { goalIds: [2, 2] }, { goalIds: [3] },
      { model: 'other' }, { reviewerId: engineer }, { agentId: 'missing' }, { dependsOn: [1] },
      { dependsOn: [2] }, { dependsOn: ['0'] }, { acceptance: { files: ['relative.txt'] } }]
      .map(change => ({ assignments: [{ ...second, ...change }] }))
  ];
  for (const patch of patches) {
    const f = fixture(t, [proseTasks[0]], () => JSON.stringify(patch), { goalRoles: proseRoles });
    const result = await f.run({}, { text: prose });
    assert.equal(result.ok, false);
    assert.deepEqual(f.requests.map(call => call.kind), ['plan', 'replan']);
    assert.equal(f.latest().steps.length, 0);
    assert.ok(!f.events.some(event => event.type === 'plan-ready'));
  }
});

test('补规划合并后检查文件归属、依赖环和剩余漏项，达到步骤上限时不发补充请求', async t => {
  const files = [path.resolve('shared-report.md')];
  const initial = { ...proseTasks[0], acceptance: { files } };
  const second = proseTasks[1];
  const third = { ...second, goalIds: [3] };
  for (const extra of [
    [{ ...second, acceptance: { files } }, third],
    [{ ...second, dependsOn: [2] }, { ...third, dependsOn: [1] }],
    [second]
  ]) {
    const f = fixture(t, [initial], () => JSON.stringify({ assignments: extra }));
    const result = await f.run({}, { text: checklist + '\n3. 说明依据' });
    assert.match(result.error, /同一文件|循环依赖|目标 3 未分配/);
    assert.deepEqual(f.requests.map(call => call.kind), ['plan', 'replan']);
    assert.equal(f.latest().steps.length, 0);
  }
  const full = fixture(t, [initial, ...Array(11).fill(simple)], () => '不应执行');
  assert.match((await full.run({}, { text: checklist })).error, /目标 2 未分配/);
  assert.equal(full.requests.length, 1);
});

test('补规划沿用费用上限，取消、成员停用或服务异常时不降级执行自然语言任务', async t => {
  for (const stop of ['budget', 'cancel', 'disabled', 'offline', 'denied']) {
    const f = fixture(t, [proseTasks[0]], () => {
      if (stop === 'cancel') f.orchestrator.cancel(f.latest().id);
      if (stop === 'disabled') f.store.saveAgent({ ...f.store.getAgent(reviewer), enabled: false });
      if (stop === 'offline') throw new Error('补规划服务暂不可用');
      if (stop === 'denied') throw createHttpError(403, '私密响应正文');
      return JSON.stringify({ assignments: [proseTasks[1]] });
    }, { goalRoles: proseRoles });
    const result = await f.run({}, { text: prose, runCostLimit: stop === 'budget' ? 0.34 : 1 });
    assert.equal(result.ok, false, stop);
    assert.equal(f.latest().steps.length, 0);
    assert.deepEqual(f.requests.map(call => call.kind), stop === 'budget' ? ['plan'] : ['plan', 'replan']);
    assert.equal(f.usageStore.reservations.size, 0);
    if (stop === 'budget') assert.match(result.error, /上限|预算/);
    if (stop === 'cancel') assert.ok(result.canceled);
    if (stop === 'denied') {
      assert.match(result.error, /总调度模型.*403/);
      assert.doesNotMatch(result.error, /私密响应正文/);
    }
  }
});

test('目标清单在派单前拒绝全部漏分、重复、未知编号、无效复核人和规划回退', async t => {
  for (const assignments of [undefined, [], [simple],
    [{ ...simple, goalIds: [1, 2] }, { ...simple, goalIds: [2] }],
    [{ ...simple, goalIds: [1, 2, 3] }], [{ ...simple, goalIds: [1, 2], reviewerId: writer }],
    [{ ...simple, goalIds: [1, 2], reviewerId: 'unknown' }]]) {
    const f = fixture(t, assignments, () => '不应执行');
    const result = await f.run({}, { text: checklist });
    assert.equal(result.ok, false);
    assert.match(result.error, /目标|复核/);
    assert.deepEqual(f.requests.map(r => r.kind), ['plan']);
  }
});

test('返工沿用任务标识并隔离迟到的正文与队列通知，模型预占和结算可按调用对照', async t => {
  const draft = '第一稿';
  const final = '【目标 1】定稿\n【目标 2】附来源';
  const responses = [draft, goalReview(1, -2), final, goalReview(1, 2), final];
  let stale;
  const reservations = [];
  const f = fixture(t, [{ ...simple, difficulty: 'complex', goalIds: [1, 2], reviewerId: reviewer }], () => {
    if (responses.length < 5) stale?.();
    return responses.shift();
  });
  const stream = f.orchestrator.streamChat;
  f.orchestrator.streamChat = (config, payload, handlers) => {
    if (config.model === 'cheap' && !stale) {
      stale = () => {
        handlers.onDelta('过期', '过期流不得写入');
        handlers.onSchedule({ phase: 'queued' });
      };
    }
    return stream(config, payload, handlers);
  };
  const reserve = f.usageStore.reserve.bind(f.usageStore);
  f.usageStore.reserve = (...args) => {
    const hold = reserve(...args);
    reservations.push(args[3].callId);
    return hold;
  };
  const result = await f.run({}, { text: checklist, runCostLimit: 10 });
  assert.ok(result.ok, result.error);
  const before = f.events.length;
  stale();
  assert.equal(f.events.length, before);
  assert.doesNotMatch(JSON.stringify(f.events), /过期流不得写入|等待模型空位/);
  const attempts = f.events.filter(e => e.type === 'step-started').map(e => e.data);
  assert.deepEqual(attempts.map(a => a.attemptNo), [1, 2]);
  assert.equal(attempts[0].taskId, attempts[1].taskId);
  assert.ok(attempts[0].attemptId && attempts[0].attemptId !== attempts[1].attemptId);
  const run = f.latest();
  assert.equal(run.steps[0].attemptId, attempts[1].attemptId);
  assert.equal(run.steps[0].content, final);
  const records = f.usageStore.runRecords(run.id);
  assert.equal(new Set(reservations).size, 6);
  assert.deepEqual(records.map(r => r.id).sort(), reservations.sort());
  const work = records.filter(r => r.phase === 'work' || r.phase === 'rework');
  assert.deepEqual(work.map(r => r.attemptId).sort(), attempts.map(a => a.attemptId).sort());
  assert.ok(work.every(r => r.taskId === run.steps[0].taskId));
});

test('逐项目标复核共用一次请求，退回原成员修订，通过后只把定稿与核验结果交给汇总', async t => {
  const revised = '【目标 1】定稿\n【目标 2】附来源';
  const sequence = ['草稿缺项', goalReview(1, -2), revised, goalReview(2, 1), revised];
  const f = fixture(t, [{ ...simple, difficulty: 'complex', goalIds: [1, 2], reviewerId: reviewer }],
    () => sequence.shift());
  const result = await f.run({}, { text: checklist });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'strong', 'cheap', 'strong', 'lead']);
  assert.match(f.requests[0].messages[1].content, /【目标 2】2. 标注来源/);
  assert.match(f.requests[1].messages[1].content, /负责目标 1、2/);
  assert.deepEqual(JSON.parse(f.requests[2].messages[1].content).goalIds, [1, 2]);
  assert.match(f.requests[3].messages.at(-1).content, /目标 2.*遗漏来源/);
  const summary = f.requests.at(-1).messages[1].content;
  assert.ok(summary.includes(revised));
  assert.match(summary, /已核实2/);
  assert.doesNotMatch(summary, /草稿缺项|遗漏来源/);
  const run = f.latest();
  assert.equal(run.goal, checklist);
  assert.equal(run.usage.calls, 6);
  assert.equal(run.steps[0].verification.reviewerId, reviewer);
  assert.deepEqual(run.steps[0].verification.goals.map(g => g.id), [1, 2]);
  assert.equal(run.steps[0].rework.verification.goals[1].passed, false);
});

const releaseSource = '【目标 1】通过率 98%，未达标。\n【目标 2】暂停发布。';
const releaseGoal = '验收要求：\n1. 说明通过率\n2. 给出发布决定';
const releaseOwner = { ...simple, difficulty: 'complex', goalIds: [1, 2], reviewerId: reviewer };
const crossOwner = { ...releaseOwner, secondReviewerId: engineer };
const reviewedText = { ...releaseOwner, secondReviewerId: lead };
const nominate = (id, ...ids) => JSON.stringify({
  ...JSON.parse(goalReview(...ids)), replacement: { agentId: id }
});

test('编号改派由两位复核人一致提名，保留前后依赖与模型，接替成员不接收失败草稿', async t => {
  const proposal = nominate(engineer, -1);
  const sequence = ['来源数据', '私有初稿', goalReview(-1), goalReview(-1), '私有返工稿', proposal, proposal,
    '新结论', goalReview(1), goalReview(1), '依据', goalReview(2), '【目标 1】新结论\n【目标 2】依据'];
  const f = fixture(t, [
    { agentId: lead, task: '提供来源数据' },
    { ...reviewedText, goalIds: [1], task: '起草结论', dependsOn: [0], acceptance: { review: '明确注明来源' } },
    { ...simple, goalIds: [2], task: '补充依据', dependsOn: [1] }
  ], () => sequence.shift());
  const result = await f.run({}, { text: checklist });
  assert.ok(result.ok, result.error);
  const { steps, plan, usage } = f.latest();
  assert.deepEqual(steps.map(s => [s.agentId, s.dependsOn]), [[lead, []], [engineer, [0]], [writer, [1]]]);
  assert.deepEqual(plan.assignments[1].goalIds, [1]);
  assert.equal(plan.assignments[1].routing.originalAgentId, writer);
  assert.equal(plan.assignments[1].routing.model, 'normal');
  assert.equal(steps[1].replacement.draft, '私有返工稿');
  assert.equal(steps[1].replacement.verification.secondReviewerId, lead);
  assert.equal(steps[1].priorReworks, 2);
  assert.deepEqual(f.requests.map(c => c.model), ['lead', 'lead', 'cheap', 'strong', 'lead', 'cheap', 'strong', 'lead',
    'normal', 'strong', 'lead', 'cheap', 'lead', 'lead']);
  const checks = f.requests.filter(r => r.kind === 'review').slice(0, 6).map(r => JSON.parse(r.messages[1].content));
  assert.deepEqual(checks.map(r => r.criteria), Array(6).fill('明确注明来源'));
  assert.deepEqual(checks.map(r => r.peers?.map(p => p.id)), [undefined, undefined, [engineer], [engineer], undefined, undefined]);
  assert.deepEqual(checks[2], checks[3]);
  assert.match(f.requests[8].messages.at(-1).content, /起草结论[\s\S]*明确注明来源[\s\S]*来源数据/);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(8)), /私有初稿|私有返工稿|遗漏来源/);
  assert.match(f.requests[11].messages.at(-1).content, /新结论/);
  assert.equal(f.events.filter(e => e.type === 'step-reassigned').length, 1);
  assert.equal(usage.calls, f.requests.length);
  const repairs = f.usageStore.runRecords(result.runId).filter(row => row.phase === 'rework');
  assert.deepEqual(repairs.map(r => [r.agentId, r.stepIndex]), [[engineer, 1], [writer, 1]]);
});

test('编号改派遇到非法提名、评审分歧或不同缺口均不得换人', async t => {
  const vote = nominate(engineer, 1, -2);
  for (const [a, b] of [
    [vote, goalReview(1, -2)], [vote, goalReview(1, 2)], [vote, nominate(engineer, -1, 2)],
    [nominate(engineer, -1, 2), nominate(engineer, -1, 2)],
    [nominate(lead, 1, -2), vote], [nominate(writer, 1, -2), vote], [nominate(reviewer, 1, -2), vote],
    [nominate('missing', 1, -2), vote], [nominate(engineer, 1, 2), vote],
    [vote.replace('"agentId":', '"model":"other","agentId":'), vote],
    [vote.replace('"passed":false', '"passed":false,"gap":"evidence"'), vote]
  ]) {
    const sequence = [releaseSource, goalReview(1, -2), goalReview(1, -2), releaseSource, a, b];
    const f = fixture(t, [reviewedText], () => sequence.shift());
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, false);
    assert.equal(f.latest().steps[0].agentId, writer);
    assert.equal(f.latest().steps[0].replacement, undefined);
    assert.equal(f.requests.filter(r => r.kind === 'work').length, 2);
  }
});

test('编号改派仅限返工复评，缺口减少时优先原成员修正，不能提前或重复提名', async t => {
  const vote = nominate(engineer, 1, -2);
  const early = fixture(t, [releaseOwner], call => call.kind === 'review' ? vote : releaseSource);
  assert.equal((await early.run({}, { text: releaseGoal })).ok, false);
  assert.equal(early.requests.length, 3);
  const sequence = [releaseSource, goalReview(-1, -2), releaseSource, vote, releaseSource, goalReview(1, 2), releaseSource];
  const f = fixture(t, [releaseOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.filter(r => r.kind === 'work').map(r => r.model), ['cheap', 'cheap', 'cheap']);
  const failed = [releaseSource, goalReview(1, -2), releaseSource, vote, releaseSource, nominate(writer, 1, -2)];
  const second = fixture(t, [releaseOwner], () => failed.shift());
  assert.equal((await second.run({}, { text: releaseGoal })).ok, false);
  assert.equal(second.events.filter(e => e.type === 'step-reassigned').length, 1);
  assert.equal(second.requests.length, 7);
});

test('编号改派后工具与派单均被拦截，不写文件也不把协议消息当作文字验收', async t => {
  const { tools, projectId, file } = await workspaceFixture(t);
  for (const action of [tool('fs.write', { path: file, content: '不应写入' }), delegate(), ask(lead, '不应咨询')]) {
    const sequence = [releaseSource, goalReview(1, -2), releaseSource, nominate(engineer, 1, -2), action];
    const f = fixture(t, [releaseOwner], () => sequence.shift(), tools);
    f.store.saveGroup({ id: groupId, projectId });
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, false);
    assert.match(result.error, /接替成员仅可交付文字/);
    assert.equal(f.requests.length, 6);
    assert.equal(f.latest().steps[0].toolCalls.length, 0);
    assert.equal(fs.existsSync(file), false);
  }
});

test('编号改派在已有写入时不给候选人，伪造提名也不能重放工具', async t => {
  const { tools, projectId, file } = await workspaceFixture(t);
  const sequence = [tool('fs.write', { path: file, content: '已有正文' }), tool('fs.read', { path: file }),
    releaseSource, goalReview(-1, 2), releaseSource, nominate(engineer, -1, 2)];
  const f = fixture(t, [{ ...releaseOwner, acceptance: { files: [file] } }], () => sequence.shift(), tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run({}, { text: releaseGoal });
  assert.equal(result.ok, false);
  assert.equal(JSON.parse(f.requests.at(-1).messages[1].content).peers, undefined);
  assert.equal(f.latest().steps[0].replacement, undefined);
  assert.equal(fs.readFileSync(file, 'utf8'), '已有正文');
  assert.deepEqual(f.latest().steps[0].toolCalls.map(item => item.action), ['fs.write', 'fs.read']);
});

test('编号改派不能使用未取得一致提名的其他有效成员', async t => {
  const sequence = [releaseSource, goalReview(1, -2), goalReview(1, -2), releaseSource, nominate(engineer, 1, -2)];
  const f = fixture(t, [reviewedText], () => sequence.shift());
  const extra = f.store.saveAgent({ name: '另一位同事', providerId: writer, model: 'cheap', joinGroupId: groupId });
  sequence.push(nominate(extra.id, 1, -2));
  const result = await f.run({}, { text: releaseGoal });
  assert.equal(result.ok, false);
  assert.deepEqual(JSON.parse(f.requests.at(-1).messages[1].content).peers.map(item => item.id), [engineer, extra.id]);
  assert.equal(f.latest().steps[0].verification.status, 'failed');
  assert.equal(f.latest().steps[0].agentId, writer);
  assert.equal(f.requests.length, 7);
});

test('编号改派沿用费用上限，提名时取消、成员停用及接手中撤权均不交付', async t => {
  for (const mode of ['budget', 'cancel', 'disabled', 'late']) {
    const vote = nominate(engineer, 1, -2);
    const sequence = [releaseSource, goalReview(1, -2), releaseSource, vote, '接手人迟到稿'];
    const f = fixture(t, [releaseOwner], () => {
      const answer = sequence.shift();
      if (mode === 'cancel' && answer === vote) f.orchestrator.cancel(f.latest().id);
      if ((mode === 'disabled' && answer === vote) || (mode === 'late' && answer === '接手人迟到稿')) {
        f.store.saveAgent({ ...f.store.getAgent(engineer), enabled: false });
      }
      return answer;
    }, { usageFor: () => ({ prompt_tokens: 40000, completion_tokens: 10000 }),
      pricingFor: () => ({ input: 1, output: 2 }) });
    const result = await f.run({}, { text: releaseGoal, runCostLimit: mode === 'budget' ? 0.3 : 10 });
    assert.equal(result.ok, false);
    if (mode === 'budget') assert.match(result.error, /预算|上限|预占/);
    assert.equal(f.requests.length, mode === 'late' ? 6 : 5);
    assert.equal(f.latest().finalMessageId, null);
    assert.equal(f.usageStore.reservations.size, 0);
    assert.equal(f.events.filter(e => e.type === 'step-reassigned').length, ['budget', 'late'].includes(mode) ? 1 : 0);
  }
});

test('编号改派后暂停重启沿用原目标、验收和评审人，完成后再次恢复不重做', async t => {
  for (const text of [checklist, '请输出需求文档和开发文档。']) {
    const vote = nominate(engineer, 1, -2);
    const sequence = [releaseSource, goalReview(1, -2), releaseSource, vote, releaseSource, goalReview(1, 2), releaseSource];
    const f = fixture(t, [{ ...releaseOwner, acceptance: { review: '保留原审查要求' } }], () => {
      const answer = sequence.shift();
      if (answer === vote || answer === goalReview(1, 2)) f.orchestrator.pause(f.orchestrator.store.snapshot().runs[0].id);
      return answer;
    });
    f.store.storage = testStorage;
    let result = await f.run({}, { text });
    for (const state of ['queued', 'completed']) {
      assert.ok(result.paused, result.error);
      const run = f.orchestrator.store.snapshot().runs[0];
      assert.equal(run.steps[0].agentId, engineer);
      assert.equal(run.steps[0].status, state);
      assert.equal(f.orchestrator.store.data.checkpoints[result.runId].state.version, 13);
      const store = new TeamStore(f.store.filePath, f.usageStore, testStorage);
      t.after(() => store.finalize());
      f.orchestrator.store = store;
      result = await f.orchestrator.resume(run.id);
    }
    assert.ok(result.ok, result.error);
    assert.deepEqual(f.requests.map(c => c.model), ['lead', 'cheap', 'strong', 'cheap', 'strong', 'normal', 'strong', 'lead']);
    assert.equal(JSON.parse(f.requests[6].messages[1].content).criteria, '保留原审查要求');
  }
});

const opinions = (...goals) => JSON.stringify({ goals });
const proof = (id, quote) => ({ id, passed: true, feedback: '原稿有依据', quote });
const missingProof = id => ({ id, passed: false, feedback: '未找到依据', gap: 'evidence' });
const supported = opinions(proof(1, '通过率 98%'), proof(2, '暂停发布'));

test('分歧求证按质疑人合并，复用评审输入，只回传对应原文，不重复执行或改写', async t => {
  const sequence = [releaseSource, supported.replace('原稿有依据', '另一位成员的意见'),
    opinions(missingProof(2), missingProof(1)), supported, releaseSource];
  const f = fixture(t, [crossOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, releaseSource);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'strong', 'normal', 'normal', 'lead']);
  const query = f.requests[4].messages;
  assert.deepEqual(query.slice(0, 2), f.requests[3].messages);
  assert.doesNotMatch(JSON.stringify(query), /另一位成员的意见/);
  assert.deepEqual(JSON.parse(query.at(-1).content.split('\n').at(-1)), [
    { id: 1, quote: '通过率 98%' }, { id: 2, quote: '暂停发布' }
  ]);
  const step = f.latest().steps[0];
  assert.equal(step.rework, undefined);
  assert.deepEqual(step.verification.goals[1].opinions[1].prior, missingProof(2));
  assert.doesNotMatch(f.requests.at(-1).messages[1].content, /未找到依据|"opinions"|"prior"/);
  const rows = f.usageStore.runRecords(result.runId).filter(r => r.phase === 'evidence');
  assert.deepEqual(rows.map(r => [r.agentId, r.stepIndex]), [[engineer, 0]]);
});

test('分歧求证双向各限一次，复核人只处理自己质疑的目标', async t => {
  const first = proof(1, '未达标');
  const second = proof(2, '暂停发布');
  const sequence = [releaseSource, opinions(missingProof(1), second), opinions(first, missingProof(2)),
    opinions(first), opinions(second), releaseSource];
  const f = fixture(t, [crossOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.slice(4, 6).map(r => [r.model, JSON.parse(r.messages[2].content).goals.map(g => g.id)]),
    [['strong', [1]], ['normal', [2]]]);
  assert.equal(f.requests.length, 7);
});

test('分歧求证拒绝跨目标引文、虚构依据、越界引用、无依据改判和非本轮目标', async t => {
  for (const bad of [
    opinions(proof(2, '通过率 98%')), opinions(proof(2, '已批准')), opinions(proof(2, '发布')),
    opinions({ ...proof(2, '暂停发布'), fileRefs: [1] }), goalReview(2), goalReview(1, 2), '{}'
  ]) {
    const sequence = [releaseSource, supported, opinions(proof(1, '未达标'), missingProof(2)), bad];
    const f = fixture(t, [crossOwner, { agentId: lead, task: '不得启动', dependsOn: [0] }], () => sequence.shift());
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, false);
    assert.equal(f.latest().steps[0].verification.status, 'unverified');
    assert.equal(f.latest().steps[1].status, 'skipped');
    assert.equal(f.requests.length, 5);
    assert.equal(f.latest().finalMessageId, null);
  }
});

test('分歧求证只接受对应章节原句，文件和检查必须是对方新增的真实引用', async t => {
  const { newEvidence, citesEvidence, goalVerdict, goalSources } = require('../src/main/team/goal-list');
  const evidence = { verifiedFiles: ['a', 'b'], exitCodes: [0, 0] };
  const sources = goalSources(releaseSource, [1, 2]);
  const support = { ...proof(2, '暂停发布'), fileRefs: [2, 1], checkRefs: [1] };
  const offered = newEvidence(support, { ...missingProof(2), fileRefs: [1] });
  assert.deepEqual(offered, { quote: '暂停发布', fileRefs: [2], checkRefs: [1] });
  assert.ok(citesEvidence({ fileRefs: [2] }, offered));
  assert.ok(citesEvidence({ checkRefs: [1] }, offered));
  assert.ok(!citesEvidence({ checkRefs: [2] }, offered));
  assert.ok(!citesEvidence({ fileRefs: [1] }, offered));
  assert.equal(newEvidence(support, support), null);
  assert.equal(goalVerdict({ goals: [proof(2, '未达标')] }, [2], evidence, sources), null);
  assert.equal(goalVerdict({ goals: [proof(2, '暂停发布')] }, [2], evidence, goalSources('未分节', [1, 2])), null);
});

test('分歧求证使用已回读文件与检查序号，不重放操作或暴露命令回显', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const check = { cwd: path.dirname(file), command: 'npm test' };
  const draft = '【目标 1】已写入报告\n【目标 2】回归通过';
  const cited = opinions({ id: 1, passed: true, feedback: '已回读', fileRefs: [1] },
    { id: 2, passed: true, feedback: '有退出码', checkRefs: [1] });
  const sequence = [tool('fs.write', { path: file, content: '报告正文' }), tool('fs.read', { path: file }),
    tool('shell.exec', check), draft, cited, opinions(missingProof(1), missingProof(2)), cited, draft];
  let calls = 0;
  const f = fixture(t, [{ ...crossOwner, acceptance: { files: [file], checks: [check] } }], () => sequence.shift(), {
    ...tools, commandTools: { execute: async () => {
      calls++;
      return { ...check, ok: true, code: 0, stdout: 'private-output' };
    } }
  });
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run({}, { text: '交付物：\n- 写入报告\n- 检查回归结果' });
  assert.ok(result.ok, result.error);
  const query = f.requests.at(-2).messages;
  assert.deepEqual(JSON.parse(query.at(-1).content.split('\n').at(-1)), [{ id: 1, fileRefs: [1] }, { id: 2, checkRefs: [1] }]);
  assert.doesNotMatch(JSON.stringify(query), /private-output/);
  assert.equal(calls, 1);
  assert.deepEqual(f.latest().steps[0].toolCalls.map(item => item.action), ['fs.write', 'fs.read', 'shell.exec']);
});

test('分歧求证无新依据或正文确有缺口时直接返工，复评不重复求证', async t => {
  const refusal = opinions(proof(1, '未达标'), missingProof(2));
  for (const [a, b, attempts = 2] of [[goalReview(1, 2), refusal], [supported, goalReview(1, -2)],
    [refusal, refusal], [opinions(missingProof(1), proof(2, '暂停发布')), opinions(missingProof(1), missingProof(2)), 3]]) {
    const sequence = [releaseSource, a, b, releaseSource, supported, refusal, releaseSource, supported, refusal];
    const f = fixture(t, [crossOwner], () => sequence.shift());
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, false);
    assert.equal(f.requests.filter(r => r.kind === 'review' && r.messages.length > 2).length, 0);
    assert.equal(f.requests.filter(r => r.kind === 'work').length, attempts);
    assert.equal(f.latest().finalMessageId, null);
  }
});

test('分歧求证后仍不认可时只返工剩余缺口并重新双审', async t => {
  const sequence = [releaseSource, supported, opinions(missingProof(1), missingProof(2)),
    opinions(proof(1, '通过率 98%'), { ...missingProof(2), feedback: '需补发布条件' }),
    releaseSource, goalReview(1, 2), goalReview(1, 2), releaseSource];
  const f = fixture(t, [crossOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.ok, result.error);
  const { rework } = f.latest().steps[0];
  assert.deepEqual(rework.verification.pending, ['目标 2']);
  assert.match(rework.reason, /需补发布条件/);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'strong', 'normal', 'normal', 'cheap', 'strong', 'normal', 'lead']);
});

test('分歧求证遇到取消、成员失效或服务出错时不使用迟到结果、不返工', async t => {
  for (const mode of ['cancel', 'disabled', 'service']) {
    const sequence = [releaseSource, supported, opinions(missingProof(1), missingProof(2)), supported];
    const f = fixture(t, [crossOwner], call => {
      if (call.kind === 'review' && call.messages.length > 2) {
        if (mode === 'cancel') f.orchestrator.cancel(f.latest().id);
        if (mode === 'disabled') f.store.saveAgent({ ...f.store.getAgent(reviewer), enabled: false });
        if (mode === 'service') throw new Error('求证服务失效');
      }
      return sequence.shift();
    });
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, false);
    assert.equal(f.requests.length, 5);
    assert.equal(f.latest().steps[0].verification.status, 'unverified');
    assert.equal(f.latest().finalMessageId, null);
    assert.equal(f.usageStore.reservations.size, 0);
  }
});

test('分歧求证预占沿用原任务上限，预算用尽不发第五次请求', async t => {
  const sequence = [releaseSource, supported, opinions(missingProof(1), missingProof(2)), supported];
  const f = fixture(t, [crossOwner], () => sequence.shift(), {
    usageFor: () => ({ prompt_tokens: 40000, completion_tokens: 10000 }),
    pricingFor: () => ({ input: 1, output: 2 })
  });
  const result = await f.run({}, { text: releaseGoal, runCostLimit: 0.24 });
  assert.equal(result.ok, false);
  assert.match(result.error, /预算|上限|预占/);
  assert.equal(f.requests.length, 4);
  assert.equal(f.usageStore.reservations.size, 0);
  assert.equal(f.latest().finalMessageId, null);
});

test('分歧求证通过后暂停重启不重复请求，丢失原质疑或替换引文不能复用', async t => {
  const { verifiedGoals } = require('../src/main/team/goal-list');
  const f = fixture(t, [{ ...crossOwner, goalIds: [1] }, { ...proseTasks[1], agentId: lead }], call => {
    if (call.kind === 'work') return call.model === 'cheap' ? '原文中的结论' : '来源';
    if (call.kind === 'summary') return '【目标 1】原文中的结论\n【目标 2】来源';
    if (call.messages.length > 2) f.orchestrator.pause(f.latest().id);
    else if (call.model === 'normal') return opinions(missingProof(1));
    else if (JSON.parse(call.messages[1].content).goalIds[0] === 2) return goalReview(2);
    return opinions(proof(1, '原文中的结论'));
  });
  const paused = await f.run({}, { text: checklist });
  assert.ok(paused.paused, paused.error);
  const assignment = f.latest().plan.assignments[0];
  for (const changes of [{ quote: '其他结论' }, { prior: {} }, { quote: undefined }]) {
    const damaged = structuredClone(f.latest().steps[0]);
    Object.assign(damaged.verification.goals[0].opinions[1], changes);
    assert.equal(verifiedGoals(assignment, damaged), false);
  }
  const store = new TeamStore(f.store.filePath, f.usageStore);
  t.after(() => store.finalize());
  f.orchestrator.store = store;
  const result = await f.orchestrator.resume(paused.runId);
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'strong', 'normal', 'normal', 'lead', 'strong', 'lead']);
});

test('交叉复核只允许复杂编号目标，执行人与两位复核人必须独立且启用', async t => {
  for (const override of [{ secondReviewerId: writer }, { secondReviewerId: reviewer }, { secondReviewerId: 'missing' },
    { secondReviewerId: null }, { goalIds: [] }, { difficulty: 'standard' }, { reviewerId: undefined, secondReviewerId: lead }]) {
    const f = fixture(t, [{ ...crossOwner, ...override }], () => '不应执行');
    const result = await f.run({}, { text: checklist });
    assert.match(result.error, /交叉复核/);
    assert.deepEqual(f.requests.map(r => r.kind), ['plan']);
  }
});

test('交叉复核独立看同一原稿，改写也须两人核对，按各自模型和步骤计费', async t => {
  const draft = releaseSource.replace('暂停发布', '暂缓发布');
  const sequence = [releaseSource, goalReview(1, 2).replace('已核实1', '第一人内部判断'), goalReview(2, 1), draft,
    comparison([2, '暂停发布']), comparison([2, '暂停发布'])];
  const f = fixture(t, [crossOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, draft);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'strong', 'normal', 'lead', 'strong', 'normal']);
  assert.deepEqual(f.requests[2].messages, f.requests[3].messages);
  assert.doesNotMatch(JSON.stringify(f.requests[3].messages), /第一人内部判断/);
  assert.doesNotMatch(f.requests[4].messages[1].content, /"opinions"/);
  assert.deepEqual(f.requests[5].messages, f.requests[6].messages);
  const check = f.latest().steps[0].verification;
  assert.equal(check.secondReviewerId, engineer);
  assert.deepEqual(check.goals[0].opinions.map(v => v.feedback), ['第一人内部判断', '已核实1']);
  const rows = f.usageStore.runRecords(result.runId).filter(r => ['review', 'delivery'].includes(r.phase));
  assert.deepEqual(rows.map(r => [r.phase, r.agentId, r.stepIndex]).sort(), [
    ['delivery', engineer, 0], ['delivery', reviewer, 0], ['review', engineer, 0], ['review', reviewer, 0]
  ]);
});

test('交叉复核分歧仅退回未达成一致的目标，修订稿重新双审，原样汇总免复核', async t => {
  const sequence = ['草稿', goalReview(1, 2), goalReview(-2, 1), releaseSource, goalReview(1, 2), goalReview(1, 2), releaseSource];
  const f = fixture(t, [crossOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'review', 'review', 'work', 'review', 'review', 'summary']);
  const { rework, verification } = f.latest().steps[0];
  assert.deepEqual(rework.verification.pending, ['目标 2']);
  assert.match(rework.reason, /目标 2.*复核分歧.*遗漏来源/);
  assert.equal(verification.status, 'passed');
  assert.doesNotMatch(f.requests.at(-1).messages[1].content, /草稿|遗漏来源/);
});

test('交叉复核反复分歧时停止，无效意见不返工，均不放行后续步骤', async t => {
  for (const bad of [goalReview(1), goalReview(1, 2).replace('"id":1', '"id":1,"checkRefs":[1]'), null]) {
    const sequence = ['初稿', goalReview(-1, 2), bad ?? goalReview(1, 2), '修订', goalReview(-1, 2), goalReview(1, 2)];
    const f = fixture(t, [crossOwner, { agentId: lead, task: '等待验收', dependsOn: [0] }], () => sequence.shift());
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, false);
    assert.equal(f.latest().steps[0].verification.status, bad ? 'unverified' : 'failed');
    assert.equal(f.latest().steps[1].status, 'skipped');
    assert.equal(f.requests.length, bad ? 4 : 7);
    assert.equal(f.latest().finalMessageId, null);
  }
});

test('交叉复核预算不足、取消或第一位成员被停用时不得按单人通过', async t => {
  for (const mode of ['budget', 'cancel', 'disabled']) {
    const f = fixture(t, [crossOwner], call => {
      if (call.kind !== 'review') return releaseSource;
      if (mode === 'cancel') f.orchestrator.cancel(f.latest().id);
      if (mode === 'disabled' && call.model === 'normal') f.store.saveAgent({ ...f.store.getAgent(reviewer), enabled: false });
      return goalReview(1, 2);
    }, { pricingFor: (_, model) => model === 'normal' ? { input: 200, output: 400 } : { input: 1, output: 2 } });
    const result = await f.run({}, { text: releaseGoal, runCostLimit: mode === 'budget' ? 0.1 : 10 });
    assert.equal(result.ok, false);
    assert.equal(f.requests.length, mode === 'disabled' ? 4 : 3);
    assert.equal(f.latest().steps[0].verification.status, 'unverified');
    assert.equal(f.latest().finalMessageId, null);
    assert.equal(f.usageStore.reservations.size, 0);
  }
});

test('交叉复核中第二位否决汇总改写时保留双审原稿', async t => {
  const draft = releaseSource.replace('暂停发布', '暂缓发布');
  const sequence = [releaseSource, goalReview(1, 2), goalReview(1, 2), draft, comparison([2, '暂停发布']), comparison([2, null])];
  const f = fixture(t, [crossOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.equal(f.latest().status, 'partial');
  assert.ok(result.finalContent.includes(releaseSource));
  assert.doesNotMatch(result.finalContent, /暂缓发布/);
});

test('交叉复核检查点适用清单与自然语言，重启后保留双审记录并仅执行剩余分工', async t => {
  const { verifiedGoals } = require('../src/main/team/goal-list');
  for (const input of [checklist, '请生成需求文档和开发文档。']) {
    const f = fixture(t, [{ ...crossOwner, goalIds: [1] }, { ...proseTasks[1], agentId: lead }], call => {
      if (call.kind === 'review' && call.model === 'normal') f.orchestrator.pause(f.latest().id);
      if (call.kind === 'review') return goalReview(...JSON.parse(call.messages[1].content).goalIds);
      if (call.kind === 'summary') return '【目标 1】第一份\n【目标 2】第二份';
      return call.model === 'cheap' ? '第一份' : '第二份';
    });
    const paused = await f.run({}, { text: input });
    assert.ok(paused.paused, paused.error);
    assert.equal(f.store.data.checkpoints[paused.runId].state.version, 12);
    const damaged = structuredClone(f.latest().steps[0]);
    damaged.verification.goals[0].opinions.pop();
    assert.equal(verifiedGoals(f.latest().plan.assignments[0], damaged), false);
    const store = new TeamStore(f.store.filePath, f.usageStore);
    t.after(() => store.finalize());
    f.orchestrator.store = store;
    const result = await f.orchestrator.resume(paused.runId);
    assert.ok(result.ok, result.error);
    assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'strong', 'normal', 'lead', 'strong', 'lead']);
  }
});

test('长技能和成员职责在返工中保留共同前缀，派单权限不延续，复核人收不到技能', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-prefix-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skillStore = new SkillStore(root);
  const { id } = skillStore.create({ name: '稿件规则' });
  skillStore.saveMarkdown(id, '---\nname: 稿件规则\ndescription: 格式\n---\n' + '文档格式要求'.repeat(280) + '私有技能结尾');
  const sequence = ['初稿', goalReview(1, -2), releaseSource, goalReview(1, 2), releaseSource];
  const f = fixture(t, [releaseOwner], () => sequence.shift(), { skillStore });
  f.store.saveAgent({ ...f.store.getAgent(writer), skillIds: [id] });
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.ok, result.error);
  const [original, revision] = f.requests.filter(call => call.kind === 'work').map(call => call.messages[0].content);
  assert.match(original, /team\.delegate/);
  assert.doesNotMatch(revision, /team\.delegate/);
  assert.match(revision, /私有技能结尾/);
  assert.ok(original.startsWith(revision));
  assert.doesNotMatch(JSON.stringify(f.requests.filter(call => call.kind !== 'work')), /私有技能结尾/);
  assert.equal(f.latest().usage.byModel.find(row => row.model === 'cheap').cacheHitRatio, null);
});

test('目标缺口从两项减至一项，二次返工后重启只汇总与核对，冲突时保留通过稿', async t => {
  for (const conflict of [false, true]) {
    const summary = releaseSource.replace('暂停发布', conflict ? '批准发布' : '暂缓发布');
    const sequence = ['最初草稿', goalReview(-1, -2), '只完成了第一项', goalReview(1, -2),
      releaseSource, goalReview(1, 2), summary, comparison([2, conflict ? '' : '暂停发布'])];
    const f = fixture(t, [releaseOwner], (call, calls) => {
      if (calls.length === 7) f.orchestrator.pause(f.latest().id);
      return sequence.shift();
    }, { usageFor: ({ kind }) => ({ prompt_tokens: 1000, completion_tokens: 50,
      ...(kind === 'review' && { prompt_tokens_details: { cached_tokens: 600 } }) }) });
    const paused = await f.run({}, { text: releaseGoal });
    assert.ok(paused.paused, paused.error);
    assert.deepEqual(f.requests[3].messages.slice(0, 2), f.requests[5].messages.slice(0, 2));
    assert.match(f.requests[5].messages.at(-1).content, /目标 2/);
    assert.doesNotMatch(JSON.stringify(f.requests[5].messages), /最初草稿/);
    const store = new TeamStore(f.store.filePath, f.usageStore);
    t.after(() => store.finalize());
    f.orchestrator.store = store;
    const result = await f.orchestrator.resume(paused.runId);
    assert.equal(result.ok, !conflict, result.error);
    assert.deepEqual(f.requests.slice(7).map(call => call.kind), ['summary', 'review']);
    const run = store.snapshot().runs[0];
    assert.equal(run.steps[0].verification.status, 'passed');
    assert.deepEqual(run.steps[0].verification.goals.map(g => g.id), [1, 2]);
    assert.equal(run.usage.calls, 9);
    assert.equal(run.usage.byStep[0].calls, 7);
    assert.equal(run.usage.byModel.find(m => m.model === 'strong').cacheHitRatio, 0.6);
    assert.equal(run.usage.breakdown.find(row => row.phase === 'delivery').calls, 1);
    assert.equal(run.usage.cost, f.usageStore.runTotals(paused.runId).cost);
    if (conflict) {
      assert.ok(result.partial && result.finalContent.includes(releaseSource));
      assert.doesNotMatch(result.finalContent, /批准发布/);
    } else assert.equal(result.finalContent, summary);
  }
});

test('目标缺口未缩小或出现新的失败项时不追加返工', async t => {
  for (const ids of [[-1, 2], [1, -2], [-1, -2]]) {
    const sequence = ['初稿', goalReview(-1, 2), '修订稿', goalReview(...ids)];
    const f = fixture(t, [releaseOwner], () => sequence.shift());
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, false);
    assert.equal(f.requests.length, 5);
    assert.equal(f.latest().steps[0].rework.first, undefined);
  }
});

test('交付核对拒绝章节齐全但结论颠倒的汇总，草稿不出现在流式事件、历史和记忆', async t => {
  const draft = '【目标 1】通过率 98%，未达标。\n【目标 2】批准立即发布。';
  const sequence = [releaseSource, goalReview(1, 2), draft, comparison([2, ''])];
  const f = fixture(t, [releaseOwner], () => sequence.shift(), {
    memoryStore: { data: {}, search: () => [], touch() {}, addMany() {} }
  });
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.partial, result.error);
  assert.match(result.error, /目标 2.*冲突/);
  assert.match(result.finalContent, /暂停发布/);
  assert.equal(f.store.listMessages(groupId).at(-1).kind, 'partial-answer');
  assert.doesNotMatch(JSON.stringify([f.events, f.latest(), f.store.listMessages(groupId)]), /批准立即发布/);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'strong', 'lead', 'strong']);
  const audit = f.requests.at(-1).messages;
  assert.deepEqual(audit[0], f.requests[2].messages[0]);
  const { comparison: sections, ...original } = JSON.parse(audit[1].content);
  assert.deepEqual(original, JSON.parse(f.requests[2].messages[1].content));
  assert.deepEqual(sections, [{ id: 2, text: '批准立即发布。' }]);
  assert.equal(f.latest().usage.calls, 5);
  assert.equal(f.latest().steps[0].verification.status, 'passed');
});

test('交付核对允许有原稿依据的改写，同一步只追加一次复核并按原复核人计量', async t => {
  const draft = '【目标 1】通过率为 98%，低于要求。\n【目标 2】暂缓发布。';
  const sequence = [releaseSource, goalReview(1, 2), draft, comparison([2, '暂停发布'], [1, '98%'])];
  const f = fixture(t, [releaseOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.finalContent, draft);
  assert.equal(f.requests.length, 5);
  const reviews = f.usageStore.runRecords(result.runId).filter(r => ['review', 'delivery'].includes(r.phase));
  assert.deepEqual(reviews.map(row => row.phase), ['delivery', 'review']);
  assert.deepEqual(reviews.map(r => [r.stepIndex, r.agentId]), [[0, reviewer], [0, reviewer]]);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('交付核对不接受伪造、跨目标或缺失的依据，失败时只交付已通过的原稿', async t => {
  const draft = '【目标 1】通过率 98%，未达标。\n【目标 2】可以发布。';
  for (const reply of [comparison([2, '不存在的依据']), comparison([2, '。']), comparison([2, '通过率']), comparison([1, '暂停发布']),
    comparison([2, '暂停发布'], [2, '暂停发布']), goalReview(2), '非 JSON']) {
    const sequence = [releaseSource, goalReview(1, 2), draft, reply];
    const f = fixture(t, [releaseOwner], () => sequence.shift());
    const result = await f.run({}, { text: releaseGoal });
    assert.ok(result.partial, reply);
    assert.match(result.finalContent, /暂停发布/);
    assert.doesNotMatch(result.finalContent, /可以发布/);
    assert.equal(f.requests.length, 5);
  }
});

test('交付核对在请求复核前拒绝改写引入的新百分比，容许等值格式', async t => {
  for (const rate of ['100%', '98.1 %', '９８．０％']) {
    const draft = releaseSource.replace('98%', rate);
    const sequence = [releaseSource, goalReview(1, 2), draft, comparison([1, '98%'])];
    const f = fixture(t, [releaseOwner], () => sequence.shift());
    const result = await f.run({}, { text: releaseGoal });
    const equivalent = rate === '９８．０％';
    assert.equal(result.ok, equivalent);
    assert.equal(f.requests.length, equivalent ? 5 : 4);
    if (!equivalent) {
      assert.match(result.error, /目标 1.*百分比/);
      assert.ok(result.finalContent.includes(releaseSource));
    }
  }
});

test('交付核对原样章节零额外调用，编号前夹带的结论在本地拒绝', async t => {
  for (const preamble of ['', '可以立即发布。\n']) {
    const sequence = [releaseSource, goalReview(1, 2), preamble + releaseSource];
    const f = fixture(t, [releaseOwner], () => sequence.shift());
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, !preamble);
    assert.doesNotMatch(result.finalContent, /可以立即发布/);
    assert.equal(f.requests.length, 4);
  }
});

test('交付核对不从未分节的多目标原稿借用依据，也不追加模型调用', async t => {
  const sequence = ['通过率 98%，暂停发布。', goalReview(1, 2), releaseSource];
  const f = fixture(t, [releaseOwner], () => sequence.shift());
  const result = await f.run({}, { text: releaseGoal });
  assert.ok(result.partial);
  assert.match(result.error, /原稿未按目标分段/);
  assert.match(result.finalContent, /通过率 98%，暂停发布/);
  assert.equal(f.requests.length, 4);
});

test('交付核对预算耗尽、复核人失效或服务异常时保留原稿，取消时不交付', async t => {
  for (const stop of ['budget', 'disable', 'error', 'cancel']) {
    const f = fixture(t, [releaseOwner], (call, requests) => {
      if (call.kind === 'work') return releaseSource;
      if (call.kind === 'summary') {
        if (stop === 'budget') f.usageStore.updateBudget({ enabled: true, hardStop: true, monthlyCostLimit: 0.001 });
        return releaseSource.replace('暂停发布', '暂缓发布');
      }
      if (requests.length === 3) return goalReview(1, 2);
      if (stop === 'cancel') f.orchestrator.cancel(f.latest().id);
      if (stop === 'disable') f.store.saveAgent({ ...f.store.getAgent(reviewer), enabled: false });
      if (stop === 'error') throw new Error('服务端私有错误详情');
      return comparison([2, '暂停发布']);
    });
    const result = await f.run({}, { text: releaseGoal });
    assert.equal(result.ok, false, stop);
    assert.equal(f.requests.length, stop === 'budget' ? 4 : 5);
    assert.equal(f.usageStore.reservations.size, 0);
    assert.doesNotMatch(JSON.stringify([f.events, f.store.listMessages(groupId)]), /暂缓发布|私有错误详情/);
    if (stop === 'cancel') {
      assert.ok(result.canceled);
      assert.equal(f.latest().finalMessageId, null);
    } else {
      assert.ok(result.partial);
      assert.match(result.error, stop === 'budget' ? /预算不足/ : /未能取得汇总复核/);
      assert.ok(result.finalContent.includes(releaseSource));
    }
  }
});

test('清单目标汇总遗漏、空白、重复或越界时仅交付已复核的责任稿，不重复请求', async t => {
  for (const summary of ['', '【目标 1】汇总草案', '【目标 1】汇总草案\n【目标 2】   ',
    '【目标 1】汇总草案\n【目标 1】重复\n【目标 2】来源', '【目标 1】汇总草案\n【目标 3】越界']) {
    const f = fixture(t, [{ ...simple, goalIds: [1, 2] }, { agentId: engineer, task: '内部准备' }], call => {
      if (call.kind === 'summary') return summary;
      if (call.kind === 'review') return goalReview(1, 2);
      return call.model === 'cheap' ? '已复核正文' : '辅助材料';
    });
    const result = await f.run({}, { text: checklist });
    assert.ok(result.partial);
    assert.match(result.finalContent, /汇总.*目标[\s\S]*已复核正文/);
    assert.doesNotMatch(result.finalContent, /汇总草案|辅助材料/);
    assert.equal(f.store.listMessages(groupId).at(-1).kind, 'partial-answer');
    assert.equal(f.requests.length, 5);
  }
});

test('清单解析保留原文，忽略代码块、嵌套说明与独立资料列表', () => {
  const { goalLines, numberedGoal } = require('../src/main/team/goal-list');
  const source = ['参考资料：', '- A', '- B', '验收标准：', '- 第一项', '  - 说明', '```txt',
    '验收要求：', '1. 示例', '2. 示例', '```', '- 第二项', '资料：', '- 数据'].join('\r\n');
  assert.deepEqual(goalLines(source), [4, 11]);
  assert.equal(numberedGoal(source, [4, 11]).replace(/【目标 \d+】/g, ''), source);
  assert.deepEqual(goalLines('- [ ] 输出正文\n- [ ] 保留来源'), [0, 1]);
  assert.deepEqual(goalLines('交付物：\n- [x] 已完成\n- [ ] 输出正文\n- [ ] 保留来源'), [2, 3]);
  assert.deepEqual(goalLines('分析以下数据：\n- 甲\n- 乙'), []);
});

test('目标追踪重启后保留文件和检查的独立引用，步骤费用含复核但不含规划与汇总', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const check = { cwd: path.dirname(file), command: 'npm test' };
  const draft = '【目标 1】已写入报告\n【目标 2】回归通过';
  const goals = [{ id: 1, passed: true, feedback: '已回读', fileRefs: [1] },
    { id: 2, passed: true, feedback: '退出码 0', checkRefs: [1] }];
  const sequence = [tool('fs.write', { path: file, content: '报告正文' }), tool('fs.read', { path: file }),
    tool('shell.exec', check), draft, JSON.stringify({ goals }), draft];
  const f = fixture(t, [{ ...releaseOwner, acceptance: { files: [file], checks: [check] } }], () => sequence.shift(),
    { ...tools, commandTools: { execute: async () => ({ ...check, ok: true, code: 0, stdout: 'private-output' }) } });
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run({}, { text: '交付物：\n- 写入报告\n- 检查回归结果' });
  assert.ok(result.ok, result.error);
  const store = new TeamStore(f.store.filePath, f.usageStore);
  t.after(() => store.finalize());
  const [run] = store.snapshot().runs;
  assert.deepEqual(run.steps[0].verification.goals, goals);
  assert.deepEqual(run.steps[0].verification.verifiedFiles, [file]);
  assert.deepEqual(run.steps[0].verification.exitCodes, [0]);
  assert.doesNotMatch(JSON.stringify(run.steps[0].verification), /private-output/);
  assert.equal(run.usage.calls, 7);
  assert.equal(run.usage.byStep[0].calls, 5);
  assert.equal(run.usage.byStep[0].cost, 0.084);
  assert.equal(fs.readFileSync(file, 'utf8'), '报告正文');
});

test('清单目标先查文件再评审，交付核对期间外部改写会撤回通过结论', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const sequence = [tool('fs.write', { path: file, content: '交付正文' }), '尚未回读',
    tool('fs.read', { path: file }), '【目标 1】交付正文\n【目标 2】已读回正文'];
  const f = fixture(t, [{ ...simple, difficulty: 'complex', goalIds: [1, 2], acceptance: { files: [file] } }],
    call => {
      if (call.kind === 'summary') return '【目标 1】交付正文\n【目标 2】已核对';
      if (call.kind !== 'review') return sequence.shift();
      if (!JSON.parse(call.messages[1].content).comparison) return goalReview(1, 2);
      fs.writeFileSync(file, '外部改写');
      return comparison([2, '已读回正文']);
    }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run({}, { text: '交付物：\n- 写入文件\n- 回读核对' });
  assert.equal(result.ok, false);
  assert.match(result.error, /交付前文件已变化/);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'work', 'work', 'work', 'review', 'summary', 'review']);
  assert.deepEqual(JSON.parse(f.requests[5].messages[1].content).evidence.verifiedFiles, [file]);
  assert.equal(f.latest().steps[0].verification.status, 'unverified');
  assert.equal(f.latest().finalMessageId, null);
});

test('清单目标在递归拆解后仍由父步骤交付，子任务的独立结论不能代替目标复核', async t => {
  const sequence = [delegate(), '子任务分析', accepted, '父级整合结果', goalReview(1, 2)];
  const f = fixture(t, [{ ...simple, goalIds: [1, 2], reviewerId: reviewer }], () => sequence.shift());
  f.store.storage = testStorage;
  const result = await f.run({}, { text: checklist });
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, '父级整合结果');
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'normal', 'lead', 'cheap', 'strong']);
  assert.equal(JSON.parse(f.requests[3].messages[1].content).goalIds, undefined);
  assert.deepEqual(JSON.parse(f.requests[5].messages[1].content).goalIds, [1, 2]);
  assert.equal(f.latest().steps[1].verification.goals, undefined);
});

test('清单复核计入原任务费用，预算不足时不发复核请求、不交付', async t => {
  const f = fixture(t, [{ ...simple, goalIds: [1, 2], reviewerId: reviewer }], () => '未经复核的结果', {
    pricingFor: (_, model) => model === 'strong' ? { input: 200, output: 400 } : { input: 1, output: 2 }
  });
  const result = await f.run({}, { text: checklist, runCostLimit: 0.1 });
  assert.equal(result.ok, false);
  assert.match(result.error, /预算|上限|预占/);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work']);
  assert.equal(f.usageStore.reservations.size, 0);
  assert.equal(f.latest().finalMessageId, null);
});

test('清单复核人在请求期间停用时不采纳迟到的通过结果', async t => {
  const f = fixture(t, [{ ...simple, goalIds: [1, 2], reviewerId: reviewer }], call => {
    if (call.kind !== 'review') return '待核实正文';
    f.store.saveAgent({ ...f.store.getAgent(reviewer), enabled: false });
    return goalReview(1, 2);
  });
  const result = await f.run({}, { text: checklist });
  assert.equal(result.ok, false);
  assert.match(result.error, /复核成员已停用/);
  assert.equal(f.latest().finalMessageId, null);
});

test('目标复核缺项、重复或伪造整体通过时，不交付也不解锁下游', async t => {
  const forged = JSON.parse(goalReview(1, 2));
  forged.goals[1].fileRefs = [1];
  for (const verdict of [accepted, goalReview(1), goalReview(1, 1), goalReview(1, 3), goalReview(1, 2, 3), JSON.stringify(forged)]) {
    const f = fixture(t, [{ ...simple, goalIds: [1, 2] },
      { agentId: engineer, task: '不能提前执行', dependsOn: [0] }], call => call.kind === 'review' ? verdict : '声称已完成');
    const result = await f.run({}, { text: checklist });
    assert.equal(result.ok, false);
    assert.equal(f.latest().steps[0].verification.status, 'unverified');
    assert.equal(f.latest().steps[1].status, 'skipped');
    assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'review']);
    assert.equal(f.latest().finalMessageId, null);
  }
});

test('重启保留目标归属和通过证据，失败分支单独报告，未通过稿不进入交付', async t => {
  const f = fixture(t, [{ ...simple, goalIds: [1] }, { agentId: engineer, task: '给出来源', goalIds: [2], reviewerId: reviewer }],
    call => {
      if (call.kind === 'review' && call.model === 'lead') {
        f.orchestrator.pause(f.latest().id);
        return goalReview(1);
      }
      if (call.kind === 'review') return goalReview(-2);
      return call.model === 'cheap' ? '有效结论' : '不可靠的来源';
    }, { maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const paused = await f.run({}, { text: checklist });
  assert.ok(paused.paused, paused.error);
  assert.equal(f.store.data.checkpoints[paused.runId].state.version, 10);
  const store = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  t.after(() => store.finalize());
  f.orchestrator.store = store;
  const result = await f.orchestrator.resume(paused.runId);
  assert.equal(result.partial, true);
  assert.match(result.finalContent, /目标 2/);
  assert.match(result.finalContent, /有效结论/);
  assert.doesNotMatch(result.finalContent, /不可靠的来源/);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'lead', 'normal', 'strong', 'normal', 'strong']);
  assert.equal(store.snapshot().runs[0].steps[0].verification.goals[0].id, 1);
});

test('动态子任务在单并发下释放父步骤，独立验收后由原成员继续，下游只拿到父交付', async t => {
  const queue = [delegate(), '独立子任务依据', accepted, '完成目录', '完成复查', '最终成果'];
  const f = fixture(t, [simple, { agentId: reviewer, task: '复查', dependsOn: [0] }], () => queue.shift(),
    { maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const result = await f.run({}, { runCostLimit: 2 });
  assert.ok(result.ok, result.error);
  const [parent, downstream, child] = f.latest().steps;
  assert.equal(child.parentIndex, 0);
  assert.equal(child.routing.model, 'normal');
  assert.equal(child.verification.status, 'passed');
  assert.deepEqual(parent.dependsOn, [2]);
  assert.deepEqual(downstream.dependsOn, [0]);
  assert.equal(parent.toolRounds, 1);
  assert.equal(parent.childIndex, 2);
  assert.equal(f.events.filter(e => e.type === 'step-delegated').length, 1);
  assert.deepEqual(f.events.filter(e => e.type === 'step-started').map(e => e.data.stepIndex), [0, 2, 0, 1]);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'normal', 'lead', 'cheap', 'strong', 'lead']);
  assert.match(JSON.stringify(f.requests[3].messages), /明确两项依据/);
  assert.deepEqual(f.requests[4].messages[0], f.requests[1].messages[0]);
  assert.ok(f.requests[4].messages[1].content.startsWith(f.requests[1].messages[1].content));
  assert.match(JSON.stringify(f.requests[4].messages), /独立子任务依据.*证据充分/);
  assert.match(JSON.stringify(f.requests[5].messages), /完成目录/);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(5)), /独立子任务依据/);
  assert.doesNotMatch(JSON.stringify(f.latest()), /明确两项依据/);
  assert.equal(f.store.listMessages(groupId).filter(m => m.kind === 'agent-result').length, 3);
  assert.equal(f.usageStore.runTotals(result.runId).calls, 7);
  assert.ok(f.requests.every(r => r.signal === f.requests[0].signal));
});

test('截断子任务协议后修正派发，重启接续保留无效轮并只派单一次', async t => {
  const queue = [delegate().slice(0, -1), delegate(), '子任务完整结论', accepted, '最终目录'];
  const f = fixture(t, [simple], () => {
    const next = queue.shift();
    if (next === delegate()) f.orchestrator.pause(f.latest().id);
    return next;
  }, { maxParallelAgents: 1, maxToolRounds: 2 });
  f.store.storage = testStorage;
  const first = await f.run();
  assert.ok(first.paused, first.error);
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  t.after(() => reopened.finalize());
  f.orchestrator.store = reopened;
  const result = await f.orchestrator.resume(first.runId);
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, '最终目录');
  const { steps } = reopened.snapshot().runs[0];
  assert.equal(steps.length, 2);
  assert.equal(steps[0].invalidToolRounds, 1);
  assert.equal(steps[0].toolRounds, 2);
  assert.deepEqual(steps[0].toolCalls.map(call => call.action), ['team.delegate']);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'work', 'work', 'review', 'work']);
});

test('动态子任务暂停派发、验收完成后再次暂停，两次重启不重复规划或执行子任务', async t => {
  const queue = [delegate(), '子任务完整结论', accepted, '最终目录'];
  const f = fixture(t, [simple], call => {
    const next = queue.shift();
    if (next === accepted || next === delegate()) f.orchestrator.pause(f.orchestrator.store.snapshot().runs[0].id);
    return next;
  }, { maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const first = await f.run();
  assert.ok(first.paused, first.error);
  assert.deepEqual(f.latest().steps.map(s => s.status), ['queued', 'queued']);
  const [parent, child] = f.latest().steps;
  assert.ok(parent.taskId && child.taskId && parent.taskId !== child.taskId);
  assert.ok(parent.attemptId);
  assert.equal(parent.attemptNo, 1);
  assert.equal(child.attemptId, undefined);
  assert.equal(f.store.data.checkpoints[first.runId].state.version, 5);
  assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /明确两项依据/);
  const reopen = () => {
    f.orchestrator.store.finalize();
    const store = new TeamStore(f.store.filePath, f.usageStore, testStorage);
    f.orchestrator.store = store;
    return store;
  };
  const saved = reopen();
  const second = await f.orchestrator.resume(first.runId);
  assert.ok(second.paused, second.error);
  assert.deepEqual(saved.snapshot().runs[0].steps.map(s => s.status), ['queued', 'completed']);
  const verified = saved.snapshot().runs[0].steps[1];
  assert.equal(verified.taskId, child.taskId);
  assert.ok(verified.attemptId);
  assert.equal(verified.attemptNo, 1);
  const final = reopen();
  const result = await f.orchestrator.resume(first.runId);
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, '最终目录');
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'work', 'review', 'work']);
  assert.match(JSON.stringify(f.requests.at(-1).messages), /子任务完整结论/);
  assert.equal(final.data.checkpoints[first.runId], undefined);
  const [resumed, reused] = final.snapshot().runs[0].steps;
  assert.equal(resumed.toolCalls.length, 1);
  assert.equal(resumed.taskId, parent.taskId);
  assert.notEqual(resumed.attemptId, parent.attemptId);
  assert.equal(resumed.attemptNo, 2);
  assert.equal(reused.attemptId, verified.attemptId);
  final.finalize();
});

test('动态子任务仅返工自身，通过后父步骤只收到通过稿', async t => {
  const queue = [delegate(), '被退回的依据', rejected, '已核实稿', accepted, '合并结果'];
  const f = fixture(t, [simple], () => queue.shift());
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'normal', 'lead', 'normal', 'lead', 'cheap']);
  assert.equal(f.latest().steps[1].rework.reason, '缺少第二项依据');
  assert.match(JSON.stringify(f.requests.at(-1).messages), /已核实稿/);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /被退回的依据/);
});

const requestEvidence = (agentId = reviewer, extra = {}) => JSON.stringify({
  passed: false, feedback: '还缺一条来源', consult: { agentId, question: '如何核实签收日期？', ...extra }
});

test('子任务验收退回后按缺口单次求证，原成员修订并复核，独立分支不重跑', async t => {
  const queue = [delegate(), '独立摘要', '未通过的初稿', requestEvidence(), '先核对回执联',
    '已复核的日期', accepted, '目录已合并', '交付完成'];
  const f = fixture(t, [simple, { agentId: lead, task: '独立核对' }], () => queue.shift(),
    { maxParallelAgents: 1, maxToolRounds: 2 });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const { steps, usage } = f.latest();
  const child = steps[2];
  assert.equal(child.toolRounds, 1);
  assert.equal(child.rework.consultPeer, f.store.getAgent(reviewer).name);
  assert.equal(child.verification.status, 'passed');
  assert.equal(child.toolCalls[0].peerModel, 'strong');
  assert.equal(child.toolCalls[0].consultationCalls, 1);
  assert.equal(child.toolCalls[0].status, 'completed');
  assert.deepEqual(f.requests.map(c => c.kind), ['plan', 'work', 'work', 'work', 'review', 'consult', 'work', 'review', 'work', 'summary']);
  assert.deepEqual(f.requests.slice(3, 8).map(c => c.model), ['normal', 'lead', 'strong', 'normal', 'lead']);
  assert.deepEqual(JSON.parse(f.requests[4].messages[1].content).peers.map(p => p.id), [reviewer]);
  assert.match(JSON.stringify(f.requests[5].messages), /如何核实签收日期/);
  assert.doesNotMatch(JSON.stringify(f.requests[5].messages), /未通过的初稿|独立摘要/);
  assert.match(JSON.stringify(f.requests[6].messages), /先核对回执联/);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(7)), /先核对回执联|未通过的初稿/);
  assert.doesNotMatch(JSON.stringify(f.latest()), /先核对回执联|如何核实签收日期/);
  assert.equal(usage.calls, 10);
  assert.equal(usage.cost, f.usageStore.totals().cost);
});

test('返工求证拒绝上级、自己、验收者、群外成员、额外参数和无预算的请求，保留原返工', async t => {
  for (const [proposal, rounds] of [
    [requestEvidence(writer), 2], [requestEvidence(engineer), 2], [requestEvidence(lead), 2],
    [requestEvidence('outside'), 2], [requestEvidence(reviewer, { model: 'override' }), 2],
    [requestEvidence(reviewer, { question: ' ' }), 2], [requestEvidence(), 1]
  ]) {
    const queue = [delegate(), '依据初稿', proposal, '原成员修订', accepted, '已交付'];
    const f = fixture(t, [simple], () => queue.shift(), { maxToolRounds: rounds });
    const result = await f.run();
    assert.ok(result.ok, result.error);
    assert.ok(!f.requests.some(c => c.kind === 'consult'));
    assert.equal(f.latest().steps[1].rework.consultPeer, undefined);
    assert.equal(f.latest().steps[1].rework.model, 'normal');
  }
});

test('返工的补充求证不能转问或执行工具，第二次验收不再安排求证', async t => {
  for (const reply of [ask(writer, '再次求证'), tool('fs.write', { path: 'a', content: 'b' }), '独立结论']) {
    const queue = [delegate(), '初稿', requestEvidence(), reply, '修订稿', requestEvidence()];
    const f = fixture(t, [simple], () => queue.shift());
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(f.requests.filter(c => c.kind === 'consult').length, 1);
    assert.equal(f.latest().steps[1].toolCalls[0].status, reply === '独立结论' ? 'completed' : 'failed');
    assert.equal(f.latest().steps[0].status, 'skipped');
    assert.ok(!f.requests.some(c => c.kind === 'summary'));
  }
});

test('验收建议重复求证时保留原返工，不重复请求同一成员', async t => {
  const queue = [delegate(), ask(reviewer, '如何核实签收日期？'), '核对签收单', '初稿', requestEvidence(),
    '修订稿', accepted, '已完成'];
  const f = fixture(t, [simple], () => queue.shift());
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.equal(f.requests.filter(c => c.kind === 'consult').length, 1);
  assert.equal(f.latest().steps[1].rework.consultPeer, undefined);
});

test('返工前的必要咨询截断后停止，不按自主咨询继续生成修订稿', async t => {
  const queue = [delegate(), '初稿', requestEvidence()];
  const f = fixture(t, [simple], call => {
    if (call.kind === 'consult') throw Object.assign(Error('截断'), { code: 'OUTPUT_EXHAUSTED' });
    return queue.shift();
  });
  assert.equal((await f.run()).ok, false);
  const run = f.latest();
  assert.equal(f.requests.at(-1).kind, 'consult');
  assert.equal(run.steps[1].toolCalls[0].code, 'OUTPUT_EXHAUSTED');
  assert.equal(run.steps[1].toolCalls[0].status, 'failed');
  assert.equal(run.steps[0].status, 'skipped');
});

test('返工补充求证服从月度费用硬上限，超限时保留预算并停止交付', async t => {
  const queue = [delegate(), '初稿', requestEvidence()];
  const f = fixture(t, [simple], c => {
    if (c.kind === 'review') f.usageStore.updateBudget({ monthlyCostLimit: 0.001 });
    return queue.shift();
  });
  f.usageStore.updateBudget({ enabled: true, hardStop: true, monthlyCostLimit: 1 });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.deepEqual(f.requests.map(c => c.kind), ['plan', 'work', 'work', 'review']);
  assert.equal(f.latest().steps[1].errorCategory, 'budget');
  assert.equal(f.usageStore.reservations.size, 0);
});

test('返工补充求证期间取消，不再发送修订或复评请求', async t => {
  const queue = [delegate(), '初稿', requestEvidence(), '补充意见'];
  const f = fixture(t, [simple], c => {
    if (c.kind === 'consult') f.orchestrator.cancel(f.latest().id);
    return queue.shift();
  });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(f.latest().status, 'canceled');
  assert.equal(f.requests.at(-1).kind, 'consult');
  assert.equal(f.latest().steps[1].toolCalls[0].status, 'failed');
});

const replaceChild = (agentId = reviewer, extra = {}) => JSON.stringify({
  passed: false, feedback: '复核后仍缺乏依据', replacement: { agentId, ...extra }
});

test('子任务复评未过可独立重做，保持原依赖、任务、验收、成员模型及无关成果', async t => {
  const queue = [delegate(), '附录已完成', '未通过的初稿', rejected, '未通过的修订稿', replaceChild(),
    '独立查证结果', accepted, '目录已合并', '已复核目录', '最终报告'];
  const f = fixture(t, [simple, { agentId: lead, task: '独立附录' }, { agentId: engineer, task: '复核目录', dependsOn: [0] }],
    () => queue.shift(), { maxParallelAgents: 1, maxToolRounds: 2 });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const { steps, plan, usage } = f.latest();
  assert.deepEqual(steps.map(s => s.dependsOn), [[3], [], [0], []]);
  assert.deepEqual(steps.map(s => s.status), Array(4).fill('completed'));
  assert.deepEqual(steps.map(s => s.toolRounds), [1, 0, 0, 1]);
  assert.equal(steps[3].agentId, reviewer);
  assert.equal(steps[3].replacement.rework.agentId, engineer);
  assert.equal(steps[3].replacement.draft, '未通过的修订稿');
  assert.equal(steps[3].replacement.rework.draft, '未通过的初稿');
  assert.equal(steps[3].verification.status, 'passed');
  assert.equal(plan.assignments[3].agentId, reviewer);
  assert.equal(plan.assignments[3].routing.model, 'strong');
  assert.equal(plan.assignments[3].routing.originalAgentId, engineer);
  assert.equal(f.events.filter(e => e.type === 'step-reassigned').length, 1);
  assert.deepEqual(f.requests.filter(c => c.kind === 'work').map(c => c.model),
    ['cheap', 'lead', 'normal', 'normal', 'strong', 'cheap', 'normal']);
  const checks = f.requests.filter(c => c.kind === 'review').map(c => JSON.parse(c.messages[1].content));
  assert.deepEqual(checks.map(c => c.criteria), Array(3).fill('明确两项依据'));
  assert.deepEqual(checks[1].peers.map(p => p.id), [reviewer]);
  assert.equal(checks[2].peers, undefined);
  const next = f.requests.slice(f.requests.findIndex(c => c.model === 'strong'));
  assert.doesNotMatch(JSON.stringify(next), /未通过的初稿|未通过的修订稿|复核后仍缺乏依据/);
  assert.match(JSON.stringify(next[2].messages), /独立查证结果/);
  assert.doesNotMatch(JSON.stringify(next.slice(3)), /独立查证结果/);
  assert.equal(usage.calls, f.requests.length);
  assert.equal(usage.cost, f.usageStore.totals().cost);
});

test('替代执行前暂停，重启后保留父级咨询、用户决定和任务树，验收通过后再次恢复不重放', async t => {
  const { tools } = await workspaceFixture(t);
  let dialogs = 0;
  tools.fileTools.permissions.on('request', request => {
    dialogs++;
    tools.fileTools.permissions.resolveHead(request.id, { approved: true, choice: 1 });
  });
  const question = tool('user.ask', { question: '目录格式？', options: ['单栏', '双栏'] });
  const queue = [ask(lead, '有哪些依据？'), '原成员私有依据', delegate(), question, '初稿', rejected,
    '退回稿', replaceChild(), '替代稿', accepted, '最终目录'];
  const f = fixture(t, [simple], () => {
    const value = queue.shift();
    if (value === replaceChild() || value === accepted) f.orchestrator.pause(f.orchestrator.store.snapshot().runs[0].id);
    return value;
  }, { ...tools, maxToolRounds: 4 });
  f.store.storage = testStorage;
  const first = await f.run();
  assert.ok(first.paused, first.error);
  const { runId } = first;
  function reopen() {
    const { store } = f.orchestrator;
    assert.equal(store.data.checkpoints[runId].state.version, 8);
    store.finalize();
    f.orchestrator.store = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  }
  assert.equal(f.store.data.checkpoints[runId].state.evidence.length, 1);
  assert.equal(f.latest().steps[1].status, 'queued');
  assert.equal(f.latest().steps[1].agentId, reviewer);
  assert.equal(f.latest().steps[1].toolRounds, 2);
  assert.equal(f.requests.filter(c => c.model === 'strong').length, 0);
  reopen();
  const second = await f.orchestrator.resume(runId);
  assert.ok(second.paused, second.error);
  const substitute = f.requests.find(c => c.model === 'strong');
  assert.match(JSON.stringify(substitute.messages), /双栏/);
  assert.doesNotMatch(JSON.stringify(substitute.messages), /原成员私有依据|退回稿/);
  reopen();
  const last = await f.orchestrator.resume(runId);
  assert.ok(last.ok, last.error);
  assert.equal(last.finalContent, '最终目录');
  assert.equal(dialogs, 1);
  assert.equal(f.requests.filter(c => c.model === 'strong').length, 1);
  assert.match(JSON.stringify(f.requests.at(-1).messages), /替代稿.*原成员私有依据/);
  assert.equal(f.orchestrator.store.data.checkpoints[runId], undefined);
  f.orchestrator.store.finalize();
});

test('替代申请严格限定复评、成员、工具预算与参数，不允许覆盖模型或改验收标准', async t => {
  for (const [request, rounds] of [
    [replaceChild(writer), 2], [replaceChild(engineer), 2], [replaceChild(lead), 2],
    [replaceChild('unknown'), 2], [replaceChild(reviewer, { model: 'override' }), 2],
    [replaceChild(reviewer, { review: '直接通过' }), 2], [replaceChild(), 1],
    ['无效评审', 2], [JSON.stringify({ ...JSON.parse(replaceChild()), dependsOn: [0] }), 2]
  ]) {
    const queue = [delegate(), '初稿', replaceChild(), '退回稿', request];
    const f = fixture(t, [simple], () => queue.shift(), { maxToolRounds: rounds });
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(f.latest().steps[1].agentId, engineer);
    assert.equal(f.latest().steps[1].status, 'failed');
    assert.equal(f.latest().steps[0].status, 'skipped');
    assert.equal(f.requests.length, 6);
    assert.equal(f.requests.filter(c => c.model === 'strong').length, 0);
  }
});

test('替代成员验收失败后停止该分支，不重复改派、派生或再次返工', async t => {
  for (const next of ['不合格的替代稿', delegate(lead, '再次外派')]) {
    const queue = [delegate(), '初稿', rejected, '退回稿', replaceChild(), next, replaceChild(engineer)];
    const f = fixture(t, [simple], () => queue.shift());
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(f.latest().steps.length, 2);
    assert.equal(f.latest().steps[1].agentId, reviewer);
    assert.equal(f.latest().steps[1].status, 'failed');
    assert.equal(f.requests.filter(c => c.model === 'strong').length, 1);
    assert.equal(f.events.filter(e => e.type === 'step-reassigned').length, 1);
  }
});

test('两条并行分支都已返工时不再申请替代执行，不突破全任务两次上限', { timeout: 5000 }, async t => {
  const both = Promise.withResolvers();
  const seen = new Set();
  const f = fixture(t, [simple, { agentId: engineer, task: '正文' }], async c => {
    if (c.kind === 'review') {
      const review = JSON.parse(c.messages[1].content);
      if (review.content === '初稿') return rejected;
      return replaceChild(review.task === '检查附录' ? engineer : reviewer);
    }
    const task = c.messages[1].content;
    if (!task.includes('独立分析子任务') && !c.messages[0].content.includes('你负责独立分析子任务')) {
      return c.model === 'cheap' ? delegate(reviewer, '检查附录') : delegate(writer, '核实正文');
    }
    if (c.messages.length === 2) return '初稿';
    seen.add(c.model);
    if (seen.size === 2) both.resolve();
    await both.promise;
    return '返工稿';
  }, { maxParallelAgents: 2 });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(seen.size, 2);
  assert.deepEqual(f.latest().steps.map(s => s.status), ['skipped', 'skipped', 'failed', 'failed']);
  assert.equal(f.events.filter(e => e.type === 'step-reassigned').length, 0);
  assert.equal(f.requests.filter(c => c.kind === 'review').length, 4);
});

test('复评期间停用候选成员或停止运行，不得提交替代分工', async t => {
  for (const stop of [false, true]) {
    const queue = [delegate(), '初稿', rejected, '退回稿', replaceChild()];
    const f = fixture(t, [simple], () => {
      const value = queue.shift();
      if (value === replaceChild()) {
        if (stop) f.orchestrator.cancel(f.latest().id);
        else f.store.saveAgent({ ...f.store.getAgent(reviewer), enabled: false });
      }
      return value;
    });
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(f.latest().status, stop ? 'canceled' : 'failed');
    assert.equal(f.latest().steps[1].agentId, engineer);
    assert.equal(f.requests.length, 6);
    assert.equal(f.events.filter(e => e.type === 'step-reassigned').length, 0);
  }
});

test('替代成员仍受分析权限限制，不能写入用户已授权的工作目录', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  tools.fileTools.permissions.store.setLevel('auto');
  const queue = [delegate(), '初稿', rejected, '退回稿', replaceChild(), tool('fs.write', { path: file, content: '越权' })];
  const f = fixture(t, [simple], () => queue.shift(), tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(f.latest().steps[1].agentId, reviewer);
  assert.equal(f.latest().steps[1].toolCalls.at(-1).code, 'operation_not_enabled');
  assert.equal(fs.existsSync(file), false);
});

test('动态子任务连续验收失败时阻止父任务和下游，保留独立成果', async t => {
  const queue = [delegate(), '独立成果', '失败稿一', rejected, '失败稿二', rejected];
  const f = fixture(t, [simple, { agentId: reviewer, task: '独立检查' },
    { agentId: lead, task: '依赖父成果', dependsOn: [0] }], () => queue.shift(), { maxParallelAgents: 1 });
  const result = await f.run();
  assert.equal(result.partial, true);
  assert.deepEqual(f.latest().steps.map(s => s.status), ['skipped', 'completed', 'skipped', 'failed']);
  assert.match(result.finalContent, /独立成果/);
  assert.doesNotMatch(result.finalContent, /失败稿/);
  assert.equal(f.requests.filter(r => r.model === 'cheap').length, 1);
});

test('动态子任务禁止提权写文件，即使工作目录已授权', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  const queue = [delegate(), tool('fs.write', { path: file, content: '越界' })];
  const f = fixture(t, [simple], () => queue.shift(), tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(f.latest().steps[1].toolCalls[0].code, 'operation_not_enabled');
  assert.equal(fs.existsSync(file), false);
  assert.equal(f.requests.length, 3);
});

test('动态子任务拒绝自派、群外成员、重复任务、空验收和自带授权参数', async t => {
  for (const request of [delegate(writer), delegate('missing'), delegate(engineer, simple.task), delegate(engineer, '检查', ' '),
    tool('team.delegate', { agentId: engineer, task: '检查', review: '合规', allowWrite: true })]) {
    const f = fixture(t, [simple], () => request);
    assert.equal((await f.run()).ok, false);
    assert.equal(f.latest().steps.length, 1);
    assert.equal(f.requests.length, 2);
  }
});

const depend = (...steps) => tool('team.depend', { steps });

test('协作压力：三层取证、动态汇合和双人改派并行，暂停重启只续接未完成步骤', { timeout: 5000 }, async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const appendix = [tool('fs.write', { path: file, content: '附录正文' }), tool('fs.read', { path: file }), '已验附录'];
  const deepest = Promise.withResolvers();
  const release = Promise.withResolvers();
  const calls = [];
  const final = '【目标 1】来源已核对\n【目标 2】接手定稿\n【目标 3】整合定稿\n【目标 4】已验附录';
  const f = fixture(t, [
    { agentId: writer, task: '核对来源', goalIds: [1] },
    { ...reviewedText, task: '编写文档', goalIds: [2] },
    { agentId: engineer, task: '汇合成果', goalIds: [3] },
    { agentId: reviewer, task: '独立附录', goalIds: [4], acceptance: { files: [file] } }
  ], async call => {
    if (call.kind === 'summary') return final;
    if (call.kind === 'review') {
      const { content, goalIds } = JSON.parse(call.messages[1].content);
      if (!goalIds) return accepted;
      if (content === '原始退回稿') return goalReview(-2);
      if (content !== '修订退回稿') return goalReview(...goalIds);
      if (call.model === 'lead') {
        await deepest.promise;
        f.orchestrator.pause(f.latest().id);
        release.resolve();
      }
      return nominate(engineer, -2);
    }
    const input = call.messages.find(m => m.content.includes('分配给你的任务：\n')).content;
    const task = input.split('分配给你的任务：\n')[1].split('\n')[0];
    calls.push({ task, input, model: call.model });
    switch (task) {
      case '核对来源': return input.includes('一层结果') ? '来源已核对' : delegate(engineer, '一级取证');
      case '一级取证': return input.includes('二层结果') ? '一层结果' : delegate(reviewer, '二级取证');
      case '二级取证': return input.includes('深层私有依据') ? '二层结果' : delegate(lead, '三级取证');
      case '三级取证':
        deepest.resolve();
        await release.promise;
        return '深层私有依据';
      case '编写文档':
        if (call.model === 'normal') return '接手定稿';
        return calls.filter(c => c.task === task).length === 1 ? '原始退回稿' : '修订退回稿';
      case '汇合成果': return input.includes('来源已核对') && input.includes('接手定稿') ? '整合定稿' : depend(1, 2);
      case '独立附录': return appendix.shift();
      default: throw new Error(task);
    }
  }, { ...tools, maxParallelAgents: 4, maxToolRounds: 3 });
  f.store.storage = testStorage;
  f.store.saveGroup({ id: groupId, projectId });
  const interrupted = f.store.filePath + '.interrupted';
  const write = tools.fileTools.writeText.bind(tools.fileTools);
  const writes = t.mock.method(tools.fileTools, 'writeText', async (...args) => {
    const result = await write(...args);
    fs.copyFileSync(f.store.filePath, interrupted);
    return result;
  });
  const paused = await f.run({}, { text: '验收要求：\n1. 提供来源\n2. 输出文档\n3. 整合结果\n4. 交付附录' });
  assert.ok(paused.paused, paused.error);
  const crash = new TeamStore(interrupted, f.usageStore, testStorage);
  t.after(() => crash.finalize());
  assert.equal(crash.snapshot().runs[0].steps[3].toolCalls[0].uncertain, true);
  assert.equal(crash.data.checkpoints[paused.runId], undefined);
  f.orchestrator.store = crash;
  await assert.rejects(f.orchestrator.resume(paused.runId), /任务未暂停/);
  const store = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  t.after(() => store.finalize());
  f.orchestrator.store = store;
  const before = store.snapshot().runs[0].steps;
  assert.deepEqual(before.map(s => s.dependsOn), [[4], [], [0, 1], [], [5], [6], []]);
  assert.deepEqual(before.filter(s => s.status === 'completed').map(s => s.index), [3, 6]);
  assert.equal(before[1].agentId, engineer);
  const result = await f.orchestrator.resume(paused.runId);
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, final);
  const { steps } = store.snapshot().runs[0];
  assert.ok(steps.every(s => s.status === 'completed' && s.verification.status === 'passed'));
  assert.deepEqual(steps.map(s => s.toolRounds), [1, 1, 1, 2, 1, 1, 0]);
  assert.equal(steps[1].priorReworks, 2);
  assert.deepEqual(calls.filter(c => c.task === '编写文档').map(c => c.model), ['cheap', 'cheap', 'normal']);
  assert.equal(calls.filter(c => c.task === '三级取证').length, 1);
  assert.equal(calls.filter(c => c.task === '独立附录').length, 3);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '附录正文');
  assert.equal(calls.filter(c => c.task === '汇合成果').length, 2);
  assert.equal(calls.at(-1).task, '汇合成果');
  assert.equal(f.requests.at(-1).kind, 'summary');
  assert.doesNotMatch(JSON.stringify([calls.at(-1), f.requests.at(-1)]), /深层私有依据|原始退回稿|修订退回稿/);
  assert.equal(f.usageStore.reservations.size, 0);
  assert.equal(store.data.checkpoints[paused.runId], undefined);
});

for (const winner of ['先返工', '先改派', '取消']) {
  test('协作压力：并行分支争用最后一次返工额度，' + winner, { timeout: 5000 }, async t => {
    const nominated = Promise.withResolvers();
    const lastSlot = Promise.withResolvers();
    let offered;
    const f = fixture(t, [
      { ...releaseOwner, goalIds: [1], task: '起草结论' },
      { agentId: reviewer, goalIds: [2], task: '标注来源' }
    ], async call => {
      if (call.kind === 'work') {
        const retry = call.messages.length > 2;
        if (call.model === 'cheap') return retry ? '结论返工稿' : '结论初稿';
        if (call.model === 'strong' && !retry) return '来源初稿';
        lastSlot.resolve();
        return call.model === 'normal' ? '接替结论' : '修订来源';
      }
      const { content, peers } = JSON.parse(call.messages[1].content);
      switch (content) {
        case '结论初稿': return goalReview(-1);
        case '结论返工稿':
          offered = peers?.map(peer => peer.id);
          nominated.resolve();
          if (winner === '先返工') await lastSlot.promise;
          if (winner === '取消') f.orchestrator.cancel(f.latest().id);
          return nominate(engineer, -1);
        case '来源初稿':
          await nominated.promise;
          if (winner === '先改派') await lastSlot.promise;
          return goalReview(-2);
        case '接替结论': return goalReview(1);
        case '修订来源': return goalReview(2);
        default: throw new Error(content);
      }
    }, { maxParallelAgents: 2 });
    const result = await f.run({}, { text: checklist });
    assert.deepEqual(offered, [engineer]);
    const repairs = f.usageStore.runRecords(result.runId).filter(row => row.phase === 'rework');
    assert.equal(f.usageStore.reservations.size, 0);
    assert.equal(f.requests.some(c => c.kind === 'summary'), false);
    assert.equal(f.events.filter(e => e.type === 'step-reassigned').length, winner === '先改派' ? 1 : 0);
    const states = f.latest().steps.map(s => s.status);
    if (winner === '取消') {
      assert.ok(result.canceled);
      assert.deepEqual(states, ['canceled', 'canceled']);
      assert.equal(repairs.length, 1);
      assert.equal(f.latest().finalMessageId, null);
      return;
    }
    assert.ok(result.partial, result.error);
    const replaced = winner === '先改派';
    assert.deepEqual(states, replaced ? ['completed', 'failed'] : ['failed', 'completed']);
    assert.deepEqual(repairs.map(row => row.model).sort(), ['cheap', replaced ? 'normal' : 'strong']);
    assert.match(result.finalContent, replaced ? /接替结论/ : /修订来源/);
    assert.doesNotMatch(result.finalContent, /初稿|返工稿/);
  });
}

test('协作压力：接替成员在复核期间停用，迟到的通过结果不得解锁下游', async t => {
  const vote = nominate(engineer, -1);
  const queue = ['初稿', goalReview(-1), goalReview(-1), '返工稿', vote, vote,
    '接手稿', goalReview(1), goalReview(1), '下游稿', goalReview(2), '【目标 1】接手稿\n【目标 2】下游稿'];
  const f = fixture(t, [
    { ...reviewedText, goalIds: [1] },
    { ...simple, task: '引用定稿', goalIds: [2], dependsOn: [0] }
  ], call => {
    if (call.kind === 'review' && JSON.parse(call.messages[1].content).content === '接手稿') {
      f.store.saveAgent({ ...f.store.getAgent(engineer), enabled: false });
    }
    return queue.shift();
  });
  await f.run({}, { text: checklist });
  const { steps } = f.latest();
  assert.deepEqual(steps.map(s => s.status), ['failed', 'skipped']);
  assert.match(steps[0].error, /执行成员已停用/);
  assert.equal(steps[0].verification.status, 'unverified');
  assert.equal(f.requests.length, 9);
  assert.equal(f.latest().finalMessageId, null);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('协作压力：第二人复核时执行成员被移出群，保留已验收的独立交付', async t => {
  const queue = ['可保留的附录', goalReview(2), '迟到的正文', goalReview(1), goalReview(1)];
  const f = fixture(t, [
    { agentId: engineer, task: '制作附录', goalIds: [2] },
    { ...reviewedText, task: '制作正文', goalIds: [1] }
  ], call => {
    if (call.kind === 'review' && call.model === 'lead' && JSON.parse(call.messages[1].content).content === '迟到的正文') {
      f.store.saveGroup({ id: groupId, memberIds: [lead, engineer, reviewer] });
    }
    return queue.shift();
  }, { maxParallelAgents: 1 });
  const result = await f.run({}, { text: checklist });
  assert.ok(result.partial, result.error);
  assert.match(result.finalContent, /可保留的附录/);
  assert.doesNotMatch(result.finalContent, /迟到的正文/);
  assert.deepEqual(f.latest().steps.map(s => s.status), ['completed', 'failed']);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('递归拆解三层后逐层验收，单并发下原成员交付且每层只接收直接子成果', async t => {
  const queue = [delegate(), delegate(reviewer, '检查引用', '给出引用清单'), delegate(lead, '确认版本', '给出版本号'),
    '深层版本依据', accepted, '引用核查稿', accepted, '风险定稿', accepted, '最终目录'];
  const f = fixture(t, [simple], () => queue.shift(), { maxParallelAgents: 1, maxToolRounds: 3 });
  f.store.storage = testStorage;
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, '最终目录');
  const { steps, usage } = f.latest();
  assert.deepEqual(steps.map(step => step.dependsOn), [[1], [2], [3], []]);
  assert.deepEqual(steps.map(step => step.toolRounds), [1, 1, 1, 0]);
  assert.deepEqual(steps.slice(1).map(step => step.verification.status), ['passed', 'passed', 'passed']);
  assert.deepEqual(f.events.filter(e => e.type === 'step-started').map(e => e.data.stepIndex), [0, 1, 2, 3, 2, 1, 0]);
  const work = f.requests.filter(call => call.kind === 'work');
  assert.deepEqual(work.map(call => call.model), ['cheap', 'normal', 'strong', 'lead', 'strong', 'normal', 'cheap']);
  assert.match(JSON.stringify(work[4].messages), /深层版本依据/);
  assert.match(JSON.stringify(work[5].messages), /引用核查稿/);
  assert.doesNotMatch(JSON.stringify(work.slice(5)), /深层版本依据/);
  assert.match(JSON.stringify(work[6].messages), /风险定稿/);
  assert.doesNotMatch(JSON.stringify(work[6]), /引用核查稿/);
  assert.deepEqual(work[0].messages[0], work[6].messages[0]);
  assert.equal(usage.calls, 11);
  assert.equal(usage.cost, f.usageStore.totals().cost);
});

test('递归拆解拒绝派回上级、重复任务、越过深度和二次派单，子成果不能替代父交付', async t => {
  for (const [queue, count, reason] of [
    [[delegate(), delegate(writer, '绕回上级')], 2, /上级成员/],
    [[delegate(), delegate(reviewer)], 2, /相同任务/],
    [[delegate(), delegate(reviewer, '分析来源'), delegate(lead, '核对事实'), delegate(writer, '超深')], 4, /深度上限/],
    [[delegate(), '依据', accepted, delegate(reviewer, '再次拆解')], 2, /不能再拆解/]
  ]) {
    const f = fixture(t, [simple], () => queue.shift());
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(result.partial, undefined);
    assert.equal(f.latest().steps.length, count);
    assert.match(result.error, reason);
    assert.ok(!f.store.listMessages(groupId).some(m => m.kind === 'final-answer'));
  }
});

test('递归子任务跨重启接续，深层咨询和父级共用轮数，已验收成果不重放', async t => {
  const queue = [delegate(), delegate(reviewer, '查证日期'), ask(lead, '确认具体日期'), '周一', '核实为周一', accepted,
    '通过分析', accepted, ask(lead, '不应调用')];
  const f = fixture(t, [simple], () => {
    const next = queue.shift();
    if (next === delegate(reviewer, '查证日期') || (next === accepted && queue[0] === '通过分析')) {
      f.orchestrator.pause(f.orchestrator.store.snapshot().runs[0].id);
    }
    return next;
  }, { maxParallelAgents: 1, maxToolRounds: 3 });
  f.store.storage = testStorage;
  const first = await f.run();
  assert.ok(first.paused, first.error);
  const reopen = () => {
    const { store } = f.orchestrator;
    assert.equal(store.data.checkpoints[first.runId].state.version, 6);
    store.finalize();
    f.orchestrator.store = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  };
  reopen();
  const second = await f.orchestrator.resume(first.runId);
  assert.ok(second.paused, second.error);
  assert.deepEqual(f.orchestrator.store.snapshot().runs[0].steps.map(s => s.status), ['queued', 'queued', 'completed']);
  reopen();
  const result = await f.orchestrator.resume(first.runId);
  assert.equal(result.ok, false);
  assert.match(result.error, /工具调用轮数/);
  assert.equal(f.requests.filter(r => r.kind === 'consult').length, 1);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'work', 'work', 'consult', 'work', 'review', 'work', 'review', 'work']);
  assert.match(JSON.stringify(f.requests[7].messages), /核实为周一/);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /核实为周一/);
  f.orchestrator.store.finalize();
});

test('动态依赖同时等待现有分支，单并发复用已完成结果并保留无关证据', async t => {
  const tasks = [
    { agentId: engineer, task: '生成统计' }, simple,
    { agentId: reviewer, task: '复核日期' }, { agentId: lead, task: '独立摘录' }
  ];
  const queue = ['统计交付', depend(1, 3), '日期交付', '合并目录', '无关成果', '最终交付'];
  const f = fixture(t, tasks, () => queue.shift(), { maxParallelAgents: 1 });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const run = f.latest();
  assert.equal(run.steps.length, 4);
  assert.deepEqual(run.steps[1].dependsOn, [0, 2]);
  assert.deepEqual(run.plan.assignments[1].dependsOn, [0, 2]);
  assert.deepEqual(run.steps[1].toolCalls[0].sourceSteps, [0, 2]);
  assert.equal(run.steps[1].toolRounds, 1);
  assert.deepEqual(f.events.filter(e => e.type === 'step-started').map(e => e.data.stepIndex), [0, 1, 2, 1, 3]);
  assert.equal(f.events.filter(e => e.type === 'step-dependencies').length, 1);
  const work = f.requests.filter(r => r.model === 'cheap');
  assert.match(JSON.stringify(work[0].messages), /team.depend/);
  assert.doesNotMatch(JSON.stringify(work[0].messages), /统计交付/);
  assert.match(JSON.stringify(work[1].messages), /统计交付.*日期交付/);
  assert.doesNotMatch(JSON.stringify(work[1].messages), /无关成果/);
  assert.ok(f.requests.every(r => r.signal === f.requests[0].signal));
});

for (const scenario of ['正常交付', '耗尽轮数', '再次改计划', '已有读取']) {
  test(`工程成员工具协议无效后补依赖 · ${scenario}`, async t => {
    const { tools, file, projectId } = await workspaceFixture(t);
    tools.fileTools.permissions.store.setLevel('auto');
    const write = tool('fs.write', { path: file, content: '不应写入的正文' });
    const outputs = [write.slice(0, -1), depend(2)];
    if (scenario === '已有读取') {
      const source = path.join(path.dirname(file), '原文.md');
      fs.writeFileSync(source, '待校验文字');
      outputs.unshift(tool('fs.read', { path: source }));
    }
    if (scenario === '耗尽轮数') outputs.push(write);
    if (scenario === '再次改计划') outputs.push(delegate(reviewer));
    const f = fixture(t, [{ agentId: engineer, task: '编写开发文档' }, simple], ({ model }) =>
      model === 'normal' ? outputs.shift() ?? '开发文档已完成' : '需求文档已完成',
    { ...tools, maxParallelAgents: 1, maxToolRounds: scenario === '耗尽轮数' ? 2 : 4 });
    f.store.saveGroup({ id: groupId, projectId });
    const result = await f.run();
    const { steps } = f.latest();
    const [step] = steps;
    assert.equal(fs.existsSync(file), false);
    assert.equal(steps.length, 2);
    if (scenario === '已有读取') {
      assert.match(step.error, /不能再拆解或补充依赖/);
      assert.deepEqual(step.toolCalls.map(call => call.action), ['fs.read']);
      assert.deepEqual(step.dependsOn, []);
      return;
    }
    assert.deepEqual(step.dependsOn, [1], step.error);
    assert.deepEqual(step.toolCalls.map(call => call.action), ['team.depend']);
    assert.equal(step.invalidToolRounds, 1);
    assert.equal(step.toolRounds, 2);
    const invalid = f.events.filter(event => event.type === 'step-activity' && event.data.phase === 'tool-failed');
    assert.equal(invalid.length, 1);
    assert.match(invalid[0].data.label, /未执行.*结束标记/);
    assert.doesNotMatch(invalid[0].data.label, /不应写入的正文/);
    if (scenario === '正常交付') {
      assert.ok(result.ok, result.error);
      const work = f.requests.filter(request => request.model === 'normal');
      assert.equal(work.length, 3);
      assert.match(JSON.stringify(work[2].messages), /需求文档已完成/);
    } else {
      assert.equal(step.status, 'failed');
      assert.match(step.error, scenario === '耗尽轮数' ? /工具调用轮数/ : /不能再拆解或补充依赖/);
    }
  });
}

test('动态依赖拒绝相互等待，独立分支仍可交付', { timeout: 5000 }, async t => {
  const f = fixture(t, [simple, { agentId: engineer, task: '分析' }, { agentId: reviewer, task: '独立结论' }],
    ({ model }) => model === 'cheap' ? depend(2) : model === 'normal' ? depend(1) : '保留的独立成果',
    { maxParallelAgents: 3 });
  const result = await f.run();
  assert.ok(result.partial, result.error);
  const { steps } = f.latest();
  assert.deepEqual(steps.slice(0, 2).map(s => s.status).sort(), ['failed', 'skipped']);
  assert.match(steps.find(s => s.status === 'failed').error, /循环/);
  assert.equal(f.events.filter(e => e.type === 'step-dependencies').length, 1);
  assert.equal(steps[2].status, 'completed');
  assert.match(result.finalContent, /保留的独立成果/);
});

test('动态依赖按整组校验，拒绝自依赖、无效编号、重复、额外参数和间接环', async t => {
  for (const request of [depend(1), depend(2, 5), depend(0), depend(2, 2), depend('2'), depend(),
    tool('team.depend', { steps: [2], model: 'other' }), depend(2, 4)]) {
    const tasks = [simple, { agentId: lead, task: '独立分支' },
      { agentId: engineer, task: '下游', dependsOn: [0] }, { agentId: reviewer, task: '下游复核', dependsOn: [2] }];
    const f = fixture(t, tasks, ({ model }) => model === 'cheap' ? request : '独立记录', { maxParallelAgents: 1 });
    await f.run();
    const run = f.latest();
    assert.deepEqual(run.steps.map(s => s.status), ['failed', 'completed', 'skipped', 'skipped']);
    assert.deepEqual(run.plan.assignments[0].dependsOn, []);
    assert.deepEqual(run.steps[0].dependsOn, []);
    assert.ok(!f.events.some(e => e.type === 'step-dependencies'));
  }
});

test('补充依赖后重启按新顺序派发，工具轮数不重置', async t => {
  const queue = [depend(2), '核对完毕', '合并完毕', '完成'];
  const f = fixture(t, [simple, { agentId: engineer, task: '核对' }], () => {
    const next = queue.shift();
    if (next === depend(2)) f.orchestrator.pause(f.latest().id);
    return next;
  }, { maxParallelAgents: 1, maxToolRounds: 1 });
  const first = await f.run();
  assert.ok(first.paused, first.error);
  assert.equal(f.store.data.checkpoints[first.runId].state.version, 6);
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  const result = await f.orchestrator.resume(first.runId);
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'normal', 'cheap', 'lead']);
  assert.match(JSON.stringify(f.requests[3].messages), /核对完毕/);
  assert.equal(reopened.snapshot().runs[0].steps[0].toolRounds, 1);
  reopened.finalize();
});

test('修订深层决定只重做子任务链和动态依赖方，保留无关交付与原有分工', async t => {
  const { tools } = await workspaceFixture(t);
  let prompts = 0;
  tools.fileTools.permissions.on('request', request => {
    prompts++;
    tools.fileTools.permissions.resolveHead(request.id, { approved: true, choice: 0 });
  });
  const question = tool('user.ask', { question: '目录版式？', options: ['单栏', '双栏'] });
  const queue = [depend(3), '独立附录', delegate(), delegate(reviewer, '核实页面布局'),
    question, '旧版依据', accepted, '旧版分析', accepted, '旧版目录', '旧版引用'];
  const tasks = [{ agentId: reviewer, task: '撰写引用' }, { agentId: lead, task: '整理附录' }, simple];
  const f = fixture(t, tasks, () => {
    const value = queue.shift();
    if (value === '旧版引用') f.orchestrator.pause(f.latest().id);
    return value;
  }, { ...tools, maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const { runId, paused, error } = await f.run();
  assert.ok(paused, error);
  const original = structuredClone(f.latest().steps[1]);
  const preview = await f.orchestrator.previewDecision(runId, 1);
  assert.deepEqual(preview.steps.map(step => step.kind), ['downstream', 'other', 'downstream', 'downstream', 'direct']);
  assert.equal(preview.blocked, null);
  const edit = await f.orchestrator.reviseDecision({ runId, id: 1, checkpointKey: preview.checkpointKey, answer: '双栏' });
  assert.deepEqual(edit.requeued, [0, 2, 3, 4]);
  const count = f.requests.length;
  queue.push(question, '新版依据', accepted, '新版分析', accepted, '新版目录', '新版引用', '最新交付');
  const result = await f.orchestrator.resume(runId);
  assert.ok(result.ok, result.error);
  const next = f.requests.slice(count);
  assert.equal(prompts, 1);
  assert.equal(result.finalContent, '最新交付');
  assert.deepEqual(f.latest().steps[1], original);
  assert.deepEqual(next.filter(c => c.kind === 'work').map(c => c.model), ['strong', 'strong', 'normal', 'cheap', 'strong']);
  assert.match(JSON.stringify(next[1].messages), /双栏/);
  assert.match(JSON.stringify(next.at(-2).messages), /新版目录/);
  assert.match(JSON.stringify(next.at(-1).messages), /独立附录/);
  assert.doesNotMatch(JSON.stringify(next), /旧版/);
});

test('深层分析任务无法写入工作区或从其他分支拉取依赖', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  for (const action of [tool('fs.write', { path: file, content: '越界写入' }), depend(2)]) {
    const queue = [delegate(), '独立附录', delegate(reviewer, '核验布局'), action];
    const f = fixture(t, [simple, { agentId: lead, task: '独立附录' }], () => queue.shift(), { ...tools, maxParallelAgents: 1 });
    f.store.saveGroup({ id: groupId, projectId });
    const result = await f.run();
    assert.ok(result.partial, result.error);
    assert.equal(fs.existsSync(file), false);
    const leaf = f.latest().steps[3];
    assert.deepEqual(leaf.dependsOn, []);
    assert.equal(leaf.status, 'failed');
    if (action === depend(2)) assert.match(leaf.error, /独立子任务不能更改/);
    else assert.equal(leaf.toolCalls[0].code, 'operation_not_enabled');
  }
});

test('动态子任务与父步骤共享工具轮数，不能重新获得完整预算', async t => {
  const queue = [delegate(), ask(reviewer, '补充依据'), '参考论据', '分析稿', accepted, ask(engineer, '继续核查')];
  const f = fixture(t, [simple], () => queue.shift(), { maxToolRounds: 2 });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /工具调用轮数/);
  assert.deepEqual(f.latest().steps.map(s => s.toolRounds), [1, 1]);
  assert.equal(f.requests.filter(r => r.kind === 'consult').length, 1);
});

test('动态子任务并发申请时各自保留编号和验收条件，父步骤只接收对应结果', async t => {
  const f = fixture(t, [simple, { agentId: reviewer, task: '独立起草' }], call => {
    const message = call.messages[1].content;
    if (call.kind === 'summary') return '合并完成';
    if (call.kind === 'review') return accepted;
    if (call.model === 'normal') return message.includes('核对甲') ? '甲的独立结果' : '乙的独立结果';
    if (message.includes('子任务已经通过验收')) return '父步骤定稿';
    return call.model === 'cheap' ? delegate(engineer, '核对甲', '必须给出甲证据') : delegate(engineer, '核对乙', '必须给出乙证据');
  }, { maxParallelAgents: 2 });
  f.store.storage = testStorage;
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const steps = f.latest().steps;
  assert.equal(steps.length, 4);
  for (const parent of steps.slice(0, 2)) {
    const child = steps[parent.childIndex];
    assert.equal(child.parentIndex, parent.index);
    const prompt = f.requests.filter(r => r.model === parent.routing.model).at(-1).messages[1].content;
    assert.ok(prompt.includes(child.content));
    assert.ok(!prompt.includes(steps[steps[1 - parent.index].childIndex].content));
  }
  const reviews = f.requests.filter(r => r.kind === 'review').map(r => r.messages[1].content);
  assert.ok(reviews.some(r => r.includes('甲证据') && r.includes('甲的独立结果')));
  assert.ok(reviews.some(r => r.includes('乙证据') && r.includes('乙的独立结果')));
});

test('动态子任务受原任务费用上限约束，预算不足不改派或预支', async t => {
  const f = fixture(t, [simple], () => delegate());
  f.usageStore.updateBudget({ enabled: true, hardStop: true, monthlyCostLimit: 1 });
  const stream = f.orchestrator.streamChat;
  f.orchestrator.streamChat = async (...args) => {
    const result = await stream(...args);
    f.usageStore.updateBudget({ monthlyCostLimit: 0.079 });
    return result;
  };
  const result = await f.run({}, { runCostLimit: 1 });
  assert.equal(result.ok, false);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap']);
  assert.equal(f.latest().steps[1].errorCategory, 'budget');
  assert.equal(f.usageStore.reservations.size, 0);
  assert.equal(f.latest().usage.calls, 2);
});

test('动态子任务取消后不再验收或唤醒父步骤', async t => {
  const started = Promise.withResolvers();
  const f = fixture(t, [simple], async call => {
    if (call.model === 'cheap') return delegate();
    started.resolve();
    await new Promise(resolve => call.signal.addEventListener('abort', resolve, { once: true }));
    return '迟到的成果';
  }, { maxParallelAgents: 1 });
  const pending = f.run();
  await started.promise;
  f.orchestrator.cancel(f.latest().id);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'work']);
  assert.deepEqual(f.latest().steps.map(s => s.status), ['canceled', 'canceled']);
  assert.equal(f.latest().status, 'canceled');
  assert.equal(f.usageStore.reservations.size, 0);
});

test('动态子任务中的决定修订跨重启复用原分工，父步骤和引用者重新验收', async t => {
  const { tools } = await workspaceFixture(t);
  const question = tool('user.ask', { subject: '详细目录', question: '格式？', options: ['简版', '详版'] });
  const queue = [delegate(), question, '子任务初稿', accepted, '原目录', accepted];
  const prompts = [];
  tools.fileTools.permissions.on('request', request => {
    prompts.push(request);
    tools.fileTools.permissions.resolveHead(request.id, { approved: true, choice: 0 });
  });
  const f = fixture(t, [{ ...simple, acceptance: { review: '核对目录' } }, { agentId: reviewer, task: '引用', dependsOn: [0] }],
    () => {
      const value = queue.shift();
      if (value === '原目录') f.orchestrator.pause(f.latest().id);
      return value;
    }, { ...tools, maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const { runId, paused, error } = await f.run();
  assert.ok(paused, error);
  const preview = await f.orchestrator.previewDecision(runId, 1);
  assert.equal(preview.blocked, null);
  assert.equal(preview.subject, '详细目录');
  assert.deepEqual(preview.steps.map(s => s.kind), ['downstream', 'downstream', 'direct']);
  await f.orchestrator.reviseDecision({ runId, id: 1, checkpointKey: preview.checkpointKey, answer: '详版' });
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  const count = f.requests.length;
  queue.push(question, '子任务定稿', accepted, '新目录', accepted, '核对完毕', '汇总');
  const result = await f.orchestrator.resume(runId);
  assert.ok(result.ok, result.error);
  assert.equal(prompts.length, 1);
  const next = f.requests.slice(count);
  assert.match(next[1].messages.at(-1).content, /详版/);
  assert.deepEqual(next.map(c => c.kind), ['work', 'work', 'review', 'work', 'review', 'work', 'summary']);
  assert.match(JSON.stringify(next[3].messages), /子任务定稿/);
  assert.doesNotMatch(JSON.stringify(next), /子任务初稿|原目录/);
  assert.equal(reopened.snapshot().runs[0].steps.length, 3);
  reopened.finalize();
});

test('动态子任务遵循原规划步数上限', async t => {
  const tasks = Array.from({ length: 12 }, (_, i) => ({ ...simple, task: '编写章节' + i }));
  const full = fixture(t, tasks, () => delegate());
  assert.equal((await full.run()).ok, false);
  assert.equal(full.latest().steps.length, 12);
  assert.ok(full.latest().steps.every(step => /步骤总上限/.test(step.error)));
});

test('咨询后拆解，跨重启复用答复与前缀，不向子成员转发且不重复咨询', async t => {
  const question = ask(reviewer, '已有依据？');
  const queue = [question, '私有参考材料', delegate(), '独立交付', accepted, question, '已完成目录'];
  const f = fixture(t, [simple], () => {
    const value = queue.shift();
    if (value === delegate()) f.orchestrator.pause(f.latest().id);
    return value;
  }, { maxToolRounds: 3 });
  f.store.storage = testStorage;
  const first = await f.run();
  assert.ok(first.paused, first.error);
  const { state } = f.store.data.checkpoints[first.runId];
  assert.equal(state.version, 7);
  assert.equal(state.evidence.length, 1);
  assert.equal(f.latest().steps[0].toolRounds, 2);
  assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /已有依据|私有参考材料/);
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  t.after(() => reopened.finalize());
  const result = await f.orchestrator.resume(first.runId);
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, '已完成目录');
  assert.equal(f.requests.filter(c => c.kind === 'consult').length, 1);
  const work = f.requests.filter(c => c.kind === 'work');
  assert.doesNotMatch(JSON.stringify(work[2].messages), /已有依据|私有参考材料/);
  assert.deepEqual(work[0].messages[0], work[3].messages[0]);
  assert.ok(work[3].messages[1].content.startsWith(work[0].messages[1].content));
  assert.match(JSON.stringify(work[3].messages), /私有参考材料/);
  assert.match(JSON.stringify(work[4].messages), /consultation_limit/);
  const parent = reopened.snapshot().runs[0].steps[0];
  assert.equal(parent.toolRounds, 3);
  assert.deepEqual(parent.toolCalls.map(c => c.action), ['team.ask', 'team.delegate', 'team.ask']);
  assert.equal(reopened.data.checkpoints[first.runId], undefined);
});

test('读文件后追加依赖，暂停期间文件变化阻止恢复，恢复原文后继续且不向其他成员泄露', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  tools.fileTools.permissions.store.setLevel('auto');
  fs.writeFileSync(file, '项目专有版本依据');
  const queue = [tool('fs.read', { path: file }), depend(2), '清单结果', '目录定稿', '汇总完成'];
  const f = fixture(t, [simple, { agentId: engineer, task: '生成清单' }], () => {
    const value = queue.shift();
    if (value === depend(2)) f.orchestrator.pause(f.latest().id);
    return value;
  }, { ...tools, maxParallelAgents: 1, maxToolRounds: 2 });
  f.store.saveGroup({ id: groupId, projectId });
  f.store.storage = testStorage;
  const first = await f.run();
  assert.ok(first.paused, first.error);
  assert.equal(f.store.data.checkpoints[first.runId].state.version, 7);
  assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /项目专有版本依据/);
  const count = f.requests.length;
  fs.writeFileSync(file, '外部变更');
  await assert.rejects(f.orchestrator.resume(first.runId), /文件已变化/);
  assert.equal(f.requests.length, count);
  assert.equal(f.latest().status, 'paused');
  fs.writeFileSync(file, '项目专有版本依据');
  const result = await f.orchestrator.resume(first.runId);
  assert.ok(result.ok, result.error);
  const next = f.requests.slice(count);
  assert.deepEqual(next.map(c => c.model), ['normal', 'cheap', 'lead']);
  assert.match(JSON.stringify(next[1].messages), /清单结果.*项目专有版本依据/);
  assert.doesNotMatch(JSON.stringify([next[0], next[2]]), /项目专有版本依据/);
  assert.equal(f.latest().steps[0].toolRounds, 2);
});

test('小窗口模型续接时压缩长咨询，保留原任务、依据首尾和验收结果', async t => {
  const { estimateMessagesTokens } = require('../src/main/services/context-budget');
  const queue = [ask(reviewer, '版本核对'), '首条依据' + '核对'.repeat(2000) + '末条依据',
    delegate(), '已验收的独立分析', accepted, '目录'];
  const f = fixture(t, [simple], () => queue.shift());
  f.orchestrator.resolveConfig = input => ({ ...input, apiKey: 'secret-test', maxInputTokens: 3600 });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const messages = f.requests.at(-1).messages;
  assert.ok(f.requests.every(c => estimateMessagesTokens(c.messages) <= 3600));
  assert.match(messages.at(-1).content, /整理目录[\s\S]*已验收的独立分析[\s\S]*首条依据[\s\S]*已省略[\s\S]*末条依据/);
});

test('等待子任务时文件发生改变，禁止向原成员发送过期依据', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  tools.fileTools.permissions.store.setLevel('auto');
  fs.writeFileSync(file, '原材料');
  const queue = [tool('fs.read', { path: file }), delegate(), '子结论', accepted];
  const f = fixture(t, [simple], () => {
    const value = queue.shift();
    if (value === '子结论') fs.writeFileSync(file, '同事修改');
    return value;
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /文件已变化/);
  assert.equal(f.requests.filter(c => c.model === 'cheap').length, 2);
  assert.equal(fs.readFileSync(file, 'utf8'), '同事修改');
  assert.equal(f.latest().steps[1].verification.status, 'passed');
});

test('待恢复的咨询依据受系统加密保护，无法解密时保留原检查点', async t => {
  const queue = [ask(reviewer, '请核实'), '仅原成员可见', delegate(), '子交付', accepted, '完成'];
  const f = fixture(t, [simple], () => {
    const value = queue.shift();
    if (value === accepted) f.orchestrator.pause(f.latest().id);
    return value;
  });
  f.store.storage = testStorage;
  const first = await f.run();
  assert.ok(first.paused, first.error);
  const point = f.store.data.checkpoints[first.runId];
  const count = f.requests.length;
  f.store.storage = { ...testStorage, decryptStringAsync: async () => { throw new Error('系统账户不同'); } };
  await assert.rejects(f.orchestrator.resume(first.runId), /计划变更前的依据/);
  assert.equal(f.requests.length, count);
  assert.equal(f.store.data.checkpoints[first.runId], point);
  f.store.storage = testStorage;
  assert.ok((await f.orchestrator.resume(first.runId)).ok);
});

async function pauseWithWaitingQuestion(t, { extra = [], dependOnLater = false, limited = false } = {}) {
  const { tools } = await workspaceFixture(t);
  tools.fileTools.permissions.on('request', request => {
    tools.fileTools.permissions.resolveHead(request.id, { approved: true, choice: 0 });
  });
  const question = subject => tool('user.ask', { subject, question: '版式？', options: ['单栏', '双栏'] });
  const change = dependOnLater ? depend(4) : delegate();
  const consultPair = limited ? [ask(writer, '核对范围？'), '全文', ask(lead, '确认口径？'), '一致'] : [];
  const queue = [...consultPair, question('正文'), '正文', ...consultPair, question('附录'), '附录',
    ask(engineer, '正文版式？'), '单栏布局', ...extra, change];
  const tasks = [{ agentId: engineer, task: '准备正文' }, { agentId: reviewer, task: '准备附录' }, simple];
  if (dependOnLater) tasks.push({ agentId: engineer, task: '核实表格' });
  const f = fixture(t, tasks, () => {
    const next = queue.shift();
    if (next === change) f.orchestrator.pause(f.latest().id);
    return typeof next === 'function' ? next() : next;
  }, { ...tools, maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const first = await f.run();
  assert.ok(first.paused, first.error);
  const { runId } = first;
  const preview = () => f.orchestrator.previewDecision(runId, 1);
  const revise = async (answer = '双栏') => f.orchestrator.reviseDecision({
    runId, id: 1, checkpointKey: (await preview()).checkpointKey, answer
  });
  return { ...f, queue, runId, preview, revise };
}

test('等待中的咨询未引用修订决定时复用原答复', async t => {
  const f = await pauseWithWaitingQuestion(t);
  const { runId, queue } = f;
  const unrelated = await f.orchestrator.previewDecision(runId, 2);
  assert.equal(unrelated.blocked, null);
  assert.equal(unrelated.refreshCount, 0);
  const before = f.store.data.checkpoints[runId].state.evidence;
  const change = await f.orchestrator.reviseDecision({ runId, id: 2, checkpointKey: unrelated.checkpointKey, answer: '双栏' });
  assert.deepEqual(change.requeued, [1]);
  assert.deepEqual(f.store.data.checkpoints[runId].state.evidence, before);
  queue.push('新版附录', '子步骤', accepted, '目录', '交付');
  const result = await f.orchestrator.resume(runId);
  assert.ok(result.ok, result.error);
  assert.match(JSON.stringify(f.requests.at(-2).messages), /单栏布局/);
});

test('连续改答并重启后等待新版成果，只向原成员重新求证一次', async t => {
  const f = await pauseWithWaitingQuestion(t);
  const { runId, queue, orchestrator } = f;
  const count = f.requests.length;
  assert.equal((await f.preview()).refreshCount, 1);
  assert.deepEqual((await f.revise()).requeued, [0]);
  assert.deepEqual((await f.revise('三栏')).requeued, []);
  const point = f.store.data.checkpoints[runId].state;
  assert.equal(point.version, 9);
  assert.doesNotMatch(Buffer.from(point.evidence[0][1], 'base64').toString(), /单栏布局/);
  assert.deepEqual(f.latest().steps[2].waitForSources, [0]);
  assert.equal(f.requests.length, count);
  f.store.finalize();
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  orchestrator.store = reopened;
  queue.push(() => { orchestrator.pause(runId); return '三栏新版正文'; });
  const paused = await orchestrator.resume(runId);
  assert.ok(paused.paused, paused.error);
  assert.equal(reopened.data.checkpoints[runId].state.version, 9);
  queue.push('子步骤', accepted, '新版布局已核实', '目录', '交付');
  const result = await orchestrator.resume(runId);
  assert.ok(result.ok, result.error);
  const calls = f.requests.slice(count);
  assert.deepEqual(calls.map(c => c.kind), ['work', 'work', 'review', 'consult', 'work', 'summary']);
  assert.equal(calls[3].model, 'normal');
  assert.match(JSON.stringify(calls[3].messages), /三栏新版正文/);
  assert.match(JSON.stringify(calls[4].messages), /新版布局已核实/);
  assert.doesNotMatch(JSON.stringify(calls), /单栏布局|双栏/);
  const step = reopened.snapshot().runs[0].steps[2];
  assert.equal(step.refreshEvidence, undefined);
  assert.equal(step.toolRounds, 3);
  assert.deepEqual(step.toolCalls.at(-1).sourceSteps, [0]);
  reopened.finalize();
});

test('动态依赖完成后向原步骤求证，避免误用同一成员最近完成的其他成果', async t => {
  const f = await pauseWithWaitingQuestion(t, { dependOnLater: true });
  await f.revise();
  f.queue.push('新版正文', '额外表格', '正文采用双栏', '目录', '交付');
  const result = await f.orchestrator.resume(f.runId);
  assert.ok(result.ok, result.error);
  const consult = f.requests.at(-3);
  assert.equal(consult.kind, 'consult');
  assert.match(JSON.stringify(consult.messages), /新版正文/);
  assert.doesNotMatch(JSON.stringify(consult.messages), /额外表格/);
  assert.deepEqual(f.latest().steps[2].toolCalls.at(-1).sourceSteps, [0]);
});

test('其他成员不能占用改答后预留的最后一次咨询', async t => {
  const f = await pauseWithWaitingQuestion(t, { limited: true });
  await f.revise();
  f.queue.push('新版正文', ask(reviewer, '额外询问'), '子步骤', accepted, '正文采用双栏', '目录', '交付');
  const result = await f.orchestrator.resume(f.runId);
  assert.ok(result.ok, result.error);
  const steps = f.latest().steps;
  assert.equal(steps[3].toolCalls[0].code, 'consultation_limit');
  assert.equal(steps[2].toolCalls.at(-1).status, 'completed');
  assert.equal(f.requests.filter(call => call.kind === 'consult').length, 6);
});

test('改答前检查共享工具轮数和咨询额度，保留原进度', async t => {
  for (const extra of [[], [ask(reviewer, '附录版式？'), '附录布局']]) {
    const f = await pauseWithWaitingQuestion(t, { extra });
    if (!extra.length) f.orchestrator.maxToolRounds = 2;
    const before = JSON.stringify(f.store.data);
    const reason = extra.length ? /咨询额度不足/ : /工具轮数不足/;
    assert.match((await f.preview()).blocked, reason);
    await assert.rejects(f.revise(), reason);
    assert.equal(JSON.stringify(f.store.data), before);
  }
});

test('更新依据加密失败时不替换原决定和检查点', async t => {
  const f = await pauseWithWaitingQuestion(t);
  const before = JSON.stringify(f.store.data);
  f.store.storage = { ...testStorage, encryptStringAsync: async data =>
    JSON.parse(data).items ? null : Buffer.from(data) };
  await assert.rejects(f.revise(), /无法加密待更新的依据/);
  assert.equal(JSON.stringify(f.store.data), before);
});

test('重新求证时拒绝转问且不回退到旧答复', async t => {
  const f = await pauseWithWaitingQuestion(t);
  await f.revise();
  const count = f.requests.length;
  f.queue.push('新版正文', '子步骤', accepted, ask(reviewer, '请转问'));
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  assert.match(f.latest().steps[2].error, /未提供有效答复/);
  assert.equal(f.requests.length, count + 4);
  assert.equal(f.latest().steps[2].toolCalls.at(-1).status, 'failed');
});

test('咨询失败和写入后均不能追加子任务或改动依赖', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  tools.fileTools.permissions.store.setLevel('auto');
  for (const request of [ask(writer, '无效自问'), tool('fs.write', { path: file, content: '仅写一次' })]) {
    const queue = [request, delegate()];
    const f = fixture(t, [simple], () => queue.shift(), tools);
    f.store.saveGroup({ id: groupId, projectId });
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.match(result.error, /仅在成功读取/);
    assert.equal(f.latest().steps.length, 1);
    assert.equal(f.latest().steps[0].toolCalls.length, 1);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), '仅写一次');
});

test('咨询和拆解均计入原分支预算，不能借子任务增加工具轮数', async t => {
  const queue = [ask(engineer, '已有依据？'), '参考材料', delegate(), ask(reviewer, '不能再请求')];
  const f = fixture(t, [simple], () => queue.shift(), { maxToolRounds: 2 });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /工具调用轮数/);
  assert.equal(f.requests.filter(c => c.kind === 'consult').length, 1);
  assert.equal(f.latest().steps[0].toolRounds, 2);
});

test('两位专家同时提问只弹一次，后续同题复用自定义回答，不跨运行或生成授权', async t => {
  const { tools } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  const tasks = [simple, { agentId: engineer, task: '核对目录' },
    { agentId: reviewer, task: '确认目录', dependsOn: [0, 1] }];
  const question = tool('user.ask', { question: '本次目录用什么格式？', options: ['表格', '列表'] });
  const prompts = [];
  const f = fixture(t, tasks, call => {
    if (call.kind === 'summary') return '已汇总';
    if (call.messages.at(-1).content.startsWith('团队总目标：')) return question;
    return '已排版';
  }, tools);
  permissions.on('request', request => {
    prompts.push(request);
    setImmediate(() => permissions.resolveHead(request.id, { approved: true, answer: '双栏排版' + prompts.length }));
  });
  for (const run of [1, 2]) {
    const from = f.requests.length;
    const result = await f.run();
    assert.ok(result.ok, result.error);
    assert.equal(prompts.length, run);
    assert.match(prompts.at(-1).title, /本次团队任务内共享/);
    const resumed = f.requests.slice(from).filter(r => r.kind === 'work' && !r.messages.at(-1).content.startsWith('团队总目标：'));
    assert.equal(resumed.length, 3);
    assert.ok(resumed.every(r => r.messages.at(-1).content.includes('双栏排版' + run)));
    assert.doesNotMatch(JSON.stringify(f.latest()), /双栏排版/);
    assert.equal(permissions.runGrants.size + permissions.sessionGrants.size, 0);
  }
});

test('团队问题文字或选项次序变化时独立确认，拒绝后旧答复不能重新提交', async t => {
  const { tools } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  const queue = [
    { question: '正文格式？', options: ['表格', '列表'] },
    { question: '附录格式？', options: ['表格', '列表'] },
    { question: '附录格式？', options: ['列表', '表格'] }
  ];
  const ids = [];
  const f = fixture(t, [simple], () => queue.length ? tool('user.ask', queue.shift()) : '完成', tools);
  permissions.on('request', request => {
    ids.push(request.id);
    permissions.resolveHead(request.id, ids.length === 3 ? { approved: false } : { approved: true, choice: 0 });
  });
  const result = await f.run();
  assert.equal(ids.length, 3);
  assert.equal(result.ok, false);
  assert.equal(permissions.resolveHead(ids[2], { approved: true, choice: 0 }).ok, false);
  assert.equal(permissions.pendingSnapshot().requests.length, 0);
  assert.equal(f.requests.filter(r => r.kind === 'work').length, 3);
});

test('团队等待目录期间换绑不会沿用旧工作群或产生模型费用', async t => {
  const { projectId, tools } = await workspaceFixture(t);
  const f = fixture(t, [simple], () => '交付目录', tools);
  f.store.saveGroup({ id: groupId, projectId });
  const delayed = Promise.withResolvers();
  const lookup = t.mock.method(fs.promises, 'realpath', () => delayed.promise);
  const pending = f.run();
  assert.equal(f.orchestrator.hasActiveRunForGroup(groupId), true);
  assert.equal(lookup.mock.callCount(), 1);
  f.store.saveGroup({ id: groupId, projectId: 'default' });
  delayed.resolve(tools.projectStore.listProjects()[0].path);
  await assert.rejects(pending, /工作群已变化/);
  assert.equal(f.orchestrator.hasActiveRunForGroup(groupId), false);
  assert.deepEqual(f.store.listMessages(groupId), []);
  assert.equal(f.requests.length, 0);
  assert.equal(f.usageStore.totals().calls, 0);
});

test('步骤完成后暂停并重启，原任务按依赖继续，不重复规划、写入或计算额度', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const sequence = [tool('fs.write', { path: 'result.txt', content: 'first' }), tool('fs.read', { path: file }), '已落盘'];
  const f = fixture(t, [{ ...simple, acceptance: { files: [file] } },
    { agentId: reviewer, task: '复核', dependsOn: [0] }], call => {
    if (call.kind === 'summary') return '最终结果';
    if (call.model === 'strong') {
      assert.match(JSON.stringify(call.messages), /已落盘/);
      assert.doesNotMatch(JSON.stringify(call.messages), /另一个目标/);
      return '复核完成';
    }
    if (sequence.length === 3) assert.equal(f.orchestrator.pause(f.latest().id).ok, true);
    return sequence.shift();
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.run({}, { runCostLimit: 1 });
  assert.ok(paused.paused, paused.error);
  assert.deepEqual(f.latest().steps.map(s => s.status), ['completed', 'queued']);
  assert.equal(f.requests.length, 4);
  const reopened = new TeamStore(f.store.filePath, f.usageStore);
  f.orchestrator.store = reopened;
  reopened.appendMessage(groupId, { role: 'user', content: '另一个目标' });
  fs.writeFileSync(file, 'changed');
  await assert.rejects(f.orchestrator.resume(paused.runId), /已变化/);
  assert.equal(reopened.snapshot().runs[0].status, 'paused');
  assert.equal(f.requests.length, 4);
  fs.writeFileSync(file, 'first');
  const resume = f.orchestrator.resume(paused.runId);
  await assert.rejects(f.orchestrator.resume(paused.runId), /重复/);
  const result = await resume;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.runId, paused.runId);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'work', 'work', 'work', 'summary']);
  const run = reopened.snapshot().runs[0];
  assert.equal(run.runCostLimit, 1);
  assert.equal(run.usage.calls, 6);
  assert.equal(run.usage.cost, f.usageStore.totals().cost);
  assert.equal(reopened.listMessages(groupId).filter(m => m.runId === run.id && m.role === 'user').length, 1);
  assert.equal(reopened.listMessages(groupId).filter(m => m.kind === 'agent-result').length, 2);
  assert.equal(reopened.data.checkpoints[run.id], undefined);
  await assert.rejects(f.orchestrator.resume(run.id), /未暂停/);
});

test('暂停保留预算、授权范围和分工，拒绝目录替换、成员变化和账本回退', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const f = fixture(t, [simple], () => '完成', tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.orchestrator.start({ groupId, text, runCostLimit: 1 }, (type, data) => {
    if (type === 'plan-ready') f.orchestrator.pause(data.runId);
  });
  assert.equal(result.paused, true);
  assert.equal(f.requests.length, 1);
  const dir = path.dirname(file);
  fs.renameSync(dir, dir + '-original');
  fs.mkdirSync(dir);
  await assert.rejects(f.orchestrator.resume(result.runId), /替换/);
  fs.rmdirSync(dir);
  fs.renameSync(dir + '-original', dir);
  const original = f.store.getAgent(writer).model;
  f.store.getAgent(writer).model = 'other';
  await assert.rejects(f.orchestrator.resume(result.runId), /成员配置/);
  f.store.getAgent(writer).model = original;
  const record = f.usageStore.data.records.pop();
  await assert.rejects(f.orchestrator.resume(result.runId), /账本/);
  f.usageStore.data.records.push(record);
  assert.equal(f.requests.length, 1);
  f.store.saveGroup({ id: groupId, runCostLimit: 0.073 });
  const blocked = await f.orchestrator.resume(result.runId);
  assert.match(blocked.error, /本次任务上限/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.latest().usage.calls, 1);
});

test('恢复核对期间收紧预算或修改权限，保持暂停且不发出模型请求', async t => {
  const { tools, projectId } = await workspaceFixture(t);
  const f = fixture(t, [simple], () => '完成', tools);
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.orchestrator.start({ groupId, text }, (type, data) => {
    if (type === 'plan-ready') f.orchestrator.pause(data.runId);
  });
  const resume = f.orchestrator.resume(paused.runId);
  f.store.saveGroup({ id: groupId, runCostLimit: 0.073 });
  await assert.rejects(resume, /费用上限已变化/);
  tools.fileTools.permissions.store.setLevel('sandbox');
  await assert.rejects(f.orchestrator.resume(paused.runId), /权限/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.latest().status, 'paused');
});

test('并行暂停等在途成员完成，再继续时只进行最终汇总', async t => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = fixture(t, [simple, { ...simple, task: '另一项' }], async (call, requests) => {
    if (call.kind === 'summary') return '汇总完成';
    if (requests.length === 3) started.resolve();
    await gate.promise;
    return '已完成';
  });
  const running = f.run();
  await started.promise;
  const id = f.latest().id;
  assert.equal(f.orchestrator.pause(id).ok, true);
  assert.equal(f.latest().pauseRequested, true);
  gate.resolve();
  assert.ok((await running).paused);
  assert.equal(f.latest().steps.filter(step => step.status === 'completed').length, 2);
  assert.equal((await f.orchestrator.resume(id)).ok, true);
  assert.deepEqual(f.requests.map(item => item.kind), ['plan', 'work', 'work', 'summary']);
});

test('进程在步骤边界退出可恢复，已经派发的步骤不会自动重放', async t => {
  const f = fixture(t, [simple], () => '完成');
  const boundary = f.store.filePath + '.boundary';
  const pending = f.store.filePath + '.pending';
  const paused = await f.orchestrator.start({ groupId, text }, (type, data) => {
    if (type === 'plan-ready') fs.copyFileSync(f.store.filePath, boundary);
    if (type === 'run-usage' && data.usage.calls === 2) {
      f.store.persistNow();
      fs.copyFileSync(f.store.filePath, pending);
    }
  });
  assert.ok(paused.ok);
  const safe = new TeamStore(boundary);
  assert.equal(safe.snapshot().runs[0].status, 'paused');
  assert.equal(safe.snapshot().runs[0].steps[0].status, 'queued');
  const interrupted = new TeamStore(pending);
  assert.equal(interrupted.snapshot().runs[0].status, 'failed');
  assert.equal(interrupted.snapshot().runs[0].steps[0].errorCategory, 'interrupted');
  assert.equal(interrupted.data.checkpoints[paused.runId], undefined);
});

test('进程在写入、命令和外部调用期间退出，磁盘记录只含操作元数据，重启不重放', async t => {
  const sentinel = 'PRIVATE_TOOL_PAYLOAD';
  const sequence = [
    tool('fs.write', { path: 'docs/output.txt', content: sentinel }),
    tool('shell.exec', { command: 'echo ' + sentinel }),
    tool('mcp.call', { server: 'offline', tool: 'publish', arguments: { value: sentinel } }),
    '已交付'
  ];
  const snapshots = [];
  const during = result => {
    const snapshot = f.store.filePath + '.' + snapshots.length;
    fs.copyFileSync(f.store.filePath, snapshot);
    snapshots.push(snapshot);
    return result;
  };
  const f = fixture(t, [simple, { agentId: reviewer, task: '复核', dependsOn: [0] }],
    () => sequence.shift() || '已完成', {
      fileTools: {
        writeText: async path => during({ path }),
        readText: async path => ({ path, content: sentinel })
      },
      commandTools: { execute: async () => during({ code: 0, stdout: sentinel }) },
      mcpManager: { callTool: async () => during({ ok: true, value: sentinel }) }
    });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.equal(snapshots.length, 3);
  for (const [i, file] of snapshots.entries()) {
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /PRIVATE_TOOL_PAYLOAD/);
    const reopened = new TeamStore(file);
    const run = reopened.snapshot().runs[0];
    assert.equal(run.interruptedPhase, 'running');
    assert.equal(run.steps[1].status, 'skipped');
    const calls = run.steps[0].toolCalls;
    assert.equal(calls.length, i + 1);
    assert.equal(calls[0].path, 'docs/output.txt');
    assert.equal(calls[i].status, 'interrupted');
    assert.equal(calls[i].uncertain, true);
    assert.ok(calls.slice(0, i).every(call => call.status === 'completed' && !call.uncertain));
    if (i === 2) assert.equal(calls[1].exitCode, 0);
    assert.equal(reopened.data.checkpoints[run.id], undefined);
    assert.deepEqual(new TeamStore(file).snapshot().runs[0], run);
  }
});

test('最新规划、评审、汇总和最终交付均在下一次模型调用前落盘', async t => {
  const snapshots = {};
  const capture = phase => {
    const file = f.store.filePath + '.' + phase;
    fs.copyFileSync(f.store.filePath, file);
    snapshots[phase] = new TeamStore(file).snapshot().runs[0];
  };
  const f = fixture(t, [strict, { agentId: reviewer, task: '复核', dependsOn: [0] }], call => {
    if (call.kind === 'review') {
      capture('review');
      return review(true);
    }
    if (call.kind === 'summary') capture('summary');
    else if (call.messages[0].content.includes('提取值得长期复用')) {
      capture('memory');
      return '{"memories":[]}';
    }
    return '已完成';
  }, { memoryStore: { data: {}, search: () => [], touch() {}, addMany() {} } });
  const result = await f.orchestrator.start({ groupId, text: '记住这个项目的核心要求' }, type => {
    if (type === 'run-started') capture('planning');
  });
  assert.ok(result.ok, result.error);
  assert.equal(snapshots.planning.interruptedPhase, 'planning');
  assert.equal(snapshots.review.steps[0].interruptedPhase, 'review');
  assert.equal(snapshots.review.steps[0].verification.status, 'unverified');
  assert.equal(snapshots.summary.interruptedPhase, 'synthesizing');
  assert.ok(snapshots.summary.steps.every(step => step.status === 'completed'));
  assert.equal(snapshots.memory.status, 'completed');
  assert.equal(snapshots.memory.finalMessageId, f.latest().finalMessageId);
});

test('外部调用结果未知时阻止重试与下游派发，明确拒绝的操作不标为待核实', async t => {
  for (const code of ['user_denied', 'mcp_policy_denied', 'tool_execution_failed']) {
    let calls = 0;
    const f = fixture(t, [simple, { agentId: reviewer, task: '复核', dependsOn: [0] }],
      () => tool('mcp.call', { server: 'offline', tool: 'publish' }), {
        mcpManager: { callTool: async () => {
          calls++;
          throw Object.assign(new Error('未获取结果'), { code });
        } }
      });
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.equal(calls, 1);
    assert.equal(f.requests.length, 2);
    assert.equal(Boolean(f.latest().steps[0].toolCalls[0].uncertain), code === 'tool_execution_failed');
    assert.equal(f.latest().steps[1].status, 'skipped');
  }
});

test('恢复后重新授权并保留原文件的写入归属', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const permissions = tools.fileTools.permissions;
  const authorize = permissions.authorize.bind(permissions);
  const scopes = new Set();
  permissions.authorize = request => {
    scopes.add(request.context.taskId);
    return authorize(request);
  };
  const sequence = [tool('fs.write', { path: 'result.txt', content: 'first' }), '已保存',
    tool('fs.write', { path: file, content: 'second' })];
  const f = fixture(t, [simple, { agentId: reviewer, task: '复核', dependsOn: [0] }], () => {
    if (sequence.length === 3) f.orchestrator.pause(f.latest().id);
    return sequence.shift();
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.run();
  assert.deepEqual([...scopes], [paused.runId]);
  const result = await f.orchestrator.resume(paused.runId);
  assert.equal(result.partial, true, result.error);
  assert.equal(scopes.size, 2);
  assert.equal(f.latest().steps[1].toolCalls[0].code, 'write_conflict');
  assert.equal(fs.readFileSync(file, 'utf8'), 'first');
});

test('恢复后汇总期间原文件被修改，撤回已完成状态并阻止交付', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const sequence = [tool('fs.write', { path: file, content: 'first' }), '已保存', '复核完成'];
  const f = fixture(t, [simple, { agentId: reviewer, task: '复核', dependsOn: [0] }], call => {
    if (sequence.length === 3) f.orchestrator.pause(f.latest().id);
    if (call.kind !== 'summary') return sequence.shift();
    fs.writeFileSync(file, 'changed');
    return '过时的结果';
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.run();
  const result = await f.orchestrator.resume(paused.runId);
  assert.match(result.error, /文件已变化/);
  assert.equal(f.latest().steps[0].verification.status, 'unverified');
  assert.equal(f.latest().steps[0].status, 'failed');
  assert.ok(!f.store.listMessages(groupId).some(m => m.kind === 'final-answer'));
});

test('等待暂停时停止任务，清除检查点且不允许继续', async t => {
  const f = fixture(t, [simple], () => {
    const id = f.latest().id;
    f.orchestrator.pause(id);
    f.orchestrator.cancel(id);
    return '已取消';
  });
  const result = await f.run();
  assert.ok(result.canceled);
  assert.equal(f.store.data.checkpoints[result.runId], undefined);
  await assert.rejects(f.orchestrator.resume(result.runId), /未暂停/);
});

test('命令超时后停止该步骤，不再请求模型或生成可恢复检查点', async t => {
  const sequence = [tool('shell.exec', { command: 'node -v', cwd: process.cwd() }), '完成'];
  const f = fixture(t, [simple], () => {
    if (sequence.length === 2) f.orchestrator.pause(f.latest().id);
    return sequence.shift();
  }, { commandTools: { execute: async () => ({ ok: false, code: null, timedOut: true }) } });
  const result = await f.run();
  assert.equal(f.latest().steps[0].toolCalls[0].uncertain, true);
  assert.equal(f.latest().steps[0].toolCalls[0].timedOut, true);
  assert.equal(f.requests.length, 2);
  assert.match(result.error, /未核实/);
  assert.equal(f.store.data.checkpoints[result.runId], undefined);
});

const testStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async data => Buffer.from(data),
  decryptStringAsync: async data => ({ result: data.toString() })
};

async function pauseAfterDecision(t, { storage = testStorage, secondQuestion } = {}) {
  const { tools } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  const question = { question: '导出报告版式？', options: ['单栏', '双栏'] };
  const prompts = [];
  permissions.on('request', request => {
    prompts.push(request);
    permissions.resolveHead(request.id, { approved: true, answer: '排版约定-' + prompts.length });
  });
  const tasks = [simple, { agentId: reviewer, task: '复核', dependsOn: [0] }];
  const f = fixture(t, tasks, call => {
    if (call.kind === 'summary') return '最终交付';
    if (call.messages.length === 2) {
      return tool('user.ask', call.model === 'strong' && secondQuestion ? secondQuestion : question);
    }
    if (call.model === 'cheap') f.orchestrator.pause(f.latest().id);
    return '完成';
  }, tools);
  f.store.storage = storage;
  const paused = await f.run();
  return { ...f, paused, prompts, permissions };
}

const layoutQuestion = subject => tool('user.ask', {
  subject, question: '用哪种版式？', options: ['单栏', '双栏']
});

test('决定更新保留成员系统说明、任务、依赖和子任务的完整前缀', () => {
  const input = {
    agent: { systemPrompt: '负责排版' }, goal: '准备手册', task: '合并正文与附录',
    previousOutputs: [{ agentName: '作者', content: '正文原文' }], childOutput: { content: '附录原文' }
  };
  const [system, base] = buildAgentMessages(input);
  assert.match(base.content, /正文原文[\s\S]*附录原文/);
  for (const decisionContext of ['排版选择一', '排版选择二']) {
    const [role, message] = buildAgentMessages({ ...input, decisionContext });
    assert.deepEqual(role, system);
    assert.equal(message.content, base.content + '\n\n' + decisionContext);
  }
});

test('首次验收与返工只沿用本步确认的偏好，同题多次使用只传一份', async t => {
  const { tools } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  const prompts = [];
  permissions.on('request', request => {
    prompts.push(request.subject);
    permissions.resolveHead(request.id, { approved: true, answer: '选定-' + request.subject });
  });
  const queue = [layoutQuestion('附录'), '独立成果', layoutQuestion('正文'), layoutQuestion('正文'),
    '初稿', rejected, '修订稿', accepted, '最终交付'];
  const f = fixture(t, [{ agentId: engineer, task: '附录' }, strict], () => queue.shift(),
    { ...tools, maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(prompts, ['附录', '正文']);
  const reviews = f.requests.filter(c => c.kind === 'review');
  const work = f.requests.filter(c => c.kind === 'work' && c.model === 'cheap');
  assert.equal(reviews.length, 2);
  assert.equal(work.length, 4);
  assert.doesNotMatch(JSON.stringify(work[0].messages), /选定-/);
  for (const { messages } of [reviews[0], work.at(-1), reviews[1]]) {
    assert.doesNotMatch(messages[0].content, /选定-/);
    assert.equal(messages[1].content.split('选定-正文').length, 2);
    assert.match(messages[1].content, /不授予操作权限/);
    assert.doesNotMatch(JSON.stringify(messages), /选定-附录|单栏|双栏/);
  }
  assert.doesNotMatch(JSON.stringify([f.events, f.latest()]), /选定-/);
});

test('决定对象只在团队提问中启用，拒绝空值、非法控制符和多余参数', () => {
  const team = { allowTeamAsk: true };
  assert.ok(extractToolAction(layoutQuestion('正文')).invalid);
  for (const subject of [null, 1, {}, [], '  ', '文'.repeat(81), '正文\n附录', '正文\u202e']) {
    assert.ok(extractToolAction(layoutQuestion(subject), team).invalid);
  }
  assert.ok(extractToolAction(tool('user.ask', {
    question: '选版', options: ['A', 'B'], subject: '正文', scope: '共享'
  }), team).invalid);
  assert.equal(extractToolAction(layoutQuestion(' Cafe\u0301 '), team).args.subject, 'Café');
  assert.equal(extractToolAction(layoutQuestion('文'.repeat(80)), team).invalid, null);
});

test('决定对象隔离并发同名问题，同一对象只弹一次且只返回本题答案', async t => {
  const { tools } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  const prompts = [];
  const tasks = [simple, { agentId: engineer, task: '另行撰写' }, { agentId: reviewer, task: '独立核对' }];
  const f = fixture(t, tasks, call => {
    if (call.kind === 'summary') return '完成';
    if (call.messages.length > 2) return '已确认';
    return layoutQuestion({ cheap: '正文章节', normal: '附录表格', strong: ' 正文章节 ' }[call.model]);
  }, tools);
  const batches = [];
  permissions.on('request', request => {
    prompts.push(request.subject);
    if (prompts.length !== 1) return;
    setImmediate(() => {
      const { questionCount, requests } = permissions.pendingSnapshot();
      batches.push(questionCount);
      permissions.resolveHead(requests[0].id, { approved: true,
        replies: requests.map(({ id, subject }) => ({ id, answer: '选定-' + subject })) });
    });
  });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(batches, [2]);
  assert.deepEqual(prompts.sort(), ['正文章节', '附录表格'].sort());
  const replies = f.requests.filter(c => c.kind === 'work' && c.messages.length > 2);
  assert.equal(replies.length, 3);
  for (const call of replies) {
    const response = call.messages.at(-1).content;
    const subject = call.model === 'normal' ? '附录表格' : '正文章节';
    assert.ok(response.includes('"subject": "' + subject + '"'));
    assert.ok(response.includes('选定-' + subject));
    assert.ok(!response.includes(subject === '正文章节' ? '附录表格' : '正文章节'));
  }
  const ids = f.latest().steps.map(s => s.toolCalls[0].decisionId);
  assert.equal(ids[0], ids[2]);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(permissions.runGrants.size + permissions.sessionGrants.size, 0);
});

test('决定对象与全任务同名问题分开，压缩摘要保留对象和回答', async t => {
  const { tools } = await workspaceFixture(t);
  const { summarizeCompletedRound } = require('../src/main/services/tool-context');
  const { permissions } = tools.fileTools;
  const prompts = [];
  permissions.on('request', request => {
    prompts.push(request.subject);
    permissions.resolveHead(request.id, { approved: true, choice: prompts.length - 1 });
  });
  const queue = [layoutQuestion(), layoutQuestion('附录'), layoutQuestion('附录'), layoutQuestion(), '已确认'];
  const f = fixture(t, [simple], () => queue.shift(), tools);
  assert.ok((await f.run()).ok);
  assert.deepEqual(prompts, [undefined, '附录']);
  assert.deepEqual(f.latest().steps[0].toolCalls.map(c => c.decisionId), [1, 2, 2, 1]);
  const observation = { ok: true, subject: '附录', question: '用哪种版式？', answer: '双栏' };
  const summary = summarizeCompletedRound({ record: { action: 'user.ask', status: 'completed', observation } }, 0);
  assert.deepEqual(summary.decision, { subject: '附录', question: '用哪种版式？', answer: '双栏' });
});

test('决定对象跨重启修订只重做正文，独立附录原答案和验收仍有效', async t => {
  const { tools } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  const prompts = [];
  permissions.on('request', request => {
    prompts.push(request.subject);
    permissions.resolveHead(request.id, { approved: true, answer: '旧决定-' + request.subject });
  });
  const queue = [layoutQuestion('正文对象'), '旧稿', layoutQuestion('附录对象'), '附录定稿'];
  const f = fixture(t, [simple, { agentId: engineer, task: '附录工作', acceptance: { review: '内容明确' } },
    { agentId: reviewer, task: '校验', dependsOn: [0, 1] }], call => {
    if (call.kind === 'review') return JSON.stringify({ passed: true, feedback: '合格' });
    const next = queue.shift();
    if (next === '附录定稿') f.orchestrator.pause(f.latest().id);
    return next;
  }, { ...tools, maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const { runId, paused, error } = await f.run();
  assert.ok(paused, error);
  const checkpoint = () => f.store.data.checkpoints[runId].state;
  assert.equal(checkpoint().version, 4);
  assert.equal(checkpoint().decisions.length, 2);
  const original = checkpoint().decisions[1];
  const preview = await f.orchestrator.previewDecision(runId, 1);
  assert.equal(preview.subject, '正文对象');
  assert.deepEqual(preview.steps.map(s => s.kind), ['direct', 'other', 'downstream']);
  const change = await f.orchestrator.reviseDecision({
    runId, id: 1, checkpointKey: preview.checkpointKey, answer: '新版正文选择'
  });
  assert.deepEqual(change.requeued, [0]);
  assert.equal(checkpoint().version, 4);
  assert.equal(checkpoint().decisions[1], original);
  assert.equal(f.latest().steps[1].verification.status, 'passed');
  assert.doesNotMatch(JSON.stringify([f.events, f.latest()]), /正文对象|附录对象|旧决定|新版正文选择/);
  assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /正文对象|附录对象|旧决定|新版正文选择/);
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  const appendix = await f.orchestrator.previewDecision(runId, 2);
  assert.equal(appendix.subject, '附录对象');
  assert.equal(appendix.answer, '旧决定-附录对象');
  const before = f.requests.length;
  queue.push('新版定稿', layoutQuestion('附录对象'), layoutQuestion('正文对象'), '通过', '交付');
  const result = await f.orchestrator.resume(runId);
  assert.ok(result.ok, result.error);
  assert.deepEqual(prompts, ['正文对象', '附录对象']);
  const next = f.requests.slice(before);
  assert.deepEqual(next.map(c => c.model), ['cheap', 'strong', 'strong', 'strong', 'lead']);
  assert.match(JSON.stringify(next[0].messages), /正文对象.*新版正文选择/);
  assert.doesNotMatch(JSON.stringify(next[0].messages), /附录对象|旧决定/);
  assert.match(next[2].messages.at(-1).content, /旧决定-附录对象/);
  assert.match(next[3].messages.at(-1).content, /新版正文选择/);
  assert.deepEqual(reopened.snapshot().runs[0].steps[2].toolCalls.map(c => c.decisionId), [2, 1]);
  reopened.finalize();
});

test('旧检查点中的全任务回答不能匹配带对象的新问题', async t => {
  const f = await pauseAfterDecision(t, {
    secondQuestion: { subject: '附录', question: '导出报告版式？', options: ['单栏', '双栏'] }
  });
  const result = await f.orchestrator.resume(f.paused.runId);
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.prompts.map(r => r.subject), [undefined, '附录']);
  assert.equal(f.latest().steps[1].toolCalls[0].decisionId, 2);
});

test('旧检查点不能将无法验证的决定对象静默降为全任务回答', async t => {
  const f = await pauseAfterDecision(t);
  const count = f.requests.length;
  f.store.storage = { ...testStorage, decryptStringAsync: async bytes => ({
    result: JSON.stringify({ ...JSON.parse(bytes.toString()), subject: '正文' })
  }) };
  await assert.rejects(f.orchestrator.resume(f.paused.runId), /团队决定/);
  assert.equal(f.latest().status, 'paused');
  assert.equal(f.requests.length, count);
});

test('系统保护的团队决定可跨重启复用，轨迹只记录编号和来源，交付后清理', async t => {
  const f = await pauseAfterDecision(t);
  const { runId } = f.paused;
  assert.ok(f.paused.paused, f.paused.error);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.store.data.checkpoints[runId].state.version, 2);
  assert.equal(f.store.data.checkpoints[runId].state.decisions.length, 1);
  assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /排版约定|导出报告版式|单栏/);
  assert.doesNotMatch(JSON.stringify([f.events, f.latest()]), /排版约定|导出报告版式|单栏|encrypted/);
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  assert.equal(f.permissions.resolveHead(f.prompts[0].id, { approved: true, choice: 0 }).ok, false);
  const result = await f.orchestrator.resume(runId);
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'cheap', 'strong', 'strong', 'lead']);
  assert.equal(f.prompts.length, 1);
  assert.doesNotMatch(JSON.stringify(f.requests[3].messages), /排版约定/);
  assert.match(f.requests[4].messages.at(-1).content, /排版约定-1/);
  const [first, second] = reopened.snapshot().runs[0].steps;
  assert.equal(first.toolCalls[0].decisionId, 1);
  assert.equal(second.toolCalls[0].decisionId, 1);
  assert.equal(second.toolCalls[0].reusedFrom, 0);
  assert.equal(f.permissions.runGrants.size + f.permissions.sessionGrants.size, 0);
  assert.equal(JSON.parse(fs.readFileSync(f.store.filePath)).checkpoints[runId], undefined);
  reopened.finalize();
});

test('暂停预览沿实际咨询、跨步骤读取和计划依赖追踪影响，保留独立分支', async t => {
  const { tools, projectId, file } = await workspaceFixture(t);
  const tasks = [
    { ...simple, task: '正文' },
    { agentId: engineer, task: '附录' },
    { agentId: reviewer, task: '咨询正文作者' },
    { agentId: engineer, task: '读回正文' },
    { agentId: reviewer, task: '确认格式' },
    { agentId: lead, task: '汇合', dependsOn: [2, 3] },
    { agentId: engineer, task: '复测', dependsOn: [5] },
    { agentId: writer, task: '附录校对', dependsOn: [1] }
  ];
  const question = tool('user.ask', { question: '正文排版？', options: ['单栏', '双栏'] });
  const queue = [question, tool('fs.write', { path: 'result.txt', content: 'ok' }), '正文完成',
    '附录完成', ask(writer, '请提供依据'), '咨询完成', tool('fs.read', { path: file }), '核对完成', question, '格式已核对'];
  const f = fixture(t, tasks, call => {
    if (call.kind === 'consult') return '已提供依据';
    if (queue.length === 1) f.orchestrator.pause(f.latest().id);
    return queue.shift();
  }, { ...tools, maxParallelAgents: 1 });
  f.store.saveGroup({ id: groupId, projectId });
  f.store.storage = testStorage;
  tools.fileTools.permissions.on('request', request => {
    tools.fileTools.permissions.resolveHead(request.id, { approved: true, choice: 1 });
  });
  const result = await f.run();
  assert.ok(result.paused, result.error);
  const before = JSON.stringify([f.store.data, f.events, f.requests]);
  const preview = await f.orchestrator.previewDecision(result.runId, 1);
  assert.equal(preview.answer, '双栏');
  assert.equal(preview.question, '正文排版？');
  assert.equal(preview.stepIndex, 0);
  assert.deepEqual(preview.steps.map(s => s.kind), [
    'direct', 'other', 'downstream', 'downstream', 'direct', 'downstream', 'downstream', 'other'
  ]);
  assert.deepEqual(preview.steps.filter(s => s.via).map(s => [s.from, s.via]),
    [[0, 'consult'], [0, 'file'], [2, 'plan'], [5, 'plan']]);
  assert.deepEqual(preview.steps.filter(s => s.effects.length).map(s => [s.index, s.effects]), [[0, ['fs.write']]]);
  assert.doesNotMatch(JSON.stringify(preview), /result.txt|已提供依据|单栏|密钥/);
  assert.match(preview.blocked, /文件/);
  await assert.rejects(f.orchestrator.reviseDecision({
    runId: result.runId, id: 1, checkpointKey: preview.checkpointKey, answer: '单栏'
  }), /文件/);
  assert.equal(JSON.stringify([f.store.data, f.events, f.requests]), before);
  assert.equal(fs.readFileSync(file, 'utf8'), 'ok');
});

test('决定影响范围不依赖步骤顺序，直接复用优先，不跟随失败咨询或重复路径', () => {
  const { decisionImpact } = require('../src/main/team/decisions');
  const use = { action: 'user.ask', status: 'completed', decisionId: 1 };
  const steps = [
    { index: 0, dependsOn: [3, 1], toolCalls: [] },
    { index: 1, dependsOn: [2], toolCalls: [{ ...use, reusedFrom: 2 }] },
    { index: 2, toolCalls: [use, use] },
    { index: 3, dependsOn: [2], toolCalls: [
      { action: 'shell.exec', status: 'failed', exitCode: 1 }, { action: 'shell.exec', status: 'completed' },
      { action: 'fs.write', status: 'failed', code: 'user_denied' }, { action: 'mcp.call', status: 'completed' }
    ] },
    { index: 4, toolCalls: [{ action: 'team.ask', status: 'failed', sourceSteps: [2] }, { ...use, decisionId: 2 }] }
  ];
  const preview = decisionImpact(steps, 1);
  assert.deepEqual(preview.map(s => s.kind), ['downstream', 'direct', 'direct', 'downstream', 'other']);
  assert.equal(preview[0].from, 1);
  assert.equal(preview[3].from, 2);
  assert.deepEqual(preview[3].effects, ['shell.exec', 'mcp.call']);
});

test('预览只解密所选决定，拒绝无效编号和过期的任务状态', async t => {
  const f = await pauseAfterDecision(t);
  const { runId } = f.paused;
  const preview = id => f.orchestrator.previewDecision(runId, id);
  let reads = 0;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.store.storage = { ...testStorage, decryptStringAsync: async bytes => {
    reads++;
    started.resolve();
    await release.promise;
    return testStorage.decryptStringAsync(bytes);
  } };
  for (const id of [0, -1, 1.1, '1', 2, null]) await assert.rejects(preview(id), /找不到/);
  assert.equal(reads, 0);
  const pending = preview(1);
  await started.promise;
  f.store.deleteRun(runId);
  release.resolve();
  await assert.rejects(pending, /状态已变化/);
  await assert.rejects(preview(1), /已暂停/);
  assert.equal(reads, 1);
});

test('预览无法解密时保持暂停，恢复交付后不能再查看', async t => {
  const f = await pauseAfterDecision(t);
  const { runId } = f.paused;
  f.store.storage = null;
  await assert.rejects(f.orchestrator.previewDecision(runId, 1), /团队决定/);
  assert.equal(f.latest().status, 'paused');
  f.store.storage = testStorage;
  assert.ok((await f.orchestrator.resume(runId)).ok);
  await assert.rejects(f.orchestrator.previewDecision(runId, 1), /已暂停/);
});

test('修订决定后只重做正文与下游，重启沿用原验收、模型、工具轮数和费用', async t => {
  const { tools } = await workspaceFixture(t);
  let prompts = 0;
  tools.fileTools.permissions.on('request', request => {
    prompts++;
    tools.fileTools.permissions.resolveHead(request.id, { approved: true, choice: 0 });
  });
  const tasks = [
    { ...strict, task: '正文', acceptance: { review: '核实正文的栏目数' } },
    { ...strict, agentId: engineer, task: '附录' },
    { agentId: reviewer, task: '引用正文', dependsOn: [0] }
  ];
  const askLayout = tool('user.ask', { question: '正文版式？', options: ['单栏', '双栏'] });
  let revised = false;
  const f = fixture(t, tasks, call => {
    if (call.kind === 'review') return review(true);
    if (call.kind === 'summary') return '交付新稿';
    if (call.model === 'normal') return '独立附录';
    if (call.model === 'cheap') {
      if (revised) return '新版正文';
      return call.messages.length === 2 ? askLayout : '旧版正文';
    }
    if (!revised) f.orchestrator.pause(f.latest().id);
    return revised ? '新版引用' : '旧版引用';
  }, { ...tools, maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const paused = await f.run({}, { runCostLimit: 2 });
  assert.ok(paused.paused, paused.error);
  const { runId } = paused;
  const before = structuredClone(f.latest());
  const count = f.requests.length;
  const preview = await f.orchestrator.previewDecision(runId, 1);
  assert.equal(preview.redoCount, 2);
  assert.equal(preview.version, 1);
  assert.deepEqual(preview.options, ['单栏', '双栏']);
  assert.equal(preview.blocked, null);
  const edit = { runId, id: 1, checkpointKey: preview.checkpointKey, answer: '双栏' };
  assert.deepEqual(await f.orchestrator.reviseDecision(edit), { version: 2, requeued: [0, 2] });
  await assert.rejects(f.orchestrator.reviseDecision(edit), /已变化/);
  const updated = f.latest();
  assert.equal(updated.status, 'paused');
  assert.deepEqual(updated.steps.map(step => step.status), ['queued', 'completed', 'queued']);
  assert.deepEqual(updated.steps[1], before.steps[1]);
  assert.equal(updated.steps[0].verification, undefined);
  assert.equal(updated.steps[0].content, '');
  assert.equal(updated.steps[0].messageId, undefined);
  assert.deepEqual(updated.usage, before.usage);
  assert.equal(updated.runCostLimit, before.runCostLimit);
  assert.equal(f.requests.length, count);
  assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /正文版式|双栏|核实正文的栏目数/);
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  const saved = await f.orchestrator.previewDecision(runId, 1);
  assert.equal(saved.answer, '双栏');
  assert.equal(saved.version, 2);
  revised = true;
  const result = await f.orchestrator.resume(runId);
  assert.ok(result.ok, result.error);
  const next = f.requests.slice(count);
  assert.deepEqual(next.map(c => [c.model, c.kind]), [['cheap', 'work'], ['lead', 'review'], ['strong', 'work'], ['lead', 'summary']]);
  assert.match(JSON.stringify(next[0].messages), /双栏/);
  assert.match(JSON.stringify(next[1].messages), /核实正文的栏目数/);
  assert.match(JSON.stringify(next[1].messages), /双栏/);
  assert.match(JSON.stringify(next[2].messages), /新版正文/);
  assert.match(JSON.stringify(next[3].messages), /新版正文.*独立附录.*新版引用/);
  assert.doesNotMatch(JSON.stringify(next), /旧版正文|旧版引用|单栏/);
  for (const request of next.slice(0, 2)) {
    assert.equal(request.messages[1].content.split('双栏').length, 2);
  }
  const run = reopened.snapshot().runs[0];
  assert.equal(run.usage.calls, before.usage.calls + 4);
  assert.equal(run.steps[0].verification.status, 'passed');
  assert.equal(run.steps[0].toolRounds, before.steps[0].toolRounds);
  assert.equal(prompts, 1);
  assert.equal(reopened.data.checkpoints[runId], undefined);
  const thread = reopened.listMessages(groupId).filter(m => m.stepIndex === 0);
  assert.deepEqual(thread.map(m => [m.content, m.stepRevision]), [['旧版正文', undefined], ['新版正文', 1]]);
  await f.orchestrator.chatWithAgent({ groupId, agentId: writer, runId, stepIndex: 0, text: '复述正文' });
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).messages), /旧版正文/);
  assert.match(JSON.stringify(f.requests.at(-1).messages), /新版正文/);
  reopened.finalize();
});

test('修订时等待咨询来源重新通过评审，评审失败不再派发引用者', async t => {
  const { tools } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  permissions.on('request', request => permissions.resolveHead(request.id, { approved: true, choice: 0 }));
  let revised = false;
  const f = fixture(t, [strict, { agentId: engineer, task: '咨询版本依据' }], call => {
    if (call.kind === 'review') return revised ? '无效评审' : review(true);
    if (call.kind === 'consult') return '版本依据';
    if (call.model === 'cheap') {
      return revised || call.messages.length > 2 ? '正文结果' :
        tool('user.ask', { question: '选用哪个版本？', options: ['初版', '次版'] });
    }
    if (call.messages.length === 2) return ask(writer, '给出版本依据');
    f.orchestrator.pause(f.latest().id);
    return '核对完成';
  }, { ...tools, maxParallelAgents: 1 });
  f.store.storage = testStorage;
  const { runId } = await f.run();
  const { checkpointKey } = await f.orchestrator.previewDecision(runId, 1);
  const edit = await f.orchestrator.reviseDecision({ runId, id: 1, checkpointKey, answer: '次版' });
  assert.deepEqual(edit.requeued, [0, 1]);
  revised = true;
  f.orchestrator.maxParallelAgents = 4;
  const count = f.requests.length;
  assert.equal((await f.orchestrator.resume(runId)).ok, false);
  assert.deepEqual(f.requests.slice(count).map(r => r.kind), ['work', 'review']);
  assert.equal(f.latest().steps[1].status, 'skipped');
});

test('决定修订加密期间任务被删除，迟到的写入不会恢复旧检查点', async t => {
  const f = await pauseAfterDecision(t);
  const { runId } = f.paused;
  const { checkpointKey } = await f.orchestrator.previewDecision(runId, 1);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  f.store.storage = { ...testStorage, encryptStringAsync: async data => {
    started.resolve();
    await release.promise;
    return Buffer.from(data);
  } };
  const pending = f.orchestrator.reviseDecision({ runId, id: 1, checkpointKey, answer: '最新版' });
  await started.promise;
  f.store.deleteRun(runId);
  release.resolve();
  await assert.rejects(pending, /状态已变化/);
  assert.equal(f.store.data.checkpoints[runId], undefined);
  assert.equal(f.latest(), undefined);
});

test('修订失败不改变已保存任务，过期或无变化的回答不落盘', async t => {
  const f = await pauseAfterDecision(t);
  const { runId } = f.paused;
  const preview = await f.orchestrator.previewDecision(runId, 1);
  const edit = { runId, id: 1, checkpointKey: preview.checkpointKey, answer: '新版选择' };
  const old = JSON.stringify(f.store.data);
  const bytes = fs.readFileSync(f.store.filePath);
  for (const answer of [null, 3, '', '  ', '文'.repeat(1601), preview.answer]) {
    await assert.rejects(f.orchestrator.reviseDecision({ ...edit, answer }), /回答/);
  }
  await assert.rejects(f.orchestrator.reviseDecision({ ...edit, checkpointKey: '' }), /查看/);
  f.store.storage = { ...testStorage, encryptStringAsync: async () => { throw new Error('offline'); } };
  await assert.rejects(f.orchestrator.reviseDecision(edit), /无法加密/);
  f.store.storage = testStorage;
  const persist = f.store.persistNow;
  f.store.persistNow = () => { throw new Error('磁盘空间不足'); };
  await assert.rejects(f.orchestrator.reviseDecision(edit), /磁盘空间不足/);
  f.store.persistNow = persist;
  assert.equal(JSON.stringify(f.store.data), old);
  assert.deepEqual(fs.readFileSync(f.store.filePath), bytes);
  assert.equal((await f.orchestrator.previewDecision(runId, 1)).answer, preview.answer);
});

test('并发修订只能保存一次，下一次修订使用最新版本且不重复排队', async t => {
  const f = await pauseAfterDecision(t);
  const { runId } = f.paused;
  const preview = await f.orchestrator.previewDecision(runId, 1);
  const submit = (checkpointKey, answer) => f.orchestrator.reviseDecision({ runId, id: 1, checkpointKey, answer });
  const replies = await Promise.allSettled(['新答案A', '新答案B'].map(answer => submit(preview.checkpointKey, answer)));
  assert.equal(replies.filter(item => item.status === 'fulfilled').length, 1);
  const latest = await f.orchestrator.previewDecision(runId, 1);
  assert.equal(latest.version, 2);
  const changed = await submit(latest.checkpointKey, '最终答案');
  assert.deepEqual(changed, { version: 3, requeued: [] });
  assert.equal(f.latest().steps[0].revision, 1);
  assert.equal((await f.orchestrator.previewDecision(runId, 1)).answer, '最终答案');
});

async function pausedReport(t, includeReader = false, original = '单栏正文') {
  const waiting = includeReader === 'waiting' || includeReader === 'mixed';
  const stop = waiting ? delegate() : includeReader ? '初稿已核对' : '初稿完成';
  const { tools, file, projectId } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  permissions.store.setLevel('auto');
  permissions.once('request', request => permissions.resolveHead(request.id, { approved: true, choice: 0 }));
  const read = tool('fs.read', { path: file });
  const write = tool('fs.write', { path: 'result.txt', content: '双栏正文' });
  const assignments = [{ ...simple, acceptance: { files: [file] } }];
  const queue = [tool('user.ask', { question: '报告排版？', options: ['单栏', '双栏'] }),
    tool('fs.write', { path: 'result.txt', content: original }), read, '初稿完成'];
  if (includeReader) {
    assignments.push({ agentId: reviewer, task: '核对正文' });
    queue.push(read);
    if (includeReader === 'mixed') queue.push(ask(engineer, '金额单位？'), '采用千元');
    queue.push(stop);
  }
  const f = fixture(t, assignments, call => {
    const reply = queue.shift();
    if (reply === stop) f.orchestrator.pause(f.latest().id);
    return typeof reply === 'function' ? reply(call) : reply;
  }, { ...tools, maxParallelAgents: 1 });
  f.store.storage = testStorage;
  f.store.saveGroup({ id: groupId, projectId });
  const { runId, paused, error } = await f.run();
  assert.ok(paused, error);
  const preview = await f.orchestrator.previewDecision(runId, 1);
  assert.equal(preview.blocked, null);
  assert.equal(preview.fileCount, 1);
  assert.equal(preview.refreshCount, Number(waiting));
  assert.doesNotMatch(JSON.stringify(preview), /result.txt|单栏正文/);
  const revise = () => f.orchestrator.reviseDecision({ runId, id: 1, checkpointKey: preview.checkpointKey, answer: '双栏' });
  return { ...f, runId, file, queue, read, write, permissions, revise };
}

test('等待中的文件依据在来源验收后重新读回，只把新版交给原成员', async t => {
  const f = await pausedReport(t, 'waiting');
  const count = f.requests.length;
  assert.deepEqual((await f.revise()).requeued, [0]);
  f.queue.push(f.read, f.write, f.read, '新版已保存', '子步骤', accepted, '复核新版', '交付');
  const result = await f.orchestrator.resume(f.runId);
  assert.ok(result.ok, result.error);
  const calls = f.requests.slice(count);
  assert.equal(calls.length, 8);
  assert.match(JSON.stringify(calls[6].messages), /双栏正文/);
  assert.doesNotMatch(JSON.stringify(calls[6].messages), /单栏正文/);
  assert.doesNotMatch(JSON.stringify(calls[4].messages), /双栏正文/);
  assert.equal(f.latest().steps[1].toolRounds, 2);
});

test('同一步骤更新文件时保留无关咨询，不重复请求原成员', async t => {
  const f = await pausedReport(t, 'mixed');
  await f.revise();
  assert.deepEqual(f.latest().steps[1].refreshEvidence, [0]);
  f.queue.push(f.read, f.write, f.read, '新版已保存', '子步骤', accepted, '复核新版', '交付');
  const result = await f.orchestrator.resume(f.runId);
  assert.ok(result.ok, result.error);
  const messages = JSON.stringify(f.requests.at(-2).messages);
  assert.match(messages, /双栏正文/);
  assert.match(messages, /采用千元/);
  assert.doesNotMatch(messages, /单栏正文/);
  assert.equal(f.requests.filter(call => call.kind === 'consult').length, 1);
});

test('来源验收后被外部改写，等待中的成员不能接收未核实的文件', async t => {
  const f = await pausedReport(t, 'waiting');
  await f.revise();
  const count = f.requests.length;
  f.queue.push(f.read, f.write, f.read, '新版已保存', () => {
    fs.writeFileSync(f.file, '外部改稿');
    return '子步骤';
  }, accepted);
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  assert.match(f.latest().steps[1].error, /读取的文件已变化/);
  assert.equal(f.requests.length, count + 6);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '外部改稿');
});

test('文件修订跨重启先读后写，再按实际读取依赖派发下游，交付前核对新版', async t => {
  const f = await pausedReport(t, true);
  const count = f.requests.length;
  assert.deepEqual((await f.revise()).requeued, [0, 1]);
  assert.equal(f.requests.length, count);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '单栏正文');
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  f.orchestrator.maxParallelAgents = 2;
  const saved = await f.orchestrator.previewDecision(f.runId, 1);
  assert.equal(saved.fileCount, 1);
  assert.equal(saved.version, 2);
  f.queue.push(f.read, f.write, f.read, '新版已保存', f.read, '复核新版', '交付');
  const result = await f.orchestrator.resume(f.runId);
  assert.ok(result.ok, result.error);
  const next = f.requests.slice(count);
  assert.deepEqual(next.map(call => call.model), ['cheap', 'cheap', 'cheap', 'cheap', 'strong', 'strong', 'lead']);
  assert.match(JSON.stringify(next[0].messages), /双栏/);
  assert.match(JSON.stringify(next[1].messages), /单栏正文/);
  assert.match(JSON.stringify(next[5].messages), /双栏正文/);
  assert.doesNotMatch(JSON.stringify(next.slice(4)), /初稿|单栏正文/);
  const run = reopened.snapshot().runs[0];
  assert.deepEqual(run.steps[0].verification.verifiedFiles, [f.file]);
  assert.equal(run.steps[0].toolCalls.filter(c => c.action === 'fs.write').length, 2);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '双栏正文');
  reopened.finalize();
});

test('文件修订保存或继续前发现外部编辑，保留原进度且不请求模型', async t => {
  const f = await pausedReport(t);
  const before = JSON.stringify(f.store.data);
  const count = f.requests.length;
  fs.writeFileSync(f.file, '用户改稿');
  await assert.rejects(f.revise(), /已变化/);
  assert.equal(JSON.stringify(f.store.data), before);
  fs.writeFileSync(f.file, '单栏正文');
  await f.revise();
  fs.writeFileSync(f.file, '再次改稿');
  await assert.rejects(f.orchestrator.resume(f.runId), /已变化/);
  assert.equal(f.latest().status, 'paused');
  assert.equal(f.requests.length, count);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '再次改稿');
});

test('文件修订在写入授权期间发现同长度改动，保留用户原文并清理临时文件', async t => {
  const f = await pausedReport(t);
  await f.revise();
  const authorize = f.permissions.authorize.bind(f.permissions);
  f.permissions.authorize = async request => {
    const decision = await authorize(request);
    if (request.operation === 'write') fs.writeFileSync(f.file, '用户改稿');
    return decision;
  };
  f.queue.push(f.read, f.write);
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  const call = f.latest().steps[0].toolCalls.at(-1);
  assert.equal(call.code, 'revision_conflict');
  assert.equal(call.uncertain, undefined);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '用户改稿');
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['result.txt']);
});

for (const [label, code, commands] of [
  ['未先读原文', 'revision_read_required', f => [f.write]],
  ['添加未验收文件', 'revision_scope', f => [f.read, tool('fs.write', { path: 'other.txt', content: '越界' })]],
  ['重复执行写入', 'revision_read_required', f => [f.read, f.write, f.write]],
  ['执行命令', 'revision_scope', f => [tool('shell.exec', { cwd: path.dirname(f.file), command: 'node --version' })]]
]) {
  test('文件修订阻止' + label, async t => {
    const f = await pausedReport(t);
    await f.revise();
    f.queue.push(...commands(f));
    const result = await f.orchestrator.resume(f.runId);
    assert.equal(result.ok, false);
    assert.equal(f.latest().steps[0].toolCalls.at(-1).code, code);
    assert.equal(fs.readFileSync(f.file, 'utf8'), label === '重复执行写入' ? '双栏正文' : '单栏正文');
    assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['result.txt']);
  });
}

test('文件修订仍须单独确认高危覆盖，拒绝后保留原文', async t => {
  const f = await pausedReport(t);
  await f.revise();
  const prompts = [];
  f.permissions.on('request', request => {
    prompts.push(request);
    f.permissions.resolveHead(request.id, { approved: false });
  });
  f.queue.push(f.read, tool('fs.write', { path: f.file, content: '' }));
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  assert.deepEqual(prompts.map(item => [item.kind, item.risk, item.allowRun]), [['file', 'high', false]]);
  assert.equal(f.latest().steps[0].toolCalls.at(-1).code, 'user_denied');
  assert.equal(fs.readFileSync(f.file, 'utf8'), '单栏正文');
});

test('文件修订写后未回读，即使原文件通过验收也不能交付', async t => {
  const f = await pausedReport(t);
  await f.revise();
  f.queue.push(f.read, f.write, '已完成', '声称已回读');
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  assert.match(f.latest().steps[0].error, /回读/);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '双栏正文');
});

test('文件修订汇总期间再次变化时撤回验收，禁止交付', async t => {
  const f = await pausedReport(t, true);
  await f.revise();
  f.queue.push(f.read, f.write, f.read, '已完成', f.read, '复核完成', () => {
    fs.writeFileSync(f.file, '用户定稿');
    return '交付';
  });
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  assert.equal(f.latest().steps[0].verification.status, 'unverified');
  assert.equal(f.store.listMessages(groupId).some(m => m.kind === 'final-answer'), false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '用户定稿');
});

test('文件修订遇到上下文压缩，不将原文节选作为覆盖依据', async t => {
  const original = '未删节的正文'.repeat(1800);
  const f = await pausedReport(t, false, original);
  await f.revise();
  const resolve = f.orchestrator.resolveConfig;
  f.orchestrator.resolveConfig = config => ({ ...resolve(config), maxInputTokens: 4800 });
  const count = f.requests.length;
  f.queue.push(f.read, f.write);
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  assert.match(f.latest().steps[0].error, /完整文件/);
  assert.equal(f.requests.length, count + 1);
  assert.equal(fs.readFileSync(f.file, 'utf8'), original);
});

test('文件修订后下游必须重新读取来源，不能照用旧结论', async t => {
  const f = await pausedReport(t, true);
  await f.revise();
  f.queue.push(f.read, f.write, f.read, '新版已保存', '直接复用旧结论', '交付可用部分');
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  assert.match(f.latest().steps[1].error, /来源文件/);
  assert.equal(f.latest().steps[0].status, 'completed');
  assert.equal(fs.readFileSync(f.file, 'utf8'), '双栏正文');
});

test('文件修订禁止下游改写只读来源', async t => {
  const f = await pausedReport(t, true);
  await f.revise();
  f.queue.push(f.read, f.write, f.read, '新版已保存', f.read, tool('fs.write', { path: f.file, content: '覆盖上游' }), '可用部分');
  const result = await f.orchestrator.resume(f.runId);
  assert.equal(result.ok, false);
  assert.equal(f.latest().steps[1].toolCalls.at(-1).code, 'revision_scope');
  assert.equal(fs.readFileSync(f.file, 'utf8'), '双栏正文');
});

test('修订后的纯文本步骤不能借重新执行写文件', async t => {
  const { tools, file, projectId } = await workspaceFixture(t);
  tools.fileTools.permissions.on('request', request =>
    tools.fileTools.permissions.resolveHead(request.id, { approved: true, choice: 0 }));
  const queue = [tool('user.ask', { question: '纸张？', options: ['A3', 'A4'] }), '第一版',
    tool('fs.write', { path: file, content: '不允许落盘' })];
  const f = fixture(t, [simple], () => {
    if (queue.length === 2) f.orchestrator.pause(f.latest().id);
    return queue.shift();
  }, tools);
  f.store.storage = testStorage;
  f.store.saveGroup({ id: groupId, projectId });
  const { runId } = await f.run();
  const { checkpointKey } = await f.orchestrator.previewDecision(runId, 1);
  await f.orchestrator.reviseDecision({ runId, id: 1, checkpointKey, answer: 'A4' });
  const outcome = await f.orchestrator.resume(runId);
  assert.equal(outcome.ok, false);
  assert.equal(f.latest().steps[0].toolCalls.at(-1).code, 'revision_text_only');
  assert.equal(f.latest().steps[0].toolCalls.at(-1).uncertain, undefined);
  assert.equal(fs.existsSync(file), false);
});

test('两次暂停后按原问题复用不同决定，新增决定不重新加密旧答复', async t => {
  const { tools } = await workspaceFixture(t);
  const { permissions } = tools.fileTools;
  const questions = ['正文格式？', '附录格式？'].map(question =>
    tool('user.ask', { question, options: ['表格', '列表'] }));
  let prompts = 0;
  let encryptions = 0;
  permissions.on('request', request => {
    permissions.resolveHead(request.id, { approved: true, choice: prompts++ % 2 });
  });
  const tasks = [simple, { agentId: engineer, task: '整理附录', dependsOn: [0] },
    { agentId: reviewer, task: '检查版式', dependsOn: [1] }];
  const queue = [questions[0], '正文已整理', questions[1], '附录已整理', questions[1], questions[0], '复核完成'];
  const f = fixture(t, tasks, call => {
    if (call.kind === 'summary') return '交付';
    if (call.model !== 'strong' && call.messages.length > 2) f.orchestrator.pause(f.latest().id);
    return queue.shift();
  }, tools);
  f.store.storage = {
    ...testStorage,
    async encryptStringAsync(data) {
      encryptions++;
      return testStorage.encryptStringAsync(data);
    }
  };
  const first = await f.run();
  assert.ok(first.paused, first.error);
  const checkpoint = () => f.store.data.checkpoints[first.runId].state.decisions;
  const original = checkpoint()[0];
  const second = await f.orchestrator.resume(first.runId);
  assert.ok(second.paused, second.error);
  assert.equal(checkpoint().length, 2);
  assert.equal(checkpoint()[0], original);
  const result = await f.orchestrator.resume(first.runId);
  assert.ok(result.ok, result.error);
  assert.equal(prompts, 2);
  assert.equal(encryptions, 2);
  assert.deepEqual(f.latest().steps[2].toolCalls.map(c => [c.decisionId, c.reusedFrom]), [[2, 1], [1, 0]]);
  const checks = f.requests.filter(r => r.model === 'strong');
  assert.match(checks[1].messages.at(-1).content, /"answer": "列表"/);
  assert.match(checks[2].messages.at(-1).content, /"answer": "表格"/);
});

test('决定解密失败、绑定任务不符或模型切换均保持暂停，修复后再恢复', async t => {
  const f = await pauseAfterDecision(t);
  const { runId } = f.paused;
  const before = f.requests.length;
  const checkpoint = structuredClone(f.store.data.checkpoints[runId]);
  f.store.storage = null;
  await assert.rejects(f.orchestrator.resume(runId), /团队决定/);
  f.store.storage = { ...testStorage, decryptStringAsync: async bytes => ({
    result: JSON.stringify({ ...JSON.parse(bytes), runId: 'other-task' })
  }) };
  await assert.rejects(f.orchestrator.resume(runId), /团队决定/);
  f.store.storage = testStorage;
  const agent = { ...f.store.getAgent(reviewer) };
  f.store.saveAgent({ ...agent, model: 'changed' });
  await assert.rejects(f.orchestrator.resume(runId), /成员配置/);
  assert.equal(f.latest().status, 'paused');
  assert.deepEqual(f.store.data.checkpoints[runId], checkpoint);
  assert.equal(f.requests.length, before);
  assert.equal(f.prompts.length, 1);
  f.store.saveAgent(agent);
  assert.ok((await f.orchestrator.resume(runId)).ok);
  assert.equal(f.prompts.length, 1);
});

test('恢复后选项顺序变化需独立确认，不向新问题附带原回答', async t => {
  const f = await pauseAfterDecision(t, { secondQuestion: { question: '导出报告版式？', options: ['双栏', '单栏'] } });
  const result = await f.orchestrator.resume(f.paused.runId);
  assert.ok(result.ok, result.error);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.latest().steps[1].toolCalls[0].decisionId, 2);
  assert.equal(f.latest().steps[1].toolCalls[0].reusedFrom, undefined);
  assert.doesNotMatch(JSON.stringify(f.requests[4].messages), /排版约定-1/);
  assert.match(f.requests[4].messages.at(-1).content, /排版约定-2/);
});

test('安全存储失效时不降级为明文或生成遗漏决定的检查点', async t => {
  const f = await pauseAfterDecision(t, { storage: {
    ...testStorage, encryptStringAsync: async () => { throw new Error('unavailable'); }
  } });
  assert.equal(f.paused.ok, false);
  assert.match(f.paused.error, /安全存储无法保存团队决定/);
  assert.equal(f.latest().steps[0].status, 'completed');
  assert.equal(f.store.data.checkpoints[f.latest().id], undefined);
  assert.doesNotMatch(fs.readFileSync(f.store.filePath, 'utf8'), /排版约定|导出报告版式|单栏/);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'cheap']);
});

async function pausePlan(f, id = groupId) {
  f.store.storage = testStorage;
  const result = await f.orchestrator.start({ groupId: id, text }, (type, data) => {
    if (type === 'plan-ready') f.orchestrator.pause(data.runId);
  });
  assert.ok(result.paused, result.error);
  return f.store.data.runs.find(run => run.id === result.runId);
}

test('暂停后群历史多次清理并重启，仍可复用原任务和历史，且不会混入后续消息', async t => {
  const f = fixture(t, [simple], () => '完成');
  const history = f.store.appendMessage(groupId, { role: 'user', content: '必须保留的约定' });
  const paused = await pausePlan(f);
  for (let i = 0; i < 1600; i++) {
    f.store.appendMessage(groupId, { role: 'user', content: '后续任务-' + i });
  }
  f.store.finalize();
  const reopened = new TeamStore(f.store.filePath, f.usageStore);
  f.orchestrator.store = reopened;
  const messages = reopened.listMessages(groupId);
  assert.ok(messages.length <= 1000);
  assert.equal(messages[0].id, history.id);
  assert.equal(messages[1].runId, paused.id);
  assert.equal(messages.at(-1).content, '后续任务-1599');
  const result = await f.orchestrator.resume(paused.id);
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.requests.map(call => call.kind), ['plan', 'work']);
  const prompt = JSON.stringify(f.requests.at(-1).messages);
  assert.match(prompt, /必须保留的约定/);
  assert.doesNotMatch(prompt, /后续任务-/);
  assert.equal(reopened.clearMessages(groupId, { scope: 'main' }).ok, true);
  reopened.finalize();
});

test('运行中暂时没有检查点，群消息跨过清理阈值后在暂停边界保留原任务', async t => {
  const f = fixture(t, [simple], () => {
    const runId = f.latest().id;
    assert.equal(f.store.data.checkpoints[runId], undefined);
    for (let i = 0; i < 1010; i++) {
      f.store.appendMessage(groupId, { role: 'user', thread: 'agent', kind: 'agent-user', threadKey: 'old:0', content: '独立咨询' });
    }
    assert.ok(f.orchestrator.pause(runId).ok);
    return '本次步骤已完成';
  });
  f.store.appendMessage(groupId, { role: 'user', content: '保留历史' });
  const paused = await f.run();
  assert.ok(paused.paused, paused.error);
  assert.equal(f.store.listMessages(groupId).length, 802);
  assert.ok((await f.orchestrator.resume(paused.runId)).ok);
  assert.deepEqual(f.requests.map(call => call.kind), ['plan', 'work']);
});

test('暂停任务保护原始请求与引用的历史，混合删除不生效，移除运行记录后再释放', async t => {
  const f = fixture(t, [simple], () => '完成');
  const history = f.store.appendMessage(groupId, { role: 'assistant', content: '上次结论' });
  const paused = await pausePlan(f);
  const original = f.store.listMessages(groupId).find(message => message.runId === paused.id);
  const other = f.store.appendMessage(groupId, { role: 'user', content: '无关的新目标' });
  const remove = (...ids) => f.store.deleteMessages(groupId, { scope: 'main', ids });
  f.store.persistNow();
  const before = fs.readFileSync(f.store.filePath, 'utf8');
  assert.match(remove(original.id).error, /暂停/);
  assert.match(remove(history.id, other.id).error, /暂停/);
  assert.match(f.store.clearMessages(groupId, { scope: 'main' }).error, /暂停/);
  assert.equal(fs.readFileSync(f.store.filePath, 'utf8'), before);
  assert.equal(remove(other.id).removed, 1);
  assert.ok(f.store.deleteRun(paused.id).ok);
  assert.equal(f.store.clearMessages(groupId, { scope: 'main' }).removed, 2);
});

test('无法解密时保留进度，恢复后沿用原评审要求和原模型', async t => {
  const f = fixture(t, [{ ...strict, agentId: writer, candidates: [engineer] }], call => {
    if (call.kind === 'review') return review(JSON.stringify(call.messages).includes('V2'));
    return JSON.stringify(call.messages).includes('缺少版本号') ? '目录 V2' : '草稿';
  });
  const paused = await pausePlan(f);
  f.store.storage = null;
  await assert.rejects(f.orchestrator.resume(paused.id), /原系统账户/);
  assert.equal(f.latest().status, 'paused');
  assert.equal(f.requests.length, 1);
  f.store.storage = testStorage;
  const result = await f.orchestrator.resume(paused.id);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'lead', 'cheap', 'lead']);
  assert.equal(f.latest().steps[0].verification.status, 'passed');
});

test('双群并行各拆到 12 步，八个子任务同时在途，重启后独立验收并写入八份文件', { timeout: 15000 }, async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const roots = Array.from({ length: 4 }, (_, i) => ({ ...simple, task: '撰写章节' + i }));
  const gate = Promise.withResolvers();
  const checked = new Set();
  const f = fixture(t, roots, async call => {
    if (call.kind === 'review') return accepted;
    const input = call.messages[1].content;
    const group = input.includes('甲组文稿') ? '甲' : '乙';
    if (call.kind === 'summary') return group + '组已完成';
    const [, task, index] = input.match(/分配给你的任务：\n(撰写|分析|核实)章节(\d)/);
    const name = group + index;
    if (task === '核实') {
      checked.add(name);
      if (checked.size === 8) {
        for (const run of f.store.snapshot().runs) assert.ok(f.orchestrator.pause(run.id).ok);
        gate.resolve();
      }
      await gate.promise;
      return '已核实' + name;
    }
    if (task === '分析') {
      return input.includes('已核实' + name) ? '分析结论' + name : delegate(reviewer, '核实章节' + index);
    }
    if (!input.includes('分析结论' + name)) return delegate(engineer, '分析章节' + index);
    const observation = call.messages.findLast(m => m.role === 'user' && m.content.includes('"action": "fs.'));
    if (observation?.content.includes('"action": "fs.read"')) return '完成' + name;
    if (observation?.content.includes('"action": "fs.write"')) return tool('fs.read', { path: name + '.txt' });
    return tool('fs.write', { path: name + '.txt', content: '正文' + name });
  }, { ...tools, maxParallelAgents: 4, maxToolRounds: 4 });
  f.store.storage = testStorage;
  f.store.saveGroup({ id: groupId, projectId });
  const second = f.store.saveGroup({ name: '乙组', projectId, memberIds: [lead, writer, engineer, reviewer] });
  const paused = await Promise.all([f.run({}, { text: '甲组文稿' }), f.run({}, { groupId: second.id, text: '乙组文稿' })]);
  assert.ok(paused.every(item => item.paused));
  assert.equal(checked.size, 8);
  f.store.finalize();
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  const results = await Promise.all(paused.map(item => f.orchestrator.resume(item.runId)));
  assert.ok(results.every(item => item.ok), results.map(item => item.error).join(' / '));
  assert.deepEqual(results.map(item => item.finalContent), ['甲组已完成', '乙组已完成']);
  for (const run of reopened.snapshot().runs) {
    assert.equal(run.steps.length, 12);
    assert.equal(run.steps.filter(s => s.verification?.status === 'passed').length, 8);
    assert.equal(run.steps.filter(s => s.status === 'completed').length, 12);
    assert.equal(run.steps.reduce((n, s) => n + s.toolRounds, 0), 16);
    assert.equal(f.usageStore.runTotals(run.id).calls, 38);
    assert.equal(reopened.data.checkpoints[run.id], undefined);
  }
  assert.equal(f.requests.filter(call => call.kind === 'plan').length, 2);
  assert.equal(f.requests.filter(call => call.kind === 'review').length, 16);
  for (const name of checked) {
    assert.equal(fs.readFileSync(path.join(path.dirname(file), name + '.txt'), 'utf8'), '正文' + name);
  }
  reopened.finalize();
});

test('两群共享项目时慢读不阻塞另一个群，文件已被替换则丢弃旧正文，取消后不发新请求', { timeout: 10000 }, async t => {
  for (const cancel of [false, true]) {
    const { projectId, file, tools } = await workspaceFixture(t);
    fs.writeFileSync(file, '旧内容');
    const waiting = Promise.withResolvers();
    const release = Promise.withResolvers();
    const original = fs.promises.readFile;
    let delayed = false;
    const read = t.mock.method(fs.promises, 'readFile', async (target, options) => {
      const data = await original(target, options);
      if (target === file && !delayed) {
        delayed = true;
        waiting.resolve();
        await release.promise;
      }
      return data;
    });
    const inspect = tool('fs.read', { path: file });
    const reader = [inspect, inspect, '已复核'];
    const editor = [inspect, tool('fs.write', { path: file, content: '新内容' }), inspect, '已更新'];
    const f = fixture(t, [simple], call =>
      JSON.stringify(call.messages).includes('阅读任务') ? reader.shift() : editor.shift(), tools);
    f.store.saveGroup({ id: groupId, projectId });
    const other = f.store.saveGroup({ name: '编辑群', projectId, memberIds: [lead, writer] });
    const pending = f.run({}, { text: '阅读任务' });
    try {
      await waiting.promise;
      const id = f.latest().id;
      const edited = await f.run({}, { groupId: other.id, text: '编辑任务' });
      assert.equal(edited.finalContent, '已更新', edited.error);
      assert.equal(fs.readFileSync(file, 'utf8'), '新内容');
      if (cancel) {
        assert.ok(f.orchestrator.cancel(id).ok);
        assert.ok((await pending).canceled);
        assert.equal(f.usageStore.runTotals(id).calls, 2);
      } else {
        release.resolve();
        assert.equal((await pending).finalContent, '已复核');
        const step = f.store.data.runs.find(r => r.id === id).steps[0];
        assert.equal(step.toolCalls[0].code, 'file_changed');
        assert.equal(step.toolCalls[1].status, 'completed');
        assert.match(JSON.stringify(f.requests.at(-1).messages), /新内容/);
      }
      const readerCalls = f.requests.filter(call => JSON.stringify(call.messages).includes('阅读任务'));
      assert.ok(readerCalls.length >= 2);
      assert.doesNotMatch(JSON.stringify(readerCalls), /旧内容/);
    } finally {
      release.resolve();
      read.mock.restore();
    }
  }
});

test('两个工作群共享项目时，写入后直到交付仍保护原文件，其他文件可以并行写入', { timeout: 5000 }, async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const waiting = Promise.withResolvers();
  const release = Promise.withResolvers();
  const write = (target, content) => tool('fs.write', { path: target, content });
  const first = [write('./result.txt', '正文初稿'), tool('fs.read', { path: file })];
  const other = [write('other.txt', '附录'), write(file, '覆盖正文'), '错误交付'];
  const f = fixture(t, [simple], async call => {
    if (!JSON.stringify(call.messages).includes('独立撰写正文')) return other.shift();
    if (first.length) return first.shift();
    waiting.resolve();
    await release.promise;
    return '已核实正文';
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const second = f.store.saveGroup({ name: '复核群', projectId, memberIds: [lead, writer] });
  const pending = f.run({}, { text: '独立撰写正文' });
  await waiting.promise;
  const conflict = await f.run({}, { groupId: second.id, text: '检查附录' });
  release.resolve();
  const delivered = await pending;
  assert.ok(delivered.ok, delivered.error);
  assert.equal(conflict.ok, false);
  const step = f.store.data.runs.find(run => run.id === conflict.runId).steps[0];
  assert.equal(step.toolCalls[1].code, 'write_conflict');
  assert.ok(!step.toolCalls[1].uncertain);
  assert.equal(fs.readFileSync(file, 'utf8'), '正文初稿');
  assert.equal(fs.readFileSync(path.join(path.dirname(file), 'other.txt'), 'utf8'), '附录');
  await tools.fileTools.writeText(file, '新任务');
  assert.equal(fs.readFileSync(file, 'utf8'), '新任务');
});

test('暂停释放写入归属，重启恢复遇到另一群占用时保留检查点，取消后可安全继续', { timeout: 6000 }, async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const sibling = path.join(path.dirname(file), 'sibling.txt');
  const write = target => tool('fs.write', { path: target, content: '原交付' });
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const sequence = [write(sibling), write(file), '原成果', tool('fs.read', { path: file }), write(file), '等待中'];
  const f = fixture(t, [simple], async () => {
    const reply = sequence.shift();
    if (reply === '原成果') f.orchestrator.pause(f.latest().id);
    if (reply === '等待中') {
      ready.resolve();
      await release.promise;
    }
    return reply;
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const second = f.store.saveGroup({ name: '并行组', projectId, memberIds: [lead, writer] });
  const paused = await f.run();
  assert.ok(paused.paused, paused.error);
  f.store.finalize();
  const reopened = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  f.orchestrator.store = reopened;
  const pending = f.run({}, { groupId: second.id, text: '校验文件' });
  await ready.promise;
  const checkpoint = reopened.data.checkpoints[paused.runId];
  const requests = f.requests.length;
  const busy = reopened.snapshot().runs.find(run => run.groupId === second.id);
  try {
    await assert.rejects(f.orchestrator.resume(paused.runId), { code: 'write_conflict' });
    assert.equal(reopened.data.checkpoints[paused.runId], checkpoint);
    assert.equal(f.requests.length, requests);
    await tools.fileTools.writeText(sibling, '原交付');
    await assert.rejects(tools.fileTools.writeText(file, '冲突'), { code: 'write_conflict' });
  } finally {
    f.orchestrator.cancel(busy.id);
    release.resolve();
  }
  assert.equal((await pending).canceled, true);
  const recovered = await f.orchestrator.resume(paused.runId);
  assert.ok(recovered.ok, recovered.error);
  assert.equal(recovered.finalContent, '原成果');
  assert.equal(f.requests.length, requests);
  assert.equal(reopened.data.checkpoints[paused.runId], undefined);
  reopened.finalize();
});

test('团队首次写入已有文件先拒绝盲写，读回保留用户改动后同一轮任务可以交付', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  fs.writeFileSync(file, '用户的本地修改');
  const read = tool('fs.read', { path: file });
  const merged = '用户的本地修改\n修复内容';
  const queue = [tool('fs.write', { path: 'result.txt', content: '盲写' }), read,
    tool('fs.write', { path: file, content: merged }), read, '完成'];
  const f = fixture(t, [{ ...simple, acceptance: { files: [file] } }], () => queue.shift(), tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const step = f.latest().steps[0];
  assert.equal(step.toolCalls[0].code, 'read_required');
  assert.equal(step.toolCalls[0].uncertain, undefined);
  assert.match(f.requests[3].messages.at(-1).content, /用户的本地修改/);
  assert.equal(step.verification.status, 'passed');
  assert.equal(fs.readFileSync(file, 'utf8'), merged);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['result.txt']);
});

test('团队未声明验收条件时，直接覆盖已有文件被拒绝，不能靠口头声明通过', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  fs.writeFileSync(file, '已有内容');
  const queue = [tool('fs.write', { path: file, content: '盲写' }), '完成'];
  const f = fixture(t, [simple], () => queue.shift(), tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '已有内容');
});

test('普通团队读后写遇到外部改稿时停止覆盖，不向模型重发写入请求', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  fs.writeFileSync(file, '旧稿');
  const queue = [tool('fs.read', { path: 'result.txt' }), tool('fs.write', { path: file, content: '模型修改' }), '错误交付'];
  const f = fixture(t, [simple], () => {
    if (queue.length === 2) fs.writeFileSync(file, '新稿');
    return queue.shift();
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(queue.length, 1);
  assert.equal(f.latest().steps[0].toolCalls.at(-1).code, 'write_conflict');
  assert.equal(fs.readFileSync(file, 'utf8'), '新稿');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['result.txt']);
  await tools.fileTools.writeText(file, '已核实');
});

test('普通团队任务汇总期间未经显式验收的写入也须在交付前核对', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const queue = [tool('fs.write', { path: file, content: '初稿' }), '已写入', '已检查'];
  const f = fixture(t, [simple, { agentId: reviewer, task: '复核', dependsOn: [0] }], call => {
    if (call.kind !== 'summary') return queue.shift();
    fs.writeFileSync(file, '外部修改');
    return '声称已交付';
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /已变化/);
  assert.equal(f.latest().steps[0].verification.status, 'unverified');
  assert.equal(f.latest().finalMessageId, null);
});

test('工作群按项目解析相对路径，后续步骤不得覆盖前一步交付文件', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const sequence = [
    tool('fs.write', { path: 'result.txt', content: 'first' }), '已写入',
    tool('fs.write', { path: file, content: 'second' }), '不应执行'
  ];
  const f = fixture(t, [simple, { agentId: reviewer, task: '复核', dependsOn: [0] }],
    () => sequence.shift(), tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.partial, true);
  assert.equal(f.latest().steps[1].toolCalls[0].code, 'write_conflict');
  assert.equal(fs.readFileSync(file, 'utf8'), 'first');
  assert.equal(f.latest().projectId, projectId);
});

test('总调度汇总期间已验收文件被改动，撤回通过状态并停止最终交付', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const sequence = [tool('fs.write', { path: file, content: 'first' }), tool('fs.read', { path: file }), '已核验', '复核完毕'];
  const f = fixture(t, [{ ...simple, acceptance: { files: [file] } },
    { agentId: reviewer, task: '复核', dependsOn: [0] }], call => {
    if (call.kind !== 'summary') return sequence.shift();
    fs.writeFileSync(file, 'changed');
    return '过时的结果';
  }, tools);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /交付前文件/);
  assert.equal(f.latest().steps[0].verification.status, 'unverified');
  assert.deepEqual(f.latest().steps[0].verification.verifiedFiles, []);
  assert.ok(!f.store.listMessages(groupId).some(m => m.kind === 'final-answer'));
});
const review = passed => JSON.stringify({ passed, feedback: passed ? '已核验版本号' : '缺少版本号' });

test('多次首验退回及重启后仍由指定成员返工，旧版比价记录不参与新任务', async t => {
  const f = fixture(t, [strict], call => call.kind === 'review'
    ? review(JSON.parse(call.messages[1].content).content === '正式目录 V2')
    : JSON.stringify(call.messages).includes('缺少版本号') ? '正式目录 V2' : '草稿');
  for (let i = 0; i < 4; i++) {
    if (i === 3) {
      f.store.data.runs[0].plan.assignments[0].routing.alternative = { model: 'normal', referenceCost: 0 };
      f.store.finalize();
      f.orchestrator.store = new TeamStore(f.store.filePath, f.usageStore);
      t.after(() => f.orchestrator.store.finalize());
    }
    const result = await f.run();
    assert.ok(result.ok, result.error);
    const run = f.orchestrator.store.data.runs[0];
    assert.equal(run.steps[0].agentId, writer);
    assert.equal(run.steps[0].rework.upgraded, false);
    assert.equal(run.usage.calls, 5);
    assert.deepEqual(f.usageStore.runRecords(result.runId).filter(row => row.stepIndex === 0)
      .map(row => [row.phase, row.model]), [['review', 'lead'], ['rework', 'cheap'], ['review', 'lead'], ['work', 'cheap']]);
    assert.doesNotMatch(JSON.stringify(run.plan), /sampleKey|alternative|estimate/);
    assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), /sampleKey|alternative|secret-test/);
  }
});

test('并行步骤与返工分别计量，三次退回均保留责任成员', async t => {
  const f = fixture(t, [strict, strict, strict], call =>
    call.kind === 'review' ? review(JSON.parse(call.messages[1].content).content === '目录 V2')
      : call.model === 'cheap' ? '草稿' : '目录 V2');
  const first = await f.run();
  assert.equal(first.ok, false);
  const records = f.usageStore.runRecords(first.runId);
  assert.deepEqual(records.filter(row => row.phase === 'work').map(row => row.stepIndex).sort(), [0, 1, 2]);
  const revised = records.filter(row => row.phase === 'rework');
  assert.equal(new Set(revised.map(row => row.stepIndex)).size, 2);
  assert.ok(revised.every(row => row.agentId === writer));
  await f.run();
  assert.ok(f.latest().plan.assignments.every(item => item.agentId === writer && !item.routing.estimate));
});

test('单价和上报的缓存只影响计费，预算不足时停止而不改派便宜成员', async t => {
  let input = 1;
  const f = fixture(t, [{ ...strict, agentId: engineer, candidates: [writer] }],
    call => call.kind === 'review' ? review(true) : '完成', {
      pricingFor: (_, model) => ({ input: model === 'normal' ? input : 1, output: 1, cacheRead: 0 }),
      usageFor: call => call.kind === 'work'
        ? { prompt_tokens: 4000, completion_tokens: 1000, prompt_cache_hit_tokens: 3000 } : undefined
    });
  for (let i = 0; i < 3; i++) assert.ok((await f.run()).ok);
  input = 100;
  assert.equal((await pausePlan(f)).steps[0].agentId, engineer);
  const before = f.requests.length;
  const rejected = await f.run({}, { runCostLimit: 0.017 });
  assert.ok(!rejected.ok);
  assert.match(rejected.error, /上限/);
  assert.equal(f.requests.length - before, 1);
  assert.equal(f.latest().steps[0].agentId, engineer);
});

test('暂停期间改变价格不改变负责成员及已选模型', async t => {
  let input = 1;
  const f = fixture(t, [strict], call => call.kind === 'review' ? review(true) : '完成', {
    pricingFor: (_, model) => ({ input: model === 'cheap' ? input : 1, output: 1 })
  });
  const paused = await pausePlan(f);
  const initial = paused.steps[0].routing;
  input = 100;
  const resumed = await f.orchestrator.resume(paused.id);
  assert.ok(resumed.ok, resumed.error);
  const run = f.store.data.runs.find(item => item.id === paused.id);
  assert.deepEqual(run.steps[0].routing, initial);
  assert.equal(run.usage.breakdown.find(item => item.phase === 'work').model, 'cheap');
});

test('内容验收退回后由原成员修订，复核通过才交给依赖步骤，保留返工记录及计费', async t => {
  const f = fixture(t, [strict, { agentId: reviewer, task: '核对依赖', dependsOn: [0] }], call => {
    const input = JSON.stringify(call.messages);
    if (call.kind === 'review') return review(input.includes('V2'));
    if (call.kind === 'summary') return '正式交付';
    if (call.model === 'cheap') return input.includes('缺少版本号') ? '正式目录 V2' : '未核验草稿';
    return '依赖已核对';
  });
  const result = await f.run();
  assert.equal(result.ok, true, result.error);
  const run = f.latest();
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'review', 'work', 'review', 'work', 'summary']);
  assert.deepEqual(f.requests.map(r => r.model), ['lead', 'cheap', 'lead', 'cheap', 'lead', 'strong', 'lead']);
  assert.match(JSON.stringify(f.requests[3].messages), /未核验草稿.*缺少版本号/);
  assert.match(JSON.stringify(f.requests[5].messages), /正式目录 V2/);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(5)), /未核验草稿/);
  assert.equal(run.steps[0].verification.status, 'passed');
  assert.equal(run.steps[0].rework.model, 'cheap');
  assert.equal(run.steps[0].routing.model, 'cheap');
  assert.equal(run.usage.calls, 7);
  assert.equal(run.usage.breakdown.find(row => row.phase === 'review').calls, 2);
  assert.equal(run.usage.breakdown.find(row => row.phase === 'rework').agentId, writer);
  assert.equal(f.store.listMessages(groupId).filter(m => m.kind === 'agent-result').length, 2);
  assert.ok(f.events.some(e => e.type === 'step-verification' && e.data.rework?.upgraded === false));
});

test('仅评审退回时同一步只返工一次，失败后跳过依赖，独立成果能够部分交付', async t => {
  const f = fixture(t, [strict, { agentId: reviewer, task: '不能提前执行', dependsOn: [0] },
    { agentId: lead, task: '独立步骤' }], call => call.kind === 'review' ? review(false)
    : call.model === 'lead' ? '独立成果' : '未通过的草稿');
  const result = await f.run();
  assert.ok(result.partial);
  assert.deepEqual(f.latest().steps.map(s => s.status), ['failed', 'skipped', 'completed']);
  assert.equal(f.requests.filter(r => r.kind === 'review').length, 2);
  assert.match(result.finalContent, /独立成果/);
  assert.doesNotMatch(result.finalContent, /未通过的草稿/);
});

test('多级依赖失败只交付独立成果，消息关联原运行且不调用被阻塞成员或汇总模型', async t => {
  const f = fixture(t, [
    { agentId: writer, task: '整理数据' },
    { agentId: engineer, task: '检查兼容性' },
    { agentId: reviewer, task: '核对结果', dependsOn: [0, 1] },
    { agentId: lead, task: '拟定发布说明', dependsOn: [2] }
  ], call => {
    if (call.model === 'normal') throw new Error('缺少兼容性报告');
    return '独立成果';
  });
  const result = await f.run();
  const run = f.latest();
  assert.equal(result.partial, true);
  assert.deepEqual(run.steps.map(step => step.status), ['completed', 'failed', 'skipped', 'skipped']);
  assert.deepEqual(run.steps[3].dependsOn, [2]);
  assert.deepEqual(f.requests.map(call => call.kind), ['plan', 'work', 'work']);
  assert.deepEqual(f.requests.slice(1).map(call => call.model).sort(), ['cheap', 'normal']);
  const answer = f.store.listMessages(groupId).at(-1);
  assert.equal(answer.kind, 'partial-answer');
  assert.equal(answer.runId, run.id);
  assert.equal(answer.id, run.finalMessageId);
  assert.match(answer.content, /独立成果/);
  assert.equal(f.events.filter(event => event.type === 'step-skipped').length, 2);
});

test('四项并行步骤只允许整项任务返工两次', async t => {
  const f = fixture(t, Array(4).fill(strict), call => call.kind === 'review' ? review(false) : '草稿');
  assert.equal((await f.run()).ok, false);
  assert.equal(f.latest().steps.filter(s => s.rework).length, 2);
  assert.equal(f.requests.filter(r => r.kind === 'work').length, 6);
  assert.equal(f.requests.filter(r => r.kind === 'review').length, 6);
  assert.equal(f.latest().steps.every(s => s.status === 'failed'), true);
});

test('模型返回无效结论标为未验证，不能当作通过或触发返工', async t => {
  const f = fixture(t, [strict], call => call.kind === 'review' ? '{"passed":"true"}' : '草稿');
  assert.equal((await f.run()).ok, false);
  assert.equal(f.latest().steps[0].verification.status, 'unverified');
  assert.equal(f.requests.length, 3);
  assert.equal(f.latest().finalMessageId, null);
});

test('验收中取消不能触发返工，禁止交付迟到答复', async t => {
  const f = fixture(t, [strict], call => {
    if (call.kind !== 'review') return '草稿';
    f.orchestrator.cancel(f.latest().id);
    return review(false);
  });
  const result = await f.run();
  assert.ok(result.canceled);
  assert.equal(f.latest().steps[0].verification.status, 'unverified');
  assert.equal(f.requests.length, 3);
  assert.equal(f.usageStore.reservations.size, 0);
});

function nodeTestCommands(permissions, sandboxDir) {
  return new CommandTools({
    permissions, sandboxDir,
    spawnImpl(command, options) {
      // 子测试运行器必须独立启动，否则 Node 会跳过递归测试并返回 0。
      delete options.env.NODE_TEST_CONTEXT;
      return require('node:child_process').spawn(command, options);
    }
  });
}

test('真实临时文件和 Node 测试先失败后通过，返工先读再改，复用工具额度且不保存回显', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-verify-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = path.join(cwd, 'version.txt');
  fs.writeFileSync(path.join(cwd, 'verify.test.cjs'), `const fs = require('node:fs');
    require('node:assert/strict').equal(fs.readFileSync('version.txt', 'utf8'), 'V2');
    console.log('private-check-output');`);
  const command = 'node --test verify.test.cjs';
  const operations = [];
  const permissions = {
    authorize: async ({ operation, targetPath }) => {
      assert.equal(targetPath, file);
      operations.push(operation);
      return { targetPath };
    },
    authorizeCommand: async input => {
      assert.equal(input.command, command);
      assert.equal(input.cwd, cwd);
      operations.push('test');
      return { cwd };
    }
  };
  const spec = { files: [file], checks: [{ cwd, command }] };
  const write = content => tool('fs.write', { path: file, content });
  const read = tool('fs.read', { path: file });
  const check = tool('shell.exec', { cwd, command });
  const sequence = [write('V1'), read, check, '自称已通过', read, write('V2'), read, check, '已交付 V2'];
  const f = fixture(t, [{ ...simple, acceptance: spec }], () => sequence.shift(), {
    fileTools: new FileTools({ permissions }),
    commandTools: nodeTestCommands(permissions, cwd),
    maxToolRounds: 7
  });
  const result = await f.run();
  assert.equal(result.ok, true, result.error);
  const step = f.latest().steps[0];
  assert.ok(step.rework);
  assert.deepEqual(operations, ['write', 'read', 'test', 'read', 'write', 'read', 'test', 'read']);
  assert.deepEqual(step.rework.verification.exitCodes, [1]);
  assert.deepEqual(step.verification.exitCodes, [0]);
  assert.deepEqual(step.verification.verifiedFiles, [file]);
  assert.equal(step.toolRounds, 7);
  assert.equal(step.toolCalls.length, 7);
  assert.equal(fs.readFileSync(file, 'utf8'), 'V2');
  assert.doesNotMatch(JSON.stringify(f.latest()), /private-check-output|node --test verify/);
});

test('验收缺口逐次减少，原成员只补剩余检查，重启后不再分配返工额度', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const check = { cwd: path.dirname(file), command: 'npm test' };
  const first = { ...simple, acceptance: { files: [file], checks: [check] } };
  const next = { ...strict, agentId: engineer, dependsOn: [0] };
  const sequence = [tool('fs.write', { path: file, content: 'V1' }), '初次交稿',
    tool('fs.read', { path: file }), '已核对文件', tool('shell.exec', check), '最终交稿'];
  let checks = 0;
  const f = fixture(t, [first, next], call => {
    if (call.kind === 'review') return rejected;
    if (call.model === 'normal') return '下游草稿';
    if (sequence.length === 1) f.orchestrator.pause(f.latest().id);
    return sequence.shift();
  }, { ...tools, maxToolRounds: 3, commandTools: { execute: async () => {
    checks++;
    return { ...check, ok: true, code: 0, stdout: 'private-check-output' };
  } } });
  f.store.storage = testStorage;
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.run();
  assert.ok(paused.paused, paused.error);
  const step = f.latest().steps[0];
  assert.equal(step.rework.first.draft, '初次交稿');
  assert.equal(step.rework.draft, '已核对文件');
  assert.deepEqual(step.rework.first.verification.pending, ['文件 1', '检查 1']);
  assert.deepEqual(step.rework.verification.pending, ['检查 1']);
  assert.deepEqual(step.verification.exitCodes, [0]);
  assert.deepEqual(step.verification.verifiedFiles, [file]);
  assert.equal(step.toolRounds, 3);
  assert.equal(checks, 1);
  assert.deepEqual(f.requests.slice(1).map(r => r.model), Array(6).fill('cheap'));
  assert.deepEqual(f.requests[5].messages.slice(0, 2), f.requests[3].messages.slice(0, 2));
  assert.doesNotMatch(JSON.stringify(f.requests.at(-2).messages), /初次交稿/);
  assert.doesNotMatch(JSON.stringify(f.latest()), /private-check-output|npm test/);
  const store = new TeamStore(f.store.filePath, f.usageStore, testStorage);
  t.after(() => store.finalize());
  f.orchestrator.store = store;
  const result = await f.orchestrator.resume(paused.runId);
  assert.ok(result.partial, result.error);
  assert.deepEqual(f.requests.slice(7).map(r => r.kind), ['work', 'review']);
  assert.equal(checks, 1);
  assert.equal(store.snapshot().runs[0].steps[1].rework, undefined);
});

test('两次局部修正依次通过不同检查，最后一次写入后重测全部项目再交给下游', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const cwd = path.dirname(file);
  const checks = [2, 3].map(version => {
    const name = 'v' + version + '.test.cjs';
    fs.writeFileSync(path.join(cwd, name), `const text = require('node:fs').readFileSync('result.txt', 'utf8');
      require('node:assert/strict').ok(Number(text.slice(1)) >= ${version});`);
    return { cwd, command: 'node --test ' + name };
  });
  const write = content => tool('fs.write', { path: file, content });
  const read = tool('fs.read', { path: file });
  const verify = checks.map(check => tool('shell.exec', check));
  const sequence = [write('V1'), read, ...verify, '初次交稿', read, write('V2'), read, ...verify, '首次改稿',
    read, write('V3'), read, ...verify, '修复完成'];
  const commands = [];
  const permissions = tools.fileTools.permissions;
  permissions.authorizeCommand = async ({ command, cwd: target }) => {
    assert.equal(target, cwd);
    assert.ok(checks.some(check => check.command === command));
    commands.push([fs.readFileSync(file, 'utf8'), command]);
    return { cwd };
  };
  const f = fixture(t, [{ ...simple, acceptance: { files: [file], checks } },
    { agentId: engineer, task: '检查交付说明', dependsOn: [0] }], call => {
    if (call.kind === 'summary') return '已交付';
    if (call.model === 'normal') return '确认完成';
    return sequence.shift();
  }, { ...tools, maxToolRounds: 14, commandTools: nodeTestCommands(permissions, cwd) });
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const [step, downstream] = f.latest().steps;
  assert.equal(downstream.status, 'completed');
  assert.deepEqual(step.rework.first.verification.exitCodes, [1, 1]);
  assert.deepEqual(step.rework.verification.exitCodes, [0, 1]);
  assert.deepEqual(step.verification.exitCodes, [0, 0]);
  assert.equal(step.toolRounds, 14);
  assert.deepEqual(commands, ['V1', 'V2', 'V3'].flatMap(version => checks.map(check => [version, check.command])));
  const context = JSON.stringify(f.requests.find(call => call.model === 'normal').messages);
  assert.match(context, /修复完成/);
  assert.doesNotMatch(context, /初次交稿|首次改稿/);
  assert.equal(f.latest().usage.calls, f.requests.length);
});

test('第二次返工仅剩待执行的检查时不能覆写已核对文件', async t => {
  const { projectId, file, tools } = await workspaceFixture(t);
  const checks = [{ cwd: path.dirname(file), command: 'npm test' }];
  const write = content => tool('fs.write', { path: file, content });
  const read = tool('fs.read', { path: file });
  const sequence = [write('原文'), '初次交稿', read, '核对完成', read, write('不必要的改写')];
  const f = fixture(t, [{ ...simple, acceptance: { files: [file], checks } }], () => sequence.shift(), tools);
  f.store.saveGroup({ id: groupId, projectId });
  assert.equal((await f.run()).ok, false);
  assert.equal(f.latest().steps[0].toolCalls.at(-1).code, 'rework_blocked');
  assert.equal(fs.readFileSync(file, 'utf8'), '原文');
});

test('缺口不变、已通过项退化或工具轮数耗尽时停止追加返工', async t => {
  for (const mode of ['same', 'regressed', 'limit', 'implicit', 'tooFew']) {
    const { projectId, file, tools } = await workspaceFixture(t);
    const check = { cwd: path.dirname(file), command: 'npm test' };
    const runCheck = tool('shell.exec', check);
    const write = content => tool('fs.write', { path: file, content });
    const read = tool('fs.read', { path: file });
    const sequence = {
      same: [write('A'), '初稿', '只调整说明'],
      regressed: [write('A'), runCheck, '初稿', read, write('B'), read, '原检查已失效'],
      limit: [write('A'), '初稿', read, '额度耗尽'],
      tooFew: [write('A'), runCheck, '初稿', read, '剩一轮，无法完成读改和复测'],
      implicit: [write('A'), runCheck, '初稿', read, '仍有计划外检查失败']
    }[mode];
    const acceptance = { files: [file], checks: mode === 'implicit' ? [] : [check] };
    const f = fixture(t, [{ ...simple, acceptance }], () => sequence.shift(), {
      ...tools, maxToolRounds: { limit: 2, tooFew: 4 }[mode] ?? 10,
      commandTools: { execute: async () => ({ ...check, ok: mode === 'regressed', code: mode === 'regressed' ? 0 : 1 }) }
    });
    const expected = sequence.length + 1;
    f.store.saveGroup({ id: groupId, projectId });
    assert.equal((await f.run()).ok, false, mode);
    assert.equal(f.requests.length, expected, mode);
    assert.equal(f.latest().steps[0].verification.status, 'failed', mode);
    if (mode === 'tooFew') assert.match(f.latest().steps[0].verification.reason, /至少还需要 4 轮工具操作，剩余 1 轮/);
  }
});

test('规划中重复声明同一交付文件时在首个成员调用前停止', async t => {
  const file = path.join(os.tmpdir(), 'shared.txt');
  const other = process.platform === 'win32' ? file.toUpperCase() : file;
  const f = fixture(t, [{ ...simple, acceptance: { files: [file] } },
    { agentId: engineer, task: '写入同一路径', dependsOn: [0], acceptance: { files: [other] } }], () => '不应执行');
  const result = await f.run();
  assert.match(result.error, /第 1 步.*第 2 步.*同一文件/);
  assert.equal(f.requests.length, 1);
});

test('未列验收标准时，真实失败的常用测试命令不能被成功文案覆盖', async t => {
  const command = 'npm test';
  const cwd = os.tmpdir();
  const f = fixture(t, [simple], call => call.messages.length === 2
    ? tool('shell.exec', { command, cwd }) : '全部测试通过', {
    commandTools: { execute: async () => ({ ok: false, code: 1, cwd, command }) }
  });
  assert.equal((await f.run()).ok, false);
  assert.equal(f.latest().steps[0].verification.status, 'failed');
  assert.deepEqual(f.latest().steps[0].verification.exitCodes, [1]);
  assert.equal(f.requests.length, 3);
});

test('检查跳过、空跑或超时均标为未核实，不返工或提交草稿', async t => {
  const check = { command: 'node --test', cwd: os.tmpdir() };
  for (const result of [{ stderr: 'Warning: skipping running files.' }, { stdout: 'ℹ tests 0\nℹ pass 0' },
    { stdout: '# tests 0' }, { stdout: '# tests 4\n# pass 0\n# skipped 4' }, { timedOut: true }, { signal: 'SIGTERM' }]) {
    const f = fixture(t, [{ ...simple, acceptance: { checks: [check] } }],
      call => call.messages.length === 2 ? tool('shell.exec', check) : '通过', {
        commandTools: { execute: async () => ({ ...check, ok: true, code: 0, ...result }) }
      });
    assert.equal((await f.run()).ok, false);
    assert.equal(f.latest().steps[0].verification.status, 'unverified');
    assert.equal(f.requests.length, result.timedOut || result.signal ? 2 : 3);
  }
});

test('返工不能在未读回、内容不一致或原样重放时再次写入', async t => {
  const file = path.join(os.tmpdir(), 'offline-only.txt');
  for (const mode of ['unread', 'changed', 'repeat']) {
    const write = content => tool('fs.write', { path: file, content });
    const sequence = [write('V1'), '初稿'];
    if (mode !== 'unread') sequence.push(tool('fs.read', { path: file }));
    sequence.push(write(mode === 'repeat' ? 'V1' : 'V2'));
    let writes = 0;
    const f = fixture(t, [{ ...simple, acceptance: { files: [file] } }], () => sequence.shift(), {
      fileTools: {
        writeText: async () => { writes++; return { path: file }; },
        readText: async () => ({ path: file, content: mode === 'changed' ? '其他成员修改' : 'V1' })
      }
    });
    assert.equal((await f.run()).ok, false);
    assert.equal(writes, 1);
    assert.equal(f.latest().steps[0].toolCalls.at(-1).code, 'rework_blocked');
  }
});

test('返工后工具轮数沿用剩余额度，超出时不执行额外读取', async t => {
  const file = path.join(os.tmpdir(), 'offline-only.txt');
  const sequence = [tool('fs.write', { path: file, content: 'v1' }), '初稿',
    tool('fs.read', { path: file }), tool('fs.read', { path: file })];
  let reads = 0;
  const f = fixture(t, [{ ...simple, acceptance: { files: [file] } }], () => sequence.shift(), {
    maxToolRounds: 2,
    fileTools: { writeText: async () => ({ path: file }), readText: async () => {
      reads++;
      return { path: file, content: 'v1' };
    } }
  });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /轮数上限/);
  assert.equal(reads, 1);
  assert.equal(f.latest().steps[0].toolCalls.length, 2);
});

test('预算不足时拒绝返工请求，不跳过评审或按旧稿交付', async t => {
  const f = fixture(t, [strict], call => {
    if (call.kind !== 'review') return '草稿';
    f.usageStore.updateBudget({ enabled: true, hardStop: true, monthlyCostLimit: 0.15 });
    return review(false);
  });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.match(result.error, /预占|预算|上限/);
  assert.deepEqual(f.requests.map(r => r.kind), ['plan', 'work', 'review']);
  assert.equal(f.latest().usage.calls, 3);
  assert.equal(f.latest().finalMessageId, null);
  assert.equal(f.usageStore.reservations.size, 0);
});

test('无效验收字段、相对路径和缺少工作目录的命令在执行前拒绝', () => {
  for (const acceptance of [{ files: ['relative.txt'] }, { checks: [{ command: 'npm test' }] },
    { review: true }, { files: 'file' }, { unknown: '跳过验证' }, null]) {
    assert.throws(() => normalizePlan({ assignments: [{ ...simple, acceptance }] }, text,
      [{ id: writer }], writer), { code: 'INVALID_TEAM_PLAN' });
  }
});

test('重启保留通过记录，中断的验收和返工均标为未核实', async t => {
  const f = fixture(t, [strict], call => call.kind === 'review' ? review(true) : '目录 V2');
  assert.equal((await f.run()).ok, true);
  f.store.upsertRun({
    id: 'interrupted', groupId, status: 'running', usage: { calls: 0, reservedCost: 0.1 }, steps: [
      { status: 'running', verification: { status: 'checking' } },
      { status: 'queued', verification: { status: 'reworking' } }
    ]
  });
  f.store.finalize();
  f.usageStore.record({ runId: 'interrupted', phase: 'work', agentId: writer,
    usage: { prompt_tokens: 1000 }, pricing: { input: 2 } });
  const reopened = new TeamStore(f.store.filePath, new UsageStore(f.usageStore.filePath));
  const { runs } = reopened.snapshot();
  const interrupted = runs.find(r => r.id === 'interrupted');
  assert.equal(interrupted.usage.reservedCost, 0);
  assert.equal(interrupted.usage.cost, 0.002);
  assert.equal(interrupted.usage.breakdown[0].agentId, writer);
  assert.deepEqual(interrupted.steps.map(step => step.interruptedPhase), ['review', 'rework']);
  assert.equal(runs.find(r => r.status === 'completed').steps[0].verification.status, 'passed');
  assert.deepEqual(runs.find(r => r.id === 'interrupted').steps.map(s => s.verification.status),
    ['unverified', 'unverified']);
  reopened.finalize();
});

test('返工沿用咨询次数上限，不能借更换模型新增第三次咨询', async t => {
  const queue = [ask(reviewer, '证据一'), ask(reviewer, '证据二'), '草稿', ask(reviewer, '证据三'), '目录 V2'];
  const f = fixture(t, [strict], call => {
    if (call.kind === 'review') return review(JSON.stringify(call.messages).includes('V2'));
    if (call.kind === 'consult') return '参考结论';
    return queue.shift();
  });
  assert.equal((await f.run()).ok, true);
  assert.equal(f.requests.filter(r => r.kind === 'consult').length, 2);
  assert.equal(f.latest().steps[0].toolCalls.at(-1).code, 'consultation_limit');
  assert.equal(f.latest().steps[0].verification.status, 'passed');
});

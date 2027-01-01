'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TeamStore } = require('../src/main/team/team-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { createAcceptance } = require('../src/main/team/acceptance');
const { teamScope } = require('../src/main/team/checkpoint');
const { fingerprint } = require('../src/main/services/craft-checkpoint');
const { estimateMessagesTokens } = require('../src/main/services/context-budget');
const { UsageStore } = require('../src/main/services/usage-store');
const { createMeteredModelClient } = require('../src/main/services/model-meter');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { ProjectChatStore } = require('../src/main/services/project-store');
const { FileTools } = require('../src/main/permissions/file-tools');
const { CommandTools } = require('../src/main/permissions/command-tools');

const lead = 'agent-coordinator';
const writer = 'agent-writer';
const engineer = 'agent-engineer';
const groupId = 'group-default';
const native = 'codex-native';
const draft = { agentId: writer, task: '整理目录', difficulty: 'simple' };
const check = { agentId: engineer, task: '核实版本号' };
const ask = agentId => ({ action: 'team.ask', args: { agentId, question: '采用哪个版本？' } });
const marker = action => '<<<MA_TOOL_CALL\n' + JSON.stringify(action) + '\nMA_TOOL_CALL_END>>>';

function fixture(t, assignments = [draft], respond = () => '整理完成', { summary = '汇总完成', ...tools } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-team-codex-'));
  const usageStore = new UsageStore(path.join(root, 'usage.json'));
  const file = path.join(root, 'team.json');
  const store = new TeamStore(file);
  const calls = [];
  const catalog = {
    accountScope: 'test-account-a',
    models: [
      { id: 'native-model', effortOptions: ['low', 'high', 'ultra'], defaultReasoningEffort: 'low' },
      { id: 'automatic' }
    ]
  };
  const request = channel => async (config, payload, handlers) => {
    const system = payload.messages[0].content;
    const phase = system.includes('并行任务规划器') ? 'plan' : system.includes('综合各成员结果') ? 'summary'
      : system.includes('本次仅提供专业答复') ? 'consult' : system.includes('团队验收员') ? 'review' : 'work';
    const call = { channel, phase, config, payload, handlers };
    calls.push(call);
    const content = phase === 'plan' ? JSON.stringify({ assignments }) : phase === 'summary' ? summary : await respond(call);
    handlers?.onDelta?.(content, content);
    return { content, model: config.model, usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } };
  };
  const client = createMeteredModelClient({
    usageStore, resolvePricing: () => ({ input: 1, output: 2 }),
    directImpl: request('api'), streamImpl: request('api')
  });
  const api = { model: 'api-model', providerId: 'api', apiKey: 'offline-only', reasoningEffort: 'medium' };
  const codexClient = { teamCatalog: async () => catalog, streamChat: request('codex') };
  const options = {
    store, usageStore, codexClient, ...tools, getConfig: () => api,
    resolveConfig: input => ({ ...api, ...input }),
    directChatImpl: client.directChat, streamChatImpl: client.streamChat
  };
  const team = new TeamOrchestrator(options);
  const bind = (id, codexEffort = 'ultra', model = 'native-model') =>
    store.saveAgent({ ...store.getAgent(id), providerId: native, model, codexEffort });
  store.saveGroup({ id: groupId, coordinatorId: lead, memberIds: [lead, writer, engineer] });
  let restarted;
  t.after(() => {
    restarted?.finalize();
    store.finalize();
    usageStore.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    store, team, usageStore, calls, catalog, codexClient, bind,
    run: (input, emit, options) => team.start({ groupId, text: '整理目录', ...input }, emit, options),
    restart() {
      store.finalize();
      restarted = new TeamStore(file, usageStore);
      return new TeamOrchestrator({ ...options, store: restarted });
    }
  };
}

test('codex 总调度和执行成员各自采用目录窗口，保留超过旧 26050 Token 限制的完整任务', async t => {
  const f = fixture(t);
  Object.assign(f.catalog.models[0], { contextWindow: 131072, maxOutputTokens: 48000, maxInputTokens: 80000 });
  Object.assign(f.catalog.models[1], { contextWindow: 98304, maxOutputTokens: 36000, maxInputTokens: 60000 });
  f.bind(lead, 'high');
  f.bind(writer, null, 'automatic');
  const text = '财务系统'.repeat(5000) + '保留原始需求及末尾验收标准';
  const result = await f.run({ text });
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.calls.map(call => [call.phase, call.config.model, call.payload.maxTokens]),
    [['plan', 'native-model', 48000], ['work', 'automatic', 36000]]);
  for (const { payload, config } of f.calls) {
    const used = estimateMessagesTokens(payload.messages);
    assert.ok(used > 26050 && used <= config.maxInputTokens);
    assert.ok(used + payload.maxTokens + Math.ceil(config.contextWindow * 0.08) <= config.contextWindow);
    assert.ok(payload.messages.some(message => message.content.includes(text)));
  }
  f.catalog.models[1].maxInputTokens = 26050;
  const blocked = await f.run({ text });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /必要上下文|输入预算/);
  assert.equal(f.calls.filter(call => call.phase === 'work').length, 1);
});

test('团队 codex 绑定持久化，切换模型或引擎清理旧档位，拒绝空模型与非法档位', t => {
  const f = fixture(t);
  f.store.saveAgent({ id: writer, providerId: 'api', model: 'api-model', reasoningEffort: 'high' });
  f.bind(writer);
  const saved = f.restart().store.getAgent(writer);
  assert.equal(saved.providerId, native);
  assert.equal(saved.model, 'native-model');
  assert.equal(saved.codexEffort, 'ultra');
  assert.ok(!saved.reasoningEffort);
  assert.throws(() => f.store.saveAgent({ id: writer, model: '' }), /模型/);
  assert.throws(() => f.store.saveAgent({ id: writer, codexEffort: ['low'] }), /强度|档位/);
  assert.equal(f.store.getAgent(writer).codexEffort, 'ultra');
  assert.ok(!f.store.saveAgent({ id: writer, model: 'automatic' }).codexEffort);
  f.bind(writer, 'high');
  assert.ok(!f.store.saveAgent({ id: writer, codexEffort: null }).codexEffort);
  f.bind(writer, 'low');
  const api = f.store.saveAgent({ id: writer, providerId: 'api', model: 'api-model', reasoningEffort: 'medium' });
  assert.ok(!api.codexEffort);
  assert.equal(api.reasoningEffort, 'medium');
});

test('仅修改 codex 绑定时保留成员职责、提示词、标签、技能和停用状态，显式清空则生效', t => {
  const f = fixture(t);
  const profile = { role: '文档校对', systemPrompt: '逐条核对已发布版本。', tags: ['文档', '版本'],
    skillIds: ['skill-a', 'skill-b'], enabled: false };
  f.store.saveAgent({ id: writer, ...profile });
  const binding = { providerId: native, model: 'native-model', codexEffort: 'low' };
  f.store.saveAgent({ id: writer, ...binding });
  const readSaved = () => {
    const { role, systemPrompt, tags, skillIds, enabled, providerId, model, codexEffort } = f.restart().store.getAgent(writer);
    return { role, systemPrompt, tags, skillIds, enabled, providerId, model, codexEffort };
  };
  assert.deepEqual(readSaved(), { ...profile, ...binding });
  const cleared = { role: '', systemPrompt: '', tags: [], skillIds: [] };
  f.store.saveAgent({ id: writer, ...cleared });
  assert.deepEqual(readSaved(), { ...cleared, ...binding, enabled: false });
});

test('旧团队 API 检查点的摘要格式不变，原生绑定不会继承 API 密钥或接受自动化跨引擎覆盖', t => {
  const f = fixture(t);
  const group = f.store.getGroup(groupId);
  const agent = f.store.getAgent(writer);
  const config = f.team.resolveAgentConfig(agent);
  const scope = teamScope({ group, agents: [agent], coordinatorId: lead, history: [], configs: new Map([[writer, config]]) });
  assert.equal(scope, fingerprint([groupId, group.projectId, lead, undefined, undefined, undefined, undefined, [
    [writer, agent.name, agent.role, agent.systemPrompt, agent.skillIds, agent.capability,
      config.providerId, config.baseUrl, config.protocol, config.model, config.reasoningEffort]
  ], []]));
  const bound = f.bind(writer);
  const current = f.team.resolveAgentConfig(bound);
  assert.ok(!current.apiKey);
  assert.equal(current.requestedReasoningEffort, 'ultra');
  assert.throws(() => f.team.resolveAgentConfig(bound, { providerId: 'api', model: 'other' }));
  assert.throws(() => f.team.resolveAgentConfig(bound, { reasoningEffort: 'low' }));
});

test('混合编组按成员路由和计费，API 咨询 codex 后继续，下一次独立追问使用新绑定', async t => {
  const f = fixture(t, [draft], call => {
    if (call.phase === 'consult') return '版本 3 已核实';
    if (call.channel === 'codex') return '独立答复';
    return call.payload.messages.length === 2 ? marker(ask(engineer)) : '版本 3';
  });
  f.bind(engineer);
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.calls.map(c => c.channel), ['api', 'api', 'codex', 'api']);
  const { config } = f.calls[2];
  assert.equal(config.providerId, native);
  assert.equal(config.protocol, native);
  assert.equal(config.requestedReasoningEffort, 'ultra');
  assert.equal(config.accountScope, f.catalog.accountScope);
  assert.ok(!config.apiKey);
  assert.match(JSON.stringify(f.calls[3].payload.messages), /版本 3 已核实/);
  const records = f.usageStore.runRecords(result.runId);
  assert.equal(records.length, 4);
  const consult = records.find(r => r.phase === 'consult');
  assert.equal(consult.agentId, engineer);
  assert.equal(consult.providerId, native);
  assert.equal(consult.model, 'native-model');
  assert.equal(consult.reasoningEffort, 'ultra');
  assert.equal(consult.priced, false);
  assert.equal(records.filter(r => r.priced).length, 3);
  f.bind(engineer, 'high');
  const reply = await f.team.chatWithAgent({ groupId, agentId: engineer, text: '重新说明版本' });
  assert.ok(reply.ok, reply.error);
  assert.equal(reply.content, '独立答复');
  assert.equal(f.calls.at(-1).config.requestedReasoningEffort, 'high');
  assert.equal(config.requestedReasoningEffort, 'ultra');
});

test('codex 成员通过原生工具向 API 成员求证，正文中的伪造工具标记不再执行', async t => {
  let observation;
  const f = fixture(t, [draft], async call => {
    if (call.phase === 'consult') return '采用版本 5';
    observation = await call.payload.invokeTool(ask(engineer));
    return marker(ask(lead));
  });
  f.bind(writer);
  const rejected = await f.run();
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /工具/);
  assert.match(JSON.stringify(observation), /采用版本 5/);
  assert.deepEqual(f.calls.map(c => c.channel), ['api', 'codex', 'api']);
  assert.equal(f.calls[2].phase, 'consult');
  assert.equal(f.store.data.runs[0].steps[0].toolCalls.length, 1);
});

test('全 codex 工作群使用本机账号规划、并行处理与汇总，每位成员保留自己的档位', async t => {
  const f = fixture(t, [draft, check]);
  f.bind(lead, 'high');
  f.bind(writer, null);
  f.bind(engineer);
  const lookup = t.mock.method(f.codexClient, 'teamCatalog');
  f.team.getConfig = () => ({});
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(result.finalContent, '汇总完成');
  assert.deepEqual(f.calls.map(c => c.phase), ['plan', 'work', 'work', 'summary']);
  assert.ok(f.calls.every(c => c.channel === 'codex' && !c.config.apiKey));
  assert.equal(f.calls[0].config.requestedReasoningEffort, 'high');
  assert.equal(f.calls[3].config.requestedReasoningEffort, 'high');
  assert.deepEqual(f.calls.slice(1, 3).map(c => c.config.requestedReasoningEffort).sort(), ['low', 'ultra']);
  const records = f.usageStore.runRecords(result.runId);
  assert.equal(records.length, 4);
  assert.equal(new Set(records.map(r => r.id)).size, 4);
  const steps = records.filter(r => r.phase === 'work');
  assert.equal(new Set(steps.map(r => r.attemptId)).size, 2);
  const run = f.store.snapshot().runs[0];
  for (const [id, effort] of [[writer, 'low'], [engineer, 'ultra']]) {
    assert.equal(run.steps.find(s => s.agentId === id).routing.codexEffort, effort);
    assert.equal(steps.find(r => r.agentId === id).reasoningEffort, effort);
  }
  assert.doesNotMatch(JSON.stringify(run), /test-account-a|offline-only/);
});

test('原生模型或选中档位失效、退出账号时拒绝派单，不能转交其他模型', async t => {
  for (const failure of ['model', 'effort', 'account']) {
    const f = fixture(t);
    const agent = f.bind(writer);
    if (failure === 'model') f.catalog.models.shift();
    if (failure === 'effort') f.catalog.models[0].effortOptions = ['low'];
    if (failure === 'account') f.codexClient.teamCatalog = async () => { throw new Error('请登录 codex'); };
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.ok(result.error.includes(agent.name), result.error);
    assert.equal(f.calls.length, 0);
    assert.equal(f.usageStore.reservations.size, 0);
  }
  const f = fixture(t, [draft], () => { throw Object.assign(new Error('codex 账号访问被拒绝'), { status: 403 }); });
  const agent = f.bind(writer, null, 'automatic');
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.ok(result.error.includes(agent.name), result.error);
  assert.deepEqual(f.calls.map(c => c.channel), ['api', 'codex']);
  assert.equal(f.calls[1].config.model, 'automatic');
  assert.ok(!f.calls[1].config.requestedReasoningEffort);
});

test('核对账号期间工作群变更，不能按旧目录、成员、总调度或费用上限派单', async t => {
  for (const change of [{ projectId: 'other' }, { coordinatorId: engineer },
    { memberIds: [lead, writer, engineer, 'agent-reviewer'] }, { runCostLimit: 10 }]) {
    const f = fixture(t);
    f.bind(writer);
    f.codexClient.teamCatalog = async () => {
      f.store.saveGroup({ id: groupId, ...change });
      return f.catalog;
    };
    const result = await f.run();
    assert.equal(result.ok, false, JSON.stringify(change));
    assert.equal(f.calls.length, 0);
    assert.equal(f.team.activeRuns.size, 0);
  }
});

test('独立追问等待账号核对时成员被移除、停用或新增群硬上限，均在发送前中止', async t => {
  for (const change of ['remove', 'disable', 'limit']) {
    const f = fixture(t);
    f.bind(writer);
    f.codexClient.teamCatalog = async () => {
      if (change === 'disable') f.store.saveAgent({ ...f.store.getAgent(writer), enabled: false });
      else if (change === 'remove') f.store.saveGroup({ id: groupId, memberIds: [lead, engineer] });
      else f.store.saveGroup({ id: groupId, runCostLimit: 1 });
      return f.catalog;
    };
    const reply = await f.team.chatWithAgent({ groupId, agentId: writer, text: '确认一下' });
    assert.equal(reply.ok, false, change);
    assert.equal(f.calls.length, 0);
    assert.equal(f.team.activeAgentThreads.size, 0);
    assert.equal(f.store.listMessages(groupId).length, 0);
  }
});

test('本次上限、工作群上限和月度硬预算均阻止无法预先保证费用的原生请求', async t => {
  for (const limit of ['run', 'group', 'monthlyCostLimit', 'monthlyTokenLimit']) {
    const f = fixture(t);
    f.bind(writer);
    if (limit === 'group') f.store.saveGroup({ id: groupId, runCostLimit: 100 });
    if (limit.startsWith('monthly')) f.usageStore.updateBudget({ enabled: true, hardStop: true, [limit]: 100000 });
    const result = await f.run(limit === 'run' ? { runCostLimit: 100 } : {});
    assert.equal(result.ok, false);
    assert.match(result.error, /预算|上限|费用/);
    if (limit !== 'run') {
      const reply = await f.team.chatWithAgent({ groupId, agentId: writer, text: '核对版本' });
      assert.equal(reply.ok, false);
      assert.match(reply.error, /预算|上限|费用/);
    }
    assert.equal(f.calls.length, 0);
    assert.equal(f.usageStore.reservations.size, 0);
  }
});

async function workspace(t, { access = 'write', approve = () => true } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-native-team-')));
  const projectStore = new ProjectChatStore(path.join(root, 'projects.json'));
  const policy = new PermissionStore(path.join(root, 'policy.json'));
  const permissions = new PermissionService({ store: policy, sandboxDir: path.join(root, 'sandbox'), requestTimeoutMs: 3000 });
  const fileTools = new FileTools({ permissions });
  const commandTools = new CommandTools({ permissions, fileTools, sandboxDir: permissions.sandboxDir });
  const requests = [];
  permissions.on('request', request => {
    requests.push(request);
    const approved = approve(request);
    if (approved !== undefined) permissions.resolveRequest(request.id, { approved, remember: 'session' });
  });
  t.after(async () => {
    await commandTools.shutdown();
    policy.finalize();
    projectStore.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'draft.txt'), '原始草稿');
  const grant = policy.addFolder({ path: dir, access });
  const project = await projectStore.registerProject(dir, permissions);
  return { dir, projectId: project.id, grant, requests, permissions, tools: { projectStore, fileTools, commandTools } };
}

test('codex 无绑定、只读目录、可写项目独立追问与自动化均不能修改文件或运行命令', async t => {
  const { projectId, dir, grant, permissions, tools, requests } = await workspace(t, { access: 'read' });
  const f = fixture(t, [draft], async ({ payload }) => {
    const read = { action: 'fs.read', args: { path: 'draft.txt' } };
    assert.ok(!payload.teamActions?.some(action => ['fs.write', 'fs.mkdir', 'shell.exec', 'mcp.call'].includes(action)));
    if (!payload.teamActions?.includes('fs.read')) {
      if (payload.invokeTool) assert.throws(() => payload.invokeTool(read), /不能调用|未开放/);
      return '无读取权限';
    }
    const observation = await payload.invokeTool(read);
    assert.ok(observation.ok, observation.error);
    assert.match(JSON.stringify(observation), /原始草稿/);
    assert.throws(() => payload.invokeTool({ action: 'fs.write', args: { path: 'draft.txt', content: '改写' } }));
    return '已成功读取';
  }, tools);
  f.bind(writer);
  const group = f.store.saveGroup({ name: '项目组', memberIds: [lead, writer], coordinatorId: lead, projectId });
  for (const id of [group.id, groupId]) {
    const expected = id === group.id ? '已成功读取' : '无读取权限';
    const run = await f.run({ groupId: id });
    assert.ok(run.ok, run.error);
    assert.equal(run.finalContent, expected);
    const reply = await f.team.chatWithAgent({ groupId: id, agentId: writer, text: '读一下' });
    assert.ok(reply.ok, reply.error);
    assert.equal(reply.content, expected);
  }
  permissions.store.updateFolder(grant.id, { access: 'write' });
  const automated = await f.run({ groupId: group.id }, undefined, { origin: 'automation', automationId: 'test' });
  assert.equal(automated.finalContent, '已成功读取', automated.error);
  const reply = await f.team.chatWithAgent({ groupId: group.id, agentId: writer, text: '再读一次' });
  assert.equal(reply.content, '已成功读取', reply.error);
  assert.deepEqual(requests, []);
  assert.equal(fs.readFileSync(path.join(dir, 'draft.txt'), 'utf8'), '原始草稿');
});

test('命令策略 deny 时仍能写入，未声明的命令无法调用，要求命令验收的步骤不派给 codex', async t => {
  const { projectId, dir, tools, permissions, requests } = await workspace(t);
  permissions.store.setToolPolicies({ commandAccess: 'deny' });
  const assignments = [draft];
  const command = 'echo ma-denied';
  const f = fixture(t, assignments, async ({ payload }) => {
    assert.ok(!payload.teamActions.includes('shell.exec'));
    assert.throws(() => payload.invokeTool({ action: 'shell.exec', args: { command, cwd: '.' } }), /不能调用|未开放/);
    await payload.invokeTool({ action: 'fs.write', args: { path: 'new.txt', content: '可写' } });
    return '已写入';
  }, tools);
  const agent = f.bind(writer);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), '可写');
  assignments[0] = { ...draft, acceptance: { checks: [{ command, cwd: dir }] } };
  const blocked = await f.run();
  assert.equal(blocked.ok, false);
  assert.ok(blocked.error.includes(agent.name), blocked.error);
  assert.deepEqual(f.calls.map(c => c.phase), ['plan', 'work', 'plan']);
  assert.deepEqual(requests.map(r => r.operation), ['write']);
});

test('手动 codex 成员逐次审批建目录、新增、覆盖和真实命令，回读与退出码进入验收', async t => {
  const { dir, projectId, tools, requests } = await workspace(t);
  const command = 'echo ma-team-proof';
  const file = path.join(dir, 'draft.txt');
  const acceptance = { files: [file], checks: [{ command, cwd: dir }] };
  const f = fixture(t, [{ ...draft, acceptance }], async ({ payload }) => {
    const invoke = (action, args) => payload.invokeTool({ action, args });
    await invoke('fs.mkdir', { path: 'notes' });
    await invoke('fs.write', { path: 'notes/new.txt', content: '记录' });
    await invoke('fs.read', { path: 'draft.txt' });
    await invoke('fs.write', { path: 'draft.txt', content: '交付正文' });
    await invoke('fs.read', { path: 'draft.txt' });
    const result = await invoke('shell.exec', { command, cwd: '.' });
    assert.equal(result.stdout.trim(), 'ma-team-proof');
    return '已更新并回读';
  }, tools);
  const agent = f.bind(writer);
  const group = f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const [run] = f.store.snapshot().runs;
  const [step] = run.steps;
  assert.deepEqual(requests.map(r => r.operation), ['mkdir', 'write', 'write', 'execute']);
  assert.equal(new Set(requests.map(r => r.id)).size, 4);
  assert.deepEqual(requests[2].preview.rows.map(row => row.text), ['原始草稿', '交付正文']);
  assert.equal(requests[3].cwd, dir);
  assert.ok(step.attemptId);
  for (const { allowSession, allowRun, context } of requests) {
    assert.equal(allowSession, false);
    assert.equal(allowRun, false);
    assert.equal(context.codex, true);
    assert.equal(context.groupId, groupId);
    assert.equal(context.groupName, group.name);
    assert.equal(context.agentId, writer);
    assert.equal(context.agentName, agent.name);
    assert.equal(context.runId, run.id);
    assert.equal(context.stepIndex, 0);
    assert.equal(context.attemptId, step.attemptId);
  }
  assert.deepEqual(step.verification.verifiedFiles, [file]);
  assert.deepEqual(step.verification.exitCodes, [0]);
  assert.equal(fs.readFileSync(file, 'utf8'), '交付正文');
  assert.equal(fs.readFileSync(path.join(dir, 'notes/new.txt'), 'utf8'), '记录');
});

async function reviewedDocuments(t, scenario) {
  const { dir, projectId, tools, requests } = await workspace(t);
  const files = ['需求文档.md', '开发文档.md'];
  if (scenario === 'overwrite') fs.writeFileSync(path.join(dir, files[1]), '旧开发文档');
  const texts = files.map((name, i) => '已交付' + name + '\n' + (i ? '金额 37650 分' : '金额 376.50 EUR'));
  const contents = files.map(name => name + '正文' + (scenario === 'sensitive' ? '\npassword=offline-value' : ''));
  const assignments = [writer, engineer].map((agentId, i) => ({
    agentId, task: '撰写' + files[i], dependsOn: i ? [0] : [], goalIds: [i + 1],
    acceptance: { files: scenario === 'text' ? [] : [path.join(dir, files[i])], review: '核对交付与来源' }
  }));
  const evidence = [];
  const f = fixture(t, assignments, async ({ config, payload, phase }) => {
    if (phase === 'review') {
      const review = JSON.parse(payload.messages.at(-1).content);
      evidence.push(review.evidence);
      const [id] = review.goalIds;
      const reference = scenario !== 'text' && !(scenario === 'missing' && id === 2);
      return JSON.stringify({ goals: [{ id, passed: true, feedback: '已核对', ...(reference && { fileRefs: [1] }) }] });
    }
    const second = config.requestedReasoningEffort === 'high';
    const name = files[Number(second)];
    if (scenario === 'text') return texts[Number(second)];
    const read = path => payload.invokeTool({ action: 'fs.read', args: { path } });
    if (second) {
      await read(scenario === 'overwrite' ? name : 'draft.txt');
      await read(files[0]);
      await read(files[0]);
    }
    await payload.invokeTool({ action: 'fs.write', args: { path: name, content: contents[Number(second)] } });
    await read(name);
    return texts[Number(second)];
  }, { ...tools, summary: '【目标 1】' + texts[0] + '\n【目标 2】' + texts[1] });
  if (scenario === 'different') f.bind(lead, null, 'automatic');
  else f.bind(lead);
  f.bind(writer, 'low');
  f.bind(engineer, 'high');
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run({ text: '交付物\n1. 需求说明\n2. 开发说明' });
  assert.ok(result.ok && !result.partial, result.error);
  const disk = fs.readFileSync(f.store.filePath, 'utf8');
  const snapshot = JSON.stringify(f.store.snapshot());
  const summary = JSON.stringify(f.calls.filter(call => call.phase === 'summary').map(call => call.payload.messages));
  for (const name of files) {
    assert.ok(![disk, snapshot, summary].some(copy => copy.includes(name + '正文')));
  }
  return { dir, evidence, requests, files, texts, contents, result, phases: f.calls.map(call => call.phase) };
}

test('原生双文档复核回执排除无关和重复读取，按目标编号交付原文，无额外汇总', async t => {
  const { dir, evidence, requests, files, texts, contents, result, phases } = await reviewedDocuments(t);
  assert.deepEqual(phases, ['plan', 'work', 'review', 'work', 'review']);
  assert.equal(result.finalContent, '【目标 1】\n' + texts[0] + '\n\n【目标 2】\n' + texts[1]);
  assert.equal(requests.length, 2);
  assert.deepEqual(evidence.map(e => e.verifiedFiles), files.map(file => [path.join(dir, file)]));
  assert.deepEqual(evidence.map(e => e.document), contents);
  assert.deepEqual(evidence.map(e => e.fileReceipts), [
    [{ writes: 1, creates: 1, upstream: [], recovered: false }],
    [{ writes: 1, creates: 1, upstream: ['需求文档.md'], recovered: false }]
  ]);
});

test('缺少文件引用、纯文字或覆盖已有文档时仍由总调度汇总', async t => {
  for (const scenario of ['missing', 'text', 'overwrite']) {
    const { phases, evidence } = await reviewedDocuments(t, scenario);
    assert.deepEqual(phases, ['plan', 'work', 'review', 'work', 'review', 'summary'], scenario);
    if (scenario === 'overwrite') assert.ok(!('document' in evidence[1]));
  }
});

test('团队复核不向不同模型发送文档，敏感内容同模型也不提供，只保留操作回执', async t => {
  for (const scenario of ['different', 'sensitive']) {
    const { evidence } = await reviewedDocuments(t, scenario);
    assert.equal(evidence.length, 2);
    assert.ok(evidence.every(e => e.fileReceipts.length === 1 && !('document' in e)), scenario);
  }
});

test('复核原文仅限全体复核者同账号同模型、单份新建 Markdown、完整回读且不超过 4096 字符', () => {
  const config = { providerId: native, accountScope: 'same', model: 'alpha' };
  const configs = new Map([[writer, config], [lead, config], [engineer, { ...config, accountScope: 'other' }]]);
  for (const scenario of ['valid', 'long', 'multiple', 'other-format', 'changed']) {
    const file = path.resolve(scenario === 'other-format' ? 'report.txt' : 'report.md');
    const content = '文'.repeat(scenario === 'long' ? 4097 : 4096);
    const files = scenario === 'multiple' ? [file, path.resolve('second.md')] : [file];
    const evidence = createAcceptance({ files, checks: [] });
    evidence.observe({ action: 'fs.write', args: { content } }, { path: file, ok: true, created: true });
    assert.equal(evidence.reviewDocument(configs, writer, [lead]), undefined);
    evidence.observe({ action: 'fs.read' }, { path: file, ok: true, content: scenario === 'changed' ? '新版本' : content });
    assert.equal(evidence.reviewDocument(configs, writer, [lead]), scenario === 'valid' ? content : undefined, scenario);
    assert.equal(evidence.reviewDocument(configs, writer, [lead, engineer]), undefined);
    assert.ok(!JSON.stringify(evidence.snapshot()).includes(content));
  }
});

for (const cancel of [false, true]) {
  test('并行 codex 成员独立审批，' + (cancel ? '单独取消' : '拒绝') + '不影响另一成员，过期批准无效', async t => {
    const ready = Promise.withResolvers();
    const { dir, projectId, tools, requests, permissions } = await workspace(t, { approve() {
      if (requests.length === 2) ready.resolve();
    } });
    const f = fixture(t, [draft, check], async ({ payload, config }) => {
      const id = config.requestedReasoningEffort === 'low' ? writer : engineer;
      await payload.invokeTool({ action: 'fs.write', args: { path: id + '.txt', content: id } });
      return '已写入 ' + id;
    }, tools);
    f.bind(writer, 'low');
    f.bind(engineer, 'high');
    f.store.saveGroup({ id: groupId, projectId });
    const pending = f.run();
    await Promise.race([pending, ready.promise]);
    assert.equal(requests.length, 2);
    const first = requests.find(r => r.context.agentId === writer);
    const peer = requests.find(r => r.context.agentId === engineer);
    assert.notEqual(first.context.attemptId, peer.context.attemptId);
    assert.deepEqual(fs.readdirSync(dir), ['draft.txt']);
    if (cancel) {
      assert.ok(f.team.cancelStep(first.context.runId, first.context.stepIndex, first.context.attemptId).ok);
    } else {
      assert.ok(permissions.resolveRequest(first.id, { approved: false }).ok);
    }
    assert.equal(permissions.resolveRequest(first.id, { approved: true }).ok, false);
    assert.ok(permissions.resolveRequest(peer.id, { approved: true }).ok);
    const result = await pending;
    assert.ok(result.partial, result.error);
    const [run] = f.store.snapshot().runs;
    assert.deepEqual(run.steps.map(s => s.status), [cancel ? 'canceled' : 'failed', 'completed']);
    if (!cancel) assert.equal(run.steps[0].toolCalls[0].code, 'user_denied');
    assert.equal(fs.existsSync(path.join(dir, writer + '.txt')), false);
    assert.equal(fs.readFileSync(path.join(dir, engineer + '.txt'), 'utf8'), engineer);
    assert.equal(permissions.pendingRequests.size, 0);
  });
}

test('两个并行 codex 成员都读过相同原文时，仅一个写入生效，另一成员收到冲突', async t => {
  const { dir, projectId, tools } = await workspace(t);
  const ready = Promise.withResolvers();
  let readers = 0;
  const f = fixture(t, [draft, check], async ({ payload, config }) => {
    const file = { path: 'draft.txt' };
    await payload.invokeTool({ action: 'fs.read', args: file });
    if (++readers === 2) ready.resolve();
    await ready.promise;
    await payload.invokeTool({ action: 'fs.write', args: { ...file, content: config.memberName } });
    return '完成';
  }, tools);
  f.bind(writer);
  f.bind(engineer);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.ok(result.partial, result.error);
  const [{ steps }] = f.store.snapshot().runs;
  const winner = steps.find(s => s.status === 'completed');
  assert.equal(steps.find(s => s.status === 'failed').toolCalls.at(-1).code, 'write_conflict');
  assert.equal(fs.readFileSync(path.join(dir, 'draft.txt'), 'utf8'), f.store.getAgent(winner.agentId).name);
  assert.deepEqual(fs.readdirSync(dir), ['draft.txt']);
});

test('审批期间成员停用或项目解绑，批准后也不能提交写入', async t => {
  for (const change of ['disable', 'unbind']) {
    const { projectId, dir, tools, requests } = await workspace(t, { approve() {
      if (change === 'disable') f.store.saveAgent({ ...f.store.getAgent(writer), enabled: false });
      else f.store.saveGroup({ id: groupId, projectId: 'default' });
      return true;
    } });
    const f = fixture(t, [draft], async ({ payload }) => {
      await payload.invokeTool({ action: 'fs.write', args: { path: 'new.txt', content: '禁止提交' } });
      return '已写入';
    }, tools);
    f.bind(writer);
    f.store.saveGroup({ id: groupId, projectId });
    const result = await f.run();
    assert.equal(requests.length, 1, result.error);
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(path.join(dir, 'new.txt')), false);
  }
});

test('同一项目并行审批时，已执行的命令使待批文件操作失效，新任务可以重新申请', async t => {
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const { projectId, dir, tools, requests, permissions } = await workspace(t, { approve() {
    if (requests.length === 2) ready.resolve();
    if (requests.length > 2) return true;
  } });
  const f = fixture(t, [draft, check], async ({ payload, config }) => {
    if (config.requestedReasoningEffort === 'high') {
      const run = await payload.invokeTool({ action: 'shell.exec', args: { command: 'echo ma-command', cwd: '.' } });
      done.resolve(run.stdout.trim());
    } else {
      await payload.invokeTool({ action: 'fs.write', args: { path: 'report.txt', content: '交付' } });
    }
    return '完成';
  }, tools);
  f.bind(writer, 'low');
  f.bind(engineer, 'high');
  f.store.saveGroup({ id: groupId, projectId });
  const pending = f.run();
  await Promise.race([pending, ready.promise]);
  assert.equal(requests.length, 2);
  const command = requests.find(r => r.operation === 'execute');
  assert.ok(permissions.resolveRequest(command.id, { approved: true }).ok);
  assert.equal(await Promise.race([done.promise, pending]), 'ma-command');
  const write = requests.find(r => r.operation === 'write');
  assert.ok(permissions.resolveRequest(write.id, { approved: true }).ok);
  const run = await pending;
  assert.ok(run.partial, run.error);
  assert.equal(f.store.snapshot().runs[0].steps[0].toolCalls[0].code, 'write_conflict');
  assert.equal(fs.existsSync(path.join(dir, 'report.txt')), false);
  const retry = fixture(t, [draft], async ({ payload }) => {
    await payload.invokeTool({ action: 'fs.write', args: { path: 'report.txt', content: '重试' } });
    return '完成';
  }, tools);
  retry.bind(writer);
  retry.store.saveGroup({ id: groupId, projectId });
  const retried = await retry.run();
  assert.ok(retried.ok, retried.error);
  assert.equal(requests.length, 3);
  assert.equal(fs.readFileSync(path.join(dir, 'report.txt'), 'utf8'), '重试');
});

test('codex 成员实际命令超时后记录结果待核实，不重放命令或启动依赖步骤', async t => {
  const { projectId, tools, requests } = await workspace(t);
  const f = fixture(t, [draft, { ...check, dependsOn: [0] }], async ({ payload }) => {
    await payload.invokeTool({ action: 'shell.exec', args: {
      command: 'node -e "setTimeout(() => {}, 4000)"', cwd: '.', timeoutMs: 1000
    } });
    return '不应交付';
  }, tools);
  f.bind(writer);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  const [run] = f.store.snapshot().runs;
  assert.deepEqual(run.steps.map(step => step.status), ['failed', 'skipped']);
  const [call] = run.steps[0].toolCalls;
  assert.ok(call.timedOut && call.uncertain, JSON.stringify(call));
  assert.equal(requests.length, 1);
  assert.equal(tools.commandTools.running.size, 0);
  assert.equal(f.store.data.checkpoints[run.id], undefined);
});

test('codex 写入等待审批时客户端中断，重载磁盘记录确认未放行，不重放或恢复', async t => {
  const { projectId, tools, dir, requests } = await workspace(t, { approve() {
    fs.copyFileSync(f.store.filePath, snapshot);
    return false;
  } });
  const snapshot = path.join(dir, '..', 'interrupted-team.json');
  const f = fixture(t, [draft], async ({ payload }) => {
    await payload.invokeTool({ action: 'fs.write', args: { path: 'new.txt', content: '禁止重放' } });
    return '不应交付';
  }, tools);
  f.bind(writer);
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.equal(result.ok, false);
  assert.equal(requests.length, 1);
  const saved = JSON.parse(fs.readFileSync(snapshot, 'utf8'));
  assert.equal(saved.runs[0].steps[0].toolCalls[0].code, 'awaiting_approval');
  const restored = new TeamStore(snapshot, f.usageStore);
  try {
    const [run] = restored.snapshot().runs;
    const [call] = run.steps[0].toolCalls;
    assert.equal(run.status, 'failed');
    assert.equal(call.status, 'interrupted');
    assert.equal(call.code, 'approval_interrupted');
    assert.ok(!call.uncertain);
    assert.equal(restored.data.checkpoints[run.id], undefined);
    assert.equal(fs.existsSync(path.join(dir, 'new.txt')), false);
  } finally {
    restored.finalize();
  }
});

// 保留工具实际提交后、回执到达编排器之前的两份磁盘记录，模拟用量账本与步骤同时重启。
async function interruptedOperation(t, { command = false, resumeWith } = {}) {
  const { projectId, tools, dir, requests } = await workspace(t);
  const file = path.join(dir, 'proof.txt');
  const teamFile = path.join(dir, '..', 'crash-team.json');
  const usageFile = path.join(dir, '..', 'crash-usage.json');
  const second = path.join(dir, 'development.md');
  const assignment = command ? draft : { ...draft, acceptance: { files: resumeWith ? [file, second] : [file] } };
  const content = '已审批但回执尚未到达的文件正文';
  const f = fixture(t, [assignment], async ({ payload }) => {
    if (command) {
      await payload.invokeTool({ action: 'shell.exec', args: { command: 'echo ma-once', cwd: '.' } });
    } else {
      await payload.invokeTool({ action: 'fs.write', args: { path: 'proof.txt', content } });
      if (resumeWith) throw new Error('模拟丢失第一份文档的回执');
      await payload.invokeTool({ action: 'fs.read', args: { path: 'proof.txt' } });
    }
    return '原进程已执行';
  }, tools);
  f.bind(lead);
  f.bind(writer);
  f.store.saveGroup({ id: groupId, memberIds: [lead, writer], projectId });
  const target = command ? tools.commandTools : tools.fileTools;
  const method = command ? 'execute' : 'writeText';
  const original = target[method].bind(target);
  const operation = t.mock.method(target, method, async (...args) => {
    const result = await original(...args);
    assert.ok(result.ok);
    if (fs.existsSync(teamFile)) return result;
    fs.copyFileSync(f.store.filePath, teamFile);
    fs.copyFileSync(f.usageStore.filePath, usageFile);
    if (fs.existsSync(f.usageStore.pendingPath)) fs.copyFileSync(f.usageStore.pendingPath, usageFile + '.pending');
    return result;
  });
  const result = await f.run();
  assert.equal(result.ok, !resumeWith, result.error);
  assert.equal(operation.mock.callCount(), 1);
  assert.equal(requests.length, 1);
  assert.ok(!fs.readFileSync(teamFile, 'utf8').includes(content));
  const usageStore = new UsageStore(usageFile);
  const store = new TeamStore(teamFile, usageStore);
  const run = store.data.runs[0];
  const resumeCalls = [];
  const codexClient = { ...f.codexClient, async streamChat(config, payload) {
    resumeCalls.push(payload);
    if (resumeWith) {
      await payload.invokeTool({ action: 'fs.write', args: { path: resumeWith, content: '开发文档' } });
      await payload.invokeTool({ action: 'fs.read', args: { path: resumeWith } });
    }
    return { model: config.model, content: '直接复用', usage: { inputTokens: 100, outputTokens: 10 } };
  } };
  const team = new TeamOrchestrator({ store, usageStore, codexClient, ...tools });
  t.after(() => { store.finalize(); usageStore.finalize(); });
  return { team, run, file, second, content, requests, operation, resumeCalls, catalog: f.catalog };
}

test('codex 已写未回报时仅核实并复用原文，重新推理不再获准写同一文件', async t => {
  const { team, run, file, content, requests, operation, resumeCalls } = await interruptedOperation(t);
  assert.equal(run.status, 'paused');
  assert.equal(run.steps[0].status, 'queued');
  assert.equal(run.steps[0].toolCalls[0].code, 'verify_write');
  const oldAttempt = run.steps[0].attemptId;
  const result = await team.resume(run.id);
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent, '直接复用');
  assert.equal(resumeCalls.length, 1);
  assert.ok(!resumeCalls[0].teamActions.includes('fs.write'));
  assert.equal(requests.length, 1);
  assert.equal(operation.mock.callCount(), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
  const [current] = team.store.data.runs;
  const [step] = current.steps;
  assert.notEqual(step.attemptId, oldAttempt);
  assert.deepEqual(step.verification.verifiedFiles, [file]);
  assert.equal(step.toolCalls[0].status, 'completed');
  assert.equal(step.toolCalls[0].code, 'write_verified');
  assert.equal(current.status, 'completed');
  assert.deepEqual(team.usageStore.runRecords(run.id).map(row => row.phase).sort(), ['plan', 'work']);
  await assert.rejects(team.resume(run.id), /未暂停/);
});

test('codex 已写未回报后账号变化或文件被修改不再派发，保留外部改动', async t => {
  const { team, run, file, content, catalog, requests, operation, resumeCalls } = await interruptedOperation(t);
  const account = catalog.accountScope;
  catalog.accountScope = 'different-account';
  await assert.rejects(team.resume(run.id), /变化|核实/);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
  catalog.accountScope = account;
  fs.writeFileSync(file, '外部修订');
  await assert.rejects(team.resume(run.id), /变化|核实/);
  assert.equal(resumeCalls.length, 0);
  assert.equal(requests.length, 1);
  assert.equal(operation.mock.callCount(), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '外部修订');
});

test('双文档中断后只审批缺失目标，复用文件仍计入验收', async t => {
  const { team, run, file, second, content, requests } = await interruptedOperation(t, { resumeWith: 'development.md' });
  const result = await team.resume(run.id);
  assert.ok(result.ok, result.error);
  assert.deepEqual(requests.map(r => r.targetPath), [file, second]);
  assert.notEqual(requests[0].context.attemptId, requests[1].context.attemptId);
  assert.deepEqual(team.store.data.runs[0].steps[0].verification.verifiedFiles, [file, second]);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
  assert.equal(fs.readFileSync(second, 'utf8'), '开发文档');
});

test('双文档恢复时拒绝重写已核实文件和验收范围外的路径，不再弹出审批', async t => {
  for (const resumeWith of ['sub/../proof.txt', 'unrelated.md']) {
    const { team, run, file, second, content, requests } = await interruptedOperation(t, { resumeWith });
    const result = await team.resume(run.id);
    assert.equal(result.ok, false, resumeWith);
    const [step] = team.store.data.runs[0].steps;
    assert.equal(step.toolCalls.at(-1).code, 'operation_not_enabled');
    assert.equal(requests.length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), content);
    assert.deepEqual(fs.readdirSync(path.dirname(second)).sort(), ['draft.txt', 'proof.txt']);
  }
});

test('codex 已执行命令但未收到回执时结果仍未知，禁止重放和重新推理', async t => {
  const { team, run, requests, operation, resumeCalls } = await interruptedOperation(t, { command: true });
  const [call] = run.steps[0].toolCalls;
  assert.equal(run.status, 'failed');
  assert.equal(call.action, 'shell.exec');
  assert.equal(call.status, 'interrupted');
  assert.ok(call.uncertain);
  assert.ok(!team.store.data.checkpoints[run.id]);
  await assert.rejects(team.resume(run.id), /未暂停/);
  assert.equal(operation.mock.callCount(), 1);
  assert.equal(requests.length, 1);
  assert.equal(resumeCalls.length, 0);
});

test('已验收需求后工程成员断网，重启只补缺失步骤和依赖项，原文件变化先阻断', async t => {
  const { projectId, tools, requests, dir } = await workspace(t);
  const file = path.join(dir, '需求.md');
  const second = path.join(dir, '开发.md');
  let offline = true;
  const f = fixture(t, [
    { ...draft, acceptance: { files: [file] } },
    { ...check, dependsOn: [0], acceptance: { files: [second] } },
    { agentId: lead, task: '整理目录', dependsOn: [1] }
  ], async ({ payload, config, channel }) => {
    if (channel === 'api') return '目录已确认';
    const first = config.requestedReasoningEffort === 'low';
    if (!first && offline) throw new Error('网络异常');
    const target = first ? file : second;
    const content = first ? '需求已确认' : '开发方案';
    await payload.invokeTool({ action: 'fs.write', args: { path: target, content } });
    await payload.invokeTool({ action: 'fs.read', args: { path: target } });
    return content;
  }, tools);
  f.bind(writer, 'low');
  f.bind(engineer, 'high');
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.run();
  assert.ok(paused.paused, paused.error);
  const team = f.restart();
  const [saved] = team.store.data.runs;
  assert.deepEqual(saved.steps.map(s => s.status), ['completed', 'queued', 'queued']);
  assert.match(saved.pauseReason, /网络|连接/);
  assert.equal(saved.steps[0].verification.status, 'passed');
  const interruption = saved.steps[1].interruption;
  assert.equal(interruption.errorCategory, 'unavailable');
  assert.match(interruption.error, /网络异常/);
  const firstAttempt = saved.steps[0].attemptId;
  const calls = f.calls.length;
  fs.writeFileSync(file, '外部修改');
  offline = false;
  await assert.rejects(team.resume(paused.runId), /变化/);
  assert.equal(f.calls.length, calls);
  fs.writeFileSync(file, '需求已确认');
  const result = await team.resume(paused.runId);
  assert.ok(result.ok, result.error);
  const [run] = team.store.data.runs;
  assert.deepEqual(run.steps.map(s => s.attemptNo), [1, 2, 1]);
  assert.equal(run.steps[0].attemptId, firstAttempt);
  assert.notEqual(run.steps[1].attemptId, interruption.attemptId);
  assert.equal(run.steps[1].verification.status, 'passed');
  assert.equal(f.calls.filter(c => c.phase === 'plan').length, 1);
  assert.deepEqual(requests.map(r => r.context.agentId), [writer, engineer]);
  assert.equal(fs.readFileSync(second, 'utf8'), '开发方案');
  assert.equal(team.store.data.checkpoints[paused.runId], undefined);
});

test('并行成员限流等独立文件验收后才暂停，手动继续仍失败时保留部分交付', async t => {
  const { projectId, tools, requests, dir } = await workspace(t);
  const file = path.join(dir, '独立.md');
  const f = fixture(t, [{ ...draft, acceptance: { files: [file] } }, check],
    async ({ payload, config }) => {
      if (config.requestedReasoningEffort === 'high') throw new Error('请求过于频繁');
      await payload.invokeTool({ action: 'fs.write', args: { path: file, content: '独立成果' } });
      await payload.invokeTool({ action: 'fs.read', args: { path: file } });
      return '独立成果';
    }, tools);
  f.bind(writer, 'low');
  f.bind(engineer, 'high');
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.run();
  assert.ok(paused.paused, paused.error);
  assert.equal(f.store.data.runs[0].steps[1].interruption.errorCategory, 'rate_limited');
  assert.equal(f.calls.filter(call => call.phase === 'work').length, 2);
  const result = await f.team.resume(paused.runId);
  assert.ok(result.partial, result.error);
  assert.match(result.finalContent, /独立成果/);
  assert.equal(f.store.data.checkpoints[result.runId], undefined);
  assert.equal(requests.length, 1);
  assert.equal(f.calls.filter(call => call.phase === 'work').length, 3);
});

test('断网前的失败步骤已有文件操作，保留部分交付且绝不重放', async t => {
  const { projectId, tools, requests, dir } = await workspace(t);
  const file = path.join(dir, '首份.md');
  const f = fixture(t, [{ ...draft, acceptance: { files: [file] } }, { ...check, dependsOn: [0] }],
    async ({ payload, config }) => {
      if (config.requestedReasoningEffort === 'high') {
        await payload.invokeTool({ action: 'fs.write', args: { path: '在途.md', content: '保留原文' } });
        throw new Error('网络异常');
      }
      await payload.invokeTool({ action: 'fs.write', args: { path: file, content: '已确认' } });
      await payload.invokeTool({ action: 'fs.read', args: { path: file } });
      return '首份已确认';
    }, tools);
  f.bind(writer, 'low');
  f.bind(engineer, 'high');
  f.store.saveGroup({ id: groupId, projectId });
  const result = await f.run();
  assert.ok(result.partial, result.error);
  assert.equal(f.store.data.checkpoints[result.runId], undefined);
  await assert.rejects(f.team.resume(result.runId), /未暂停/);
  assert.equal(requests.length, 2);
  assert.equal(fs.readFileSync(path.join(dir, '在途.md'), 'utf8'), '保留原文');
});

test('恢复期间等待 codex 目录时文件、权限或成员档位变化，派发前保留检查点且不扣费', async t => {
  const { projectId, tools, requests, dir, permissions, grant } = await workspace(t);
  const file = path.join(dir, '上游.md');
  const f = fixture(t, [{ ...draft, acceptance: { files: [file] } }, { ...check, dependsOn: [0] }],
    async ({ payload, config }) => {
      if (config.requestedReasoningEffort !== 'low') return '已继续';
      await payload.invokeTool({ action: 'fs.write', args: { path: file, content: '已验收' } });
      await payload.invokeTool({ action: 'fs.read', args: { path: file } });
      f.team.pause(f.store.data.runs[0].id);
      return '上游已验收';
    }, tools);
  f.bind(writer, 'low');
  f.bind(engineer, 'high');
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.run();
  assert.ok(paused.paused, paused.error);
  const team = f.restart();
  const calls = f.calls.length;
  const usage = f.usageStore.runTotals(paused.runId).calls;
  const original = { ...team.store.getAgent(engineer) };
  for (const change of [
    () => fs.writeFileSync(file, '外部更改'),
    () => permissions.store.updateFolder(grant.id, { access: 'read' }),
    () => team.store.saveAgent({ ...original, codexEffort: 'ultra' })
  ]) {
    f.codexClient.teamCatalog = async () => { change(); return f.catalog; };
    await assert.rejects(team.resume(paused.runId), /变化|更改|权限/);
    assert.equal(f.calls.length, calls);
    assert.equal(f.usageStore.runTotals(paused.runId).calls, usage);
    assert.equal(team.store.data.runs[0].status, 'paused');
    assert.ok(team.store.data.checkpoints[paused.runId]);
    permissions.store.updateFolder(grant.id, { access: 'write' });
    fs.writeFileSync(file, '已验收');
  }
  team.store.saveAgent(original);
  f.codexClient.teamCatalog = async () => f.catalog;
  const result = await team.resume(paused.runId);
  assert.ok(result.ok, result.error);
  assert.equal(requests.length, 1);
});

test('重启恢复核对已交付文件，暂停前操作不重放，下一成员命令重新审批', async t => {
  const { projectId, tools, requests, dir } = await workspace(t);
  const f = fixture(t, [draft, { ...check, dependsOn: [0] }], async ({ payload, config }) => {
    if (config.requestedReasoningEffort === 'low') {
      await payload.invokeTool({ action: 'fs.write', args: { path: 'draft.txt.new', content: '已交付' } });
      f.team.pause(f.store.data.runs[0].id);
      return '文件已写入';
    }
    await payload.invokeTool({ action: 'shell.exec', args: { command: 'echo ma-resumed', cwd: '.' } });
    return '检查完成';
  }, tools);
  f.bind(writer, 'low');
  f.bind(engineer, 'high');
  f.store.saveGroup({ id: groupId, projectId });
  const paused = await f.run();
  assert.ok(paused.paused, paused.error);
  assert.deepEqual(requests.map(r => r.operation), ['write']);
  const team = f.restart();
  const file = path.join(dir, 'draft.txt.new');
  fs.writeFileSync(file, '外部更改');
  await assert.rejects(team.resume(paused.runId), /变化|改动|不一致|核实/);
  assert.equal(requests.length, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '外部更改');
  fs.writeFileSync(file, '已交付');
  team.commandTools = null;
  await assert.rejects(team.resume(paused.runId), /权限.*变化/);
  assert.equal(requests.length, 1);
  team.commandTools = tools.commandTools;
  const completed = await team.resume(paused.runId, () => {});
  assert.ok(completed.ok, completed.error);
  assert.deepEqual(requests.map(r => [r.context.agentId, r.operation]), [[writer, 'write'], [engineer, 'execute']]);
  assert.notEqual(requests[0].context.attemptId, requests[1].context.attemptId);
  assert.equal(f.calls.filter(c => c.channel === 'codex').length, 2);
});

test('未绑定项目的原生成员不接收要求文件写入或命令结果的验收任务，拦截后不改派、不发起推理', async t => {
  const dir = os.tmpdir();
  for (const acceptance of [{ files: [path.join(dir, 'deliverable.md')] }, { checks: [{ command: 'node --test', cwd: dir }] }]) {
    const f = fixture(t, [{ ...draft, acceptance }]);
    const agent = f.bind(writer);
    const result = await f.run();
    assert.equal(result.ok, false);
    assert.ok(result.error.includes(agent.name), result.error);
    assert.match(result.error, /只读|只能读取/);
    assert.deepEqual(f.calls.map(c => c.phase), ['plan']);
    assert.equal(f.store.data.runs[0].steps.length, 0);
  }
});

test('原生作者返工沿用启动档位，成员修改配置只影响后续任务', async t => {
  let reviews = 0;
  const f = fixture(t, [{ ...draft, acceptance: { review: '核对版本' } }], call => {
    if (call.phase !== 'review') return '版本 3';
    if (!reviews) f.bind(writer, 'low');
    return JSON.stringify({ passed: ++reviews === 2, feedback: '核对版本' });
  });
  f.bind(writer, 'high');
  const result = await f.run();
  assert.ok(result.ok, result.error);
  assert.deepEqual(f.calls.map(c => c.phase), ['plan', 'work', 'review', 'work', 'review']);
  assert.deepEqual(f.calls.filter(c => c.channel === 'codex').map(c => c.config.requestedReasoningEffort), ['high', 'high']);
  const reply = await f.team.chatWithAgent({ groupId, agentId: writer, text: '最终版本？' });
  assert.ok(reply.ok, reply.error);
  assert.equal(f.calls.at(-1).config.requestedReasoningEffort, 'low');
});

test('取消一个工作群的原生任务不会中断另一群，迟到输出不覆盖已完成结果', { timeout: 5000 }, async t => {
  const bothStarted = Promise.withResolvers();
  const started = [];
  const f = fixture(t, [draft], async call => {
    started.push(call);
    if (started.length === 2) bothStarted.resolve();
    await bothStarted.promise;
    if (JSON.stringify(call.payload.messages).includes('取消组目标')) {
      f.team.cancel(f.store.data.runs.find(item => item.groupId === groupId).id);
      return '取消后不应显示的内容';
    }
    return '独立群结果';
  });
  f.bind(writer);
  const other = f.store.saveGroup({ name: '独立群', memberIds: [lead, writer], coordinatorId: lead });
  const events = [];
  const [canceled, completed] = await Promise.all([
    f.run({ text: '取消组目标' }, (type, data) => events.push([type, data.content])),
    f.run({ groupId: other.id, text: '正常组目标' })
  ]);
  assert.equal(canceled.canceled, true);
  assert.ok(completed.ok, completed.error);
  assert.match(completed.finalContent, /独立群结果/);
  assert.notEqual(started[0].payload.signal, started[1].payload.signal);
  assert.equal(started.filter(call => call.payload.signal.aborted).length, 1);
  for (const call of started) call.handlers.onDelta('', '错误覆盖');
  assert.doesNotMatch(JSON.stringify(events), /取消后不应显示|错误覆盖|独立群结果/);
  assert.doesNotMatch(JSON.stringify(f.store.listMessages(other.id)), /错误覆盖|取消组目标/);
  assert.equal(f.team.activeRuns.size, 0);
});

test('同群并行只停止指定原生尝试，保留独立成果、跳过依赖并丢弃迟到的流式正文', { timeout: 5000 }, async t => {
  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const events = [];
  const workers = [];
  const f = fixture(t, [draft, check, { agentId: lead, task: '校对初稿', dependsOn: [0] }], async call => {
    workers.push(call);
    if (workers.length === 2) ready.resolve();
    await release.promise;
    return call.config.requestedReasoningEffort === 'low' ? '过期正文' : '独立成果';
  });
  f.bind(writer, 'low');
  f.bind(engineer, 'high');
  const pending = f.run({}, (type, data) => events.push({ type, ...data }));
  await Promise.race([ready.promise, pending]);
  const attempt = events.find(item => item.type === 'step-started' && item.stepIndex === 0);
  const target = workers.find(call => call.config.requestedReasoningEffort === 'low');
  const peer = workers.find(call => call.config.requestedReasoningEffort === 'high');
  try {
    assert.ok(attempt?.attemptId && target && peer);
    assert.equal(f.team.cancelStep(attempt.runId, 0, 'old-attempt').ok, false);
    assert.equal(f.team.cancelStep(attempt.runId, 1, attempt.attemptId).ok, false);
    assert.equal(target.payload.signal.aborted, false);
    assert.equal(f.team.cancelStep(attempt.runId, 0, attempt.attemptId).ok, true);
    assert.equal(target.payload.signal.aborted, true);
    assert.equal(peer.payload.signal.aborted, false);
    target.handlers.onDelta('', '已停止仍传回');
  } finally {
    release.resolve();
  }
  const result = await pending;
  assert.equal(result.partial, true, result.error);
  assert.match(result.finalContent, /独立成果/);
  assert.equal(workers.length, 2);
  const run = f.store.snapshot().runs[0];
  assert.deepEqual(run.steps.map(step => step.status), ['canceled', 'completed', 'skipped']);
  assert.deepEqual(events.filter(item => item.type === 'step-canceled').map(item =>
    [item.runId, item.stepIndex, item.attemptId]), [[attempt.runId, 0, attempt.attemptId]]);
  assert.equal(f.team.cancelStep(run.id, 1, run.steps[1].attemptId).ok, false);
  target.handlers.onDelta('', '收尾后覆盖');
  assert.doesNotMatch(JSON.stringify([events, f.store.listMessages(groupId), run]), /过期正文|已停止仍传回|收尾后覆盖/);
});

test('仅原生工作阶段可单独停止，API 执行和原生成员的复核阶段不接受单步停止', async t => {
  for (const phase of ['work', 'review']) {
    let rejected;
    const f = fixture(t, [{ ...draft, acceptance: { review: '核对版本' } }], call => {
      if (phase === call.phase) {
        const run = f.store.data.runs[0];
        rejected = f.team.cancelStep(run.id, 0, run.steps[0].attemptId);
      }
      return call.phase === 'review' ? JSON.stringify({ passed: true, feedback: '核验通过' }) : '版本 3';
    });
    if (phase === 'review') f.bind(writer);
    const result = await f.run();
    assert.ok(result.ok, result.error);
    assert.equal(rejected?.ok, false);
  }
});

test('重启后原生账号或档位变化禁止恢复，换回原绑定后不重做已完成步骤', async t => {
  const f = fixture(t, [draft, { ...check, dependsOn: [0] }], call => {
    if (call.channel === 'codex') f.team.pause(f.store.data.runs[0].id);
    return '初稿';
  });
  f.bind(writer);
  const paused = await f.run();
  assert.equal(paused.paused, true);
  const team = f.restart();
  f.catalog.accountScope = 'test-account-b';
  await assert.rejects(team.resume(paused.runId), /变化|账号/);
  f.catalog.accountScope = 'test-account-a';
  team.store.saveAgent({ ...team.store.getAgent(writer), codexEffort: 'high' });
  await assert.rejects(team.resume(paused.runId), /变化|档位/);
  assert.equal(f.calls.length, 2);
  team.store.saveAgent({ ...team.store.getAgent(writer), codexEffort: 'ultra' });
  const completed = await team.resume(paused.runId, () => {});
  assert.ok(completed.ok, completed.error);
  assert.equal(completed.runId, paused.runId);
  assert.deepEqual(f.calls.map(c => c.channel), ['api', 'codex', 'api', 'api']);
  assert.equal(f.usageStore.runRecords(paused.runId).length, 4);
});

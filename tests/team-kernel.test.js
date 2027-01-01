const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TeamStore } = require('../src/main/team/team-store');
const {
  extractJsonObject,
  fallbackPlan,
  normalizePlan,
  buildAgentMessages
} = require('../src/main/team/plan-utils');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');

function tempTeamFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-ng-team-')), 'team.json');
}

test('检查点复用历史时保留多群追加、等长修改、删除及暂停任务的最新状态', t => {
  const file = tempTeamFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = new TeamStore(file);
  const groupId = store.getGroup().id;
  const run = { id: 'working', groupId, status: 'running', steps: [] };
  const paused = { id: 'pause', groupId, status: 'paused', steps: [] };
  const archived = { id: 'old', groupId, status: 'completed', steps: [{ content: '版本甲' }] };
  store.data.runs.push(paused, archived);
  const other = '工作群"\n😀';
  store.data.messages[other] = [];
  const first = store.appendMessage(groupId, { role: 'user', content: '问题甲' });
  const save = index => {
    store.saveBoundary(run, { key: 'key-' + index });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(JSON.stringify(store.data)));
  };
  save(1);
  store.appendMessage(groupId, { role: 'assistant', content: '含引号"\n\\😀' });
  store.data.messages[other].push({ content: '另一组' });
  save(2);
  first.content = '问题乙';
  paused.steps.push({ content: '待处理' });
  archived.steps[0].content = '版本乙';
  save(3);
  store.data.messages[groupId].shift();
  delete store.data.messages[other];
  save(4);
  store.deleteRun(archived.id);
  save(5);
  run.status = 'completed';
  store.saveBoundary(run, null);
  assert.deepEqual(new TeamStore(file).data, store.data);
});

test('检查点在中文字符中途短写后补齐原始字节，零进度和补写失败不覆盖主文件', t => {
  const file = tempTeamFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = new TeamStore(file);
  const groupId = store.getGroup().id;
  const run = { id: 'active', groupId, status: 'running', steps: [] };
  store.data.runs.push({ id: 'old', groupId, status: 'completed', steps: [{ content: '短写定位' }] });
  store.appendMessage(groupId, { content: '旧消息🙂', role: 'assistant' });
  store.saveBoundary(run, null);
  let mode = 'short';
  const write = fs.writeFileSync;
  const partial = t.mock.method(fs, 'writevSync', (fd, parts) => {
    if (mode === 'zero') return 0;
    const bytes = Buffer.concat(parts);
    const end = bytes.indexOf('短写定位') + 1;
    assert.ok(end > 0);
    write(fd, bytes.subarray(0, end));
    return end;
  });
  run.goal = '补齐后的正文';
  store.saveBoundary(run, null);
  assert.equal(partial.mock.callCount(), 1);
  const before = fs.readFileSync(file, 'utf8');
  assert.deepEqual(JSON.parse(before), JSON.parse(JSON.stringify(store.data)));
  run.goal = '尚未保存';
  mode = 'zero';
  assert.throws(() => store.saveBoundary(run, null), /未写入/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  mode = 'short';
  const fail = t.mock.method(fs, 'writeFileSync', () => { throw new Error('补写失败'); });
  assert.throws(() => store.saveBoundary(run, null), /补写失败/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  fail.mock.restore();
  partial.mock.restore();
  store.saveBoundary(run, null);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).runs[0].goal, run.goal);
});

test('分块写入跨越多个批次，缓存只复用未修改的块并保留嵌套字段增删', t => {
  const file = tempTeamFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = new TeamStore(file);
  const groupId = store.getGroup().id;
  const run = { id: 'active', groupId, status: 'running', steps: [] };
  store.data.runs = Array.from({ length: 17 }, (_, i) => ({
    id: 'old-' + i, groupId, status: 'completed', steps: [{ content: '原稿', toolCalls: [{ status: 'completed' }] }]
  }));
  for (let i = 0; i < 100; i++) {
    store.data.messages['group-' + i] = [{ content: '群消息' + i }];
  }
  const messages = store.data.messages[groupId] = Array.from({ length: 129 }, (_, i) => ({ content: '消息' + i }));
  const check = () => {
    store.saveBoundary(run, null);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(JSON.stringify(store.data)));
  };
  check();
  const step = store.data.runs[9].steps[0];
  step.toolCalls[0].path = '新路径';
  delete step.content;
  messages[64].content = '新正文';
  messages.splice(63, 1);
  check();
  step.toolCalls.push({ status: 'failed' });
  messages.push({ content: '尾部🙂' });
  check();
});

test('检查点临时文件写入失败时保留原文件，重试和超出缓存容量时写入最新完整记录', t => {
  const file = tempTeamFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = new TeamStore(file);
  const groupId = store.getGroup().id;
  const run = { id: 'current', groupId, status: 'running', steps: [] };
  store.data.runs.push({ id: 'old', status: 'completed', steps: [] });
  const message = store.appendMessage(groupId, { role: 'assistant', content: '原始记录' });
  store.saveBoundary(run, null);
  const before = fs.readFileSync(file, 'utf8');
  fs.mkdirSync(file + '.tmp');
  message.content = '替换记录';
  assert.throws(() => store.saveBoundary(run, null));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.rmdirSync(file + '.tmp');
  store.saveBoundary(run, null);
  assert.match(fs.readFileSync(file, 'utf8'), /替换记录/);
  message.content = '甲'.repeat(1500000);
  store.saveBoundary(run, null);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).messages[groupId][0].content, message.content);
});

test('重启后即使用量账本落后，也清除失效的成员预占并保留已结算金额', t => {
  const file = tempTeamFile();
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const store = new TeamStore(file);
  const usage = { calls: 2, cost: 0.123, reservedCost: 0.02, reservations: [{ agentId: 'peer', cost: 0.02 }] };
  store.saveBoundary({ id: 'active', groupId: store.getGroup().id, status: 'running', usage, steps: [] }, null);
  const reopened = new TeamStore(file, { runTotals: () => ({ calls: 1, cost: 0.1 }) });
  assert.deepEqual(reopened.data.runs[0].usage, { calls: 2, cost: 0.123, reservedCost: 0 });
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /"reservations"/);
});

test('extracts JSON from fenced planner output', () => {
  const parsed = extractJsonObject('```json\n{"summary":"ok","assignments":[]}\n```');
  assert.equal(parsed.summary, 'ok');
});

test('routes coding goals to engineer in fallback plan', () => {
  const agents = [
    { id: 'coordinator', name: '总调度官', role: '规划汇总', tags: [] },
    { id: 'engineer', name: '工程师', role: '代码开发与调试', tags: ['代码'] }
  ];
  const plan = fallbackPlan('请修复 React 接口报错和构建失败', agents, 'coordinator');
  assert.equal(plan.assignments[0].agentId, 'engineer');
});

test('normalizes planner assignments and drops unknown agents', () => {
  const agents = [
    { id: 'a1', name: 'A', role: '', tags: [], enabled: true },
    { id: 'a2', name: 'B', role: '', tags: [], enabled: true }
  ];
  const plan = normalizePlan({
    summary: '分工',
    assignments: [
      { agentId: 'missing', task: '无效成员' },
      { agentId: 'a2', task: '有效任务' }
    ]
  }, '目标', agents, 'a1');
  assert.equal(plan.assignments.length, 1);
  assert.equal(plan.assignments[0].agentId, 'a2');
});

test('normalizes dependency indexes and removes cycles', () => {
  const agents = [
    { id: 'a1', name: 'A', role: '', tags: [], enabled: true },
    { id: 'a2', name: 'B', role: '', tags: [], enabled: true }
  ];
  const plan = normalizePlan({
    summary: '依赖编排',
    assignments: [
      { agentId: 'a1', task: '先做 A', dependsOn: [9] },
      { agentId: 'a2', task: '再做 B', dependsOn: [0, 'a1'] }
    ]
  }, '目标', agents, 'a1');

  assert.deepEqual(plan.assignments[0].dependsOn, []);
  assert.deepEqual(plan.assignments[1].dependsOn, [0]);

  const cyclic = normalizePlan({
    assignments: [
      { agentId: 'a1', task: 'A', dependsOn: [1] },
      { agentId: 'a2', task: 'B', dependsOn: [0] }
    ]
  }, '目标', agents, 'a1');
  const edgeCount = cyclic.assignments.reduce((sum, item) => sum + item.dependsOn.length, 0);
  assert.equal(edgeCount, 1);
});

test('builds agent prompt without exposing system prompt as user content', () => {
  const messages = buildAgentMessages({
    agent: { name: '工程师', systemPrompt: '你是工程师' },
    goal: '修复 bug',
    task: '检查接口',
    previousOutputs: []
  });
  assert.equal(messages[0].role, 'system');
  assert.match(messages[1].content, /修复 bug/);
  assert.match(messages[1].content, /检查接口/);
});

test('orchestrates planner, member output and final synthesis', async () => {
  const file = tempTeamFile();
  const store = new TeamStore(file);
  const events = [];
  const orchestrator = new TeamOrchestrator({
    store,
    getConfig: () => ({ apiKey: 'test-key', model: 'test-model' }),
    directChatImpl: async () => ({
      content: JSON.stringify({
        summary: '交给工程师处理',
        assignments: [{ agentId: 'agent-engineer', task: '修复构建错误' }]
      })
    }),
    streamChatImpl: async (_config, request, handlers) => {
      const isSynthesis = request.messages[0].content.includes('综合各成员结果');
      const content = isSynthesis ? '最终汇总：构建问题已处理。' : '工程师执行结果：已修复。';
      handlers?.onDelta?.(content, content);
      return { content };
    }
  });

  const result = await orchestrator.start(
    { groupId: 'group-default', text: '构建失败，请安排工程师修复' },
    (type, payload) => events.push({ type, payload })
  );

  assert.equal(result.ok, true);
  const messages = store.listMessages('group-default');
  assert.equal(messages[0].role, 'user');
  assert.equal(messages[1].agentId, 'agent-engineer');
  assert.equal(messages[1].kind, 'agent-result');
  assert.equal(messages.at(-1).kind, 'final-answer');
  assert.match(messages.at(-1).content, /最终汇总/);

  const run = store.snapshot().runs[0];
  assert.equal(run.status, 'completed');
  assert.equal(store.readDelivery(run.groupId, run.id), result.finalContent);
  assert.equal(run.steps[0].status, 'completed');
  assert.ok(events.some(event => event.type === 'plan-ready'));
  assert.ok(events.some(event => event.type === 'agent-delta'));
  assert.ok(events.some(event => event.type === 'run-completed'));
  assert.ok(events.every(event => !('messages' in event.payload)));
});

test('交付答复跨历史分页精确读取，删除后不回退到同任务其他消息', () => {
  const store = new TeamStore(tempTeamFile());
  const groupId = 'group-default';
  const runId = 'partial-history';
  const append = content => store.appendMessage(groupId, { runId, role: 'assistant', kind: 'partial-answer', content });
  const final = append('已核对的部分交付');
  store.data.runs.push({ id: runId, groupId, status: 'partial', steps: [], finalMessageId: final.id });
  for (let i = 0; i < 120; i++) append('其他内容 ' + i);
  assert.ok(!store.readMessages(groupId).messages.some(item => item.id === final.id));
  assert.equal(store.readDelivery(groupId, runId), final.content);
  assert.equal(store.deleteMessages(groupId, { scope: 'main', ids: [final.id] }).ok, true);
  assert.equal(store.readDelivery(groupId, runId), null);
});

test('交付读取拒绝跨群、串任务、成员草稿和未完成的汇总', () => {
  const store = new TeamStore(tempTeamFile());
  const groupId = 'group-default';
  const run = { id: 'delivery', groupId, status: 'completed', steps: [] };
  store.data.runs.push(run);
  const read = () => store.readDelivery(groupId, run.id);
  assert.equal(read(), null);
  for (const fields of [{ runId: 'other' }, { thread: 'agent' }, { threadKey: 'agent:0' },
    { kind: 'agent-result' }, { role: 'user' }, { kind: 'partial-answer' }]) {
    run.finalMessageId = store.appendMessage(groupId, {
      runId: run.id, kind: 'final-answer', role: 'assistant', content: '不可交付', ...fields
    }).id;
    assert.equal(read(), null);
  }
  run.finalMessageId = store.appendMessage(groupId, {
    runId: run.id, kind: 'final-answer', role: 'assistant', content: '交付'
  }).id;
  assert.equal(store.readDelivery('other', run.id), null);
  assert.equal(read(), '交付');
  run.status = 'synthesizing';
  assert.equal(read(), null);
});

test('团队消息按总调度与成员分别分页，摘要不带正文，跨页回复保留请求时间', () => {
  const store = new TeamStore(tempTeamFile());
  const group = 'group-default';
  const thread = 'run:0';
  const messages = store.listMessages(group);
  for (let i = 0; i < 121; i++) {
    const message = { createdAt: new Date(1000 * i).toISOString(), role: i % 2 ? 'assistant' : 'user', content: 'private-body' };
    messages.push({ ...message, id: 'main-' + i, thread: 'main' },
      { ...message, id: 'member-' + i, threadKey: thread, kind: i % 2 ? 'agent-direct-result' : 'agent-user' });
  }
  messages.push({ id: 'other', threadKey: 'run:1', kind: 'agent-result' },
    { id: 'failure', threadKey: 'run:1', thread: 'agent', kind: 'error' });
  const snapshot = store.snapshot();
  assert.equal('messages' in snapshot, false);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-body/);
  const stats = snapshot.messageStats[group];
  assert.equal(stats.count, 244);
  assert.equal(stats.lastAt, 120000);
  assert.deepEqual(stats.main, { count: 121, lastId: 'main-120' });
  assert.deepEqual(stats.threads[thread], { count: 121, lastId: 'member-120' });
  assert.equal(stats.threads['run:1'].hasResult, true);
  assert.deepEqual(store.readMessages(group, 'run:1').messages.map(item => item.id), ['other', 'failure']);
  for (const [key, prefix] of [[null, 'main-'], [thread, 'member-']]) {
    const last = store.readMessages(group, key);
    assert.equal(last.earlier, 61);
    assert.equal(last.messages.length, 60);
    assert.equal(last.requestAt, new Date(60000).toISOString());
    const previous = store.readMessages(group, key, { beforeId: last.messages[0].id });
    assert.equal(previous.earlier, 1);
    const first = store.readMessages(group, key, { beforeId: previous.messages[0].id, all: true });
    assert.deepEqual([...first.messages, ...previous.messages, ...last.messages].map(m => m.id),
      Array.from({ length: 121 }, (_, index) => prefix + index));
    const restored = store.readMessages(group, key, { firstId: previous.messages[0].id });
    assert.deepEqual(restored.messages, [...previous.messages, ...last.messages]);
    assert.deepEqual(store.readMessages(group, key, { firstId: 'deleted' }), last);
  }
  assert.equal(store.listMessages(group).length, 244);
  store.finalize();
});

test('团队消息拒绝跨会话游标、空群和无效参数，清空后同步更新摘要', () => {
  const store = new TeamStore(tempTeamFile());
  const group = 'group-default';
  store.appendMessage(group, { role: 'user', content: '主消息', id: 'first' });
  store.appendMessage(group, { role: 'user', content: '补充', kind: 'agent-user', threadKey: 'run:1', id: 'follow' });
  assert.throws(() => store.readMessages(''), /工作群/);
  assert.throws(() => store.readMessages('missing'), /工作群/);
  assert.throws(() => store.readMessages(group, ' '), /标识/);
  assert.throws(() => store.readMessages(group, null, { beforeId: 'follow' }), /原消息/);
  assert.throws(() => store.readMessages(group, 'run:1', { beforeId: 'first' }), /原消息/);
  assert.throws(() => store.readMessages(group, null, { firstId: 'first', all: true }), /分页参数/);
  store.clearMessages(group, { scope: 'main' });
  const stats = store.snapshot().messageStats[group];
  assert.equal(stats.main.count, 0);
  assert.equal(stats.threads['run:1'].count, 1);
  assert.equal(store.readMessages(group).messages.length, 0);
  store.finalize();
});

test('runs independent assignments concurrently', async () => {
  const store = new TeamStore(tempTeamFile());
  let activeMembers = 0;
  let maxActiveMembers = 0;

  const orchestrator = new TeamOrchestrator({
    store,
    maxParallelAgents: 4,
    getConfig: () => ({ apiKey: 'test-key', model: 'test-model' }),
    directChatImpl: async () => ({
      content: JSON.stringify({
        summary: '并行处理',
        assignments: [
          { agentId: 'agent-engineer', task: '工程师并行任务', dependsOn: [] },
          { agentId: 'agent-reviewer', task: '审查员并行任务', dependsOn: [] },
          { agentId: 'agent-writer', task: '文档专家并行任务', dependsOn: [] }
        ]
      })
    }),
    streamChatImpl: async (_config, request, handlers) => {
      const systemContent = String(request.messages[0]?.content || '');
      if (systemContent.includes('综合各成员结果')) {
        return { content: '最终汇总' };
      }

      activeMembers += 1;
      maxActiveMembers = Math.max(maxActiveMembers, activeMembers);
      await new Promise(resolve => setTimeout(resolve, 30));
      activeMembers -= 1;

      const content = '成员结果';
      handlers?.onDelta?.(content, content);
      return { content };
    }
  });

  const result = await orchestrator.start(
    { groupId: 'group-default', text: '三个专业方向并行完成' },
    () => {}
  );

  assert.equal(result.ok, true);
  assert.ok(maxActiveMembers >= 2, `期望至少两个成员并行，实际峰值 ${maxActiveMembers}`);
  const run = store.snapshot().runs[0];
  assert.deepEqual(run.steps.map(step => step.status), ['completed', 'completed', 'completed']);
});

test('waits for declared dependencies and injects dependency output', async () => {
  const store = new TeamStore(tempTeamFile());
  let releaseEngineer;
  const engineerGate = new Promise(resolve => { releaseEngineer = resolve; });
  let writerStarted = false;
  let writerRequest = null;

  const orchestrator = new TeamOrchestrator({
    store,
    getConfig: () => ({ apiKey: 'test-key', model: 'test-model' }),
    directChatImpl: async () => ({
      content: JSON.stringify({
        summary: '先开发后写文档',
        assignments: [
          { agentId: 'agent-engineer', task: '先完成接口方案', dependsOn: [] },
          { agentId: 'agent-writer', task: '基于接口方案写说明', dependsOn: [0] }
        ]
      })
    }),
    streamChatImpl: async (_config, request, handlers) => {
      const systemContent = String(request.messages[0]?.content || '');
      if (systemContent.includes('综合各成员结果')) {
        return { content: '最终汇总' };
      }

      const userContent = String(request.messages[1]?.content || '');
      if (userContent.includes('先完成接口方案')) {
        await engineerGate;
        const content = 'ENGINEER_DEPENDENCY_SECRET';
        handlers?.onDelta?.(content, content);
        return { content };
      }

      if (userContent.includes('基于接口方案写说明')) {
        writerStarted = true;
        writerRequest = request;
        const content = '文档完成';
        handlers?.onDelta?.(content, content);
        return { content };
      }

      return { content: '未识别任务' };
    }
  });

  const runPromise = orchestrator.start(
    { groupId: 'group-default', text: '先做接口，再写文档' },
    () => {}
  );

  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(writerStarted, false);
  releaseEngineer();

  const result = await runPromise;
  assert.equal(result.ok, true);
  assert.equal(writerStarted, true);
  assert.match(String(writerRequest.messages[1].content), /ENGINEER_DEPENDENCY_SECRET/);
});

test('skips dependents when a prerequisite fails', async () => {
  const store = new TeamStore(tempTeamFile());
  const events = [];

  const orchestrator = new TeamOrchestrator({
    store,
    getConfig: () => ({ apiKey: 'test-key', model: 'test-model' }),
    directChatImpl: async () => ({
      content: JSON.stringify({
        assignments: [
          { agentId: 'agent-engineer', task: '失败的前置任务', dependsOn: [] },
          { agentId: 'agent-writer', task: '应被跳过的下游任务', dependsOn: [0] }
        ]
      })
    }),
    streamChatImpl: async () => {
      const error = new Error('额度不足');
      error.status = 429;
      throw error;
    }
  });

  const result = await orchestrator.start(
    { groupId: 'group-default', text: '依赖失败场景' },
    (_type, payload) => events.push({ type: _type, payload })
  );

 assert.equal(result.ok, false);
  const run = store.snapshot().runs[0];
 assert.equal(run.status, 'failed');
 assert.ok(events.some(event => event.type === 'run-failed'));
 assert.ok(!events.some(event => event.type === 'run-completed'));
  assert.equal(run.steps[0].status, 'failed');
  assert.equal(run.steps[1].status, 'skipped');
  assert.ok(events.some(event => event.type === 'step-skipped'));
});

test('resolves each agent against its selected provider and model', () => {
  const store = new TeamStore(tempTeamFile());
  const calls = [];
  const orchestrator = new TeamOrchestrator({
    store,
    getConfig: () => ({ providerId: 'global', apiKey: 'global-key', model: 'global-model' }),
    resolveConfig: override => {
      calls.push(override);
      return {
        providerId: override.providerId,
        model: override.model,
        reasoningEffort: override.reasoningEffort,
        apiKey: override.providerId === 'provider-a' ? 'key-a' : 'global-key'
      };
    }
  });

  const config = orchestrator.resolveAgentConfig({
    providerId: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high'
  });

  assert.deepEqual(calls[0], {
    providerId: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high'
  });
  assert.equal(config.apiKey, 'key-a');
  assert.equal(config.model, 'model-a');
});

test('automation model override takes precedence over agent model', () => {
  const store = new TeamStore(tempTeamFile());
  const calls = [];
  const orchestrator = new TeamOrchestrator({
    store,
    getConfig: () => ({ providerId: 'global', apiKey: 'global-key', model: 'global-model' }),
    resolveConfig: override => {
      calls.push(override);
      return { ...override, apiKey: 'resolved-key' };
    }
  });

  const config = orchestrator.resolveAgentConfig(
    { providerId: 'provider-a', model: 'agent-model', reasoningEffort: 'medium' },
    { providerId: 'provider-b', model: 'bot-model', reasoningEffort: 'low' }
  );

  assert.deepEqual(calls.at(-1), {
    providerId: 'provider-b',
    model: 'bot-model',
    reasoningEffort: 'low'
  });
  assert.equal(config.model, 'bot-model');
  assert.equal(config.reasoningEffort, 'low');
});

test('marks interrupted runs when reopening after an application restart', () => {
  const file = tempTeamFile();
  const store = new TeamStore(file);
  store.upsertRun({
    id: 'run-stuck',
    groupId: 'group-default',
    status: 'running',
    steps: [
      { index: 0, agentId: 'agent-engineer', status: 'running' },
      { index: 1, agentId: 'agent-writer', status: 'queued' }
    ]
  });
  store.finalize();

  const reopened = new TeamStore(file);
  const run = reopened.snapshot().runs.find(item => item.id === 'run-stuck');

  assert.equal(run.status, 'failed');
  assert.match(run.error, /中断/);
  assert.equal(run.steps[0].status, 'failed');
  assert.equal(run.steps[0].errorCategory, 'interrupted');
  assert.equal(run.steps[1].status, 'skipped');
  assert.equal(run.interruptedPhase, 'running');
  assert.equal(run.steps[0].interruptedPhase, 'work');
  assert.equal(run.steps[1].interruptedPhase, 'queued');
});

test('deletes a run record without deleting group messages', () => {
  const store = new TeamStore(tempTeamFile());
  store.appendMessage('group-default', { role: 'user', content: '保留这条会话消息' });
  store.upsertRun({ id: 'run-delete', groupId: 'group-default', status: 'completed', steps: [] });

  const result = store.deleteRun('run-delete');

  assert.equal(result.ok, true);
  assert.equal(store.snapshot().runs.some(run => run.id === 'run-delete'), false);
  assert.equal(store.listMessages('group-default').some(message => message.content === '保留这条会话消息'), true);
  assert.equal(store.deleteRun('missing').ok, false);
});

test('clears main conversation messages while preserving member threads', () => {
  const store = new TeamStore(tempTeamFile());
  store.appendMessage('group-default', { role: 'user', content: '主会话目标' });
  store.appendMessage('group-default', { role: 'assistant', content: '主会话结论', kind: 'final-answer' });
  store.appendMessage('group-default', {
    role: 'assistant',
    content: '成员初始结果',
    kind: 'agent-result',
    thread: 'agent',
    threadKey: 'run-1:0'
  });
  store.appendMessage('group-default', {
    role: 'user',
    content: '成员追问',
    kind: 'agent-user',
    thread: 'agent',
    threadKey: 'run-1:0'
  });

  const result = store.clearMessages('group-default', { scope: 'main' });
  const contents = store.listMessages('group-default').map(message => message.content);

  assert.equal(result.ok, true);
  assert.equal(result.removed, 2);
  assert.deepEqual(contents, ['成员初始结果', '成员追问']);
});

test('clears one member thread and records it as visually cleared', () => {
  const store = new TeamStore(tempTeamFile());
  store.appendMessage('group-default', { role: 'user', content: '主会话目标' });
  store.appendMessage('group-default', {
    role: 'assistant',
    content: '成员 A 结果',
    kind: 'agent-result',
    thread: 'agent',
    threadKey: 'run-1:0'
  });
  store.appendMessage('group-default', {
    role: 'assistant',
    content: '成员 B 结果',
    kind: 'agent-result',
    thread: 'agent',
    threadKey: 'run-1:1'
  });

  const result = store.clearMessages('group-default', {
    scope: 'thread',
    threadKey: 'run-1:0'
  });
  const remaining = store.listMessages('group-default');
  const group = store.getGroup('group-default');

  assert.equal(result.ok, true);
  assert.equal(result.removed, 1);
  assert.deepEqual(remaining.map(message => message.threadKey || 'main'), ['main', 'run-1:1']);
  assert.deepEqual(group.clearedThreadKeys, ['run-1:0']);
});

test('deletes only selected main messages while preserving member threads', () => {
  const store = new TeamStore(tempTeamFile());
  const first = store.appendMessage('group-default', { role: 'user', content: '保留的目标' });
  const second = store.appendMessage('group-default', { role: 'assistant', content: '删除的结论', kind: 'final-answer' });
  store.appendMessage('group-default', {
    role: 'assistant',
    content: '成员消息',
    kind: 'agent-result',
    thread: 'agent',
    threadKey: 'run-1:0'
  });

  const result = store.deleteMessages('group-default', {
    scope: 'main',
    ids: [second.id, 'missing-id']
  });
  const remaining = store.listMessages('group-default');

  assert.equal(result.ok, true);
  assert.equal(result.removed, 1);
  assert.deepEqual(remaining.map(message => message.id), [first.id, remaining[1].id]);
  assert.equal(remaining[1].content, '成员消息');
});

test('deletes selected messages only from the requested member thread', () => {
  const store = new TeamStore(tempTeamFile());
  const target = store.appendMessage('group-default', {
    role: 'user',
    content: '删除这条追问',
    kind: 'agent-user',
    thread: 'agent',
    threadKey: 'run-1:0'
  });
  store.appendMessage('group-default', {
    role: 'assistant',
    content: '其他线程保留',
    kind: 'agent-direct-result',
    thread: 'agent',
    threadKey: 'run-1:1'
  });

  const result = store.deleteMessages('group-default', {
    scope: 'thread',
    threadKey: 'run-1:0',
    ids: [target.id]
  });

  assert.equal(result.ok, true);
  assert.equal(result.removed, 1);
  assert.deepEqual(
    store.listMessages('group-default').map(message => message.threadKey),
    ['run-1:1']
  );
  assert.equal(
    store.deleteMessages('group-default', { scope: 'thread', threadKey: 'run-1:0', ids: [] }).ok,
    false
  );
});

test('renames a group without clearing its description or members', () => {
  const store = new TeamStore(tempTeamFile());
  const before = store.getGroup('group-default');
  const memberIds = [...before.memberIds];

  const renamed = store.saveGroup({ id: 'group-default', name: '新项目作战群' });

  assert.equal(renamed.name, '新项目作战群');
  assert.equal(renamed.description, before.description);
  assert.deepEqual(renamed.memberIds, memberIds);
  assert.throws(
    () => store.saveGroup({ id: 'missing-group', name: '不存在' }),
    /工作群不存在/
  );
});

test('新增成员只加入明确选择的工作群，重启后仍保留设置和原总调度', () => {
  const file = tempTeamFile();
  const store = new TeamStore(file);
  const lead = store.data.agents[0].id;
  const group = store.saveGroup({ name: '验收组', memberIds: [lead], coordinatorId: lead });
  const other = store.saveGroup({ name: '另一组', memberIds: [lead] });
  const expert = store.saveAgent({ name: '核对员', model: 'fast', capability: 'routine', joinGroupId: group.id });
  const independent = store.saveAgent({ name: '未分组' });
  const saved = new TeamStore(file);
  assert.deepEqual(saved.getGroup(group.id).memberIds, [lead, expert.id]);
  assert.equal(saved.getGroup(group.id).coordinatorId, lead);
  assert.deepEqual(saved.getGroup(other.id).memberIds, [lead]);
  assert.equal(saved.getAgent(expert.id).model, 'fast');
  assert.equal(saved.getAgent(expert.id).capability, 'routine');
  assert.equal('joinGroupId' in saved.getAgent(expert.id), false);
  assert.ok(saved.data.groups.every(item => !item.memberIds.includes(independent.id)));
});

test('目标工作群不存在或写入失败时，不留下新成员或入群记录', () => {
  const store = new TeamStore(tempTeamFile());
  const group = store.getGroup('group-default');
  const before = JSON.stringify(store.data);
  assert.throws(() => store.saveAgent({ name: '专家', joinGroupId: 'removed' }), /工作群不存在/);
  assert.throws(() => store.saveAgent({ id: group.memberIds[0], joinGroupId: group.id }), /已有成员/);
  store.persistNow = () => { throw new Error('模拟写入失败'); };
  assert.throws(() => store.saveAgent({ name: '专家', joinGroupId: group.id }), /写入失败/);
  assert.equal(JSON.stringify(store.data), before);
});

test('工作群拒绝仅包含停用成员的配置，保留原分工', () => {
  const store = new TeamStore(tempTeamFile());
  const group = store.getGroup('group-default');
  const before = [...group.memberIds];
  const disabled = store.saveAgent({ name: '停用成员', enabled: false });
  assert.throws(() => store.saveGroup({ id: group.id, memberIds: [disabled.id] }), /已启用/);
  assert.deepEqual(group.memberIds, before);
});

test('写入失败后成员设置、删除和群组调整不改变正在使用的配置', () => {
  const store = new TeamStore(tempTeamFile());
  const group = store.getGroup('group-default');
  const agent = store.getAgent(group.memberIds[0]);
  const before = JSON.stringify(store.data);
  store.persistNow = () => { throw new Error('模拟写入失败'); };
  assert.throws(() => store.saveAgent({ ...agent, model: 'new-model' }), /写入失败/);
  assert.throws(() => store.deleteAgent(agent.id), /写入失败/);
  assert.throws(() => store.saveGroup({ id: group.id, name: '改名', memberIds: [agent.id] }), /写入失败/);
  assert.throws(() => store.saveGroup({ name: '新群' }), /写入失败/);
  assert.equal(JSON.stringify(store.data), before);
});

test('creates a group with selected members and an empty message thread', () => {
  const store = new TeamStore(tempTeamFile());
  const memberIds = store.data.agents.map(agent => agent.id);

  const created = store.saveGroup({ name: '渠道协作群', memberIds });

  assert.match(created.id, /^tgroup-/);
  assert.equal(created.name, '渠道协作群');
  assert.deepEqual(created.memberIds, memberIds);
  assert.deepEqual(created.clearedThreadKeys, []);
  assert.deepEqual(store.listMessages(created.id), []);
  assert.ok(store.data.groups.some(group => group.id === created.id));
});

test('seeds default team and persists agent edits', () => {
  const file = tempTeamFile();
  const store = new TeamStore(file);
  assert.ok(store.listMessages('group-default'));
  assert.ok(store.snapshot().agents.length >= 5);

  const created = store.saveAgent({
    name: '测试成员',
    role: '测试职责',
    tags: 'QA, 自动化',
    providerId: 'openai-fan',
    model: 'gpt-test',
    reasoningEffort: 'high'
  });
  assert.equal(created.tags.length, 2);
  assert.equal(created.providerId, 'openai-fan');
  assert.equal(created.model, 'gpt-test');

  store.appendMessage('group-default', { role: 'user', content: '你好' });
  store.upsertRun({ id: 'run-1', groupId: 'group-default', status: 'completed', steps: [] });
  store.finalize();

  const reopened = new TeamStore(file);
  assert.equal(reopened.getAgent(created.id).name, '测试成员');
  assert.equal(reopened.getAgent(created.id).providerId, 'openai-fan');
  assert.equal(reopened.listMessages('group-default').length, 1);
  assert.equal(reopened.snapshot().runs[0].id, 'run-1');
});

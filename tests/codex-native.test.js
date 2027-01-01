'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { exchange, applyCachedWindows } = require('../src/main/adapters/codex-native');

test('codex 窗口缓存只补齐当前账号同名模型，保留实时值且不泄露缓存字段', () => {
  const now = Date.parse('2027-01-01T03:00:00Z');
  const models = Object.freeze([Object.freeze({ id: 'visible' }), { id: 'live', contextWindow: 131072 }, { id: 'other' }]);
  const records = [
    { slug: 'visible', context_window: 96000, max_context_window: 400000, private: 'private' },
    { slug: 'live', context_window: 64000 },
    { slug: 'unlisted', context_window: 131072 },
    { slug: 'other', context_window: -12 }
  ];
  const fill = age => applyCachedWindows(models, { fetched_at: new Date(now - age).toISOString(), models: records }, now);
  const day = 24 * 60 * 60 * 1000;
  assert.deepEqual(fill(day - 1), [{ id: 'visible', contextWindow: 96000 }, models[1], models[2]]);
  assert.equal(models[0].contextWindow, undefined);
  assert.deepEqual(fill(day), models);
  assert.deepEqual(fill(-1), models);
  assert.deepEqual(applyCachedWindows(models, { models: records }, now), models);
});

function session({ account = { type: 'chatgpt', email: 'private' }, options = {}, thread = {},
  models = [{ model: 'visible', displayName: 'GPT-6.3-Astra', isDefault: true }],
  latest = { id: 'old', status: 'completed' }, run, onToolReply } = {}) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  const frames = [];
  const write = frame => child.stdout.write(JSON.stringify(frame) + '\n');
  const notify = (method, params) => write({ method, params: { threadId: 't', turnId: 'r', ...params } });
  child.stdin.on('data', chunk => {
    const frame = JSON.parse(chunk);
    frames.push(frame);
    const reply = result => write({ id: frame.id, result });
    queueMicrotask(() => {
      if (frame.result) return onToolReply?.({ frame, notify, write });
      switch (frame.method) {
        case 'initialize': return reply({});
        case 'account/read': return reply({ account });
        case 'model/list': return reply(frame.params.cursor
          ? { data: models }
          : { data: [{ model: 'hidden', hidden: true }], nextCursor: 'second' });
        case 'thread/turns/list': return reply({ data: [latest] });
        case 'thread/resume':
        case 'thread/start': return reply({ model: 'visible', modelProvider: 'openai', thread: { id: 't', status: { type: 'idle' } },
          sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never', ...thread });
        case 'turn/start':
          reply({ turn: { id: 'r' } });
          return run({ child, notify, write });
      }
    });
  });
  return { frames, result: exchange(child, '/empty', options) };
}

const ask = { model: 'visible', messages: [
  { role: 'system', content: '只读' }, { role: 'user', content: '旧问题' },
  { role: 'assistant', content: '历史回复' }, { role: 'user', content: [{ type: 'text', text: '当前问题' }] }
] };

const isolated = { thread: { id: 't', ephemeral: true }, instructionSources: [] };
const effortModel = (options, defaultReasoningEffort, model = 'visible') => ({
  model, defaultReasoningEffort,
  supportedReasoningEfforts: options.map(reasoningEffort => ({ reasoningEffort, description: 'private' }))
});
const call = (id, overrides = {}) => ({ method: 'item/tool/call', id,
  params: { threadId: 't', turnId: 'r', callId: 'call-' + id, tool: 'project_read',
    arguments: { path: 'a.txt' }, ...overrides } });

test('codex 执行只开放独立临时线程，收到项目工具结果后才交付最终消息', async () => {
  const calls = [];
  const { frames, result } = session({ thread: isolated, options: { ...ask,
    invokeTool: async tool => { calls.push(tool); return { ok: true, content: 'read-ok' }; } },
    run({ write }) { write(call(1)); },
    onToolReply({ notify }) {
      notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '完成' } });
      notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
    } });
  assert.equal((await result).content, '完成');
  const start = frames.find(f => f.method === 'thread/start').params;
  assert.ok(start.ephemeral && start.isolatedDynamicTools);
  assert.deepEqual(start.environments, []);
  assert.deepEqual(start.dynamicTools.map(t => t.name), [
    'project_list', 'project_search', 'project_read', 'project_write', 'project_mkdir', 'project_command', 'project_ask'
  ]);
  assert.deepEqual(calls.map(c => c.action), ['fs.read']);
  assert.equal(frames.at(-1).id, 1);
  assert.equal(frames.at(-1).result.success, true);
  assert.match(frames.at(-1).result.contentItems[0].text, /read-ok/);
});

test('codex 不接受隔离降级、跨轮调用、追加参数、隐藏控制符及重复调用标识', async () => {
  let count = 0;
  const options = { ...ask, invokeTool: async () => { count++; return { ok: true }; } };
  for (const thread of [{}, { ...isolated, instructionSources: ['other'] }, { ...isolated, sandbox: { type: 'readOnly' } }]) {
    const { result, frames } = session({ options, thread });
    await assert.rejects(result, /隔离|权限/);
    assert.ok(!frames.some(f => f.method === 'turn/start'));
  }
  for (const params of [{ threadId: 'other' }, { turnId: 'old' }, { tool: 'mcp.call' },
    { arguments: { path: 'a', approved: true } }, { arguments: { path: 'a\u202eb' } }]) {
    const { result } = session({ options, thread: isolated, run({ write }) { write(call(1, params)); } });
    await assert.rejects(result, /不匹配|未开放|参数/);
  }
  assert.equal(count, 0);
  for (const repeat of [call(1, { callId: 'new' }), call(2, { callId: 'call-1' })]) {
    const { result } = session({ options, thread: isolated, run({ write }) { write(call(1)); },
      onToolReply({ write }) { write(repeat); } });
    await assert.rejects(result, /重复/);
  }
  assert.equal(count, 2);
});

test('团队 codex 执行前再次核对当前账号与工作区，切换身份后不发送任务正文', async () => {
  const account = { type: 'chatgpt', email: 'user@example.invalid', workspaceId: 'one' };
  let accountScope;
  const catalog = await session({ account, options: { bindAccount: scope => { accountScope = scope; } } }).result;
  assert.ok(accountScope && !JSON.stringify(catalog).includes(accountScope));
  for (const change of [{ email: 'other@example.invalid' }, { workspaceId: 'two' }, { email: null }]) {
    const { result, frames } = session({ account: { ...account, ...change }, options: { ...ask, accountScope },
      run({ child }) { child.emit('close'); } });
    await assert.rejects(result, /账号/);
    assert.ok(!frames.some(frame => frame.method === 'thread/start'));
    assert.doesNotMatch(JSON.stringify(frames), /当前问题/);
  }
});

test('团队 codex 仅公开本步骤可用工具，成员咨询使用原生 RPC，伪造未授权动作一律拒绝', async () => {
  const calls = [];
  const options = { ...ask, teamActions: ['fs.read', 'team.ask'],
    invokeTool: async tool => { calls.push(tool); return { ok: true, content: '版本 3' }; } };
  const args = { agentId: 'agent-engineer', question: '版本号？' };
  const { result, frames } = session({ thread: isolated, options,
    run({ write }) { write(call(1, { tool: 'team_ask', arguments: args })); },
    onToolReply({ notify }) {
      notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '完成' } });
      notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
    } });
  await result;
  assert.deepEqual(frames.find(frame => frame.method === 'thread/start').params.dynamicTools.map(tool => tool.name),
    ['project_read', 'team_ask']);
  assert.deepEqual(calls, [{ action: 'team.ask', args }]);
  assert.match(frames.at(-1).result.contentItems[0].text, /版本 3/);
  for (const params of [
    { tool: 'project_command', arguments: { command: 'echo nope', cwd: '.' } },
    { tool: 'project_write', arguments: { path: 'x.txt', content: 'nope' } },
    { tool: 'project_ask', arguments: { question: '版本号？', options: ['A', 'B'] } },
    { tool: 'team_ask', arguments: { ...args, authorized: true } }
  ]) {
    const denied = session({ thread: isolated, options, run({ write }) { write(call(2, params)); },
      onToolReply({ notify }) { notify('turn/completed', { turn: { id: 'r', status: 'failed' } }); } });
    await assert.rejects(denied.result, /未开放|参数/);
  }
  assert.equal(calls.length, 1);
});

test('团队 codex 咨询超长时只返回精简提示，成员仍可交付，多余字段继续阻断', async () => {
  const calls = [];
  const options = { ...ask, teamActions: ['team.ask'],
    async invokeTool(tool) { calls.push(tool); return { ok: true, answer: '已答复' }; } };
  const question = '问'.repeat(1600);
  const long = { agentId: 'agent-reviewer', question: question + '？' };
  const run = args => session({ thread: isolated, options,
    run({ write }) { write(call(1, { tool: 'team_ask', arguments: args })); },
    onToolReply({ notify }) {
      notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '完成交付' } });
      notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
    } });
  const { frames, result } = run(long);
  assert.equal((await result).content, '完成交付');
  const reply = frames.at(-1).result;
  assert.equal(reply.success, false);
  assert.match(reply.contentItems[0].text, /1600/);
  assert.ok(!reply.contentItems[0].text.includes(question));
  await assert.rejects(run({ ...long, approved: true }).result, /参数/);
  assert.equal(calls.length, 0);
  const valid = { ...long, question };
  assert.equal((await run(valid).result).content, '完成交付');
  assert.deepEqual(calls, [{ action: 'team.ask', args: valid }]);
});

test('团队 codex 可写步骤按序转交项目 RPC，拒绝写入后不执行排队命令，也不接受模型伪造审批', async () => {
  const calls = [];
  const options = { ...ask, teamActions: ['fs.mkdir', 'fs.write', 'shell.exec'],
    async invokeTool(tool) {
      calls.push(tool.action);
      if (tool.action === 'fs.write') throw Object.assign(new Error('拒绝写入'), { code: 'user_denied' });
      return { ok: true };
    } };
  const command = { command: 'echo queued', cwd: '.' };
  const { frames, result } = session({ thread: isolated, options, run({ write }) {
    write(call(1, { tool: 'project_mkdir', arguments: { path: 'docs' } }));
    write(call(2, { tool: 'project_write', arguments: { path: 'docs/a.txt', content: '正文' } }));
    write(call(3, { tool: 'project_command', arguments: command }));
  } });
  await assert.rejects(result, { code: 'user_denied' });
  const start = frames.find(frame => frame.method === 'thread/start').params;
  assert.equal(start.isolatedDynamicTools, true);
  assert.deepEqual(start.dynamicTools.map(tool => tool.name).sort(), ['project_command', 'project_mkdir', 'project_write']);
  const forged = session({ thread: isolated, options, run({ write }) {
    write(call(4, { tool: 'project_command', arguments: { ...command, approved: true } }));
  } });
  await assert.rejects(forged.result, /参数/);
  assert.deepEqual(calls, ['fs.mkdir', 'fs.write']);
});

test('codex 动态提问返回选项，原生提问按问题 ID 返回答案', async () => {
  const questions = [
    { id: 'format', question: '选择格式', isSecret: false, isOther: false,
      options: [{ label: 'Word', description: '评审' }, { label: 'Markdown', description: '协作' }] },
    { id: 'name', question: '项目名称', isSecret: false, isOther: true, options: null }
  ];
  const replies = [];
  const asked = [];
  const { result } = session({ thread: isolated, options: { ...ask, invokeTool: async tool => {
    asked.push(tool);
    return { ok: true, answer: tool.args.options[0] || '示例项目' };
  } }, run({ write }) {
    write(call(1, { tool: 'project_ask', arguments: { question: '语言？', options: ['中文', '英文'] } }));
    write({ method: 'item/tool/requestUserInput', id: 2, params: { threadId: 't', turnId: 'r',
      itemId: 'questions', isBlocking: true, questions } });
  }, onToolReply({ frame, notify }) {
    replies.push(frame.result);
    if (frame.id !== 2) return;
    notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '完成' } });
    notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
  } });
  await result;
  assert.deepEqual(asked.map(a => a.action), ['user.ask', 'user.ask', 'user.ask']);
  assert.equal(asked[1].presentation.allowOther, false);
  assert.deepEqual(asked[1].presentation.descriptions, ['评审', '协作']);
  assert.match(replies[0].contentItems[0].text, /中文/);
  assert.deepEqual(replies[1], { answers: { format: { answers: ['Word'] }, name: { answers: ['示例项目'] } } });
});

test('codex 拒绝秘密输入、重复问题 ID 和附带授权的问答', async () => {
  const q = { id: 'a', question: '目标', options: null, isSecret: false };
  let ran = false;
  for (const frame of [
    ...[[{ ...q, isSecret: true }], [q, q], [{ ...q, question: '请填写密码' }]].map(questions => ({
      method: 'item/tool/requestUserInput', id: 2, params: { threadId: 't', turnId: 'r', itemId: 'q', questions }
    })),
    call(1, { tool: 'project_ask', arguments: { question: '是否同意', options: ['A', 'B'], approved: true } })
  ]) {
    const { result } = session({ thread: isolated, options: { ...ask, invokeTool() { ran = true; } },
      run({ write }) { write(frame); } });
    await assert.rejects(result, /提问|秘密|user.ask/);
  }
  assert.equal(ran, false);
});

test('codex 撤回待答问题后取消等待，排队的写入不执行', async () => {
  let withdraw;
  const called = [];
  const { result, frames } = session({ thread: isolated, options: { ...ask, async invokeTool(tool, signal) {
    called.push(tool.action);
    const canceled = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    withdraw();
    await canceled;
    return { ok: false };
  } }, run({ write }) {
    withdraw = () => write({ method: 'serverRequest/resolved', params: { threadId: 't', requestId: 1 } });
    write(call(1, { tool: 'project_ask', arguments: { question: '选择方案', options: ['A', 'B'] } }));
    write(call(2, { tool: 'project_write', arguments: { path: 'a.txt', content: 'never' } }));
  } });
  await assert.rejects(result, /撤回/);
  assert.deepEqual(called, ['user.ask']);
  assert.equal(frames.some(f => f.result), false);
});

test('codex 工具之前的消息不能替代操作后的交付正文', async () => {
  const { result } = session({ thread: isolated, options: { ...ask, invokeTool: async () => ({ ok: true }) },
    run({ notify, write }) {
      notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '准备操作' } });
      write(call(1));
    },
    onToolReply({ notify }) { notify('turn/completed', { turn: { id: 'r', status: 'completed' } }); }
  });
  await assert.rejects(result, /未返回完整正文/);
});

test('codex 拒绝或断线时清空队列，等待在途工具停止，不交付旧消息', async () => {
  for (const denied of [true, false]) {
    const calls = [];
    let close;
    const { result, frames } = session({ thread: isolated, options: { ...ask,
      async invokeTool(tool, signal) {
        calls.push(tool.args.path);
        if (denied) throw new Error('已拒绝');
        close();
        await new Promise(resolve => setImmediate(resolve));
        calls.push(signal.aborted);
        return { ok: true };
      } },
      run({ child, write }) {
        close = () => child.emit('close');
        write(call(1));
        write(call(2, { arguments: { path: 'b.txt' } }));
      } });
    await assert.rejects(result, denied ? /拒绝/ : /关闭/);
    assert.deepEqual(calls, denied ? ['a.txt'] : ['a.txt', true]);
    assert.ok(!frames.some(f => f.result));
  }
});

test('原生模型列表分页，隐藏模型、账号资料及登录凭据不进入渲染层', async () => {
  const { frames, result } = session();
  assert.deepEqual(await result, { models: [{ id: 'visible', name: 'GPT-6.3-Astra', isDefault: true }] });
  assert.equal(frames.find(f => f.method === 'account/read').params.refreshToken, false);
  assert.equal(frames.some(f => f.method === 'turn/start'), false);
});

test('codex 逐模型返回去重后的原生推理档位，剔除异常项和不在列表的默认值', async () => {
  const models = [
    effortModel(['low', 'xhigh', 'low', 'ultra', 'persistent', 'future', '', 'bad value', 3], 'xhigh'),
    effortModel(['medium', 'max'], 'low', 'other'),
    effortModel([], 'high', 'automatic')
  ];
  assert.deepEqual((await session({ models }).result).models, [
    { id: 'visible', name: 'visible', isDefault: false,
      effortOptions: ['low', 'xhigh', 'ultra', 'persistent', 'future'], defaultReasoningEffort: 'xhigh' },
    { id: 'other', name: 'other', isDefault: false, effortOptions: ['medium', 'max'] },
    { id: 'automatic', name: 'automatic', isDefault: false }
  ]);
});

test('codex 文字及项目执行按所选模型透传推理强度，未选择时只采用有效默认值', async () => {
  const model = effortModel(['low', 'xhigh', 'max', 'persistent'], 'low');
  for (const [entry, options, expected] of [
    [model, { reasoningEffort: 'xhigh' }, 'xhigh'],
    [model, { reasoningEffort: 'persistent', invokeTool: assert.fail }, 'persistent'],
    [model, {}, 'low'],
    [effortModel(['medium'], 'high'), {}, undefined],
    [{ model: 'visible' }, {}, undefined]
  ]) {
    const { frames, result } = session({
      models: [entry], options: { ...ask, ...options }, thread: options.invokeTool ? isolated : {},
      run({ notify }) {
        notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '完成' } });
        notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
      }
    });
    assert.equal((await result).reasoningEffort, expected);
    const turns = frames.filter(frame => frame.method === 'turn/start');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].params.effort, expected);
  }
});

test('codex 发送前核对该模型最新档位，其他模型支持或本模型未声明均不能替用户改选', async () => {
  for (const model of [effortModel(['low'], 'low'), { model: 'visible' }]) {
    const { frames, result } = session({
      models: [model, effortModel(['xhigh'], 'xhigh', 'other')],
      options: { ...ask, reasoningEffort: 'xhigh' },
      run({ child }) { child.emit('close'); }
    });
    await assert.rejects(result, { code: 'CODEX_EFFORT_UNAVAILABLE', message: /推理强度/ });
    assert.ok(!frames.some(frame => frame.method === 'turn/start'));
  }
});

test('未登录、API 账号、未知模型、沙箱升级及模型替换均在发送正文前拒绝', async () => {
  for (const item of [{ account: null }, { account: { type: 'apiKey' } }, { options: { ...ask, model: 'hidden' } },
    { thread: { sandbox: { type: 'workspaceWrite' } } }, { thread: { model: 'other' } }]) {
    const { result, frames } = session({ options: ask, ...item });
    await assert.rejects(result, /登录|模型|权限/);
    assert.ok(!frames.some(f => f.method === 'turn/start'));
  }
});

test('原生文字对话保留角色边界，只接收本轮流式正文，按最终消息和累计用量结算', async () => {
  const content = [];
  const { frames, result } = session({ options: { ...ask, onDelta: (_, text) => content.push(text) },
    run({ notify }) {
      notify('item/agentMessage/delta', { itemId: 'm', delta: '迟到', turnId: 'old' });
      notify('item/agentMessage/delta', { itemId: 'm', delta: '无关', threadId: 'other' });
      notify('item/agentMessage/delta', { itemId: 'm', delta: '初稿' });
      notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '定稿' } });
      notify('item/agentMessage/delta', { itemId: 'm', delta: '过期' });
      notify('thread/tokenUsage/updated', { tokenUsage: { total: {
        inputTokens: 50, cachedInputTokens: 30, outputTokens: 9, reasoningOutputTokens: 3, totalTokens: 59
      } } });
      notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
    } });
  const reply = await result;
  assert.equal(reply.content, '定稿');
  assert.deepEqual(content, ['初稿', '定稿']);
  assert.equal(reply.usage.cacheReadTokens, 30);
  assert.equal(reply.usage.reasoningTokens, 3);
  const start = frames.find(f => f.method === 'thread/start').params;
  assert.ok(start.ephemeral && start.sandbox === 'read-only');
  assert.doesNotMatch(start.developerInstructions, /旧问题|当前问题/);
  assert.match(frames.at(-1).params.input[0].text, /旧问题.*历史回复[\s\S]*当前问题/);
});

async function startPersistent() {
  let saved;
  const { frames, result } = session({ options: { ...ask, session: { scope: 'project', onComplete: info => { saved = info; } } },
    run({ notify }) {
      notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '答复' } });
      notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
    } });
  await result;
  assert.equal(frames.find(f => f.method === 'thread/start').params.ephemeral, false);
  assert.equal(saved.turnId, 'r');
  assert.doesNotMatch(JSON.stringify(saved), /private/);
  return { scope: 'project', previous: { ...saved, turnId: 'old' }, onComplete: () => {} };
}

test('原生续接只发送当前问题，忽略旧事件和前轮累计用量', async () => {
  const binding = await startPersistent();
  const { frames, result } = session({ models: [effortModel(['low', 'ultra'], 'low')],
    options: { ...ask, session: binding, reasoningEffort: 'ultra' }, run({ notify }) {
    notify('turn/completed', { turnId: 'old', turn: { id: 'old', status: 'failed' } });
    notify('thread/tokenUsage/updated', { tokenUsage: {
      total: { inputTokens: 3000, outputTokens: 90 }, last: { inputTokens: 900, outputTokens: 30, cachedInputTokens: 400 }
    } });
    notify('item/completed', { item: { type: 'agentMessage', id: 'm', text: '本轮' } });
    notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
  } });
  const reply = await result;
  assert.equal(reply.usage.inputTokens, 900);
  assert.equal(reply.usage.cacheReadTokens, 400);
  assert.equal(frames.find(f => f.method === 'thread/resume').params.threadId, 't');
  assert.equal(frames.at(-1).params.input[0].text, '当前问题');
  assert.equal(frames.at(-1).params.effort, 'ultra');
  assert.ok(!frames.some(f => f.method === 'thread/start'));
});

test('账号、授权范围、线程或末轮状态不符时拒绝继续，不重放也不换线程', async () => {
  const binding = await startPersistent();
  for (const mismatch of [
    { account: { type: 'chatgpt', email: 'another' } },
    { options: { ...ask, session: { ...binding, scope: 'other' } } },
    { thread: { thread: { id: 'other', status: { type: 'idle' } } } },
    { thread: { thread: { id: 't', status: { type: 'active' } } } },
    { latest: { id: 'old', status: 'interrupted' } }, { latest: { id: 'external', status: 'completed' } }
  ]) {
    const { result, frames } = session({ options: { ...ask, session: binding }, ...mismatch });
    await assert.rejects(result, /范围|变化|不一致/);
    assert.ok(!frames.some(f => f.method === 'turn/start' || f.method === 'thread/start'));
  }
});

test('只有进度消息或未闭合的流式输出不能当成交付', async () => {
  for (const commentary of [true, false]) {
    await assert.rejects(session({ options: ask, run({ notify }) {
      notify('item/agentMessage/delta', { itemId: 'm', delta: '进度' });
      if (commentary) notify('item/completed', { item: { type: 'agentMessage', id: 'm', phase: 'commentary', text: '进度' } });
      notify('turn/completed', { turn: { id: 'r', status: 'completed' } });
    } }).result, /完整正文/);
  }
});

test('取消原生对话时中断对应轮次，迟到的正文失效', async () => {
  const controller = new AbortController();
  const { result, frames } = session({ options: { ...ask, signal: controller.signal, onDelta: () => assert.fail() },
    run({ notify }) {
      controller.abort();
      notify('item/agentMessage/delta', { itemId: 'm', delta: '迟到' });
    } });
  await assert.rejects(result, { code: 'CHAT_ABORTED' });
  assert.equal(frames.at(-1).method, 'turn/interrupt');
  assert.deepEqual(frames.at(-1).params, { threadId: 't', turnId: 'r' });
});

test('额外权限请求、进程关闭和受限账号均安全停止，不透传原始错误', async () => {
  await assert.rejects(session({ options: ask, run: ({ write }) =>
    write({ id: 10, method: 'item/commandExecution/requestApproval' }) }).result, /额外权限/);
  await assert.rejects(session({ options: ask, run: ({ child }) => child.emit('close', 1) }).result, /已关闭/);
  await assert.rejects(session({ options: ask, run: ({ notify }) =>
    notify('turn/completed', { turn: { id: 'r', status: 'failed', error: { message: '429 private' } } })
  }).result, error => /额度/.test(error.message) && !error.message.includes('private'));
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { resolveContextBudget, estimateMessagesTokens } = require('../src/main/services/context-budget');

const OPEN = '<<<' + 'MA_TOOL_CALL';
const CLOSE = 'MA_TOOL_CALL_END' + '>>>';
const toolRequest = (action, args) => `${OPEN}\n${JSON.stringify({ action, args })}\n${CLOSE}`;
const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const system = content => ({ role: 'system', content });
const budgetFor = inputTokens => ({ ...resolveContextBudget(), inputTokens });

// 使用正式工具循环和上下文预算模块，仅替换网络与物理工具，不访问用户真实文件。
function createRuntime({ count =1, logRepeats =1000, action = 'fs.read' } = {}) {
 const requests = [];
 const operations = [];
 return {
 requests,
 operations,
 async callModel({ messages, modelRound }) {
 requests.push(structuredClone(messages));
 if (modelRound >= count) {
 return { status: 'completed', complete: true, content: '最终交付', model: 'offline-model' };
 }
 const args = { path: `src/offline-${modelRound}.js` };
 if (action === 'fs.write') args.content = `仅供离线测试的写入内容-${modelRound}`;
 return {
 status: 'completed', complete: true,
 content: toolRequest(action, args),
 usage: { input_tokens:10, output_tokens:5, total_tokens:15 }
 };
 },
 toolRunner: {
 async execute(input) {
 operations.push(structuredClone(input));
 return {
 ok: true,
 path: input.args.path,
 size:1024,
 content: `证据开始-${operations.length}\n${'工具日志'.repeat(logRepeats)}\n证据结束-${operations.length}`
 };
 }
 }
 };
}

function makeOptions(runtime, contextBudget, extra = {}) {
 return {
 messages: [system('必须遵守项目授权边界。'), user('检查项目并保留用户已有改动。')],
 callModel: runtime.callModel,
 toolRunner: runtime.toolRunner,
 contextBudget,
 maxToolRounds:32,
 ...extra
 };
}

test('原生执行共用 32/96 轮预算，正文中的工具标记不会触发二次执行', async () => {
  for (const count of [96, 97]) {
    const runtime = createRuntime({ logRepeats: 1 });
    let requests = 0;
    const options = makeOptions(runtime, budgetFor(16384), {
      nativeTools: true, toolBatchSize: 32, maxToolRounds: 96,
      async callModel({ invokeTool }) {
        requests++;
        for (let i = 0; i < count; i++) await invokeTool({ action: 'fs.read', args: { path: 'src/' + i } });
        return { content: toolRequest('shell.exec', { command: 'echo ignored' }) };
      }
    });
    if (count === 96) assert.equal((await runToolChat(options)).toolRounds, 96);
    else await assert.rejects(runToolChat(options), { code: 'TOOL_ROUND_LIMIT' });
    assert.equal(requests, 1);
    assert.equal(runtime.operations.length, 96);
    assert.ok(runtime.operations.every(item => item.action === 'fs.read'));
  }
});

test('运行时集成：32轮工具操作的每次实际模型输入均受上下文预算限制', async () => {
 const runtime = createRuntime({ count:32, logRepeats:1000 });
 const budget = budgetFor(16384);
 const options = makeOptions(runtime, budget);
 const initial = structuredClone(options.messages);
 const result = await runToolChat(options);
 assert.equal(result.content, '最终交付');
 assert.equal(result.toolRounds,32);
 assert.equal(result.modelRounds,33);
 assert.equal(result.model, 'offline-model');
 assert.equal(result.totalUsage.total_tokens,480);
 assert.equal(result.unknownUsageRounds,1);
 assert.equal(runtime.requests.length,33);
 assert.equal(runtime.operations.length,32);
 for (const [index, messages] of runtime.requests.entries()) {
 const estimated = estimateMessagesTokens(messages, budget);
 assert.ok(estimated <= budget.inputTokens, `第 ${index +1} 次请求预计 ${estimated} Tokens，超过输入预算`);
 assert.deepEqual(messages.slice(0,2), initial);
 }
 const finalMessages = runtime.requests.at(-1);
 assert.match(finalMessages.at(-1).content, /不要再调用工具|工具调用轮数已达上限/);
 assert.ok(finalMessages.some(item => item.content.includes('运行时历史工具记录摘要')));
 assert.ok(finalMessages.some(item => item.content.includes('证据结束-32')));
 assert.deepEqual(options.messages, initial);
});

test('运行时集成：必要上下文已经超限时禁止发起模型或工具请求', async () => {
 const runtime = createRuntime();
 const options = makeOptions(runtime, budgetFor(100), {
 messages: [system('必须保持的系统约束。'), user('不能截断的用户明确要求。'.repeat(100))]
 });
 await assert.rejects(runToolChat(options), error => {
 assert.equal(error.code, 'CONTEXT_BUDGET_EXCEEDED');
 assert.equal(error.retryable, false);
 assert.ok(error.requiredTokens > error.inputTokens);
 return true;
 });
 assert.equal(runtime.requests.length,0);
 assert.equal(runtime.operations.length,0);
});

test('运行时集成：第一轮请求前压缩历史，完整保留当前用户要求和系统约束', async () => {
 const runtime = createRuntime({ count:0 });
 const rules = system('禁止自动发布。');
 const goal = user('继续验证，不要覆盖用户改动。');
 const messages = [rules, user('不相关旧问题'.repeat(500)), assistant('旧回答'.repeat(1000)), goal];
 const budget = budgetFor(estimateMessagesTokens([rules, goal]));
 const result = await runToolChat(makeOptions(runtime, budget, { messages }));
 assert.equal(result.content, '最终交付');
 assert.deepEqual(runtime.requests, [[rules, goal]]);
 assert.equal(messages.length,4);
});

test('运行时集成：超大工具观察只压缩发给模型的副本，不破坏真实工具记录', async () => {
 const runtime = createRuntime({ count:1, logRepeats:3000 });
 const budget = budgetFor(1600);
 const result = await runToolChat(makeOptions(runtime, budget));
 assert.equal(runtime.operations.length,1);
 assert.equal(runtime.requests.length,2);
 const next = runtime.requests[1];
 assert.ok(estimateMessagesTokens(next, budget) <= budget.inputTokens);
 assert.match(next.at(-1).content, /最近一轮工具结果，已压缩/);
 assert.match(next.at(-1).content, /证据开始-1/);
 assert.match(next.at(-1).content, /证据结束-1/);
 assert.equal(result.toolCalls[0].observation.content, `证据开始-1\n${'工具日志'.repeat(3000)}\n证据结束-1`);
});

test('运行时集成：压缩旧写入结果保留操作账本，不重新执行已完成操作', async () => {
 const runtime = createRuntime({ count:6, logRepeats:1000, action: 'fs.write' });
 const budget = budgetFor(3500);
 const result = await runToolChat(makeOptions(runtime, budget));
 assert.equal(result.toolCalls.length,6);
 assert.equal(runtime.operations.length,6);
 assert.equal(new Set(runtime.operations.map(item => item.args.path)).size,6);
 const final = runtime.requests.at(-1);
 const ledger = final.find(item => item.content.includes('运行时历史工具记录摘要'));
 assert.ok(ledger);
 assert.ok(ledger.content.includes('src/offline-0.js'));
 assert.ok(ledger.content.includes('fs.write'));
 assert.equal(ledger.content.includes('仅供离线测试的写入内容'), false);
 assert.ok(estimateMessagesTokens(final, budget) <= budget.inputTokens);
});

test('运行时集成：上下文不足以继续时不得重放已经成功的物理工具操作', async () => {
 const runtime = createRuntime({ count:2, logRepeats:3000, action: 'fs.write' });
 const messages = [system('遵守权限。'), user('执行离线测试。')];
 const budget = budgetFor(estimateMessagesTokens(messages) +10);
 await assert.rejects(runToolChat(makeOptions(runtime, budget, { messages })), {
 code: 'CONTEXT_BUDGET_EXCEEDED'
 });
 assert.equal(runtime.operations.length,1);
 assert.equal(runtime.requests.length,1);
});

test('运行时集成：工具循环压缩期间仍然遵守用户取消信号', async () => {
 const runtime = createRuntime({ count:5 });
 const controller = new AbortController();
 await assert.rejects(runToolChat(makeOptions(runtime, budgetFor(2000), {
 signal: controller.signal,
 onToolComplete: () => controller.abort()
 })), { code: 'CHAT_ABORTED' });
 assert.equal(runtime.requests.length,1);
 assert.equal(runtime.operations.length,1);
});

test('运行时集成：预算充足时保持原始工具协议和执行顺序', async () => {
 const runtime = createRuntime({ count:2, logRepeats:1 });
 const options = makeOptions(runtime, budgetFor(16000));
 const result = await runToolChat(options);
 assert.equal(result.toolRounds,2);
 assert.equal(result.modelRounds,3);
 assert.equal(runtime.requests[0].length,2);
 assert.equal(runtime.requests[1].length,4);
 assert.equal(runtime.requests[2].length,6);
 assert.equal(runtime.requests[1][2].content, toolRequest('fs.read', { path: 'src/offline-0.js' }));
 assert.match(runtime.requests[1][3].content, /工具执行结果/);
 assert.match(runtime.requests[2][5].content, /证据结束-2/);
});

test('运行时集成：Craft 跨越 32 和 64 轮后在 96 轮硬上限正常交付', async () => {
  const runtime = createRuntime({ count: 96, logRepeats: 500, action: 'fs.write' });
  const budget = budgetFor(65536);
  const batches = [];
  const executeContext = { taskId: 'offline-task', runId: 'offline-run' };
  const contexts = [];
  const execute = runtime.toolRunner.execute;
  runtime.toolRunner.execute = async (input, context) => {
    contexts.push(context);
    return execute(input);
  };
  const result = await runToolChat(makeOptions(runtime, budget, {
    toolBatchSize: 32, maxToolRounds: 96, executeContext,
    onModelActivity({ phase, context }) {
      if (phase === 'start') batches.push(context.batch);
    }
  }));
  assert.equal(result.content, '最终交付');
  assert.equal(result.toolRounds, 96);
  assert.equal(result.modelRounds, 97);
  assert.equal(result.toolCalls.length, 96);
  assert.equal(runtime.requests.length, 97);
  assert.equal(runtime.operations.length, 96);
  assert.equal(new Set(runtime.operations.map(item => item.args.path)).size, 96);
  assert.equal(new Set(result.toolCalls.map(item => item.id)).size, 96);
  assert.ok(contexts.every(context => context === executeContext));
  assert.deepEqual(batches.filter(batch => batch.extended).map(batch => batch.limit), [64, 96]);
  assert.equal(batches[32].reason, 'next_batch');
  assert.equal(batches[64].reason, 'next_batch');
  assert.equal(batches[96].reason, 'hard_limit');
  assert.equal(batches[96].remaining, 0);
  for (const messages of runtime.requests) {
    assert.ok(estimateMessagesTokens(messages) <= budget.inputTokens);
    assert.ok(messages.some(item => item.content === '检查项目并保留用户已有改动。'));
  }
});

test('运行时集成：跨批次末批不足 32 轮时拒绝第 71 次工具操作', async () => {
  const runtime = createRuntime({ count: 71, logRepeats: 1 });
  await assert.rejects(runToolChat(makeOptions(runtime, budgetFor(65536), {
    toolBatchSize: 32, maxToolRounds: 70
  })), { code: 'TOOL_ROUND_LIMIT' });
  assert.equal(runtime.requests.length, 71);
  assert.equal(runtime.operations.length, 70);
});

test('运行时集成：批次末尾连续失败三轮时不自动扩展预算', async () => {
  const runtime = createRuntime({ count: 32, logRepeats: 1 });
  const execute = runtime.toolRunner.execute;
  const batches = [];
  runtime.toolRunner.execute = async input => {
    const result = await execute(input);
    return runtime.operations.length > 29 ? { ok: false, code: 'OFFLINE_FAILURE', error: '模拟失败' } : result;
  };
  const result = await runToolChat(makeOptions(runtime, budgetFor(65536), {
    toolBatchSize: 32, maxToolRounds: 96,
    onModelActivity({ phase, context }) {
      if (phase === 'start') batches.push(context.batch);
    }
  }));
  assert.equal(result.toolRounds, 32);
  assert.equal(batches.at(-1).reason, 'failure_streak');
  assert.equal(batches.at(-1).limit, 32);
  assert.equal(runtime.operations.length, 32);
});

test('运行时集成：跨批次续接时取消不得发起下一次模型请求', async () => {
  const runtime = createRuntime({ count: 96, logRepeats: 1 });
  const controller = new AbortController();
  await assert.rejects(runToolChat(makeOptions(runtime, budgetFor(65536), {
    toolBatchSize: 32, maxToolRounds: 96, signal: controller.signal,
    onModelActivity({ phase, context }) {
      if (phase === 'start' && context.batch.extended) controller.abort();
    }
  })), { code: 'CHAT_ABORTED' });
  assert.equal(runtime.operations.length, 32);
  assert.equal(runtime.requests.length, 32);
});

test('运行时集成：96 轮长任务压缩后仍优先按原前缀追加工具结果', async t => {
  const runtime = createRuntime({ count: 96, logRepeats: 180, action: 'fs.write' });
  const budget = budgetFor(26050);
  await runToolChat(makeOptions(runtime, budget, { toolBatchSize: 32, maxToolRounds: 96 }));
  let appended = 0;
  let compressed = 0;
  let aggregate = 0;
  let prefix = 0;
  for (const [i, messages] of runtime.requests.entries()) {
    const tokens = estimateMessagesTokens(messages, budget);
    assert.ok(tokens <= budget.inputTokens);
    aggregate += tokens;
    if (i === 0) continue;
    const previous = runtime.requests[i - 1];
    const firstChange = previous.findIndex((item, j) =>
      item.role !== messages[j]?.role || item.content !== messages[j]?.content);
    if (firstChange < 0) appended++;
    prefix += estimateMessagesTokens(previous.slice(0, firstChange < 0 ? previous.length : firstChange), budget);
    if (messages.some(item => item.content.includes('运行时历史工具记录摘要'))) compressed++;
    const text = JSON.stringify(messages);
    assert.ok(text.includes('证据结束-' + i));
    const paths = new Set(text.match(/src\/offline-\d+\.js/g));
    assert.equal(paths.size, i);
    assert.ok(runtime.operations.slice(0, i).every(op => paths.has(op.args.path)));
  }
  t.diagnostic(JSON.stringify({ appended, compressed, aggregate, prefix }));
  assert.ok(compressed > 40);
  assert.ok(appended >= 75, '压缩后应有足够空间连续追加新记录');
  assert.equal(runtime.operations.length, 96);
});

test('连续追加在 Chat、Responses 和 Gemini 的实际请求体中保持前缀，下一任务不继承工具结果', async () => {
  const { buildChatRequestBody, buildResponsesRequestBody, buildGeminiRequestBody } = require('../src/main/adapters/model-direct');
  const config = { model: 'offline' };
  const runtime = createRuntime({ count: 2, logRepeats: 10 });
  const options = makeOptions(runtime, budgetFor(26050), { config });
  await runToolChat(options);
  const original = { messages: runtime.requests[1] };
  const next = { messages: runtime.requests[2] };
  const chat = buildChatRequestBody(config, original, true);
  assert.deepEqual(buildChatRequestBody(config, next, true).messages.slice(0, chat.messages.length), chat.messages);
  const responses = buildResponsesRequestBody(config, original, true);
  const updated = buildResponsesRequestBody(config, next, true);
  assert.equal(updated.instructions, responses.instructions);
  assert.deepEqual(updated.input.slice(0, responses.input.length), responses.input);
  const gemini = buildGeminiRequestBody(config, original);
  const appended = buildGeminiRequestBody(config, next);
  assert.deepEqual(appended.systemInstruction, gemini.systemInstruction);
  assert.deepEqual(appended.contents.slice(0, gemini.contents.length), gemini.contents);
  await runToolChat({ ...options, messages: [user('新任务')] });
  assert.deepEqual(runtime.requests[3], [user('新任务')]);
});

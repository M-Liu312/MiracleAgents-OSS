'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { createHttpError, requestWithRetry } = require('../src/main/adapters/model-retry');
const { estimateMessagesTokens, resolveContextBudget } = require('../src/main/services/context-budget');

const rules = { role: 'system', content: '写入前必须审批' };
const goal = { role: 'user', content: '完成测试任务' };
const messages = [rules, { role: 'user', content: '旧对话'.repeat(1200) },
  { role: 'assistant', content: '旧答复' }, goal];
const overflow = () => createHttpError(400, 'maximum context length exceeded', { code: 'context_length_exceeded' });
const done = content => ({ status: 'completed', complete: true, content });

test('服务端超限：同一逻辑轮仅重发一次更小的输入，保留规则和当前任务', async () => {
  const requests = [];
  const before = structuredClone(messages);
  const result = await runToolChat({
    messages,
    async callModel({ messages: input, modelRound, toolRounds }) {
      requests.push({ input: structuredClone(input), modelRound, toolRounds });
      if (requests.length === 1) throw overflow();
      return done('恢复成功');
    }
  });
  assert.equal(result.content, '恢复成功');
  assert.equal(result.modelRounds, 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { input: [rules, goal], modelRound: 0, toolRounds: 0 });
  assert.deepEqual(messages, before);
});

test('服务端连续超限：第二次失败立即返回，不开启新的工具轮次', async () => {
  const first = overflow();
  const second = overflow();
  let attempts = 0;
  await assert.rejects(runToolChat({
    messages,
    async callModel() { throw ++attempts === 1 ? first : second; }
  }), error => error === second);
  assert.equal(attempts, 2);
});

test('服务端超限：已完成的模拟写入只执行一次，最终答复限制保持有效', async () => {
  const budget = { ...resolveContextBudget(), inputTokens: 24000 };
  const requests = [];
  let writes = 0;
  const action = { action: 'fs.write', args: { path: 'offline.js', content: '模拟写入' } };
  const protocol = ['<<<' + 'MA_TOOL_CALL', JSON.stringify(action), 'MA_TOOL_CALL_END' + '>>>'].join('\n');
  const result = await runToolChat({
    messages: [rules, goal], contextBudget: budget, maxToolRounds: 1,
    toolRunner: { async execute() {
      writes += 1;
      return { ok: true, path: 'offline.js', content: '工具日志'.repeat(1800) };
    } },
    async callModel({ messages: input, modelRound }) {
      requests.push(structuredClone(input));
      if (modelRound === 0) return done(protocol);
      if (requests.length === 2) throw overflow();
      return done('写入已完成');
    }
  });
  assert.equal(writes, 1);
  assert.equal(result.toolRounds, 1);
  assert.equal(result.modelRounds, 2);
  assert.equal(requests.length, 3);
  assert.ok(estimateMessagesTokens(requests[2], budget) < estimateMessagesTokens(requests[1], budget));
  assert.match(requests[2].at(-1).content, /不要再调用工具/);
  assert.match(JSON.stringify(requests[2]), /fs[.]write/);
});

test('服务端超限：部分输出、必要消息无法缩小及非超限错误均原样返回', async () => {
  for (const [input, failure] of [
    [messages, Object.assign(overflow(), { partialContent: '已输出' })],
    [messages, Object.assign(overflow(), { partialReasoning: '已有推理' })],
    [[rules, goal], overflow()],
    [messages, createHttpError(502, 'upstream closed')]
  ]) {
    let calls = 0;
    await assert.rejects(runToolChat({ messages: input, async callModel() { calls += 1; throw failure; } }),
      error => error === failure);
    assert.equal(calls, 1);
  }
});

test('服务端超限：取消优先于恢复，取消后不再发起请求', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(runToolChat({
    messages, signal: controller.signal,
    async callModel() { calls += 1; controller.abort(); throw overflow(); }
  }), { code: 'CHAT_ABORTED' });
  assert.equal(calls, 1);
});

test('传输层：明确超限时不按普通502重试，也不因提及max_tokens移除输出限制', async () => {
  for (const status of [502, 400]) {
    const failure = createHttpError(status, 'maximum context length exceeded with max_tokens',
      { code: 'context_length_exceeded' });
    let calls = 0;
    const payload = { messages, maxTokens: 1024, retryDelayMs: 0 };
    await assert.rejects(requestWithRetry({}, payload, {}, async () => {
      calls += 1;
      throw failure;
    }), error => error === failure);
    assert.equal(calls, 1, 'HTTP ' + status + ' 不应重复发送原始上下文');
    assert.equal(payload.maxTokens, 1024);
  }
});

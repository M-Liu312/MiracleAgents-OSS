'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHttpError } = require('../src/main/adapters/model-retry');
const { createToolRound, prepareToolContext } = require('../src/main/services/tool-context');
const { isContextOverflowError, recoverToolContext } = require('../src/main/services/context-recovery');

const rules = { role: 'system', content: '保留权限规则' };
const policy = { role: 'developer', content: '操作前必须审批' };
const goal = { role: 'user', content: '继续当前任务' };
const history = [
  { role: 'user', content: '历史'.repeat(1000) },
  { role: 'assistant', content: '已答复' }
];
const input = { baseMessages: [rules, policy, ...history, goal] };
const overflow = () => createHttpError(400, 'invalid request', { code: 'context_length_exceeded' });

test('识别供应商错误码及中英文上下文超限提示', () => {
  assert.equal(isContextOverflowError(overflow()), true);
  assert.equal(isContextOverflowError(createHttpError(502, 'maximum context length is 8192 tokens')), true);
  assert.equal(isContextOverflowError(createHttpError(422, '上下文长度超过限制')), true);
  assert.equal(isContextOverflowError(createHttpError(413, 'prompt is too long')), true);
});

test('不把鉴权、限流、普通网关错误或取消误判为上下文超限', () => {
  for (const error of [
    createHttpError(401, 'maximum context length'),
    createHttpError(429, 'input is too long'),
    createHttpError(502, 'upstream closed'),
    createHttpError(413, 'request entity too large'),
    Object.assign(overflow(), { name: 'AbortError' }),
    Object.assign(overflow(), { code: 'CHAT_ABORTED' })
  ]) assert.equal(isContextOverflowError(error), false);
});

test('恢复只舍弃完整旧问答，保留规则和目标，不修改原消息', () => {
  const before = structuredClone(input);
  const first = prepareToolContext(input);
  const next = recoverToolContext(input, first, overflow());
  assert.deepEqual(next.messages, [rules, policy, goal]);
  assert.equal(next.diagnostics.omittedHistoryGroups, 1);
  assert.equal(next.diagnostics.inputTokens, Math.floor(first.diagnostics.estimatedTokens * 0.75));
  assert.ok(next.diagnostics.estimatedTokens < first.diagnostics.estimatedTokens);
  assert.deepEqual(input, before);
  assert.deepEqual(first.messages, before.baseMessages);
});

test('已有部分正文或推理时不重新发送请求', () => {
  const first = prepareToolContext(input);
  for (const key of ['partialContent', 'partialReasoning']) {
    const error = Object.assign(overflow(), { [key]: '已输出' });
    assert.equal(recoverToolContext(input, first, error), null);
  }
});

test('必要消息无法继续缩小时不丢弃当前目标或拆分原生工具协议', () => {
  const native = [
    { role: 'assistant', tool_calls: [{ id: 'call-1' }], content: '' },
    { role: 'tool', tool_call_id: 'call-1', content: '结果'.repeat(500) }
  ];
  for (const baseMessages of [[rules, goal], [rules, ...history, ...native, goal]]) {
    const request = { baseMessages };
    assert.equal(recoverToolContext(request, prepareToolContext(request), overflow()), null);
  }
});

test('压缩最近工具观察时保留已执行记录和最终禁止调用指令', () => {
  const finalInstruction = { role: 'user', content: '不要再调用工具，立即答复。' };
  const round = createToolRound({
    assistantContent: '不应被重新发送的原始调用参数',
    observationContent: '执行日志'.repeat(1500),
    record: { action: 'shell.exec', status: 'completed', observation: { exitCode: 0 } }
  });
  const request = { baseMessages: [rules, goal], rounds: [round], finalInstruction };
  const before = structuredClone(request);
  const first = prepareToolContext(request);
  const next = recoverToolContext(request, first, overflow());
  assert.equal(next.diagnostics.latestCompressed, true);
  assert.deepEqual(next.messages.at(-1), finalInstruction);
  assert.match(next.messages.at(-2).content, /shell[.]exec/);
  assert.match(next.messages.at(-2).content, /completed/);
  assert.doesNotMatch(JSON.stringify(next.messages), /原始调用参数/);
  assert.deepEqual(request, before);
});

test('准备恢复期间收到取消信号时中止，不吞掉取消错误', () => {
  const first = prepareToolContext(input);
  const cancelled = { ...input, signal: AbortSignal.abort() };
  assert.throws(() => recoverToolContext(cancelled, first, overflow()), { code: 'CHAT_ABORTED' });
});

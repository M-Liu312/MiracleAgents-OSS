'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { streamChat, directChat } = require('../src/main/adapters/model-direct');

function config(protocol) {
 return {
 apiKey: 'offline-test-only',
 model: 'stub-model',
 protocol,
 baseUrl: 'https://offline.invalid/v1'
 };
}

function payload(extra = {}) {
 return {
 messages: [{ role: 'user', content: 'offline test' }],
 retryDelayMs:0,
 ...extra
 };
}

function sse(events) {
 const body = events.map(event => {
 if (event === '[DONE]') return 'data: [DONE]\n\n';
 const prefix = event.type ? `event: ${event.type}\n` : '';
 return `${prefix}data: ${JSON.stringify(event)}\n\n`;
 }).join('');
 return new Response(body, {
 status:200,
 headers: { 'Content-Type': 'text/event-stream' }
 });
}

function json(data, status =200, headers = {}) {
 return new Response(JSON.stringify(data), {
 status,
 headers: { 'Content-Type': 'application/json', ...headers }
 });
}

function mockFetch(t, factory) {
 let calls =0;
 t.mock.method(globalThis, 'fetch', async (_url, init) => {
 calls +=1;
 return factory(calls, init);
 });
 return () => calls;
}

const responseDelta = text => ({ type: 'response.output_text.delta', delta: text });
const responseCompleted = (text = '') => ({
 type: 'response.completed',
 response: {
 status: 'completed',
 model: 'reported-model',
 output_text: text,
 usage: { total_tokens:17 }
 }
});

const chatDelta = (content, finishReason = null) => ({
 choices: [{ index:0, delta: { content }, finish_reason: finishReason }]
});

test('Electron 断流使用同一请求前缀有限重试，成功响应不拼接未完成内容', async t => {
  const bodies = [];
  const calls = mockFetch(t, (attempt, init) => {
    bodies.push(init.body);
    if (attempt === 1) throw Error('net::ERR_INCOMPLETE_CHUNKED_ENCODING');
    if (attempt === 2) throw Error('net::ERR_CONNECTION_RESET');
    return sse([chatDelta('已完成', 'stop'), '[DONE]']);
  });
  const result = await streamChat(config('chat'), payload());
  assert.equal(result.content, '已完成');
  assert.equal(calls(), 3);
  assert.equal(new Set(bodies).size, 1);
});

test('Electron 持续断流最多请求三次，取消、证书错误与明确拒绝不重试', async t => {
  const { isRetryableModelError } = require('../src/main/adapters/model-retry');
  const calls = mockFetch(t, () => { throw Error('net::ERR_CONNECTION_CLOSED'); });
  await assert.rejects(streamChat(config('chat'), payload()), /ERR_CONNECTION_CLOSED/);
  assert.equal(calls(), 3);
  assert.equal(isRetryableModelError(Error('net::ERR_ABORTED')), false);
  assert.equal(isRetryableModelError(Error('net::ERR_CERT_AUTHORITY_INVALID')), false);
  for (const reason of ['INTERNET_DISCONNECTED', 'NETWORK_CHANGED', 'CONNECTION_TIMED_OUT']) {
    assert.equal(isRetryableModelError(Error('net::ERR_' + reason)), true);
  }
  const message = 'net::ERR_INCOMPLETE_CHUNKED_ENCODING';
  assert.equal(isRetryableModelError({ message, status: 403 }), false);
  assert.equal(isRetryableModelError({ message, retryable: false }), false);
  assert.equal(isRetryableModelError({ message, code: 'CHAT_ABORTED' }), false);
});

const geminiDelta = (text, finishReason) => ({
 candidates: [{ content: { parts: [{ text }] }, finishReason }]
});

test('Responses: completed stream returns final text once with usage', async t => {
 const calls = mockFetch(t, () => sse([
 responseDelta('完整'),
 responseDelta('回答'),
 responseCompleted('完整回答')
 ]));
 const result = await streamChat(config('responses'), payload());
 assert.equal(result.content, '完整回答');
 assert.equal(result.model, 'reported-model');
 assert.equal(result.usage.total_tokens,17);
 assert.equal(calls(),1);
});

test('Responses: EOF after partial text cannot silently succeed', async t => {
 const calls = mockFetch(t, () => sse([responseDelta('残缺回答')]));
 await assert.rejects(streamChat(config('responses'), payload()), error => {
 assert.equal(error.code, 'STREAM_INTERRUPTED');
 assert.equal(error.partialContent, '残缺回答');
 return true;
 });
 assert.equal(calls(),3);
});

test('Responses: output_text.done alone is not response.completed', async t => {
 mockFetch(t, () => sse([
 responseDelta('部分内容'),
 { type: 'response.output_text.done', text: '部分内容' }
 ]));
 await assert.rejects(streamChat(config('responses'), payload()), {
 code: 'STREAM_INTERRUPTED'
 });
});

test('Responses: incomplete output preserves text and is not retried blindly', async t => {
 const calls = mockFetch(t, () => sse([
 responseDelta('被截断的内容'),
 {
 type: 'response.incomplete',
 response: {
 status: 'incomplete',
 incomplete_details: { reason: 'max_output_tokens' }
 }
 }
 ]));
 await assert.rejects(streamChat(config('responses'), payload()), error => {
 assert.equal(error.code, 'OUTPUT_EXHAUSTED');
 assert.equal(error.partialContent, '被截断的内容');
 return true;
 });
 assert.equal(calls(),1);
});

test('Responses: nested tool completion does not complete the response', async t => {
 mockFetch(t, () => sse([
 responseDelta('未完成'),
 { type: 'response.file_search_call.completed' }
 ]));
 await assert.rejects(streamChat(config('responses'), payload()), {
 code: 'STREAM_INTERRUPTED'
 });
});

test('Responses: tool argument deltas must not become assistant text', async t => {
 mockFetch(t, () => sse([
 { type: 'response.function_call_arguments.delta', delta: '{"path":"example"}' },
 responseDelta('正式答案'),
 responseCompleted('正式答案')
 ]));
 const result = await streamChat(config('responses'), payload());
 assert.equal(result.content, '正式答案');
});

test('Responses: retry after an interrupted stream replaces partial output', async t => {
 const calls = mockFetch(t, attempt => attempt ===1
 ? sse([responseDelta('第一次未完成')])
 : sse([responseDelta('重新生成成功'), responseCompleted('重新生成成功')]));
 const retries = [];
 const result = await streamChat(config('responses'), payload(), {
 onRetry: info => retries.push(info)
 });
 assert.equal(calls(),2);
 assert.equal(retries.length,1);
 assert.equal(retries[0].error.partialContent, '第一次未完成');
 assert.equal(result.content, '重新生成成功');
});

test('Responses: last failed attempt retains earlier partial content', async t => {
 mockFetch(t, attempt => attempt ===1
 ? sse([responseDelta('应该保留')])
 : json({ error: { message: 'Bad Gateway' } },502));
 await assert.rejects(streamChat(config('responses'), payload()), error => {
 assert.equal(error.partialContent, '应该保留');
 return true;
 });
});

test('Chat: normal stop and DONE return complete content', async t => {
 mockFetch(t, () => sse([chatDelta('正常回答'), chatDelta('', 'stop'), '[DONE]']));
 const result = await streamChat(config('chat'), payload());
 assert.equal(result.content, '正常回答');
});

test('Chat 最后一帧同时返回正文和 length 时保留末段，不重复或丢失已生成内容', async t => {
  const calls = mockFetch(t, () => sse([chatDelta('开头'), chatDelta('最后一段', 'length'), '[DONE]']));
  await assert.rejects(streamChat(config('chat'), payload()), {
    code: 'OUTPUT_EXHAUSTED', partialContent: '开头最后一段'
  });
  assert.equal(calls(), 1);
});

test('Chat: finish_reason length is a truncated result even with DONE', async t => {
 const calls = mockFetch(t, () => sse([chatDelta('半截代码', 'length'), '[DONE]']));
 await assert.rejects(streamChat(config('chat'), payload()), error => {
 assert.equal(error.code, 'OUTPUT_EXHAUSTED');
 assert.equal(error.partialContent, '半截代码');
 return true;
 });
 assert.equal(calls(),1);
});

test('Chat: EOF without a terminal signal cannot silently succeed', async t => {
 mockFetch(t, () => sse([chatDelta('未完成')]));
 await assert.rejects(streamChat(config('chat'), payload()), {
 code: 'STREAM_INTERRUPTED'
 });
});

test('Chat: reasoning-only frames must not become final content', async t => {
 mockFetch(t, () => sse([
 { choices: [{ delta: { reasoning_content: 'internal-test-marker' } }] },
 chatDelta('', 'stop'),
 '[DONE]'
 ]));
 const deltas = [];
 await assert.rejects(streamChat(config('chat'), payload(), {
 onDelta: text => deltas.push(text)
 }), error => {
 assert.ok(['EMPTY_STREAM', 'REASONING_WITHOUT_FINAL_OUTPUT'].includes(error.code));
 return true;
 });
 assert.equal(deltas.filter(Boolean).length,0);
});

test('Chat: whitespace-only deltas preserve code formatting', async t => {
 mockFetch(t, () => sse([
 chatDelta('function test() {'),
 chatDelta('\n '),
 chatDelta('return true;'),
 chatDelta('\n'),
 chatDelta('}', 'stop'),
 '[DONE]'
 ]));
 const result = await streamChat(config('chat'), payload());
 assert.equal(result.content, 'function test() {\n return true;\n}');
});

test('Gemini: STOP is a normal completion', async t => {
 mockFetch(t, () => sse([geminiDelta('完整内容', 'STOP')]));
 const result = await streamChat(config('gemini'), payload());
 assert.equal(result.content, '完整内容');
});

test('Gemini: MAX_TOKENS is not a successful completion', async t => {
 const calls = mockFetch(t, () => sse([geminiDelta('截断', 'MAX_TOKENS')]));
 await assert.rejects(streamChat(config('gemini'), payload()), error => {
 assert.equal(error.code, 'OUTPUT_EXHAUSTED');
 assert.equal(error.partialContent, '截断');
 return true;
 });
 assert.equal(calls(),1);
});

test('Gemini: EOF without finishReason is interrupted', async t => {
 mockFetch(t, () => sse([geminiDelta('未完成')]));
 await assert.rejects(streamChat(config('gemini'), payload()), {
 code: 'STREAM_INTERRUPTED'
 });
});

test('Direct Chat: length must not return a successful answer', async t => {
 mockFetch(t, () => json({
 choices: [{ message: { content: '半截' }, finish_reason: 'length' }]
 }));
 await assert.rejects(directChat(config('chat'), payload()), {
 code: 'OUTPUT_EXHAUSTED'
 });
});

test('Direct Responses: incomplete must not return a successful answer', async t => {
 mockFetch(t, () => json({
 status: 'incomplete',
 output_text: '半截',
 incomplete_details: { reason: 'max_output_tokens' }
 }));
 await assert.rejects(directChat(config('responses'), payload()), {
 code: 'OUTPUT_EXHAUSTED'
 });
});

test('Direct Gemini: MAX_TOKENS must not return a successful answer', async t => {
 mockFetch(t, () => json(geminiDelta('半截', 'MAX_TOKENS')));
 await assert.rejects(directChat(config('gemini'), payload()), {
 code: 'OUTPUT_EXHAUSTED'
 });
});

test('Direct Chat: reasoning-only output is not final text', async t => {
 mockFetch(t, () => json({
 choices: [{ message: { reasoning_content: 'internal-test-marker' }, finish_reason: 'stop' }]
 }));
 await assert.rejects(directChat(config('chat'), payload()), error => {
 assert.ok(['EMPTY_STREAM', 'REASONING_WITHOUT_FINAL_OUTPUT'].includes(error.code));
 return true;
 });
});

// 网关冷却属于主进程共享状态。三个独立故障案例使用不同的离线 origin，避免前一案例的冷却污染后一案例。
// 同源冷却、取消后保留冷却及跨网关隔离由 model-scheduler-integration.test.js 单独验证。
test('HTTP502 capacity hint is respected and retry wait can be canceled', { timeout:2000 }, async t => {
 const controller = new AbortController();
 const calls = mockFetch(t, () => json({
 error: { message: 'Temporary capacity limit. Please try again in2s.' }
 },502));
 const delays = [];
 await assert.rejects(streamChat({ ...config('responses'), baseUrl: 'https://capacity-case.invalid/v1' }, payload(), {
 signal: controller.signal,
 onRetry: info => {
 delays.push(info.delayMs);
 controller.abort();
 }
 }), { code: 'CHAT_ABORTED' });
 assert.ok(delays[0] >=2000);
 assert.equal(calls(),1);
});

test('HTTP Retry-After takes precedence over shorter local delay', { timeout:2000 }, async t => {
 const controller = new AbortController();
 const calls = mockFetch(t, () => json({
 error: { message: 'rate limit reached' }
 },429, { 'Retry-After': '5' }));
 const delays = [];
 await assert.rejects(streamChat({ ...config('chat'), baseUrl: 'https://retry-after-case.invalid/v1' }, payload(), {
 signal: controller.signal,
 onRetry: info => {
 delays.push(info.delayMs);
 controller.abort();
 }
 }), { code: 'CHAT_ABORTED' });
 assert.ok(delays[0] >=5000);
 assert.equal(calls(),1);
});

test('HTTP429 insufficient quota does not trigger pointless retries', async t => {
 const calls = mockFetch(t, () => json({
 error: { message: 'insufficient quota', code: 'insufficient_quota' }
 },429));
 await assert.rejects(streamChat({ ...config('chat'), baseUrl: 'https://quota-case.invalid/v1' }, payload()), /insufficient quota/);
 assert.equal(calls(),1);
});

test('Canceled request must not start a physical model request', async t => {
 const calls = mockFetch(t, () => sse([chatDelta('不应发送', 'stop'), '[DONE]']));
 const controller = new AbortController();
 controller.abort();
 await assert.rejects(streamChat(config('chat'), payload(), {
 signal: controller.signal
 }), { code: 'CHAT_ABORTED' });
 assert.equal(calls(),0);
});

test('Direct request respects an already canceled signal', async t => {
 const calls = mockFetch(t, () => json({
 choices: [{ message: { content: '不应发送' }, finish_reason: 'stop' }]
 }));
 const controller = new AbortController();
 controller.abort();
 await assert.rejects(directChat(config('chat'), payload({ signal: controller.signal })), {
 code: 'CHAT_ABORTED'
 });
 assert.equal(calls(),0);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ModelRequestScheduler, modelRequestScheduler } = require('../src/main/services/model-request-scheduler');
const { requestWithRetry, createHttpError } = require('../src/main/adapters/model-retry');
const { directChat, streamChat } = require('../src/main/adapters/model-direct');
const { createMeteredModelClient } = require('../src/main/services/model-meter');

// 全部采用离线模拟，不使用真实供应商、凭据或网络。
function config(host = 'scheduler-integration.invalid') {
 return {
 providerId: 'offline-provider',
 baseUrl: 'https://' + host + '/v1',
 protocol: 'chat',
 model: 'offline-model',
 apiKey: 'offline-test-only'
 };
}

function payload(extra = {}) {
 return {
 messages: [{ role: 'user', content: 'offline integration test' }],
 retryDelayMs:0,
 ...extra
 };
}

function deferred() {
 let resolve;
 let reject;
 const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
 return { promise, resolve, reject };
}

async function flush() {
 await new Promise(resolve => setImmediate(resolve));
}

function setup(t, options = {}) {
 const scheduler = new ModelRequestScheduler(options);
 const admissions = [];
 t.mock.method(modelRequestScheduler, 'run', (job, execute) => {
 admissions.push({ source: job.source, signal: job.signal, gateway: job.config?.baseUrl });
 return scheduler.run(job, execute);
 });
 t.after(() => scheduler.close());
 return { scheduler, admissions };
}

function jsonAnswer(text = 'ok') {
 return new Response(JSON.stringify({
 model: 'offline-model',
 choices: [{ message: { content: text }, finish_reason: 'stop' }],
 usage: { prompt_tokens:5, completion_tokens:3 }
 }), { status:200, headers: { 'Content-Type': 'application/json' } });
}

function streamAnswer(text = 'ok') {
 const frame = { choices: [{ delta: { content: text }, finish_reason: 'stop' }] };
 return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
 status:200,
 headers: { 'Content-Type': 'text/event-stream' }
 });
}

test('integration: direct and streaming requests share the same physical gateway limit', { timeout:3000 }, async t => {
 const { scheduler, admissions } = setup(t, { global:4, gateway:1 });
 const gate = deferred();
 let calls =0;
 t.mock.method(globalThis, 'fetch', async () => {
 calls +=1;
 if (calls ===1) {
 await gate.promise;
 return jsonAnswer('direct result');
 }
 return streamAnswer('stream result');
 });
 const first = directChat(config(), payload());
 const second = streamChat(config(), payload());
 await flush();
 try {
 assert.equal(calls,1);
 assert.equal(scheduler.snapshot().active,1);
 assert.equal(scheduler.snapshot().queued,1);
 } finally {
 gate.resolve();
 }
 const [directResult, streamResult] = await Promise.all([first, second]);
 assert.equal(directResult.content, 'direct result');
 assert.equal(streamResult.content, 'stream result');
 assert.equal(admissions.length,2);
 assert.equal(scheduler.snapshot().active,0);
 assert.equal(scheduler.snapshot().queued,0);
});

test('integration: every retry reacquires a physical slot without multiplying the retry budget', async t => {
 const { scheduler, admissions } = setup(t, { global:1 });
 let calls =0;
 const retries = [];
 const result = await requestWithRetry(config(), payload(), {
 onRetry: info => retries.push({ attempt: info.attempt, active: scheduler.snapshot().active })
 }, async () => {
 calls +=1;
 if (calls <3) throw createHttpError(502, 'Bad Gateway');
 return { content: 'recovered' };
 });
 assert.equal(result.content, 'recovered');
 assert.equal(calls,3);
 assert.equal(admissions.length,3);
 assert.deepEqual(retries, [{ attempt:1, active:0 }, { attempt:2, active:0 }]);
 assert.equal(scheduler.snapshot().failed,2);
 assert.equal(scheduler.snapshot().succeeded,1);
 assert.equal(scheduler.snapshot().cooldowns,0);
});

test('网络恢复重新排队并核对剩余额度，拒绝时不发第二个物理请求', async t => {
 const { scheduler, admissions } = setup(t);
 let online = false;
 let checks = 0;
 let sent = 0;
 t.mock.method(require('node:timers/promises'), 'setTimeout', async () => {
   assert.equal(scheduler.snapshot().active, 0);
   online = true;
 });
 const meter = (_, request, send) => {
   if (++checks > 1) throw Object.assign(Error('预算已用完'), { code: 'MODEL_BUDGET_EXCEEDED' });
   return send(request);
 };
 await assert.rejects(requestWithRetry(config(), payload(), {}, async () => {
   sent++;
   throw Error('net::ERR_NETWORK_CHANGED');
 }, meter, { isOnline: () => online }), { code: 'MODEL_BUDGET_EXCEEDED' });
 assert.equal(admissions.length, 2);
 assert.equal(checks, 2);
 assert.equal(sent, 1);
});

test('HTTP 错误和系统联网状态不可用时保留常规退避', async t => {
 setup(t);
 for (const status of [502, 0]) {
   let probes = 0;
   let calls = 0;
   const kinds = [];
   const network = { isOnline() { probes++; throw Error('不可用'); } };
   const result = await requestWithRetry(config(), payload(), { onRetry: r => kinds.push(r.kind) }, async () => {
     if (++calls === 1) throw status ? createHttpError(status, '网关异常') : Error('net::ERR_NETWORK_CHANGED');
     return 'ok';
   }, undefined, network);
   assert.equal(result, 'ok');
   assert.equal(probes, status ? 0 : 1);
   assert.deepEqual(kinds, ['transient']);
 }
});

test('integration: output parameter adaptation also reenters the scheduler', async t => {
 const { admissions } = setup(t);
 const seen = [];
 const result = await requestWithRetry(config(), payload({ maxTokens:12000 }), {}, async (_config, body) => {
 seen.push(body.maxTokens);
 if (body.maxTokens != null) throw createHttpError(400, 'Unsupported max_tokens');
 return { content: 'adapted' };
 });
 assert.equal(result.content, 'adapted');
 assert.deepEqual(seen, [12000, undefined]);
 assert.equal(admissions.length,2);
});

test('integration: queued cancellation does not issue a second physical request', { timeout:3000 }, async t => {
 const { scheduler } = setup(t, { global:1 });
 const gate = deferred();
 const controller = new AbortController();
 let calls =0;
 const first = requestWithRetry(config(), payload(), {}, async () => {
 calls +=1;
 await gate.promise;
 return { content: 'first' };
 });
 const second = requestWithRetry(config(), payload(), { signal: controller.signal }, async () => {
 calls +=1;
 return { content: 'must not execute' };
 });
 const rejected = assert.rejects(second, { code: 'CHAT_ABORTED' });
 await flush();
 controller.abort();
 gate.resolve();
 await Promise.all([first, rejected]);
 assert.equal(calls,1);
 assert.equal(scheduler.snapshot().active,0);
 assert.equal(scheduler.snapshot().queued,0);
});

test('integration: HTTP502 capacity hint cools the shared gateway even when retry is cancelled', { timeout:3000 }, async t => {
 const { scheduler } = setup(t, { global:4, gateway:2 });
 const controller = new AbortController();
 let calls =0;
 await assert.rejects(requestWithRetry(config(), payload(), {
 signal: controller.signal,
 onRetry: () => controller.abort()
 }, async () => {
 calls +=1;
 throw createHttpError(502, 'Temporary capacity limit. Please try again in2s.');
 }), { code: 'CHAT_ABORTED' });
 assert.equal(calls,1);
 assert.equal(scheduler.snapshot().cooldowns,1);
 assert.equal(scheduler.snapshot().coolingGateways,1);
 const waitingController = new AbortController();
 const waiting = requestWithRetry(config(), payload({ signal: waitingController.signal }), {}, async () => {
 calls +=1;
 return { content: 'unexpected' };
 });
 const rejected = assert.rejects(waiting, { code: 'CHAT_ABORTED' });
 await flush();
 assert.equal(scheduler.snapshot().queued,1);
 const independent = await requestWithRetry(config('independent.invalid'), payload(), {}, async () => ({ content: 'independent' }));
 assert.equal(independent.content, 'independent');
 waitingController.abort();
 await rejected;
 assert.equal(calls,1);
});

test('integration:429 Retry-After applies gateway cooldown without holding a connection slot', async t => {
 const { scheduler } = setup(t);
 const controller = new AbortController();
 await assert.rejects(requestWithRetry(config(), payload(), {
 signal: controller.signal,
 onRetry: () => controller.abort()
 }, async () => {
 throw createHttpError(429, 'rate limit reached', { retryAfter: '5' });
 }), { code: 'CHAT_ABORTED' });
 const state = scheduler.snapshot();
 assert.equal(state.coolingGateways,1);
 assert.equal(state.active,0);
 assert.equal(state.queued,0);
});

test('integration: quota exhaustion and authentication failures do not trigger gateway capacity cooldown', async t => {
 const { scheduler, admissions } = setup(t);
 for (const error of [
 createHttpError(429, 'insufficient quota', { code: 'insufficient_quota' }),
 createHttpError(401, 'invalid api key'),
 createHttpError(403, 'permission denied'),
 createHttpError(404, 'model not found')
 ]) {
 await assert.rejects(requestWithRetry(config(), payload(), {}, async () => { throw error; }), caught => caught === error);
 }
 assert.equal(admissions.length,4);
 assert.equal(scheduler.snapshot().cooldowns,0);
 assert.equal(scheduler.snapshot().failed,4);
});

test('integration: ordinary stream interruption preserves partial text and does not falsely declare capacity exhaustion', async t => {
 const { scheduler, admissions } = setup(t);
 let calls =0;
 await assert.rejects(requestWithRetry(config(), payload(), {}, async () => {
 calls +=1;
 throw Object.assign(new Error('upstream closed the stream before response.completed (close1006)'), {
 code: 'STREAM_INTERRUPTED', status:502,
 partialContent: calls ===1 ? 'preserved partial' : ''
 });
 }), { code: 'STREAM_INTERRUPTED', partialContent: 'preserved partial' });
 assert.equal(calls,3);
 assert.equal(admissions.length,3);
 assert.equal(scheduler.snapshot().cooldowns,0);
 assert.equal(scheduler.snapshot().active,0);
});

test('integration: project, team, bot and memory scheduling metadata does not enter API request bodies', async t => {
 const { admissions } = setup(t);
 const bodies = [];
 const usageRecords = [];
 t.mock.method(globalThis, 'fetch', async (_url, options) => {
 bodies.push(JSON.parse(options.body));
 return jsonAnswer();
 });
 const client = createMeteredModelClient({
 usageStore: {
 assertCanCall() {},
 record(record) { usageRecords.push(record); }
 }
 });
 const sources = ['project-chat', 'team-run', 'automation', 'memory-extraction', 'bot', 'agent-chat', 'connection-test'];
 for (const source of sources) {
 await client.directChat(config(), payload({
 __usageMeta: { source, runId: 'private-run-marker', conversationId: 'private-conversation-marker' }
 }));
 }
 assert.deepEqual(admissions.map(job => job.source), sources);
 assert.deepEqual(usageRecords.map(record => record.source), sources);
 assert.equal(usageRecords.length, sources.length);
 for (const body of bodies) {
 assert.doesNotMatch(JSON.stringify(body), /__usageMeta|__scheduler|private-run-marker|private-conversation-marker|memory-extraction|project-chat|team-run/);
 }
});

test('integration: queue timeout is terminal and cannot start automatic network retries', { timeout:3000 }, async t => {
 const { scheduler, admissions } = setup(t, { global:1, maxQueueMs:60 });
 const gate = deferred();
 const first = requestWithRetry(config(), payload(), {}, async () => {
 await gate.promise;
 return { content: 'first' };
 });
 let calls =0;
 const pending = requestWithRetry(config(), payload(), {}, async () => {
 calls +=1;
 return { content: 'unexpected' };
 });
 try {
 await assert.rejects(pending, { code: 'MODEL_QUEUE_TIMEOUT', retryable: false });
 assert.equal(calls,0);
 assert.equal(admissions.length,2);
 assert.equal(scheduler.snapshot().expired,1);
 } finally {
 gate.resolve();
 await first;
 }
});

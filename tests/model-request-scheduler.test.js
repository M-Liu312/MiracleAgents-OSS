'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
 ModelRequestScheduler,
 gatewayKey,
 priorityFor
} = require('../src/main/services/model-request-scheduler');

const config = (host = 'one.invalid', path = '/v1') => ({
 baseUrl: 'https://' + host + path,
 model: 'offline-model'
});

function deferred() {
 let resolve;
 let reject;
 const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
 return { promise, resolve, reject };
}

async function flush() {
 await new Promise(resolve => setImmediate(resolve));
}

function fakeClock() {
 let now =10000;
 let sequence =0;
 const timers = new Map();
 return {
 now: () => now,
 setTimer(fn, ms) {
 const id = ++sequence;
 timers.set(id, { fn, at: now + ms });
 return id;
 },
 clearTimer(id) { timers.delete(id); },
 advance(ms) {
 const target = now + ms;
 let count =0;
 while (true) {
 const next = [...timers.entries()].filter(([, timer]) => timer.at <= target)
 .sort((a, b) => a[1].at - b[1].at)[0];
 if (!next) break;
 if (++count >1000) throw new Error('调度器计时器异常循环');
 timers.delete(next[0]);
 now = next[1].at;
 next[1].fn();
 }
 now = target;
 },
 count: () => timers.size
 };
}

function setup(t, options = {}) {
 const clock = fakeClock();
 const scheduler = new ModelRequestScheduler({ ...clock, ...options });
 t.after(() => scheduler.close());
 return { scheduler, clock };
}

test('scheduler: gateway identity uses normalized origin, not model, path or credentials', () => {
 assert.equal(gatewayKey(config('EXAMPLE.invalid:443', '/v1/responses')), 'https://example.invalid');
 assert.equal(gatewayKey(config('example.invalid', '/v1/chat/completions')), 'https://example.invalid');
 assert.equal(gatewayKey({ baseUrl: 'https://user:example@example.invalid/v1?token=offline' }), 'https://example.invalid');
 assert.notEqual(gatewayKey(config('example.invalid:8443')), gatewayKey(config('example.invalid')));
 assert.notEqual(gatewayKey(config('one.invalid')), gatewayKey(config('two.invalid')));
 assert.equal(gatewayKey({}), 'unconfigured');
 assert.equal(gatewayKey({ baseUrl: 'bad-url' }), 'unconfigured');
});

test('scheduler: user, team, automation and background priorities are explicit', () => {
 for (const source of ['project-chat', 'agent-chat', 'connection-test']) assert.equal(priorityFor(source),0);
 for (const source of ['team-run', 'direct', 'stream', undefined]) assert.equal(priorityFor(source),1);
 for (const source of ['automation', 'automation-plan', 'bot']) assert.equal(priorityFor(source),2);
 for (const source of ['memory', 'memory-extraction']) assert.equal(priorityFor(source),3);
});

test('scheduler: global and gateway concurrency limits hold across mixed providers', async t => {
 const { scheduler } = setup(t, { global:3, gateway:2 });
 const gates = Array.from({ length:8 }, deferred);
 const started = [];
 const jobs = gates.map((gate, i) => scheduler.run({
 config: { ...config(i <4 ? 'one.invalid' : 'two.invalid'), providerId: 'provider-' + i },
 source: 'team-run'
 }, async () => {
 started.push(i);
 return gate.promise;
 }));
 await flush();
 assert.equal(scheduler.snapshot().active,3);
 assert.equal(scheduler.snapshot().queued,5);
 assert.deepEqual(started, [0,1,4]);
 gates[0].resolve(0);
 await flush();
 assert.deepEqual(started, [0,1,4,2]);
 assert.equal(scheduler.snapshot().active,3);
 gates.forEach((gate, i) => gate.resolve(i));
 assert.deepEqual(await Promise.all(jobs), [0,1,2,3,4,5,6,7]);
 assert.equal(scheduler.snapshot().active,0);
 assert.equal(scheduler.snapshot().queued,0);
 assert.equal(scheduler.snapshot().succeeded,8);
});

test('scheduler: busy gateway does not block unrelated gateway', async t => {
 const { scheduler } = setup(t, { global:3, gateway:1 });
 const gate = deferred();
 const order = [];
 const first = scheduler.run({ config: config() }, () => gate.promise);
 const second = scheduler.run({ config: config() }, () => order.push('same'));
 const third = scheduler.run({ config: config('two.invalid') }, () => order.push('other'));
 await third;
 assert.deepEqual(order, ['other']);
 assert.equal(scheduler.snapshot().queued,1);
 gate.resolve();
 await Promise.all([first, second]);
 assert.deepEqual(order, ['other', 'same']);
});

test('scheduler: priority ordering preserves FIFO among equal-priority requests', async t => {
 const { scheduler } = setup(t, { global:1 });
 const gate = deferred();
 const first = scheduler.run({ config: config() }, () => gate.promise);
 const order = [];
 const enqueue = (name, source) => scheduler.run({ config: config(), source }, () => order.push(name));
 const jobs = [
 enqueue('memory', 'memory-extraction'),
 enqueue('automation', 'automation'),
 enqueue('team-1', 'team-run'),
 enqueue('user-1', 'project-chat'),
 enqueue('team-2', 'team-run'),
 enqueue('user-2', 'agent-chat')
 ];
 gate.resolve();
 await Promise.all([first, ...jobs]);
 assert.deepEqual(order, ['user-1', 'user-2', 'team-1', 'team-2', 'automation', 'memory']);
});

test('scheduler: aging prevents background starvation', async t => {
 const { scheduler, clock } = setup(t, { global:1, agingMs:100 });
 const gate = deferred();
 const first = scheduler.run({ config: config() }, () => gate.promise);
 const order = [];
 const old = scheduler.run({ config: config(), source: 'memory' }, () => order.push('old'));
 clock.advance(401);
 const fresh = scheduler.run({ config: config(), source: 'project-chat' }, () => order.push('fresh'));
 gate.resolve();
 await Promise.all([first, old, fresh]);
 assert.deepEqual(order, ['old', 'fresh']);
});

test('scheduler: memory extraction has an independent background limit', async t => {
 const { scheduler } = setup(t, { global:4, gateway:4, background:1 });
 const gate = deferred();
 const order = [];
 const first = scheduler.run({ config: config(), source: 'memory-extraction' }, () => gate.promise);
 const second = scheduler.run({ config: config('two.invalid'), source: 'memory' }, () => order.push('memory'));
 const user = scheduler.run({ config: config(), source: 'project-chat' }, () => order.push('user'));
 await user;
 assert.equal(scheduler.snapshot().backgroundActive,1);
 assert.equal(scheduler.snapshot().queued,1);
 assert.deepEqual(order, ['user']);
 gate.resolve();
 await Promise.all([first, second]);
 assert.deepEqual(order, ['user', 'memory']);
 assert.equal(scheduler.snapshot().backgroundActive,0);
});

test('scheduler: cancelling a queued job never starts its network function', async t => {
 const { scheduler, clock } = setup(t, { global:1 });
 const gate = deferred();
 const first = scheduler.run({ config: config() }, () => gate.promise);
 const controller = new AbortController();
 let calls =0;
 const waiting = scheduler.run({ config: config(), signal: controller.signal }, () => { calls +=1; });
 const rejected = assert.rejects(waiting, { code: 'CHAT_ABORTED', retryable: false });
 controller.abort();
 await rejected;
 assert.equal(scheduler.snapshot().queued,0);
 assert.equal(clock.count(),0);
 gate.resolve();
 await first;
 assert.equal(calls,0);
 assert.equal(scheduler.snapshot().cancelled,1);
});

test('scheduler: an already aborted request is rejected before admission', async t => {
 const { scheduler } = setup(t);
 const controller = new AbortController();
 controller.abort();
 let calls =0;
 await assert.rejects(scheduler.run({ config: config(), signal: controller.signal }, () => { calls +=1; }), { code: 'CHAT_ABORTED' });
 assert.equal(calls,0);
 assert.equal(scheduler.snapshot().started,0);
});

test('scheduler: queue timeout is separate from physical execution timeout', async t => {
 const { scheduler, clock } = setup(t, { global:1, maxQueueMs:500 });
 const gate = deferred();
 const first = scheduler.run({ config: config() }, () => gate.promise);
 let calls =0;
 const pending = scheduler.run({ config: config() }, () => { calls +=1; });
 const rejected = assert.rejects(pending, { code: 'MODEL_QUEUE_TIMEOUT', retryable: false });
 clock.advance(499);
 assert.equal(scheduler.snapshot().queued,1);
 clock.advance(1);
 await rejected;
 assert.equal(calls,0);
 assert.equal(scheduler.snapshot().expired,1);
 assert.equal(scheduler.snapshot().active,1);
 gate.resolve();
 await first;
 assert.equal(clock.count(),0);
});

test('scheduler: bounded queue rejects overflow without consuming physical attempts', async t => {
 const { scheduler } = setup(t, { global:1, pending:1 });
 const gate = deferred();
 const first = scheduler.run({ config: config() }, () => gate.promise);
 const waiting = scheduler.run({ config: config() }, () => 'queued');
 await assert.rejects(scheduler.run({ config: config() }, () => 'overflow'), { code: 'MODEL_QUEUE_FULL', retryable: false });
 assert.equal(scheduler.snapshot().started,1);
 gate.resolve();
 await first;
 assert.equal(await waiting, 'queued');
});

test('scheduler: capacity cooldown blocks same gateway while other gateways remain usable', async t => {
 const { scheduler, clock } = setup(t, { global:4, gateway:2 });
 const capacityError = Object.assign(new Error('Temporary capacity limit. Please try again in2s.'), { status:502 });
 await assert.rejects(scheduler.run({ config: config(), capacityDelayMs: () =>2000 }, () => { throw capacityError; }), err => err === capacityError);
 assert.equal(scheduler.snapshot().coolingGateways,1);
 const order = [];
 const probe = deferred();
 const a = scheduler.run({ config: config() }, () => { order.push('probe'); return probe.promise; });
 const b = scheduler.run({ config: config() }, () => order.push('second'));
 const c = scheduler.run({ config: config('other.invalid') }, () => order.push('other'));
 await c;
 assert.deepEqual(order, ['other']);
 clock.advance(1999);
 await flush();
 assert.deepEqual(order, ['other']);
 clock.advance(1);
 await flush();
 assert.deepEqual(order, ['other', 'probe']);
 assert.equal(scheduler.snapshot().queued,1);
 probe.resolve('restored');
 await Promise.all([a, b]);
 assert.deepEqual(order, ['other', 'probe', 'second']);
 assert.equal(scheduler.snapshot().coolingGateways,0);
 assert.equal(scheduler.snapshot().cooldowns,1);
 assert.equal(clock.count(),0);
});

test('scheduler: earlier in-flight success cannot erase a newer cooldown', async t => {
 const { scheduler, clock } = setup(t, { global:3, gateway:2 });
 const gate = deferred();
 const older = scheduler.run({ config: config() }, () => gate.promise);
 await assert.rejects(scheduler.run({ config: config(), capacityDelayMs: () =>3000 }, () => {
 throw Object.assign(new Error('rate limited'), { status:429 });
 }), /rate limited/);
 gate.resolve('old-success');
 await older;
 let calls =0;
 const incoming = scheduler.run({ config: config() }, () => { calls +=1; });
 clock.advance(2999);
 await flush();
 assert.equal(calls,0);
 clock.advance(1);
 await incoming;
 assert.equal(calls,1);
});

test('scheduler: failed recovery probe can extend gateway cooldown', async t => {
 const { scheduler, clock } = setup(t, { gateway:2 });
 const fail = () => { throw new Error('busy'); };
 await assert.rejects(scheduler.run({ config: config(), capacityDelayMs: () =>1000 }, fail), /busy/);
 const probe = scheduler.run({ config: config(), capacityDelayMs: () =>2500 }, fail);
 const rejected = assert.rejects(probe, /busy/);
 let calls =0;
 const waiting = scheduler.run({ config: config() }, () => { calls +=1; });
 clock.advance(1000);
 await rejected;
 assert.equal(scheduler.snapshot().cooldowns,2);
 clock.advance(2499);
 await flush();
 assert.equal(calls,0);
 clock.advance(1);
 await waiting;
 assert.equal(calls,1);
});

test('scheduler: normal failures and synchronous exceptions never leak concurrency slots', async t => {
 const { scheduler } = setup(t, { global:1 });
 await assert.rejects(scheduler.run({ config: config() }, () => { throw new Error('sync'); }), /sync/);
 await assert.rejects(scheduler.run({ config: config() }, async () => { throw new Error('async'); }), /async/);
 assert.equal(await scheduler.run({ config: config() }, () => 'ok'), 'ok');
 assert.equal(scheduler.snapshot().failed,2);
 assert.equal(scheduler.snapshot().succeeded,1);
 assert.equal(scheduler.snapshot().active,0);
 assert.equal(scheduler.snapshot().queued,0);
});

test('scheduler: diagnostic events distinguish queue and execution time without leaking request data', async t => {
 const { scheduler, clock } = setup(t, { global:1 });
 const firstGate = deferred();
 const secondGate = deferred();
 const first = scheduler.run({ config: config() }, () => firstGate.promise);
 const events = [];
 const second = scheduler.run({
 config: { ...config('private-host.invalid'), apiKey: 'offline-secret-marker' },
 onState: event => events.push(event)
 }, () => secondGate.promise);
 clock.advance(350);
 firstGate.resolve();
 await first;
 await flush();
 clock.advance(1200);
 secondGate.resolve('private-body-marker');
 await second;
 assert.deepEqual(events.map(event => event.phase), ['queued', 'running', 'succeeded']);
 assert.equal(events[2].queueMs,350);
 assert.equal(events[2].executionMs,1200);
 assert.doesNotMatch(JSON.stringify(events), /offline-secret-marker|private-host|private-body-marker/);
});

test('scheduler: broken state callbacks and classifiers do not replace model errors', async t => {
 const { scheduler } = setup(t);
 const original = new Error('actual model failure');
 await assert.rejects(scheduler.run({
 config: config(),
 onState: () => { throw new Error('observer failure'); },
 capacityDelayMs: () => { throw new Error('classifier failure'); }
 }, () => { throw original; }), error => error === original);
 const result = await scheduler.run({ config: config(), onState: async () => { throw new Error('async observer failure'); } }, () => 'ok');
 assert.equal(result, 'ok');
 assert.equal(scheduler.snapshot().active,0);
});

test('scheduler: shutdown cancels queued work and rejects future submissions', async t => {
 const { scheduler, clock } = setup(t, { global:1 });
 const gate = deferred();
 const active = scheduler.run({ config: config() }, () => gate.promise);
 await flush();
 let calls =0;
 const waiting = scheduler.run({ config: config() }, () => { calls +=1; });
 const rejected = assert.rejects(waiting, { code: 'CHAT_ABORTED' });
 scheduler.close();
 await rejected;
 await assert.rejects(scheduler.run({ config: config() }, () => { calls +=1; }), { code: 'CHAT_ABORTED' });
 assert.equal(scheduler.snapshot().queued,0);
 assert.equal(clock.count(),0);
 gate.resolve('already-running');
 await active;
 assert.equal(calls,0);
 assert.equal(scheduler.snapshot().active,0);
});

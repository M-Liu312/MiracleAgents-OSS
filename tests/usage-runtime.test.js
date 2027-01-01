'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { UsageStore, normalizeUsage, calculateCost } = require('../src/main/services/usage-store');
const { createMeteredModelClient } = require('../src/main/services/model-meter');
const { TeamStore } = require('../src/main/team/team-store');
const { estimateMessagesTokens } = require('../src/main/services/context-budget');

const config = { providerId: 'test', model: 'fixture', protocol: 'chat', apiKey: 'offline', baseUrl: 'https://offline.invalid' };
const request = { messages: [{ role: 'user', content: 'hello' }], maxTokens: 80 };
const pricing = { input: 10, output: 20, cacheRead: 1 };
const charge = { prompt_tokens: 12, completion_tokens: 3, prompt_cache_hit_tokens: 8 };
const budget = { enabled: true, hardStop: true };
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return new UsageStore(path.join(dir, 'usage.json'));
}

test('大账本分批编码后仍以实际留存顺序合并，替换记录和嵌套旧字段不沿用旧值', t => {
  const { filePath } = setup(t);
  const rows = Array.from({ length: 10000 }, (_, i) => ({
    id: '历史-"😀-' + i, month: '2001-01', runId: 'old', cost: 0.01, totalTokens: 1
  }));
  rows[300].legacy = { value: 1 };
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, revision: 'old', records: rows }));
  const store = new UsageStore(filePath);
  const add = i => store.record({ ...config, id: '新增-' + i, usage: charge, pricing, runId: 'new' });
  for (let i = 0; i < 127; i++) add(i);
  const oldRow = store.data.records[130];
  store.data.records[130] = { ...oldRow, id: '同位置新记录' };
  store.data.records[427].legacy.value = 2;
  add(127);
  const reopened = new UsageStore(filePath);
  assert.deepEqual(reopened.data.records, JSON.parse(JSON.stringify(store.data.records)));
  assert.equal(reopened.data.records.length, 10000);
  assert.equal(reopened.data.records.at(-1).id, rows[9871].id);
  assert.equal(reopened.runTotals('new').calls, 128);
  assert.equal(fs.existsSync(filePath + '.pending'), false);
});

test('大账本修改预算与退出时合并不足一批的记录，超出编码缓存的尾部仍完整', t => {
  const { filePath } = setup(t);
  const records = Array.from({ length: 1024 }, (_, i) => ({ id: '旧-' + i, month: '2000-01' }));
  records[132].providerLabel = '长'.repeat(2800000);
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, revision: 'base', records }));
  const store = new UsageStore(filePath);
  const add = id => store.record({ id, usage: charge, pricing, runId: 'r' });
  add('a');
  add('b');
  store.updateBudget({ ...budget, monthlyCostLimit: 10 });
  add('c');
  store.finalize();
  const reopened = new UsageStore(filePath);
  assert.equal(reopened.getBudget().monthlyCostLimit, 10);
  assert.deepEqual(reopened.runRecords('r').map(row => row.id), ['c', 'b', 'a']);
  assert.deepEqual(reopened.data.records.slice(3), records);
});

test('合并主账本失败后保留前 127 次结算，下次预占前补写且不重复', t => {
  const { filePath } = setup(t);
  const records = Array.from({ length: 1400 }, (_, i) => ({ id: '历史-' + i, month: '2000-01' }));
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, revision: 'base', records }));
  const store = new UsageStore(filePath);
  const add = () => store.record({ usage: charge, pricing, runId: 'new' });
  for (let i = 0; i < 127; i++) add();
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === filePath) throw new Error('主账本写入失败');
    return rename(from, to);
  });
  assert.throws(add, /主账本写入失败/);
  assert.equal(new UsageStore(filePath).runTotals('new').calls, 127);
  assert.throws(() => store.reserve(config, request, pricing), /主账本写入失败/);
  fail.mock.restore();
  store.reserve(config, request, pricing);
  const reopened = new UsageStore(filePath);
  assert.deepEqual(reopened.runTotals('new'), store.runTotals('new'));
  assert.equal(reopened.runTotals('new').calls, 128);
  assert.deepEqual(reopened.data.records.slice(128), records);
});

test('账本增量：升级旧文件后逐条恢复，合并时中断也不重复计费', t => {
  const { filePath } = setup(t);
  const policy = { ...budget, monthlyTokenLimit: 45 };
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, budget: policy, records: [
    { id: 'old', totalTokens: 15, priced: true, cost: 0.000108, runId: 'r', month: '2025-01' }
  ] }));
  const store = new UsageStore(filePath);
  const add = id => store.record({ usage: charge, runId: 'r', id, pricing });
  add('one');
  const base = fs.readFileSync(filePath);
  add('two');
  assert.deepEqual(fs.readFileSync(filePath), base);
  const pending = filePath + '.pending';
  const beforeCrash = fs.readFileSync(pending);
  const recovered = new UsageStore(filePath);
  assert.deepEqual(recovered.runTotals('r'), store.runTotals('r'));
  assert.equal(recovered.summary().remaining.totalTokens, 15);
  assert.equal(recovered.runTotals('r').cacheHitRatio, 8 / 12);
  recovered.finalize();
  assert.equal(fs.existsSync(pending), false);
  fs.writeFileSync(pending, beforeCrash);
  const merged = new UsageStore(filePath);
  assert.deepEqual(merged.runRecords('r').map(row => row.id), ['two', 'one', 'old']);
  merged.record({ id: 'three', usage: charge, runId: 'r', pricing });
  const reopened = new UsageStore(filePath);
  assert.equal(reopened.runTotals('r').calls, 4);
  assert.throws(() => reopened.reserve(config, request, pricing), /Tokens/);
  reopened.finalize();
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8')).records.length, 4);
});

test('账本增量：超过合并边界后，重启、跨会话同名任务、私聊与预算修改保持一致', t => {
  const store = setup(t);
  for (let i = 0; i < 138; i++) {
    store.record({ usage: charge, pricing, runId: 'r', conversationId: i % 2 ? 'a' : 'b',
      taskId: 'shared', source: i % 3 ? 'team-run' : 'agent-chat' });
    assert.equal(store.runTotals('r').calls, i - Math.floor(i / 3));
    assert.equal(store.taskTotals('a', 'shared').calls, Math.floor((i + 1) / 2));
  }
  const reopened = new UsageStore(store.filePath);
  assert.deepEqual(reopened.runTotals('r'), store.runTotals('r'));
  assert.equal(reopened.taskTotals('b', 'shared').calls, 69);
  reopened.updateBudget({ ...budget, monthlyTokenLimit: 138 * 15 });
  const final = new UsageStore(store.filePath);
  assert.equal(final.summary().totals.calls, 138);
  assert.throws(() => final.reserve(config, request, pricing), /Tokens/);
});

test('账本增量：增量损坏或与主文件不匹配时保留原文件并拒绝继续预占', t => {
  t.mock.method(console, 'error', () => {});
  const store = setup(t);
  store.record({ usage: charge, pricing });
  const base = fs.readFileSync(store.filePath);
  const pending = store.filePath + '.pending';
  for (const bad of ['{"records":', JSON.stringify({ base: 'wrong', revision: 'other', records: [{ id: 'x' }] })]) {
    fs.writeFileSync(pending, bad);
    const reopened = new UsageStore(store.filePath);
    assert.throws(() => reopened.reserve(config, request, pricing), /账本/);
    assert.throws(() => reopened.updateBudget(budget), /账本/);
    reopened.finalize();
    assert.deepEqual(fs.readFileSync(store.filePath), base);
    assert.equal(fs.readFileSync(pending, 'utf8'), bad);
  }
});

test('账本增量：替换失败保留上次已提交记录，恢复写盘后再准许新请求', t => {
  const store = setup(t);
  store.record({ usage: charge, pricing });
  store.record({ usage: charge, pricing });
  const rename = fs.renameSync;
  const blocked = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.startsWith(store.filePath)) throw new Error('模拟磁盘不可用');
    return rename(from, to);
  });
  assert.throws(() => store.record({ usage: charge, pricing }), /模拟磁盘不可用/);
  assert.equal(new UsageStore(store.filePath).totals().calls, 2);
  assert.throws(() => store.reserve(config, request, pricing), /模拟磁盘不可用/);
  assert.throws(() => store.updateBudget(budget), /模拟磁盘不可用/);
  assert.equal(store.getBudget().enabled, false);
  blocked.mock.restore();
  store.reserve(config, request, pricing);
  assert.equal(new UsageStore(store.filePath).totals().calls, 3);
});

test('账本增量：历史月份交错时只移除超出留存范围的旧记录，重启不恢复已用额度', t => {
  const store = setup(t);
  store.updateBudget({ ...budget, monthlyTokenLimit: 30 });
  const old = { id: 'old', runId: 'mixed', month: '2000-01', taskId: 'same', conversationId: 'c' };
  const current = store.record({ id: 'retained', usage: charge, runId: 'mixed', pricing });
  store.data.records = [
    ...Array.from({ length: 9999 }, (_, i) => ({ id: 'old-' + i, month: '2000-01' })), old, current
  ];
  store.save();
  assert.equal(store.runRecords('mixed').length, 2);
  assert.equal(store.taskTotals('c', 'same').calls, 1);
  store.record({ usage: charge, pricing, runId: 'other' });
  assert.equal(store.data.records.length, 10001);
  assert.equal(store.taskTotals('c', 'same').calls, 0);
  assert.deepEqual(store.runRecords('mixed').map(r => r.id), ['retained']);
  assert.throws(() => store.assertCanCall(), /Token/);
  const reopened = new UsageStore(store.filePath);
  assert.equal(reopened.totals().totalTokens, 30);
  assert.equal(reopened.data.records.length, store.data.records.length);
  assert.deepEqual(reopened.runTotals('mixed'), store.runTotals('mixed'));
  assert.throws(() => reopened.assertCanCall(), /Token/);
});

test('账本增量：跨月重算已用与预占，历史任务仍按原范围累计', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 31, 23, 59).getTime() });
  const store = setup(t);
  const cap = estimateMessagesTokens(request.messages) + request.maxTokens;
  store.updateBudget({ ...budget, monthlyTokenLimit: cap + 15 });
  store.record({ usage: charge, pricing, runId: 'year' });
  const old = store.reserve(config, request, pricing);
  assert.throws(() => store.reserve(config, request, pricing), /Tokens/);
  t.mock.timers.tick(120000);
  store.record({ usage: charge, pricing, runId: 'year' });
  const fresh = store.reserve(config, request, pricing);
  assert.equal(store.summary().remaining.totalTokens, 0);
  assert.equal(store.runTotals('year').calls, 2);
  old.release();
  assert.throws(() => store.reserve(config, request, pricing), /Tokens/);
  fresh.release();
  store.reserve(config, request, pricing).release();
  const reopened = new UsageStore(store.filePath);
  assert.equal(reopened.summary({ month: '2026-12' }).totals.calls, 1);
  assert.equal(reopened.summary({ month: '2027-01' }).totals.calls, 1);
});

test('区分已上报零命中、缺失统计及缓存价格未配置', t => {
  const store = setup(t);
  assert.equal(normalizeUsage(charge).cacheReadTokens, 8);
  assert.equal(normalizeUsage({ prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 2 }).inputTokens, 12);
  const fallback = calculateCost(normalizeUsage(charge), { input: 10, output: 20 });
  assert.equal(fallback.cost, 0.00018);
  assert.equal(calculateCost(normalizeUsage(charge), { ...pricing, cacheRead: 0 }).cost, 0.0001);
  for (const usage of [charge, { input_tokens: 4, input_tokens_details: { cached_tokens: 0 } }, { prompt_tokens: 100 }]) {
    store.record({ usage, pricing, taskId: 'task', conversationId: 'a' });
  }
  const { totals, byModel } = store.summary();
  assert.equal(totals.cacheInputTokens, 16);
  assert.equal(totals.cacheReportedCalls, 2);
  assert.equal(totals.cacheHitRatio, 0.5);
  assert.equal(byModel[0].cacheHitRatio, 0.5);
  assert.equal(totals.inputTokens, 116);
});

test('缓存读取量缺少分母时不推算全命中，单任务费用未知时停止下一次调用', async t => {
  const store = setup(t);
  const meta = { runId: 'missing', runCostLimit: 1 };
  let calls = 0;
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => pricing,
    directImpl: async () => {
      calls++;
      return { usage: { prompt_cache_hit_tokens: 80, completion_tokens: 10 } };
    }
  });
  const send = () => client.directChat(config, { ...request, __usageMeta: meta });
  await send();
  const totals = store.runTotals(meta.runId);
  assert.equal(totals.cacheHitRatio, null);
  assert.equal(totals.pricedCalls, 0);
  assert.equal(totals.unknownCalls, 1);
  assert.equal(totals.outputTokens, 10);
  await assert.rejects(send(), /缺少用量/);
  assert.equal(calls, 1);
  assert.equal(store.reservations.size, 0);
  const reopened = new UsageStore(store.filePath);
  assert.equal(reopened.summary().totals.cacheHitRatio, null);
  assert.throws(() => reopened.reserve(config, request, pricing, meta), /缺少用量/);
});

test('异常缓存数不产生折扣或命中率，完整命中与未命中字段可恢复输入总量', t => {
  const store = setup(t);
  const meta = { runId: 'cache', taskId: 'task', conversationId: 'chat', pricing };
  for (const cached_tokens of [101, -1, 0.5]) {
    const row = store.record({ ...meta, usage: { input_tokens: 100, input_tokens_details: { cached_tokens } } });
    assert.equal(row.cacheReported, false);
    assert.equal(row.cost, 0.001);
  }
  const stats = () => store.taskTotals('chat', 'task');
  assert.equal(stats().cacheHitRatio, null);
  store.record({ ...meta, usage: { prompt_cache_hit_tokens: 30, prompt_cache_miss_tokens: 10 } });
  store.record({ ...meta, usage: { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 20 } });
  assert.equal(stats().cacheHitRatio, 0.5);
  assert.equal(stats().cacheReportedCalls, 2);
  assert.equal(stats().cacheInputTokens, 60);
  assert.equal(stats().inputTokens, 360);
});

test('预占复用历史消息时重新核对同长度替换、图片预算和工具参数变化', t => {
  const store = setup(t);
  const text = { type: 'text', text: 'A'.repeat(1024) };
  const messages = [{ role: 'system', content: 'a'.repeat(2048) },
    { role: 'user', content: [text, { type: 'image_url', image_url: { url: 'local' } }] },
    { role: 'assistant', content: '', tool_calls: [{ name: 'read' }] }];
  const reserve = imageTokenEstimate => store.reserve({ ...config, imageTokenEstimate },
    { ...request, messages }, pricing, { runId: 'size', runCostLimit: 1 });
  const cap = estimateMessagesTokens(messages, { imageTokens: 50 }) + request.maxTokens;
  store.updateBudget({ ...budget, monthlyTokenLimit: cap });
  reserve(50).release();
  assert.throws(() => reserve(51), /Tokens/);
  messages[0].content = '中'.repeat(2048);
  assert.throws(() => reserve(50), /Tokens/);
  messages[0].content = 'a'.repeat(2048);
  text.text = '中'.repeat(1024);
  assert.throws(() => reserve(50), /Tokens/);
  text.text = 'A'.repeat(1024);
  messages[2].tool_calls[0].name = 'changed tool name';
  assert.throws(() => reserve(50), /Tokens/);
  messages[2].tool_calls[0].name = 'read';
  reserve(50).release();
  assert.equal(store.reservations.size, 0);
});

test('责任步骤只累计有编号的调用，复核、咨询与返工各计一次，保留未定价状态', t => {
  const store = setup(t);
  const runId = 'steps';
  const record = (stepIndex, phase, extra) => store.record({ runId, stepIndex, phase, pricing, usage: charge, ...extra });
  record(undefined, 'plan');
  record(0, 'work');
  record(1, 'work');
  record(0, 'consult', { agentId: 'peer' });
  record(0, 'rework');
  record(0, 'review', { agentId: 'reviewer', pricing: null });
  record(0, 'work', { source: 'agent-chat' });
  record(0, 'work', { runId: 'another' });
  record(undefined, 'summary');
  const totals = store.runTotals(runId);
  assert.equal(totals.calls, 7);
  assert.deepEqual(totals.byStep.map(({ stepIndex, calls, pricedCalls, cost }) => [stepIndex, calls, pricedCalls, cost]),
    [[0, 4, 3, 0.000324], [1, 1, 1, 0.000108]]);
  assert.equal(totals.byStep[0].cacheHitRatio, 8 / 12);
  assert.deepEqual(store.runTotals('unknown').byStep, []);
});

test('团队按成员跨模型加权缓存命中率，返工是已计费用的子集，私聊不计入', t => {
  const store = setup(t);
  const runId = 'run';
  const record = (phase, usage, options = {}) => store.record({
    runId, phase, pricing, agentId: 'writer', agentName: '同名成员', model: 'a', usage, ...options
  });
  record('work', charge);
  record('rework', { prompt_tokens: 4, prompt_cache_hit_tokens: 0 }, { model: 'b' });
  record('rework', { prompt_tokens: 100 }, { model: 'b', pricing: null });
  record('review', { prompt_tokens: 100 }, { agentId: 'lead' });
  record('work', charge, { source: 'agent-chat' });
  const totals = store.runTotals(runId);
  assert.equal(totals.calls, 4);
  const [writer, lead] = totals.byMember;
  assert.deepEqual(writer.models, ['a', 'b']);
  assert.equal(writer.cacheHitRatio, 0.5);
  assert.equal(writer.cacheReportedCalls, 2);
  assert.equal(writer.cacheInputTokens, 16);
  assert.equal(writer.rework.cacheHitRatio, 0);
  assert.equal(writer.rework.calls, 2);
  assert.equal(writer.rework.pricedCalls, 1);
  assert.equal(writer.rework.cost, 0.00004);
  assert.equal(lead.cacheHitRatio, null);
  assert.equal(totals.breakdown[1].cacheHitRatio, 0);
  assert.equal(Number((writer.cost + lead.cost).toFixed(8)), totals.cost);
});

test('并发预占保留实际成员、阶段和连接，只按结算记录累计费用与命中率', async t => {
  const store = setup(t);
  const runId = 'team-test';
  const meta = { source: 'team-run', runId, runCostLimit: 1, phase: 'work', agentId: 'a', agentName: '作者', stepIndex: 0 };
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => pricing,
    directImpl: async current => (current.providerId === 'test' ? first : second).promise
  });
  const a = client.directChat(config, { ...request, __usageMeta: meta });
  const b = client.directChat({ ...config, providerId: 'other' }, { ...request,
    __usageMeta: { ...meta, agentId: 'b', agentName: '复核人', phase: 'review', stepIndex: 1 } });
  store.updateBudget({ ...budget, monthlyCostLimit: 1 });
  const chat = store.reserve(config, request, pricing, { source: 'agent-chat', runId });
  const other = store.reserve(config, request, pricing, { ...meta, runId: 'another' });
  const active = store.runTotals(runId);
  assert.deepEqual(active.reservations.map(r => [r.agentId, r.phase, r.stepIndex, r.providerId, r.model]),
    [['a', 'work', 0, 'test', 'fixture'], ['b', 'review', 1, 'other', 'fixture']]);
  assert.doesNotMatch(JSON.stringify(active), /offline\.invalid|hello|apiKey/);
  assert.equal(active.calls, 0);
  assert.equal(active.totalTokens, 0);
  assert.equal(active.cost, 0);
  assert.equal(active.reservedCost, active.reservations[0].cost * 2);
  first.resolve({ usage: charge });
  await a;
  const half = store.runTotals(runId);
  assert.equal(half.reservations.length, 1);
  assert.equal(half.reservations[0].agentId, 'b');
  assert.equal(half.calls, 1);
  assert.equal(half.cost, 0.000108);
  assert.equal(half.cacheHitRatio, 8 / 12);
  assert.equal(half.reservedCost, active.reservedCost / 2);
  assert.equal(new UsageStore(store.filePath).runTotals(runId).reservations, undefined);
  second.reject(new Error('取消'));
  await assert.rejects(b, /取消/);
  assert.equal(store.runTotals(runId).reservations, undefined);
  assert.equal(store.runTotals(runId).reservedCost, 0);
  assert.equal(store.summary().reserved.calls, 2);
  chat.release();
  other.release();
});

test('结算写入失败后仍通知面板释放预占，下次请求前补写同一笔用量', async t => {
  const store = setup(t);
  const updates = [];
  const runId = 'failed-write';
  const meta = { source: 'team-run', runId, runCostLimit: 1, phase: 'plan',
    onUsageChange: () => updates.push(store.runTotals(runId)) };
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => pricing, directImpl: async () => ({ usage: charge })
  });
  fs.mkdirSync(store.filePath + '.tmp');
  await assert.rejects(client.directChat(config, { ...request, __usageMeta: meta }));
  assert.equal(updates.length, 2);
  assert.ok(updates[0].reservedCost > 0);
  assert.equal(updates[1].reservations, undefined);
  assert.equal(updates[1].reservedCost, 0);
  assert.equal(updates[1].calls, 1);
  fs.rmdirSync(store.filePath + '.tmp');
  store.reserve(config, request, pricing, meta).release();
  assert.equal(new UsageStore(store.filePath).runTotals(runId).calls, 1);
});

test('并发请求竞争最后一份额度，允许恰好用满，按实际用量释放预占', async t => {
  const store = setup(t);
  const limit = estimateMessagesTokens(request.messages) + request.maxTokens;
  store.updateBudget({ ...budget, monthlyTokenLimit: limit });
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let called = 0;
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => pricing,
    directImpl: async () => { called++; await wait; return { usage: charge }; }
  });
  const first = client.directChat(config, request);
  try {
    assert.equal(store.summary().reserved.totalTokens, limit);
    await assert.rejects(client.directChat(config, request), { code: 'MODEL_BUDGET_EXCEEDED' });
    assert.equal(called, 1);
  } finally {
    release();
    await first;
  }
  assert.equal(store.summary().reserved.totalTokens, 0);
  assert.equal(store.summary().remaining.totalTokens, limit - 15);
  assert.equal(store.summary().totals.cost, 0.000108);
});

test('费用硬上限不假设缓存命中，未知价格拒绝，预警模式仍可执行', async t => {
  const store = setup(t);
  store.updateBudget({ ...budget, monthlyCostLimit: 0.001 });
  let rate = pricing;
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => rate, directImpl: async () => ({ usage: charge })
  });
  await assert.rejects(client.directChat(config, request), { code: 'MODEL_BUDGET_EXCEEDED' });
  rate = null;
  await assert.rejects(client.directChat(config, request), { code: 'MODEL_BUDGET_EXCEEDED' });
  store.updateBudget({ hardStop: false });
  await client.directChat(config, request);
  assert.equal(store.summary().totals.pricedCalls, 0);
});

test('关闭月度预算仍按任务同步预占，同一任务不能重复占用，其他任务不受影响', async t => {
  const store = setup(t);
  const limit = (estimateMessagesTokens(request.messages) * pricing.input + request.maxTokens * pricing.output) / 1e6;
  const send = id => client.directChat(config, { ...request, __usageMeta: {
    source: 'team-run', runId: id, runCostLimit: limit, phase: 'work', agentId: 'writer'
  } });
  const { promise, resolve } = Promise.withResolvers();
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => pricing,
    directImpl: async (_, body) => {
      assert.equal(body.__usageMeta, undefined);
      assert.equal(body.runCostLimit, undefined);
      await promise;
      return { usage: charge };
    }
  });
  const first = send('a');
  const second = send('b');
  try {
    assert.equal(store.runTotals('a').reservedCost, limit);
    assert.equal(store.runTotals('b').reservedCost, limit);
    await assert.rejects(send('a'), /并发预占/);
  } finally {
    resolve();
    await Promise.all([first, second]);
  }
  assert.equal(store.reservations.size, 0);
  const reopened = new UsageStore(store.filePath);
  assert.equal(reopened.runTotals('a').cost, 0.000108);
  assert.equal(reopened.runTotals('a').breakdown[0].agentId, 'writer');
  assert.throws(() => reopened.reserve(config, request, pricing, { runId: 'a', runCostLimit: limit }), /本次任务上限/);
});

test('月度与单任务预算分别生效，追问不占原任务上限，未知价格和用量不能视为免费', async t => {
  const store = setup(t);
  const meta = { runId: 'a', runCostLimit: 0.01, phase: 'work' };
  store.record({ runId: 'a', source: 'agent-chat', usage: { prompt_tokens: 2000 }, pricing });
  assert.equal(store.runTotals('a').calls, 0);
  store.updateBudget({ ...budget, monthlyCostLimit: 0.021 });
  assert.throws(() => store.reserve(config, request, pricing, meta), /月度预算/);
  store.updateBudget({ hardStop: false });
  assert.throws(() => store.reserve(config, request, null, meta), /缺少.*单价/);
  assert.throws(() => store.reserve(config, { ...request, extraBody: { n: 2 } }, pricing, meta), /扩展参数/);
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => pricing, directImpl: async () => ({ content: '无用量' })
  });
  await client.directChat(config, { ...request, __usageMeta: meta });
  await assert.rejects(client.directChat(config, { ...request, __usageMeta: meta }), /缺少用量/);
  assert.equal(store.runTotals('a').unknownCalls, 1);
  assert.equal(store.reservations.size, 0);
});

test('单任务取消释放预占，迟到用量只结算一次，零价模型可正常调用', async t => {
  const store = setup(t);
  const meta = { runId: 'a', runCostLimit: 0.01 };
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => pricing,
    streamImpl: async () => { throw Object.assign(new Error('已取消'), { code: 'CHAT_ABORTED', usage: charge }); }
  });
  await assert.rejects(client.streamChat(config, { ...request, __usageMeta: meta }), { code: 'CHAT_ABORTED' });
  assert.equal(store.reservations.size, 0);
  assert.equal(store.runTotals('a').cost, 0.000108);
  assert.equal(store.runTotals('a').calls, 1);
  const free = store.reserve(config, request, { input: 0, output: 0 }, meta);
  assert.equal(store.runReservedCost('a'), 0);
  free.release();
});

test('失败和取消释放预占，已有上游计量保留，跨运行按原任务汇总', async t => {
  const store = setup(t);
  store.updateBudget({ ...budget, monthlyCostLimit: 1 });
  const client = createMeteredModelClient({
    usageStore: store, resolvePricing: () => pricing,
    streamImpl: async () => { throw Object.assign(new Error('停止'), { code: 'CHAT_ABORTED', usage: charge }); },
    directImpl: async () => ({ usage: charge })
  });
  const send = runId => ({ ...request, __usageMeta: { taskId: 'original', conversationId: 'a', runId } });
  await assert.rejects(client.streamChat(config, send('run1')), { code: 'CHAT_ABORTED' });
  assert.equal(store.summary().reserved.calls, 0);
  await client.directChat(config, send('run2'));
  store.record({ usage: charge, conversationId: 'b', taskId: 'original' });
  const reopened = new UsageStore(store.filePath);
  const totals = reopened.taskTotals('a', 'original');
  assert.equal(totals.totalTokens, 30);
  assert.equal(totals.cost, 0.000216);
  assert.equal(reopened.summary().reserved.calls, 0);
});

test('并行流断开后按已上报的模型结算，重开旧团队快照只清除在途预占', { timeout: 5000 }, async t => {
  const store = setup(t);
  const team = new TeamStore(path.join(path.dirname(store.filePath), 'team.json'));
  const runId = 'parallel';
  const hold = (estimateMessagesTokens(request.messages) * pricing.input + request.maxTokens * pricing.output) / 1e6;
  const client = createMeteredModelClient({ usageStore: store,
    resolvePricing: (_, model) => model === 'reported' ? { input: 20, output: 40, cacheRead: 2 } : pricing });
  const ready = Promise.withResolvers();
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    if (++requests === 2) ready.resolve();
    return gates[Number(JSON.parse(options.body).messages[0].content.at(-1))].promise;
  });
  const send = i => client.streamChat({ ...config, providerId: 'provider-' + i }, {
    ...request, messages: [{ role: 'user', content: 'step' + i }], retryBaseDelayMs: 1,
    __usageMeta: { runId, runCostLimit: Number((2 * hold).toFixed(8)), source: 'team-run',
      agentId: 'member-' + i, phase: 'work', stepIndex: i }
  });
  const calls = [send(0), send(1)];
  const done = Promise.allSettled(calls);
  await ready.promise;
  const usage = store.runTotals(runId);
  const steps = [0, 1].map(index => ({ index, agentId: 'member-' + index, status: 'running' }));
  team.saveBoundary({ id: runId, groupId: team.getGroup().id, status: 'running', steps, usage }, null);
  const chunk = { model: 'reported', choices: [{ delta: { content: '尚未结束' } }], usage: charge };
  gates[0].resolve(new Response('data: ' + JSON.stringify(chunk) + '\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } }));
  try {
    await assert.rejects(calls[0], { code: 'MODEL_BUDGET_EXCEEDED' });
    assert.equal(requests, 2);
    assert.equal(usage.reservations.length, 2);
    assert.equal(store.runTotals(runId).reservations.length, 1);
    const ledger = new UsageStore(store.filePath);
    const recovered = new TeamStore(team.filePath, ledger).data.runs[0];
    assert.equal(recovered.status, 'failed');
    assert.equal(recovered.usage.calls, 1);
    assert.equal(recovered.usage.reservedCost, 0);
    assert.equal(recovered.usage.reservations, undefined);
    assert.equal(recovered.usage.byModel[0].model, 'reported');
    assert.equal(recovered.usage.cost, 0.000216);
    assert.equal(recovered.usage.byMember[0].agentId, 'member-0');
    assert.equal(recovered.usage.cacheReadTokens, 8);
    assert.equal(ledger.summary().reserved.calls, 0);
  } finally {
    gates[1].reject(Object.assign(new Error('取消'), { code: 'CHAT_ABORTED' }));
    await done;
  }
  assert.equal(store.runTotals(runId).calls, 1);
  assert.equal(store.reservations.size, 0);
});

test('Gemini 输出超限时，流式和直接请求均按已上报的版本与用量结算', async t => {
  const store = setup(t);
  const client = createMeteredModelClient({ usageStore: store, resolvePricing: (_, model) =>
    model === 'gemini-version' ? { input: 25, output: 50 } : pricing });
  const data = { modelVersion: 'gemini-version',
    candidates: [{ content: { parts: [{ text: '半截' }] }, finishReason: 'MAX_TOKENS' }],
    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 } };
  const gateway = { ...config, protocol: 'gemini' };
  const payload = { ...request, __usageMeta: { runId: 'gemini-run', runCostLimit: 1 } };
  t.mock.method(globalThis, 'fetch', async url => String(url).includes('streamGenerateContent')
    ? new Response('data: ' + JSON.stringify(data) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    : Response.json(data));
  await assert.rejects(client.streamChat(gateway, payload), { code: 'OUTPUT_EXHAUSTED' });
  await assert.rejects(client.directChat(gateway, payload), { code: 'OUTPUT_EXHAUSTED' });
  const totals = new UsageStore(store.filePath).runTotals('gemini-run');
  assert.equal(totals.calls, 2);
  assert.equal(totals.byModel[0].model, 'gemini-version');
  assert.equal(totals.cost, 0.0009);
  assert.equal(store.reservations.size, 0);
});

test('流式重试按每次真实返回结算，缺少缓存信息不推测命中率', async t => {
  const store = setup(t);
  const client = createMeteredModelClient({ usageStore: store, resolvePricing: () => pricing });
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    bodies.push(JSON.parse(options.body));
    const data = bodies.length === 1
      ? { choices: [{ message: { content: '' }, finish_reason: 'stop' }], usage: charge }
      : { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
    return Response.json(data);
  });
  await client.streamChat(config, { ...request, retryBaseDelayMs: 1 });
  assert.equal(bodies[0].stream_options.include_usage, true);
  assert.equal(bodies.length, 2);
  assert.equal(store.summary().totals.totalTokens, 30);
  assert.equal(store.summary().totals.cacheReportedCalls, 1);
});

test('单任务上限覆盖真实流式重试，计费信息不改变请求正文，界面异常不触发重复计费', async t => {
  const store = setup(t);
  const client = createMeteredModelClient({ usageStore: store, resolvePricing: () => pricing });
  const runCostLimit = (estimateMessagesTokens(request.messages) * pricing.input + request.maxTokens * pricing.output) / 1e6;
  const meta = { runId: 'private-run-id', agentId: 'private-agent-id', phase: 'rework', runCostLimit,
    onUsageChange() { throw new Error('窗口已关闭'); } };
  t.mock.method(console, 'warn', () => {});
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    bodies.push(options.body);
    return Response.json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }], usage: charge });
  });
  await assert.rejects(client.streamChat(config, { ...request, retryBaseDelayMs: 1, __usageMeta: meta }),
    { code: 'MODEL_BUDGET_EXCEEDED' });
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(bodies[0], /private-|runCostLimit|rework|onUsageChange/);
  assert.equal(store.runTotals(meta.runId).breakdown[0].phase, 'rework');
  assert.equal(store.reservations.size, 0);
});

test('不兼容流式用量的网关只探测一次，拒绝参数不重复计费', async t => {
  const store = setup(t);
  const client = createMeteredModelClient({ usageStore: store, resolvePricing: () => pricing });
  const gateway = { ...config };
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const body = JSON.parse(options.body);
    bodies.push(Boolean(body.stream_options));
    if (body.stream_options) return Response.json({ error: { message: 'unsupported stream_options' } }, { status: 400 });
    return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: charge });
  });
  await client.streamChat(gateway, request);
  await client.streamChat(gateway, request);
  assert.deepEqual(bodies, [true, false, false]);
  assert.equal(store.summary().totals.calls, 2);
});

test('硬上限拒绝扩展参数绕过预占，空响应结算后重新检查重试额度', async t => {
  const store = setup(t);
  const client = createMeteredModelClient({ usageStore: store, resolvePricing: () => pricing });
  store.updateBudget({ ...budget, monthlyTokenLimit: estimateMessagesTokens(request.messages) + request.maxTokens });
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ choices: [{ message: { content: '' }, finish_reason: 'stop' }], usage: charge }));
  await assert.rejects(client.streamChat(config, { ...request, extraBody: { max_tokens: 800 } }), { code: 'MODEL_BUDGET_EXCEEDED' });
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(client.streamChat(config, request), { code: 'MODEL_BUDGET_EXCEEDED' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(store.summary().totals.totalTokens, 15);
  assert.equal(store.summary().reserved.calls, 0);
});

test('Responses 流式错误事件自身带用量时仍结算并约束下一次重试', async t => {
  const store = setup(t);
  const client = createMeteredModelClient({ usageStore: store, resolvePricing: () => pricing });
  store.updateBudget({ ...budget, monthlyTokenLimit: estimateMessagesTokens(request.messages) + request.maxTokens });
  const failed = { type: 'response.failed', response: { status: 'failed', model: 'reported-responses',
    error: { message: 'gateway failure' }, usage: charge } };
  const fetch = t.mock.method(globalThis, 'fetch', async () =>
    new Response('data: ' + JSON.stringify(failed) + '\n\n', { headers: { 'Content-Type': 'text/event-stream' } }));
  await assert.rejects(client.streamChat({ ...config, protocol: 'responses' }, { ...request, retryBaseDelayMs: 1 }),
    { code: 'MODEL_BUDGET_EXCEEDED' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(store.summary().totals.cacheReadTokens, 8);
  assert.equal(store.summary().byModel[0].model, 'reported-responses');
  assert.equal(store.summary().reserved.calls, 0);
});

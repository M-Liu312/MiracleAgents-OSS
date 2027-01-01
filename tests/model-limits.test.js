'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { ConfigStore } = require('../src/main/services/config-store');
const { resolveContextBudget } = require('../src/main/services/context-budget');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { UsageStore } = require('../src/main/services/usage-store');
const { createMeteredModelClient } = require('../src/main/services/model-meter');

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-limits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConfigStore(dir);
  const provider = { id: 'offline', selectedModel: 'small', baseUrl: 'https://offline.invalid', makeActive: true };
  await store.saveProvider({ ...provider, models: [{ id: 'small', input: 2, output: 5 }] });
  return { dir, store, provider };
}

test('单独补充模型报价后按新单价预占、结算并统计缓存，不改旧账单和默认模型', async t => {
  const { dir, store, provider } = await setup(t);
  const usageStore = new UsageStore(path.join(dir, 'usage.json'));
  const input = { providerId: provider.id, modelId: 'missing', baseUrl: provider.baseUrl, protocol: 'chat' };
  const config = store.resolveRequestConfig({ providerId: provider.id, model: input.modelId });
  let calls = 0;
  const client = createMeteredModelClient({
    usageStore, resolvePricing: (id, model) => store.getModelPricing(id, model),
    directImpl: async () => {
      calls++;
      return { content: '交付', usage: { prompt_tokens: 1000, completion_tokens: 200,
        prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 } } };
    }
  });
  const request = () => client.directChat(config, { messages: [], maxTokens: 500,
    __usageMeta: { runId: 'price', runCostLimit: 1, source: 'team-run', phase: 'work' } });
  await assert.rejects(request(), /缺少输入或输出单价/);
  assert.equal(calls, 0);
  const prices = { input: 2, output: 10, cacheRead: 0, cacheWrite: 3 };
  const settings = store.setModelPricing({ ...input, prices });
  assert.equal(settings.providers.find(p => p.id === provider.id).selectedModel, 'small');
  await request();
  assert.equal(calls, 1);
  const usage = usageStore.runTotals('price');
  assert.equal(usage.cost, 0.0029);
  assert.equal(usage.cacheHitRatio, 0.6);
  assert.equal(usage.reservedCost, 0);
  store.setModelPricing({ ...input, prices: null });
  await assert.rejects(request(), /缺少输入或输出单价/);
  assert.deepEqual(usageStore.runTotals('price'), usage);
  usageStore.finalize();
});

test('自定义报价跨重启和网关刷新保存，恢复默认还原目录价，换连接后清空', async t => {
  const { dir, store, provider } = await setup(t);
  const input = { providerId: provider.id, modelId: 'small', baseUrl: provider.baseUrl, protocol: 'chat' };
  const prices = { input: 0.00000001, output: 0.2 };
  store.setModelPricing({ ...input, prices });
  const reopened = new ConfigStore(dir);
  reopened.setProviderFetchedModels(provider.id, [{ id: 'small', input: 99 }, 'other']);
  reopened.setProviderFetchedModels(provider.id, ['other']);
  const rate = () => reopened.getModelPricing(provider.id, 'small');
  assert.deepEqual(rate().manualPricing, prices);
  assert.equal(rate().input, prices.input);
  assert.equal(rate().cacheRead, undefined);
  reopened.setModelPricing({ ...input, prices: null });
  assert.equal(rate().input, 2);
  assert.equal(rate().output, 5);
  reopened.setModelPricing({ ...input, prices });
  await reopened.saveProvider({ ...provider, baseUrl: 'https://new.invalid' });
  assert.equal(rate().manualPricing, undefined);
  assert.throws(() => reopened.setModelPricing({ ...input, prices }), /连接已变化/);
});

test('非法单价和未知字段不能改动配置，写盘失败保留内存中的原单价', async t => {
  const { store, provider } = await setup(t);
  const input = { providerId: provider.id, modelId: 'small', baseUrl: provider.baseUrl, protocol: 'chat' };
  const before = JSON.stringify(store.data);
  for (const prices of [{}, { input: 1 }, { input: null, output: 1 }, { input: '1', output: 0 },
    { input: -1, output: 2 }, { input: 1, output: NaN }, { input: 0, output: 1, cacheRead: Infinity },
    { input: 1e-9, output: 1 }, { input: 1, output: 1, id: 'other' }]) {
    assert.throws(() => store.setModelPricing({ ...input, prices }), /单价/);
  }
  store.save = () => { throw new Error('写盘失败'); };
  assert.throws(() => store.setModelPricing({ ...input, prices: { input: 1, output: 2 } }), /写盘失败/);
  assert.equal(JSON.stringify(store.data), before);
});

test('模型设置区分未填写和不可读的密钥，编辑窗口参数不覆盖原密文', async t => {
  const { dir, store, provider } = await setup(t);
  const current = settings => settings.providers.find(p => p.id === provider.id);
  assert.equal(current(store.getPublic()).apiKeyUnavailable, false);
  const secret = 'offline-encrypted-fixture';
  store.data.secrets['providerKey:offline'] = secret;
  store.save();
  const reopened = new ConfigStore(dir);
  const settings = reopened.getPublic();
  assert.equal(current(settings).apiKeyConfigured, false);
  assert.equal(current(settings).apiKeyUnavailable, true);
  assert.equal(reopened.resolveRequestConfig().apiKeyUnavailable, true);
  assert.ok(!JSON.stringify(settings).includes(secret));
  await reopened.saveProvider({ ...provider, limits: { contextWindow: 65536 } });
  assert.equal(new ConfigStore(dir).data.secrets['providerKey:offline'], secret);
});

test('供应商返回模型能力，与令牌价格隔离，未知模型标记为估计', async t => {
  const { store } = await setup(t);
  store.setProviderFetchedModels('offline', [
    { id: 'small', context_length: 8192, max_output_tokens: 1024 },
    { name: 'models/large', contextWindow: '131072', outputTokenLimit: 8192 },
    'unknown', { id: 'unknown', context_window: -1 }
  ]);
  const small = store.resolveRequestConfig();
  assert.equal(small.contextWindow, 8192);
  assert.equal(small.windowSource, 'provider');
  assert.equal(small.maxOutputTokens, 1024);
  assert.equal(store.getModelPricing('offline', 'small').output, 5);
  assert.equal(store.resolveRequestConfig({ model: 'large' }).contextWindow, 131072);
  assert.equal(resolveContextBudget(store.resolveRequestConfig({ model: 'unknown' })).estimatedWindow, true);
});

test('模型上限按供应商和模型隔离，刷新与重启保留手填值，清空后恢复自动', async t => {
  const { store, provider, dir } = await setup(t);
  await store.saveProvider({ ...provider, limits: { contextWindow: 64000 } });
  store.setProviderFetchedModels('offline', [{ id: 'small', context_window: 8192, max_output_tokens: 2048 }]);
  const reopened = new ConfigStore(dir);
  assert.equal(reopened.resolveRequestConfig().windowSource, 'manual');
  assert.equal(reopened.resolveRequestConfig().contextWindow, 64000);
  assert.equal(reopened.resolveRequestConfig().maxOutputTokens, 2048);
  await reopened.saveProvider({ ...provider, id: 'another', makeActive: false });
  assert.equal(reopened.resolveRequestConfig({ providerId: 'another' }).contextWindow, undefined);
  await reopened.saveProvider({ ...provider, limits: {} });
  assert.equal(reopened.resolveRequestConfig().contextWindow, 8192);
  assert.throws(() => reopened.saveProvider({ ...provider, limits: { contextWindow: -1 } }));
  await reopened.saveProvider({ ...provider, baseUrl: 'https://changed.invalid' });
  assert.equal(reopened.resolveRequestConfig().contextWindow, undefined);
});

test('独立输入上限不冒充模型总窗口，输出使用供应商的限制', async t => {
  const { store } = await setup(t);
  store.setProviderFetchedModels('offline', [{ name: 'models/small', inputTokenLimit: 8192, outputTokenLimit: 512 }]);
  const budget = resolveContextBudget(store.resolveRequestConfig());
  assert.equal(budget.inputTokens, 8192);
  assert.equal(budget.estimatedWindow, true);
  assert.equal(budget.outputReserve, 512);
});

test('主循环输出预留与实际请求一致', async () => {
  let sent;
  let input;
  await runToolChat({
    config: { contextWindow: 8192, maxOutputTokens: 1024 }, maxTokens: 12000,
    messages: [{ role: 'user', content: 'test' }],
    onModelActivity: value => { if (value.context) input = value.context.inputTokens; },
    callModel: async request => { sent = request; return { content: 'OK' }; }
  });
  assert.equal(input, 8192 - 1024 - Math.ceil(8192 * 0.08));
  assert.equal(sent.maxTokens, 1024);
});

test('团队规划、两名专家、汇总与追问分别遵循各自的上限', async t => {
  const { TeamOrchestrator } = require('../src/main/team/orchestrator');
  const { TeamStore } = require('../src/main/team/team-store');
  const { dir } = await setup(t);
  const team = new TeamStore(path.join(dir, 'team.json'));
  t.after(() => team.finalize());
  const agents = ['agent-engineer', 'agent-writer'];
  const configs = {
    leader: { contextWindow: 65536, maxOutputTokens: 4000 },
    'agent-engineer': { contextWindow: 8192, maxOutputTokens: 1024 },
    'agent-writer': { contextWindow: 32768, maxOutputTokens: 6000 }
  };
  agents.forEach(id => team.saveAgent({ ...team.getAgent(id), model: id }));
  const resolve = ({ model = 'leader' } = {}) => ({ apiKey: 'fixture', model, ...configs[model] });
  const calls = [];
  const orchestrator = new TeamOrchestrator({
    store: team, getConfig: resolve, resolveConfig: resolve,
    directChatImpl: async (config, payload) => {
      calls.push([config.model, payload.maxTokens]);
      return { content: JSON.stringify({ assignments: agents.map(agentId => ({ agentId, task: 'test' })) }) };
    },
    streamChatImpl: async (config, payload) => {
      calls.push([config.model, payload.maxTokens]);
      return { content: 'ok' };
    }
  });
  const goal = { groupId: 'group-default', text: 'test' };
  assert.equal((await orchestrator.start(goal)).ok, true);
  assert.equal((await orchestrator.chatWithAgent({ ...goal, agentId: agents[0] })).ok, true);
  assert.deepEqual(calls.filter(([id]) => id === agents[0]).map(item => item[1]), [1024, 1024]);
  assert.deepEqual(calls.filter(([id]) => id === agents[1]).map(item => item[1]), [6000]);
  assert.deepEqual(calls.filter(([id]) => id === 'leader').map(item => item[1]), [4000, 4000]);
  const tooLong = await orchestrator.chatWithAgent({ ...goal, text: '长'.repeat(16000), agentId: agents[0] });
  assert.equal(tooLong.ok, false);
  assert.equal(calls.length, 5);
});

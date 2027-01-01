'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  UsageStore,
  normalizeUsage,
  calculateCost,
  evaluateBudget,
  normalizeBudget
} = require('../src/main/services/usage-store');
const { createMeteredModelClient } = require('../src/main/services/model-meter');

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-usage-')), 'usage.json');
}

test('单次团队和月度统计按供应商及模型分别核算缓存，未上报不计为零命中', t => {
  const store = new UsageStore(tempFile());
  t.after(() => store.finalize());
  const record = (providerId, model, input, hit, runId = 'first') => store.record({
    providerId, model, runId, source: 'team-run', pricing: { input: 10, output: 1, cacheRead: 2 },
    usage: { prompt_tokens: input, prompt_tokens_details: { cached_tokens: hit } }
  });
  record('a', 'shared', 100, 80);
  record('a', 'shared', 300, 0);
  record('a', 'shared', 500, undefined);
  record('b', 'shared', 120, undefined);
  record('a::b', 'c', 50, 50);
  record('a', 'b::c', 60, 0);
  record('a', 'shared', 100, 100, 'other');
  const run = store.runTotals('first');
  const monthly = store.summary().byModel;
  assert.equal(run.byModel.length, 4);
  assert.equal(monthly.length, 4);
  const shared = run.byModel.find(row => row.providerId === 'a' && row.model === 'shared');
  assert.equal(shared.calls, 3);
  assert.equal(shared.cacheReportedCalls, 2);
  assert.equal(shared.cacheHitRatio, 0.2);
  assert.equal(shared.cost, 0.00836);
  assert.equal(run.byModel.find(row => row.providerId === 'b').cacheHitRatio, null);
  assert.equal(monthly.find(row => row.providerId === 'a' && row.model === 'shared').cacheHitRatio, 0.36);
});

test('normalizes OpenAI, Responses and Gemini usage fields', () => {
  assert.deepEqual(normalizeUsage({
    prompt_tokens: 120,
    completion_tokens: 40,
    total_tokens: 160,
    prompt_tokens_details: { cached_tokens: 20 },
    completion_tokens_details: { reasoning_tokens: 8 }
  }), {
    inputTokens: 120,
    outputTokens: 40,
    totalTokens: 160,
    cacheReadTokens: 20,
    cacheWriteTokens: 0,
    reasoningTokens: 8
  });

  assert.equal(normalizeUsage({
    inputTokenCount: 0,
    promptTokenCount: 33,
    candidatesTokenCount: 12,
    cachedContentTokenCount: 5,
    thoughtsTokenCount: 3
  }).inputTokens, 33);
});

test('calculates CNY cost with cached input split from standard input', () => {
  const usage = normalizeUsage({
    prompt_tokens: 1_000_000,
    completion_tokens: 500_000,
    prompt_tokens_details: { cached_tokens: 200_000 }
  });
  const billing = calculateCost(usage, {
    input: 10,
    output: 30,
    cacheRead: 2
  });

  // 800k * 10 / 1M + 200k * 2 / 1M + 500k * 30 / 1M = 23.4
  assert.equal(billing.cost, 23.4);
  assert.equal(billing.priced, true);
});

test('records monthly aggregates, model breakdown and daily series', () => {
  const store = new UsageStore(tempFile());
  store.record({
    at: '2026-12-29T01:00:00.000Z',
    providerId: 'openai-fan',
    providerLabel: 'Custom gateway',
    model: 'gpt-test',
    source: 'project-chat',
    usage: { prompt_tokens: 1000, completion_tokens: 500 },
    pricing: { input: 10, output: 30 }
  });
  store.record({
    at: '2026-12-29T03:00:00.000Z',
    providerId: 'gemini',
    model: 'gemini-test',
    usage: { promptTokenCount: 2000, candidatesTokenCount: 1000 }
  });

  const summary = store.summary({ month: '2026-12' });
  assert.equal(summary.totals.calls, 2);
  assert.equal(summary.totals.inputTokens, 3000);
  assert.equal(summary.totals.outputTokens, 1500);
  assert.equal(summary.totals.cost, 0.025);
  assert.equal(summary.byModel.length, 2);
  assert.equal(summary.byModel[0].model, 'gpt-test');
  assert.equal(summary.daily.length, 14);
  assert.equal(summary.recent.length, 2);

  const reopened = new UsageStore(store.filePath);
  assert.equal(reopened.summary({ month: '2026-12' }).totals.calls, 2);
});

test('evaluates warning and hard-stop budget status', () => {
  const budget = normalizeBudget({
    enabled: true,
    monthlyCostLimit: 100,
    monthlyTokenLimit: 100000,
    warningRatio: 0.8,
    hardStop: true
  });

  assert.equal(evaluateBudget({ cost: 79, totalTokens: 1000 }, budget).warning, false);
  const warning = evaluateBudget({ cost: 80, totalTokens: 1000 }, budget);
  assert.equal(warning.warning, true);
  assert.equal(warning.blocked, false);

  const blocked = evaluateBudget({ cost: 100, totalTokens: 1000 }, budget);
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.costBlocked, true);

  const tokenBlocked = evaluateBudget({ cost: 1, totalTokens: 100000 }, budget);
  assert.equal(tokenBlocked.tokenBlocked, true);

  const warningOnly = evaluateBudget(
    { cost: 100, totalTokens: 1 },
    { ...budget, hardStop: false }
  );
  assert.equal(warningOnly.warning, true);
  assert.equal(warningOnly.blocked, false);
});

test('metered client blocks before request and records returned usage', async () => {
  const store = new UsageStore(tempFile());
  const calls = [];
  const client = createMeteredModelClient({
    usageStore: store,
    resolvePricing: () => ({ input: 10, output: 30 }),
    directImpl: async (config, payload) => {
      calls.push({ config, payload });
      return { content: 'ok', model: 'metered-model', usage: { prompt_tokens: 100, completion_tokens: 100 } };
    }
  });

  const result = await client.directChat(
    { providerId: 'p1', model: 'requested-model' },
    { messages: [], __usageMeta: { source: 'project-chat', conversationId: 'c1' } }
  );

  assert.equal(result.content, 'ok');
  assert.equal(calls[0].payload.__usageMeta, undefined);
  const summary = store.summary();
  assert.equal(summary.totals.calls, 1);
  assert.equal(summary.totals.cost, 0.004);
  assert.equal(summary.recent[0].source, 'project-chat');
  assert.equal(summary.recent[0].conversationId, 'c1');

  store.updateBudget({ enabled: true, monthlyCostLimit: 0.001, warningRatio: 1, hardStop: true });
  await assert.rejects(
    () => client.directChat({ providerId: 'p1' }, { messages: [] }),
    error => error.code === 'MODEL_BUDGET_EXCEEDED'
  );
  assert.equal(calls.length, 1);
});

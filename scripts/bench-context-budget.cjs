'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { resolveContextBudget } = require('../src/main/services/context-budget');
const { UsageStore } = require('../src/main/services/usage-store');

// 仅测本地费用预占。每次运行使用新消息，不连接模型、不写账本。
async function measure() {
  const store = new UsageStore(path.join(os.tmpdir(), 'ma-bench-' + crypto.randomUUID() + '.json'));
  const config = { contextWindow: 131072 };
  const budget = resolveContextBudget(config, { maxTokens: 2048 });
  const pricing = { input: 10, output: 30, cacheRead: 2, cacheWrite: 12 };
  const meta = { runId: 'offline', runCostLimit: 5 };
  let input = 0;
  let sumInput = 0;
  let sumCost = 0;
  let elapsed = 0;
  const result = await runToolChat({
    config, contextBudget: budget, maxToolRounds: 96, toolBatchSize: 32,
    messages: [
      { role: 'system', content: '检查本地资料，禁止改动文件。'.repeat(600) },
      { role: 'user', content: '根据已有文档核对产品与开发要求。'.repeat(700) }
    ],
    onModelActivity({ phase, context }) {
      if (phase === 'start') input = context.estimatedTokens;
    },
    async callModel({ messages, modelRound, maxTokens }) {
      const start = performance.now();
      const hold = store.reserve(config, { messages, maxTokens }, pricing, meta);
      elapsed += performance.now() - start;
      const cost = store.runReservedCost(meta.runId);
      hold.release();
      assert.equal(cost, (input * pricing.cacheWrite + budget.outputReserve * pricing.output) / 1e6);
      sumInput += input;
      sumCost += cost;
      if (modelRound === 96) return { content: '完成' };
      const action = { action: 'fs.read', args: { path: 'doc-' + modelRound + '.txt' } };
      return { content: '<<<MA_TOOL_CALL\n' + JSON.stringify(action) + '\nMA_TOOL_CALL_END>>>' };
    },
    toolRunner: { async execute({ args }) {
      return { ok: true, path: args.path, content: '核对文档内容与证据。'.repeat(36) };
    } }
  });
  assert.equal(result.toolRounds, 96);
  assert.equal(result.modelRounds, 97);
  assert.equal(store.reservations.size, 0);
  return { sumInput, sumCost: Number(sumCost.toFixed(8)), elapsed };
}

async function main() {
  const baseline = await measure();
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const run = await measure();
    assert.equal(run.sumInput, baseline.sumInput);
    assert.equal(run.sumCost, baseline.sumCost);
    samples.push(Number(run.elapsed.toFixed(3)));
  }
  console.log({ requests: 97, inputTokens: baseline.sumInput, reservedCnySum: baseline.sumCost,
    samplesMs: samples, medianMs: samples.toSorted((a, b) => a - b)[2] });
}

main().catch(error => { console.error(error); process.exitCode = 1; });

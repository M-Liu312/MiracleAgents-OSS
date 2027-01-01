'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { UsageStore } = require('../src/main/services/usage-store');

const pricing = { input: 10, output: 20, cacheRead: 1 };
const input = {
  providerId: 'offline', model: 'fixture', pricing, source: 'team-run',
  agentId: 'writer', agentName: '文档专家', phase: 'work', stepIndex: 0,
  usage: { prompt_tokens: 1200, completion_tokens: 100, prompt_cache_hit_tokens: 800 }
};
const median = times => Number(times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)].toFixed(3));

function measure(history, calls) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-usage-bench-'));
  const file = path.join(dir, 'model-usage.json');
  const seed = new UsageStore(file);
  const write = fs.writeFileSync;
  try {
    const sample = seed.record({ ...input, runId: 'seed' });
    seed.data.records = Array.from({ length: history }, (_, i) => ({
      ...sample, id: 'historical-' + i, runId: 'history-' + Math.floor(i / 50)
    }));
    seed.updateBudget({ enabled: true, hardStop: true, monthlyCostLimit: 1000 });
    seed.finalize();
    const store = new UsageStore(file);
    const writes = [];
    const queries = [];
    const merges = [];
    const baseline = process.memoryUsage.rss();
    let peak = baseline;
    let bytes = 0;
    let snapshot = false;
    fs.writeFileSync = (target, data, ...args) => {
      if (path.dirname(target) === dir) bytes += Buffer.byteLength(data);
      if (target === file + '.tmp') snapshot = true;
      return write(target, data, ...args);
    };
    const run = { runId: 'active', runCostLimit: 5 };
    const request = { messages: [{ role: 'user', content: '核对交付文档' }], maxTokens: 256 };
    for (let i = 0; i < calls; i++) {
      const start = performance.now();
      const hold = store.reserve({}, request, pricing, run);
      const total = store.runTotals(run.runId);
      hold.release();
      const task = store.taskTotals('project', 'active');
      queries.push(performance.now() - start);
      assert.equal(total.calls, i);
      assert.equal(task.calls, 0);
      snapshot = false;
      const before = performance.now();
      store.record({ ...input, ...run, id: 'current-' + i });
      writes.push(performance.now() - before);
      if (snapshot) merges.push(writes.at(-1));
      peak = Math.max(peak, process.memoryUsage.rss());
    }
    const reopened = new UsageStore(file);
    assert.deepEqual(reopened.runTotals(run.runId), store.runTotals(run.runId));
    assert.deepEqual(reopened.data.records.map(row => row.id), store.data.records.map(row => row.id));
    assert.equal(reopened.totals().calls, history + calls);
    assert.equal(reopened.runTotals(run.runId).cost, Number((calls * sample.cost).toFixed(8)));
    const liveBytes = bytes;
    store.finalize();
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).records.length, history + calls);
    assert.equal(merges.length, Math.floor(calls / 128));
    return { history, calls, queryMedianMs: median(queries), writeMedianMs: median(writes),
      writeTotalMs: Number(writes.reduce((sum, ms) => sum + ms, 0).toFixed(2)),
      rssDeltaMiB: Number(((peak - baseline) / 1048576).toFixed(2)),
      writeMaxMs: Number(Math.max(...writes).toFixed(3)), liveBytes, includingExitBytes: bytes,
      mergeMs: merges.map(ms => ms.toFixed(3)).join(', ') };
  } finally {
    fs.writeFileSync = write;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) console.table([measure(0, 97), measure(10000, 97), measure(10000, 257)]);
module.exports = { measure };

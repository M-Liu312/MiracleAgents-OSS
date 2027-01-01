'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planToolBatch } = require('../src/main/services/tool-round-budget');
const { createToolRound } = require('../src/main/services/tool-context');

const round = (n, status = 'completed') => createToolRound({
  assistantContent: String(n), observationContent: 'offline',
  record: status ? { action: 'fs.read', status } : null
});
const history = n => Array.from({ length: n }, (_, i) => round(i));
const policy = { batchSize: 32, maxToolRounds: 70 };

test('工具批次：默认上限与显式零预算均不得自动突破', () => {
  assert.equal(planToolBatch({ rounds: history(32) }).reason, 'hard_limit');
  assert.equal(planToolBatch({ maxToolRounds: 0 }).remaining, 0);
  assert.equal(planToolBatch({ maxToolRounds: 1, rounds: history(1) }).extended, false);
});

test('工具批次：仅在边界续接，末批不得超过硬上限', () => {
  let limit = 32;
  const rounds = [];
  const extensions = [];
  for (let i = 0; i <= 70; i++) {
    const result = planToolBatch({ ...policy, limit, rounds });
    if (result.extended) extensions.push([i, result.limit]);
    limit = result.limit;
    if (i === 70) assert.equal(result.reason, 'hard_limit');
    else { assert.ok(result.remaining > 0); rounds.push(round(i)); }
  }
  assert.deepEqual(extensions, [[32, 64], [64, 70]]);
  assert.equal(rounds.length, 70);
});

test('工具批次：无成功记录、连续失败和未结束操作均禁止续接', () => {
  const check = rounds => planToolBatch({ batchSize: 4, maxToolRounds: 8, rounds }).reason;
  const invalid = round(1, null);
  const failed = round(2, 'failed');
  assert.equal(check([invalid, failed, invalid, failed]), 'no_success');
  assert.equal(check([round(0), failed, invalid, failed]), 'failure_streak');
  assert.equal(check([...history(3), { record: { status: 'running' } }]), 'unfinished');
});

test('工具批次：重复请求不续接，记录不得改写', () => {
  const rounds = [...history(29), round(88), round(88), round(88)];
  const snapshot = structuredClone(rounds);
  const result = planToolBatch({ ...policy, rounds });
  assert.equal(result.reason, 'repeated_request');
  assert.equal(result.remaining, 0);
  assert.deepEqual(rounds, snapshot);
});

test('工具批次：取消和异常预算立即停止', () => {
  assert.throws(() => planToolBatch({ signal: AbortSignal.abort() }), { code: 'CHAT_ABORTED' });
  for (const maxToolRounds of [-1, Infinity, NaN, 1.5, '64']) {
    assert.throws(() => planToolBatch({ maxToolRounds }), RangeError);
  }
  assert.throws(() => planToolBatch({ ...policy, batchSize: 0 }), RangeError);
  assert.throws(() => planToolBatch({ ...policy, limit: 31 }), RangeError);
  assert.throws(() => planToolBatch({ ...policy, rounds: history(33) }), RangeError);
});

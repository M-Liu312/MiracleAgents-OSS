'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TeamStore } = require('../src/main/team/team-store');
const { makePoint } = require('../src/main/team/checkpoint');

function measureWrites(historyRuns, samples = 25, append = false, { writeDelayMs = 0, reload = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-team-write-'));
  const file = path.join(dir, 'team.json');
  let store = new TeamStore(file);
  const { writeFileSync, writevSync } = fs;
  try {
    const groupId = store.getGroup().id;
    const content = '版本验收记录，文件回读与测试结果已核对。'.repeat(32);
    const messages = Array.from({ length: historyRuns * 10 }, (_, i) => ({
      id: 'msg-' + i, role: 'assistant', content, groupId
    }));
    store.data.messages[groupId] = messages;
    const steps = Array.from({ length: 8 }, (_, index) => ({
      index, agentId: 'agent-writer', task: '整理报告', status: 'completed', content,
      toolCalls: Array.from({ length: 4 }, () => ({ action: 'fs.read', path: 'report.txt', status: 'completed' }))
    }));
    store.data.runs = Array.from({ length: historyRuns }, (_, i) => ({
      id: 'run-' + i, groupId, status: 'completed', steps
    }));
    // 文件重开后，各条历史的步骤和工具数组不再共享对象。
    if (reload) {
      store.finalize();
      store = new TeamStore(file);
    }
    const history = store.listMessages(groupId);
    const wait = new Int32Array(new SharedArrayBuffer(4));
    let writes = 0;
    let waited = 0;
    const observe = fn => (...args) => {
      writes++;
      if (writeDelayMs) {
        const start = performance.now();
        Atomics.wait(wait, 0, 0, writeDelayMs);
        waited += performance.now() - start;
      }
      return fn(...args);
    };
    fs.writeFileSync = observe(writeFileSync);
    fs.writevSync = observe(writevSync);
    const run = { id: 'current', groupId, goal: '核对报告', status: 'running', steps: structuredClone(steps) };
    const context = { scope: 'offline', history: history.slice(-10), criteria: new Map(), writes: new Map() };
    const times = [];
    const baseline = process.memoryUsage.rss();
    let peak = baseline;
    let firstMs;
    for (let i = -3; i < samples; i++) {
      run.steps[0].content = content + i;
      if (append) store.appendMessage(groupId, { role: 'assistant', content: content + i });
      const start = performance.now();
      store.saveBoundary(run, makePoint(run, context));
      const elapsed = performance.now() - start;
      firstMs ??= Number(elapsed.toFixed(2));
      if (i >= 0) times.push(elapsed);
      peak = Math.max(peak, process.memoryUsage.rss());
    }
    const writesPerSave = Number((writes / (samples + 3)).toFixed(2));
    const actualDelayMs = Number((waited / writes).toFixed(2));
    fs.writeFileSync = writeFileSync;
    fs.writevSync = writevSync;
    const bytes = fs.statSync(file).size;
    const reopened = new TeamStore(file);
    assert.equal(reopened.data.runs[0].status, 'paused');
    assert.equal(reopened.data.runs[0].steps[0].content, content + (samples - 1));
    assert.equal(reopened.data.runs.length, historyRuns + 1);
    assert.equal(reopened.listMessages(groupId).length, history.length);
    if (append) assert.equal(reopened.listMessages(groupId).at(-1).content, content + (samples - 1));
    times.sort((a, b) => a - b);
    const percentile = p => Number(times[Math.ceil(p * times.length) - 1].toFixed(2));
    return { historyRuns, reload, append, writeDelayMs, actualDelayMs, writesPerSave, messages: history.length, bytes, samples,
      firstMs, medianMs: percentile(0.5), p95Ms: percentile(0.95),
      sampledRssIncreaseMiB: Number(((peak - baseline) / 1048576).toFixed(2)) };
  } finally {
    fs.writeFileSync = writeFileSync;
    fs.writevSync = writevSync;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) console.table([measureWrites(0), measureWrites(96), measureWrites(96, 25, true),
  measureWrites(96, 25, true, { reload: true, writeDelayMs: 2 })]);

module.exports = { measureWrites };

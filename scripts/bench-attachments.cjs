'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { AttachmentStore, MAX_TEXT_BYTES, PART_BYTES } = require('../src/main/services/attachment-store');
const { prepareProjectHistory } = require('../src/main/services/project-history');

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ma-attachment-bench-'));
  const source = path.join(root, 'large.txt');
  const store = new AttachmentStore(root);
  const readers = 8;
  const round = value => Number(value.toFixed(2));
  let timer;
  try {
    const chunk = Buffer.alloc(256 * 1024, 97);
    const file = await fs.open(source, 'wx');
    try {
      for (let offset = 0; offset < MAX_TEXT_BYTES; offset += chunk.length) {
        await file.writeFile(chunk.subarray(0, MAX_TEXT_BYTES - offset));
      }
      await file.write('TAIL', MAX_TEXT_BYTES - 4);
    } finally {
      await file.close();
    }

    const baseline = process.memoryUsage.rss();
    let peak = baseline;
    let last = performance.now();
    let longestGap = 0;
    const sample = () => {
      const now = performance.now();
      longestGap = Math.max(longestGap, now - last);
      last = now;
      peak = Math.max(peak, process.memoryUsage.rss());
    };
    timer = setInterval(sample, 1);
    const start = performance.now();
    const item = await store.importFile(source);
    const imported = performance.now();
    const selection = store.sanitizeAttachment({ ...item, part: item.partCount });
    const read = store.readPart.bind(store);
    let reads = 0;
    store.readPart = (...args) => {
      reads++;
      return read(...args);
    };
    const request = async index => {
      const id = 'request-' + index;
      const currentMessage = { id, role: 'user', content: id, attachments: [selection] };
      const { history } = await prepareProjectHistory({ messages: [currentMessage], currentMessage, attachmentStore: store });
      const body = history[0].content[0].text;
      assert.equal(body.split('\n')[0], id);
      assert.ok(body.endsWith('TAIL\n</attachment>'));
    };
    await Promise.all(Array.from({ length: readers }, (_, index) => request(index)));
    const cold = performance.now();
    assert.equal(reads, 1);
    await request(readers);
    const warm = performance.now();
    assert.equal(reads, 1);
    assert.equal(store.pendingParts.size, 0);
    sample();
    console.log(JSON.stringify({ size: item.size, selectedPart: item.partCount, readers,
      segmentReads: reads, segmentBytes: PART_BYTES, cachedSegments: store.parts.size,
      importMs: round(imported - start), concurrentMs: round(cold - imported), warmMs: round(warm - cold),
      maxSampleGapMs: round(longestGap), sampledRssIncreaseMiB: round((peak - baseline) / 1048576) }));

    const attachments = Array.from({ length: 12 }, (_, i) =>
      store.sanitizeAttachment({ ...item, part: item.partCount - 11 + i }));
    const currentMessage = { id: 'batch', role: 'user', content: '分析选中分段', attachments };
    const batch = async () => {
      const { history } = await prepareProjectHistory({
        messages: [currentMessage], currentMessage, attachmentStore: store, budget: { inputTokens: 200000 }
      });
      const body = history[0].content[0].text;
      assert.equal(body.split('</attachment>').length, 13);
      assert.ok(body.endsWith('TAIL\n</attachment>'));
    };
    await batch();
    const batchBaseline = process.memoryUsage.rss();
    peak = batchBaseline;
    const times = [];
    longestGap = 0;
    last = performance.now();
    for (let i = 0; i < 15; i++) {
      const started = performance.now();
      await batch();
      times.push(performance.now() - started);
      sample();
    }
    times.sort((a, b) => a - b);
    assert.equal(reads, 12);
    assert.equal(store.pendingParts.size, 0);
    console.log(JSON.stringify({ segments: attachments.length, samples: times.length, segmentReads: reads,
      medianMs: round(times[7]), maxMs: round(times.at(-1)), maxSampleGapMs: round(longestGap),
      sampledRssIncreaseMiB: round((peak - batchBaseline) / 1048576) }));
  } finally {
    clearInterval(timer);
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

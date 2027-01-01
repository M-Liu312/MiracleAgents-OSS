'use strict';

const assert = require('node:assert/strict');

const main = '.team-main-scroll';
const thread = '.team-agent-thread-body';
const mainTab = '.thread-switcher button:first-child';
const threadTab = '.thread-switcher button:last-child';
const mainEditor = '.team-chat-column .composer textarea';
const threadEditor = '.team-agent-thread textarea';

function seed({ group, member, teamRuns, teamMessages }) {
  const runId = 'offline-long';
  const createdAt = new Date().toISOString();
  const step = { agentId: member.id, task: '核对版本记录', index: 0, status: 'completed', toolCalls: [], messageId: 'agent-2' };
  teamRuns.push({ id: runId, groupId: group.id, goal: step.task, coordinatorId: member.id,
    status: 'completed', createdAt, steps: [step] });
  for (let i = 1; i <= 500; i++) {
    const user = i % 2 === 1;
    const message = { runId, agentId: member.id, role: user ? 'user' : 'assistant', createdAt,
      content: user ? `第 ${i} 条。请复核当前变更。` : `第 ${i} 条。**已复核**\n\n- 完成检查\n- 保留记录\n\n请查看结果。` };
    teamMessages.push(
      { ...message, id: 'main-' + i, thread: 'main', kind: user ? 'text' : 'final-answer' },
      { ...message, id: 'agent-' + i, thread: 'agent', threadKey: runId + ':0', stepIndex: 0,
        kind: user ? 'agent-user' : i === 2 ? 'agent-result' : 'agent-direct-result' }
    );
  }
}

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
}

async function measure({ win, js, waitFor, click, settle, pages, holdEarlier, appendReply }) {
  await click('.dock-item[href="#/team"]');
  await waitFor('!!document.querySelector(".thread-switcher")');
  await waitFor('document.querySelectorAll(".team-main-scroll [data-message-id]").length === 60');
  assert.deepEqual(pages.map(page => page.threadKey), [null]);
  const inspector = win.webContents.debugger;
  inspector.attach();
  await inspector.sendCommand('Performance.enable');
  const sample = (tab, body, item, editor, draft) => js(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const start = performance.now();
    document.querySelector('${tab}').click();
    await frame();
    await frame();
    const switched = performance.now();
    const root = document.querySelector('${body}');
    const input = document.querySelector('${editor}');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    const typing = [];
    for (const c of '${draft}') {
      const before = performance.now();
      setter.call(input, input.value + c);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
      typing.push(+(performance.now() - before).toFixed(2));
      await frame();
    }
    return { switchMs: +(switched - start).toFixed(1), typing,
      mounted: root.querySelectorAll('${item}').length,
      latest: root.innerText.includes('第 500 条'), draft: input.value,
      nodes: document.querySelectorAll('.team-chat-column *').length };
  })()`);
  const results = { thread: [], main: [] };
  for (let i = 0; i < 5; i++) {
    results.thread.push(await sample(threadTab, thread, '.agent-bubble', threadEditor, '成员草稿'));
    results.main.push(await sample(mainTab, main, '.message', mainEditor, '团队草稿'));
    assert.equal(results.thread[i].draft, '成员草稿'.repeat(i + 1));
    assert.equal(results.main[i].draft, '团队草稿'.repeat(i + 1));
  }
  assert.deepEqual(pages.map(page => page.count), [60, 60], '重复切换应复用已读取的两页');
  for (const [name, samples] of Object.entries(results)) {
    assert.ok(samples.every(entry => entry.latest));
    console.log('Team history', JSON.stringify({ name, mounted: samples[0].mounted,
      nodes: samples[0].nodes, switchMs: median(samples.map(entry => entry.switchMs)),
      inputMs: median(samples.flatMap(entry => entry.typing)) }));
  }
  await inspector.sendCommand('HeapProfiler.collectGarbage');
  const { metrics } = await inspector.sendCommand('Performance.getMetrics');
  inspector.detach();
  const heap = metrics.find(metric => metric.name === 'JSHeapUsedSize').value;
  console.log('Team renderer heap MiB', (heap / 1048576).toFixed(2));
  for (const samples of Object.values(results)) assert.ok(samples.every(entry => entry.mounted === 60));

  async function checkHistory(body, prefix, away, back) {
    const root = `document.querySelector('${body}')`;
    const count = `${root}.querySelectorAll('[data-message-id]').length`;
    const anchor = `${root}.querySelector('[data-message-id="${prefix}-441"]')`;
    const offset = `${anchor}.getBoundingClientRect().top - ${root}.getBoundingClientRect().top`;
    await js(`${root}.dispatchEvent(new Event('wheel')); ${root}.scrollTop = 0`);
    await settle();
    const top = await js(offset);
    await click(body + ' .history-earlier button');
    await waitFor(`${count} === 120`);
    assert.ok(Math.abs(await js(offset) - top) <= 2, prefix + ' 翻页位置变化');
    await settle();
    await click(away);
    await click(back);
    await waitFor(`${count} === 120 && Math.abs(${offset} - ${top}) <= 2`);
    await js(`${root}.dispatchEvent(new Event('wheel')); ${root}.scrollTop = 0`);
    await click(body + ' .history-earlier button:last-child');
    await waitFor(`${count} === 500`);
    assert.deepEqual(await js(`Array.from(${root}.querySelectorAll('[data-message-id]'), node => node.dataset.messageId)`),
      Array.from({ length: 500 }, (_, i) => prefix + '-' + (i + 1)));
    await js(`${root}.scrollTop = ${root}.scrollHeight`);
    await settle();
    await click(away);
    await click(back);
    await waitFor(`${count} === 60 && ${root}.scrollHeight - ${root}.scrollTop - ${root}.clientHeight <= 2`);
  }
  const release = holdEarlier();
  await click(main + ' .history-earlier button');
  await waitFor('document.querySelector(".team-main-scroll .history-earlier button").disabled');
  await click(threadTab);
  release();
  await settle();
  assert.equal(await js('document.querySelectorAll(".team-agent-thread-body [data-message-id]").length'), 60);
  assert.equal(await js('document.querySelector("[data-message-id]").dataset.messageId'), 'agent-441');
  await click(mainTab);
  assert.equal(await js('document.querySelectorAll(".team-main-scroll [data-message-id]").length'), 60);
  await checkHistory(main, 'main', threadTab, mainTab);
  await click(threadTab);
  await checkHistory(thread, 'agent', mainTab, threadTab);
  for (const key of [null, 'offline-long:0']) {
    assert.deepEqual(pages.filter(page => page.threadKey === key).map(page => page.count), [60, 60, 380]);
  }
  console.log('Team history paging, restoration, ordering and draft isolation OK');
  const emit = (type, content) => win.webContents.send('team:event', {
    type: 'agent-message-' + type, runId: 'offline-long', stepIndex: 0, groupId: 'offline',
    agentId: 'expert', threadKey: 'offline-long:0', content
  });
  const stream = 'document.querySelector(".team-agent-thread-body .streaming")';
  await click('.dock-item[href="#/projects"]');
  const updates = new Set();
  for (let i = 1; i <= 12; i++) {
    emit('delta', '后台回复 ' + i);
    await settle();
    const text = await js(`${stream}?.textContent`);
    if (text) updates.add(text);
  }
  console.log('Hidden thread updated samples', updates.size);
  await click('.dock-item[href="#/team"]');
  await waitFor(`${stream}?.textContent.includes("后台回复 12")`);
  const body = 'document.querySelector(".team-agent-thread-body")';
  await js(`${body}.dispatchEvent(new Event("wheel")); ${body}.scrollTop = 0`);
  await settle();
  const readingOffset = `${body}.querySelector('[data-message-id="agent-441"]').getBoundingClientRect().top - ${body}.getBoundingClientRect().top`;
  const beforeReply = await js(readingOffset);
  await click('.dock-item[href="#/projects"]');
  emit('delta', '最后一段');
  const reads = pages.length;
  appendReply();
  emit('completed', '已结束');
  await waitFor(`!${stream}`);
  assert.equal(pages.length, reads);
  await click('.dock-item[href="#/team"]');
  await waitFor('document.querySelector(".team-agent-thread-body").innerText.includes("后台结果已保存")');
  assert.equal(pages.length, reads + 1);
  assert.equal(pages.at(-1).threadKey, 'offline-long:0');
  assert.equal(pages.at(-1).count, 61, '保留正在阅读的 60 条和新增的回复');
  await waitFor(`Math.abs(${readingOffset} - ${beforeReply}) <= 2`);
  assert.equal(await js(`!!${stream}`), false);
  assert.equal(updates.size, 0);
  console.log('Hidden thread resume and completion OK');
}

module.exports = { seed, measure };

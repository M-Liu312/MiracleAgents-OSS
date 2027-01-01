'use strict';

const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { registerTeamIpc } = require('../src/main/ipc/team-ipc');

function streamFixture(win) {
  const handlers = new Map();
  const stats = { generated: 0, sent: 0, originalBytes: 0, sentBytes: 0 };
  let publish;
  registerTeamIpc({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    orchestrator: { start(_input, emit) { publish = emit; } },
    sendEvent(channel, event, payload) {
      if (payload.type === 'agent-delta') {
        stats.sent++;
        stats.sentBytes += Buffer.byteLength(payload.content);
      }
      event.sender.send(channel, payload);
    }
  });
  handlers.get('team:send')({ sender: win.webContents }, {});
  return { stats, emit(type, data) {
    if (type === 'agent-delta') {
      stats.generated++;
      stats.originalBytes += Buffer.byteLength(data.content);
    }
    publish(type, data);
  } };
}

async function touchAndAccess({ win, js, waitFor, settle }) {
  const inspector = win.webContents.debugger;
  inspector.attach();
  try {
    await inspector.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
    await settle();
    const ax = await inspector.sendCommand('Accessibility.getFullAXTree');
    assert.ok(ax.nodes.some(node => node.role.value === 'status' &&
      node.properties?.some(item => item.name === 'live' && item.value.value === 'polite')));
    assert.ok(ax.nodes.some(node => node.role.value === 'separator' && node.name?.value === '工作群与成员面板宽度'));
    const point = selector => js(`(() => {
      const rect = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return {x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2)};
    })()`);
    const touch = (type, location) => inspector.sendCommand('Input.dispatchTouchEvent', {
      type, touchPoints: location ? [location] : []
    });
    const tap = async selector => {
      await touch('touchStart', await point(selector));
      await touch('touchEnd');
      await settle();
    };
    const toggle = '.team-monitor-toggle';
    assert.ok(await js('document.querySelector(".team-monitor-toggle").offsetHeight >= 40'));
    await tap(toggle);
    await waitFor('document.querySelector(".team-monitor-toggle").getAttribute("aria-expanded") === "false"');
    await tap(toggle);
    await waitFor('document.querySelector(".team-monitor-toggle").getAttribute("aria-expanded") === "true"');
    const handle = '.team-workspace .column-resizer.left';
    const width = 'document.querySelector(".team-sidebar").offsetWidth';
    const start = await js(width);
    const { x, y } = await point(handle);
    await touch('touchStart', { x: x + 9, y });
    await touch('touchMove', { x: x + 39, y });
    await touch('touchMove', { x: x + 59, y });
    await touch('touchEnd');
    await waitFor(width + ' === ' + (start + 50));
    console.log('Touch toggle, drag outside visible divider and polite team status OK');
  } finally {
    await inspector.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false });
    inspector.detach();
  }
}

module.exports = async function measure({ win, js, click, fill, waitFor, settle, reads, group, member, teamRuns, teamStore }) {
  const dock = name => click('.dock-item[href="#/' + name + '"]');
  const since = start => Object.fromEntries(Object.keys(reads).map(key => [key, reads[key] - start[key]]));
  const run = {
    id: 'activity', goal: '并发校对', groupId: group.id, coordinatorId: member.id, status: 'running',
    createdAt: new Date().toISOString(), steps: Array.from({ length: 4 }, (_, index) => ({
      index, agentId: member.id, status: 'running', task: '校对第 ' + index + ' 章',
      startedAt: new Date().toISOString(), toolCalls: []
    }))
  };
  const second = { ...group, id: 'parallel-other', name: '独立工作群' };
  teamStore.data.groups.push(second);
  const other = { ...structuredClone(run), id: 'other-run', groupId: second.id };
  teamRuns.push(run, other);
  await dock('bots');
  await waitFor('!!document.querySelector("#bot-prompt")');
  await fill('#bot-prompt', '保留规则草稿');
  await dock('settings');
  await click('[data-section=billing]');
  await waitFor('!!document.querySelector(".usage-card")');
  await click('[data-section=providers]');
  await click('.settings-back');
  await dock('team');
  await waitFor('document.querySelectorAll(".team-monitor-row").length === 4');
  await touchAndAccess({ win, js, waitFor, settle });
  await click('.thread-switcher button:last-child');
  const bubble = '.team-agent-thread .agent-bubble.streaming';
  await waitFor('!!document.querySelector("' + bubble + '")');
  const { emit, stats } = streamFixture(win);
  const prefix = '已复核本章。'.repeat(500);
  const burst = round => {
    for (let i = 0; i < 12 * run.steps.length; i++) {
      const step = run.steps[i % run.steps.length];
      const part = Math.floor(i / run.steps.length);
      emit('agent-delta', { groupId: group.id, runId: run.id,
        stepIndex: step.index, agentId: step.agentId, content: prefix + '正文 ' + [round, step.index, part].join('-') });
    }
  };
  const hasText = (round, step = 3) =>
    'document.querySelector("' + bubble + '")?.textContent.includes("正文 ' + round + '-' + step + '-11")';
  burst(0);
  await waitFor(hasText(0));

  // 测量前台输入事件处理，单独记录两帧耗时，不用机器相关的毫秒数判断成败。
  const samples = [];
  const draft = '保留所有引用和附件，先核对最新的表格。';
  for (const [i, char] of Array.from(draft).entries()) {
    burst(-i - 1);
    samples.push(await js(`(async () => {
      const box = document.querySelector('.team-agent-thread textarea');
      box.focus();
      const start = performance.now();
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(box, box.value + ${JSON.stringify(char)});
      box.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
      const input = performance.now() - start;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { input, frames: performance.now() - start };
    })()`));
  }
  await waitFor(hasText(-draft.length));
  const quantile = (key, q) => Number(samples.map(item => item[key]).sort((a, b) => a - b)
    [Math.ceil(samples.length * q) - 1].toFixed(2));
  console.log('Foreground ms', { samples: samples.length, inputMedian: quantile('input', 0.5),
    inputP95: quantile('input', 0.95), twoFramesP95: quantile('frames', 0.95) });
  assert.equal(await js('document.activeElement.value'), draft);

  // 离屏窗口没有物理最小化，单独模拟 Page Visibility，保留帧调度以暴露无效重绘。
  const visibility = async hidden => {
    await js(`Object.defineProperties(document, {
      hidden: { configurable: true, value: ${hidden} },
      visibilityState: { configurable: true, value: "${hidden ? 'hidden' : 'visible'}" }
    }); document.dispatchEvent(new Event('visibilitychange'))`);
    await settle();
  };
  await visibility(true);
  const before = { ...reads };
  await js(`window.changes = 0;
    window.observer = new MutationObserver(() => window.changes++);
    window.observer.observe(document.querySelector("${bubble}"), {subtree:true, childList:true, characterData:true})`);
  for (let i = 1; i <= 20; i++) {
    burst(i);
    await settle();
    emit('run-usage', { groupId: group.id, runId: run.id, usage: { calls: i, pricedCalls: i, cost: 0 } });
    emit('step-activity', { groupId: group.id, runId: run.id, stepIndex: 0, phase: 'model', label: '复核中' });
    await settle();
  }
  await delay(1200);
  const changes = await js('window.observer.disconnect(); window.changes');
  console.log('Parallel IPC text', stats, 'hidden thread mutations', changes);
  assert.ok(stats.sent > 0 && stats.sent <= stats.generated / 12);
  assert.ok(stats.sentBytes < stats.originalBytes / 10);
  assert.equal(since(before).team, 0);
  await visibility(false);
  await waitFor(hasText(20));
  assert.equal(await js('document.querySelector(".team-agent-thread textarea").value'), draft);
  await settle();
  assert.equal(since(before).team, 1);
  console.log('Hidden thread mutation batches', changes, 'snapshot reads including resume', since(before));

  const editor = '.team-agent-thread textarea';
  const switchGroup = n => click('.team-group-item:nth-child(' + n + ') .team-group-link');
  await switchGroup(2);
  await click('.thread-switcher button:last-child');
  await waitFor('!!document.querySelector("' + editor + '")');
  assert.equal(await js('document.querySelector("' + editor + '").value'), '');
  await fill(editor, '第二个工作群的草稿');
  for (let i = 1; i <= 4; i++) {
    emit('agent-delta', { groupId: second.id, runId: other.id, agentId: member.id, stepIndex: 3, content: '另一群正文' + i });
    burst(20 + i);
    await waitFor('document.querySelector("' + bubble + '")?.textContent.includes("另一群正文' + i + '")');
    assert.equal(await js('document.querySelector("' + editor + '").value'), '第二个工作群的草稿');
    await switchGroup(1);
    await waitFor(hasText(20 + i));
    assert.equal(await js('document.querySelector("' + editor + '").value'), draft);
    if (i < 4) await switchGroup(2);
  }
  console.log('Two groups, four round trips, independent draft and latest output OK');
  for (const step of run.steps) {
    await click('.thread-switcher button:nth-child(' + (step.index + 2) + ')');
    await waitFor(hasText(24, step.index));
    const rendered = await js('document.querySelector("' + bubble + '").textContent');
    const expected = prefix + '正文 24-' + step.index + '-11';
    assert.ok(rendered.includes(expected));
    assert.equal(rendered.split(prefix).length, 2);
    assert.equal(await js('document.querySelector("' + editor + '").value'), step.index === 3 ? draft : '');
  }
  console.log('All four threads displayed the exact latest body once');

  await dock('projects');
  const inactiveStart = { ...reads };
  await delay(15500);
  const inactiveReads = since(inactiveStart);
  console.log('Inactive page reads over 15.5 s', inactiveReads);
  win.webContents.send('automation:event', { type: 'automation-run-finished' });
  await delay(200);
  const eventReads = since(inactiveStart);
  console.log('Inactive reads including automation event', eventReads);
  await dock('team');
  await waitFor(hasText(24));
  assert.equal(await js('document.querySelector(".team-agent-thread textarea").value'), draft);
  await dock('bots');
  await waitFor('document.querySelector("#bot-prompt").value === "保留规则草稿"');
  await dock('settings');
  await click('[data-section=billing]');
  await waitFor('document.querySelector(".usage-card").offsetWidth > 0');
  await settle();
  const resumed = since(inactiveStart);
  console.log('Reads after reactivation', resumed);
  assert.equal(changes, 0);
  assert.deepEqual(eventReads, { bots: 0, usage: 0, team: 0 });
  assert.equal(resumed.bots, 1);
  assert.equal(resumed.usage, 1);
};

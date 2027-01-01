'use strict';

const assert = require('node:assert/strict');

module.exports = async function checkTeamOutcomes({ ipcMain, store, win, nativeTheme, js, click, waitFor, inspect, locatedFiles }) {
  const size = win.getContentSize();
  const group = store.data.groups[0];
  const groupId = group.id;
  let requests = 0;
  for (const channel of ['team:send', 'team:resume']) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, () => { requests++; return { ok: false }; });
  }
  const done = { index: 0, agentId: 'qa', task: '汇总回归数据', status: 'completed', content: '测试报告已整理' };
  const partial = {
    id: 'release-partial', goal: '汇总回归数据，检查兼容性，准备发布说明', groupId, coordinatorId: group.coordinatorId,
    plan: { assignments: [{ goalIds: [1] }, { goalIds: [2] }, {}, { goalIds: [3] }],
      goalParts: [{ start: 0, end: 6, role: 'goal' }, { start: 7, end: 12, role: 'goal' }, { start: 13, end: 19, role: 'goal' }] },
    status: 'partial', createdAt: new Date(Date.now() + 120000).toISOString(),
    steps: [
      { index: 3, agentId: 'editor', task: '撰写发布说明', status: 'skipped', dependsOn: [2] },
      { index: 2, agentId: 'qa', task: '复核验收结论', status: 'skipped', dependsOn: [1, 0] },
      { index: 1, agentId: 'expert', task: '检查兼容性', status: 'failed', error: '缺少兼容性报告', content: '待核对的草稿',
        verification: { status: 'failed', verifiedFiles: ['draft.txt'], exitCodes: [1, null],
          goals: [{ id: 2, passed: false, feedback: '缺少旧版样例' }] } },
      { ...done, verification: { status: 'passed', verifiedFiles: ['reports/regression.csv'], exitCodes: [0],
        goals: [{ id: 1, passed: true, feedback: '数据完整' }] } }
    ]
  };
  const budget = { ...partial, id: 'release-budget', goal: '整理测试报告', steps: [done], plan: undefined,
    createdAt: new Date(Date.now() + 121000).toISOString(), error: '成员已完成，预算不足以继续汇总。' };
  function publish(run, content) {
    store.data.runs.push(run);
    const complete = run.status === 'completed';
    const finalMessage = store.appendMessage(groupId, { runId: run.id, role: 'assistant', agentId: group.coordinatorId,
      kind: complete ? 'final-answer' : 'partial-answer', content: content || run.error ||
        '## 回归数据已整理\n\n已将本次测试记录导出到 `reports/regression.csv`，导出检查通过。\n\n**尚缺旧版兼容性报告**，发布说明暂未生成。' });
    run.finalMessageId = finalMessage.id;
    win.webContents.send('team:event', { type: complete ? 'run-completed' : 'run-partial', run, runId: run.id, groupId, finalMessage });
    return '[data-message-id="' + finalMessage.id + '"] .team-run-link';
  }
  const stale = store.appendMessage(groupId, { runId: 'removed', role: 'assistant', kind: 'partial-answer',
    content: '历史记录已移除' });
  const other = store.appendMessage(groupId, { runId: 'test-' + store.data.groups[1].id, role: 'system',
    kind: 'error', content: '其他群的记录' });
  const failed = { ...partial, id: 'release-failed', goal: '检查报告目录', steps: [], status: 'failed',
    createdAt: new Date(Date.now() + 119000).toISOString(), error: '规划未完成' };
  store.data.runs.push(failed);
  const failure = store.appendMessage(groupId, { runId: failed.id, role: 'system', kind: 'error', content: failed.error });
  const link = publish(partial);
  const budgetLink = publish(budget);
  const full = { ...budget, id: 'release-full', status: 'completed', error: null, goal: '准备导出文件与操作说明',
    createdAt: new Date(Date.now() + 118000).toISOString(),
    steps: [
      { ...done, index: 1, parentIndex: 0, verification: { status: 'passed', verifiedFiles: ['internal.json'] } },
      { ...done, task: '导出文件并复核结果', verification: { status: 'passed',
        exitCodes: [0, 0], verifiedFiles: ['reports/export.csv', 'reports/guide.md'] } }
    ] };
  const fullLink = publish(full, '## 导出完成\n\n导出文件与操作说明已生成。两项检查均已通过。');
  const find = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const active = index => waitFor('document.activeElement.matches(\'.graph-paths [data-step="' + index + '"][aria-pressed="true"]\')');
  const key = name => js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "' + name + '", bubbles: true }))');
  await waitFor('!!' + find(link) + ' && !!' + find(budgetLink));
  for (const message of [stale, other]) {
    const row = '[data-message-id="' + message.id + '"]';
    assert.ok(await js('!!' + find(row) + ' && !' + find(row + ' .team-run-link')));
  }
  win.setContentSize(1120, 720);
  await waitFor('!!' + find(fullLink));
  await js(find(fullLink) + '.focus()');
  await click(fullLink);
  await waitFor(find('.delivery-answer') + '?.innerText.includes("导出完成")');
  assert.equal(await js(find('.delivery-evidence h3 span') + '.innerText'), '2 个文件 · 2 项检查');
  assert.ok(!await js(find('.team-delivery') + '.innerText.includes("internal.json")'));
  await click('.delivery-evidence button[aria-label="定位 reports/guide.md"]');
  assert.deepEqual(locatedFiles.at(-1), { runId: full.id, stepIndex: 0, fileIndex: 1 });
  await inspect('team-delivery-full');
  await js('document.querySelector(".team-delivery").dispatchEvent(new Event("cancel", { cancelable: true }))');
  await waitFor('document.activeElement === ' + find(fullLink));
  await click(link + '.delivery-trigger');
  await waitFor(find('.delivery-answer') + '?.innerText.includes("回归数据已整理")');
  const detail = await js(find('.team-delivery') + '.innerText');
  assert.equal(await js(find('.delivery-evidence h3 span') + '.innerText'), '1 个文件 · 3 项检查');
  assert.equal(await js(find('.delivery-evidence') + '.innerText.split("汇总回归数据").length'), 2);
  assert.match(detail, /部分交付[\s\S]*检查 1 · 退出码 0[\s\S]*缺少兼容性报告[\s\S]*检查 1 · 退出码 1[\s\S]*检查 2 · 未核实/);
  assert.doesNotMatch(detail, /待核对的草稿|draft.txt|导出完成/);
  assert.equal(await js('document.querySelectorAll(".team-delivery button[aria-label^=定位]").length'), 1);
  await inspect('team-delivery-partial');
  await click('.team-delivery header button');
  await click(link);
  await waitFor(find('.run-record-card.selected h3') + '?.innerText === ' + JSON.stringify(partial.goal));
  await active(1);
  assert.ok(await js('Math.abs(' + find('.run-record-card.selected') + '.getBoundingClientRect().top - '
    + find('.team-runs-history-scroll') + '.getBoundingClientRect().top) < 20'));
  assert.ok(await js(find('.graph-detail') + '.innerText.includes("缺少兼容性报告")'));
  assert.ok(await js(find('.graph-detail > details:last-child summary') + '.innerText.includes("未交付草稿")'));
  assert.deepEqual(await js('[...document.querySelectorAll(".step-outcomes button")].map(b => b.innerText)'),
    ['失败 1', '被阻塞 2', '待处理目标 2', '已完成 1']);
  assert.deepEqual(await js('[...document.querySelectorAll(".step-impact button")].map(b => b.innerText)'),
    ['3 · 复核验收结论', '4 · 撰写发布说明']);
  assert.ok(await js('!document.querySelector(".graph-detail .step-links:not(.step-impact)")'));
  await inspect('team-failure-impact');
  await click('.step-impact button:last-child');
  await active(3);
  assert.ok(await js(find('.graph-detail') + '.innerText.includes("缺少兼容性报告")'));
  await click('.step-links button');
  await active(1);
  await click('.step-pending-goals');
  await waitFor('document.activeElement.dataset.goal === "2"');
  assert.ok(await js(find('.goal-detail') + '.innerText.includes("缺少旧版样例")'));
  await click('.step-pending-goals');
  await waitFor('document.activeElement.dataset.goal === "3"');
  assert.ok(await js(find('.goal-detail') + '.innerText.includes("准备发布说明") && ' + find('.goal-detail') + '.innerText.includes("被阻塞")'));
  assert.ok(await js(find('.goal-detail .step-cause') + '.innerText.includes("缺少兼容性报告")'));
  await inspect('team-pending-goals');
  await click('.step-pending-goals');
  await waitFor('document.activeElement.dataset.goal === "2"');
  await click('.goal-step button');
  await active(1);
  await click('.step-outcomes button:nth-child(2)');
  await active(2);
  await click('.step-outcomes button:nth-child(2)');
  await active(3);
  assert.ok(await js(find('.step-links') + '.innerText.includes("受阻于") && ' + find('.step-links') + '.innerText.includes("失败")'));
  nativeTheme.themeSource = 'light';
  await waitFor('document.documentElement.dataset.theme === "light"');
  win.setContentSize(1360, 920);
  await inspect('team-blocked-light');
  await click('.step-links button');
  await active(1);
  await key('End');
  await active(3);
  await key('Home');
  await active(0);
  await key('ArrowDown');
  await active(1);
  await click('.step-outcomes button:last-child');
  await active(0);
  await click('.graph-detail > details:last-child summary');
  assert.ok(await js(find('.graph-detail') + '.innerText.includes("测试报告已整理")'));
  nativeTheme.themeSource = 'dark';
  await waitFor('document.documentElement.dataset.theme === "dark"');
  win.setContentSize(1120, 720);
  await inspect('team-partial-dark');
  await click('.run-record-card.selected .delivery-trigger');
  await waitFor(find('.delivery-answer') + '?.innerText.includes("回归数据已整理")');
  await inspect('team-delivery-dark');
  await click('.delivery-step:nth-of-type(2) .delivery-step-link');
  await waitFor('!document.querySelector(".team-delivery") && document.activeElement.matches(".graph-detail .team-verification")');
  assert.equal(await js(find('.graph-steps [aria-pressed=true]') + '.dataset.step'), '1');
  await key('Escape');
  await waitFor('document.activeElement.matches(".run-record-card.selected .delivery-trigger")');
  assert.ok(store.deleteMessages(groupId, { scope: 'main', ids: [partial.finalMessageId] }).ok);
  await click('.run-record-card.selected .delivery-trigger');
  await waitFor(find('.delivery-answer') + '?.innerText.includes("原答复已不可用")');
  assert.ok(await js(find('.delivery-evidence') + '.innerText.includes("reports/regression.csv")'));
  await click('.team-delivery header button');
  await click('.team-view-switch button:first-child');
  await waitFor('!!' + find(budgetLink));
  await click(budgetLink);
  await waitFor(find('.step-outcomes') + '?.innerText.includes("预算不足")');
  assert.equal(await js('document.querySelectorAll(".step-outcomes button").length'), 1);
  assert.ok(await js('!' + find('.run-record-card.selected .run-continuation')));
  await click('.team-view-switch button:first-child');
  await waitFor(find('.team-chat-column textarea') + '?.value === "验收群的新草稿"');
  await click('[data-message-id="' + failure.id + '"] .team-run-link');
  await waitFor(find('.team-monitor-scroll') + '?.innerText.includes("规划未完成")');
  assert.ok(await js('document.activeElement.matches(".run-record-card.selected h3 button")'));
  await click('.team-view-switch button:first-child');
  const longRun = { ...full, id: 'release-long', createdAt: new Date(Date.now() + 130000).toISOString(),
    steps: [{ ...done, task: '导出年度报告', verification: { status: 'passed',
      verifiedFiles: ['reports/' + 'quarterly-'.repeat(12) + 'summary.csv'], exitCodes: [0] } }] };
  const longLink = publish(longRun, '## 年度报告\n\n' + Array.from({ length: 36 }, (_, i) =>
    '### 第 ' + (i + 1) + ' 项\n\n已逐项核对本期导出记录。').join('\n\n'));
  await waitFor('!!' + find(longLink));
  win.setContentSize(950, 640);
  await click(longLink);
  await waitFor(find('.delivery-answer') + '?.innerText.includes("第 36 项")');
  await inspect('team-delivery-long');
  assert.ok(await js(`[...document.querySelectorAll(".delivery-body section")].every(section =>
    section.scrollWidth <= section.clientWidth + 1 && section.getBoundingClientRect().bottom < innerHeight)`));
  await js('document.querySelector(".delivery-answer").scrollTop = 500');
  assert.ok(await js('document.querySelector(".delivery-answer").scrollTop > 0 && document.querySelector(".delivery-evidence").scrollTop === 0'));
  await click('.delivery-step-link');
  await active(0);
  assert.ok(await js(find('.run-record-card.selected') + '.dataset.runId === "release-long"'));
  await click('.team-view-switch button:first-child');
  assert.equal(requests, 0);
  win.setContentSize(...size);
  console.log('Partial results, dependency chain, keyboard, synthesis budget and no replay OK');
};

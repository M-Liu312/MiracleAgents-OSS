'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { flowLayout, ganttLayout, stepState, stepWait, blockingSteps } = require('../src/renderer/src/features/team/executionLayout.ts');

test('从受阻步骤回溯失败和取消来源，合并多条依赖与求证路径', () => {
  const steps = [
    { index: 6, status: 'skipped', dependsOn: [4, 5], waitForSources: [4] },
    { index: 4, status: 'skipped', dependsOn: [0, 2] },
    { index: 5, status: 'skipped', dependsOn: [0], waitForSources: [1] },
    { index: 0, status: 'failed' }, { index: 1, status: 'canceled' }, { index: 2, status: 'completed' }
  ];
  assert.deepEqual(blockingSteps(steps[0], steps).map(step => step.index), [0, 1]);
  assert.deepEqual(steps.filter(step => blockingSteps(step, steps).includes(steps[3])).map(step => step.index), [6, 4, 5]);
});

test('历史依赖缺失或成环时不误报，未派发与中断步骤不会传播失败', () => {
  const steps = [
    { index: 0, status: 'skipped', dependsOn: [1, 2, 8] },
    { index: 1, status: 'skipped', dependsOn: [0, 3] },
    { index: 2, status: 'failed', interruptedPhase: 'work' },
    { index: 3, status: 'skipped', interruptedPhase: 'queued', dependsOn: [4] },
    { index: 4, status: 'failed' }, { index: 5, status: 'queued', dependsOn: [4] }
  ];
  for (const step of steps) assert.deepEqual(blockingSteps(step, steps), []);
});

test('网络、模型排队与重试仅暂停关联分支的推进动画，恢复后重新连线', () => {
  const active = { index: 0, status: 'running' };
  const steps = [active, { index: 1, status: 'running' },
    { index: 2, status: 'queued', dependsOn: [0, 1] }, { index: 3, status: 'queued', dependsOn: [1] }];
  const advancing = () => flowLayout(steps).edges.filter(edge => edge.advancing).map(edge => edge.to);
  for (const wait of ['network', 'queued', 'retry']) {
    active.wait = wait;
    assert.equal(stepState(active), 'waiting');
    assert.deepEqual(advancing(), [3]);
  }
  active.wait = null;
  assert.equal(stepState(active), 'running');
  assert.deepEqual(advancing(), [2, 2, 3]);
});

test('只有未返回的提问与咨询标为等待，失败、中断和完成优先', () => {
  const call = { action: 'user.ask', status: 'running' };
  const step = { index: 0, status: 'running', toolCalls: [call] };
  assert.equal(stepWait(step), '等你回答');
  call.action = 'team.ask';
  assert.equal(stepWait(step), '等成员答复');
  assert.equal(stepState({ ...step, interruptedPhase: 'work' }), 'interrupted');
  for (const status of ['completed', 'failed', 'skipped', 'canceled']) {
    assert.equal(stepState({ ...step, status, wait: 'network' }), status);
  }
  call.status = 'completed';
  assert.equal(stepState(step), 'running');
});
const at = seconds => new Date(seconds * 1000).toISOString();

test('流程图按依赖分层，跨层和动态子任务按步骤编号连线', () => {
  const steps = [
    { index: 2, dependsOn: [0, 1, 3], childIndex: 3 },
    { index: 1, dependsOn: [0] }, { index: 0 }, { index: 3, parentIndex: 2 }
  ];
  const { nodes, edges, nodeWidth, nodeHeight } = flowLayout(steps);
  assert.deepEqual(nodes.map(node => node.step.index), [0, 3, 1, 2]);
  assert.deepEqual(nodes.map(node => node.rank), [0, 0, 1, 2]);
  assert.ok(nodes[1].y >= nodes[0].y + nodeHeight);
  assert.equal(edges.length, 4);
  for (const { from, to } of edges) {
    const source = nodes.find(node => node.step.index === from);
    const target = nodes.find(node => node.step.index === to);
    assert.ok(source.x + nodeWidth < target.x && target.step.dependsOn.includes(from));
  }
  assert.deepEqual(steps.map(step => step.index), [2, 1, 0, 3]);
});

test('改答后流程图合并原依赖和待核实来源，只有实际推进的来源显示方向动画', () => {
  const steps = [
    { index: 0, status: 'running' },
    { index: 1, status: 'completed' },
    { index: 2, status: 'queued', dependsOn: [1], waitForSources: [0, 1] }
  ];
  const { edges } = flowLayout(steps);
  assert.equal(edges.length, 2);
  assert.deepEqual(edges.filter(edge => edge.advancing).map(edge => [edge.from, edge.to]), [[0, 2]]);
  assert.deepEqual(steps[2].dependsOn, [1]);
});

test('方向动画只指向正在等待当前成果的下一步，阻塞和中断时停止', () => {
  const steps = [
    { index: 0, status: 'completed' },
    { index: 1, status: 'running', dependsOn: [0] },
    { index: 2, status: 'running' },
    { index: 3, status: 'queued', dependsOn: [0, 1, 2] },
    { index: 4, status: 'queued', dependsOn: [1, 3] }
  ];
  const arrows = () => flowLayout(steps).edges.filter(e => e.advancing).map(e => [e.from, e.to]);
  assert.deepEqual(arrows(), [[1, 3], [2, 3]]);
  steps[2].interruptedPhase = 'work';
  assert.deepEqual(arrows(), []);
  delete steps[2].interruptedPhase;
  steps[2].status = 'failed';
  assert.deepEqual(arrows(), []);
  steps[2].status = 'completed';
  assert.deepEqual(arrows(), [[1, 3]]);
  steps[1].status = 'completed';
  assert.deepEqual(arrows(), []);
});

test('流程图忽略历史缺失依赖和重复连线', () => {
  const { nodes, edges } = flowLayout([{ index: 6, dependsOn: [9, 4, 4] }, { index: 4 }]);
  assert.deepEqual(nodes.map(node => node.rank), [0, 1]);
  assert.deepEqual(edges.map(edge => [edge.from, edge.to]), [[4, 6]]);
});

test('甘特图保留真实重叠区间，只延长执行中的步骤', () => {
  const steps = [
    { status: 'completed', startedAt: at(1), endedAt: at(6) },
    { status: 'running', startedAt: at(3) },
    { status: 'queued' }
  ];
  const first = ganttLayout(steps, 8000);
  const later = ganttLayout(steps, 9000);
  assert.equal(first.start, 1000);
  assert.equal(first.duration, 7000);
  assert.equal(later.duration, 8000);
  assert.deepEqual(first.rows[0], later.rows[0]);
  assert.deepEqual(later.rows[1].spans, [{ start: 3000, end: 9000, kind: 'live' }]);
  assert.equal(later.rows[2].spans.length, 0);
  assert.equal(ganttLayout(steps, null).rows[1].spans.length, 0);
});

function checkWaitingGap(action, kind) {
  const step = { status: 'queued', toolCalls: [
    { action: 'team.ask', status: 'completed', startedAt: at(1), endedAt: at(2) },
    { action, status: 'completed', startedAt: at(1), endedAt: at(3) }
  ] };
  assert.equal(ganttLayout([step], 8000).duration, 2000);
  const resumed = { ...step, status: 'completed', startedAt: at(10), endedAt: at(12) };
  assert.deepEqual(ganttLayout([resumed], null).rows[0].spans, [
    { start: 1000, end: 3000, kind },
    { start: 10000, end: 12000, kind: 'finished' }
  ]);
}

test('甘特图保留等待子任务的空白区间', () => checkWaitingGap('team.delegate', 'delegated'));
test('甘特图保留补充依赖后的空白区间', () => checkWaitingGap('team.depend', 'linked'));

test('改派复用原节点，甘特图按两位成员的执行时间分段', () => {
  const step = { status: 'running', startedAt: at(10), replacement: { startedAt: at(1), endedAt: at(5) } };
  assert.deepEqual(ganttLayout([step], 12000).rows[0].spans, [
    { start: 1000, end: 5000, kind: 'reassigned' },
    { start: 10000, end: 12000, kind: 'live' }
  ]);
});

test('甘特图不使用重启时间、损坏的时间或缺失的起止时间推断时长', () => {
  const steps = [
    { status: 'failed', interruptedPhase: 'work', startedAt: at(1), endedAt: at(900) },
    { status: 'skipped', endedAt: at(2) },
    { status: 'completed', startedAt: at(5), endedAt: at(4) },
    { status: 'completed', startedAt: at(1) },
    { status: 'running', startedAt: 'invalid' }
  ];
  const chart = ganttLayout(steps, 6000);
  assert.equal(chart.timed, false);
  assert.ok(chart.rows.every(row => row.spans.length === 0));
});

'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { proseParts, annotateParts, goalCount } = require('../src/main/team/goal-list');
const { buildPlannerMessages, normalizePlan } = require('../src/main/team/plan-utils');

const goal = '示例企业有多个网点，跨地区业务较多，主要是摄影器材租赁，采用分时计费。计划开发一套财务软件，给我一个需求文档和开发文档。';
const agents = ['lead', 'writer', 'engineer', 'reviewer'].map(id => ({ id, name: id, role: id }));
const parts = proseParts(goal);
const goalRoles = ['context', 'context', 'context', 'context', 'context', 'goal', 'goal'];

function plan(dependsOn, prefix = []) {
  const assignments = [
    ...prefix,
    { agentId: 'writer', task: '需求文档', goalIds: [1] },
    { agentId: 'engineer', task: '按已验收需求编写开发文档', goalIds: [2], dependsOn }
  ];
  return normalizePlan({ goalRoles, assignments }, goal, agents, 'lead', [], parts);
}

test('一位作者承担多步时不按成员 ID 猜测上游，工程成员不能只等到背景整理', () => {
  const prefix = [{ agentId: 'writer', task: '整理行业背景' }];
  assert.throws(() => plan(['writer'], prefix), { code: 'INVALID_TEAM_PLAN', message: /多步/ });
  const steps = plan([1], prefix).assignments;
  assert.deepEqual(steps[2].dependsOn, [1]);
  assert.deepEqual(steps[1].goalIds, [1]);
  assert.deepEqual(steps[2].goalIds, [2]);
});

test('保留唯一作者依赖和用户明确要求的独立分支', () => {
  assert.deepEqual(plan(['writer']).assignments[1].dependsOn, [0]);
  assert.deepEqual(plan([]).assignments[1].dependsOn, []);
  const assignments = [
    { agentId: 'writer', task: '需求文档', goalIds: [1] },
    { agentId: 'writer', task: '开发文档', goalIds: [2], dependsOn: ['writer'] }
  ];
  const sequential = normalizePlan({ goalRoles, assignments }, goal, agents, 'lead', [], parts);
  assert.deepEqual(sequential.assignments[1].dependsOn, [0]);
});

test('两份文档并行交付后内部核对只依赖二者，用户目标保持两项', () => {
  const assignments = [
    { agentId: 'writer', task: '需求文档', goalIds: [1] },
    { agentId: 'engineer', task: '开发文档', goalIds: [2] },
    { agentId: 'reviewer', task: '核对文档一致性', dependsOn: [0, 1] }
  ];
  const result = normalizePlan({ goalRoles, assignments }, goal, agents, 'lead', [], parts);
  assert.equal(goalCount(result), 2);
  assert.deepEqual(result.assignments.map(step => step.dependsOn), [[], [], [0, 1]]);
  assert.deepEqual(result.assignments.map(step => step.goalIds), [[1], [2], undefined]);
});

test('原句按七段规划两份文档，明确分工、衔接与文字交付方式，引用材料不触发提示', () => {
  function input(text) {
    const fragments = proseParts(text);
    const required = fragments.flatMap((part, i) => part.required ? [i + 1] : []);
    return buildPlannerMessages({ group: { name: '测试' }, agents, goal: annotateParts(text, fragments),
      partCount: fragments.length, required })[1].content;
  }
  const prompt = input(goal);
  assert.match(prompt, /共 7 个片段/);
  assert.match(prompt, /片段 6、7 须分别标为 goal/);
  assert.match(prompt, /每份文档单独分配/);
  assert.match(prompt, /开发文档.*dependsOn/);
  assert.match(prompt, /先读已验收需求文件再编写/);
  assert.match(prompt, /内部一致性核对.*不填 goalIds/);
  assert.match(prompt, /在回复中交付完整正文/);
  assert.ok(prompt.endsWith(annotateParts(goal, parts)));
  assert.doesNotMatch(input('参考“请生成需求文档和开发文档”，只列风险。'), /每份文档单独分配/);
  assert.doesNotMatch(input('请提供测试报告和审计报告。'), /开发文档/);
});

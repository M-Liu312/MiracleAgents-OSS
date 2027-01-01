'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  extractJson,
  normalizePlan,
  planAutomation
} = require('../src/main/automation/automation-planner');
const {
  nextIntervalDate,
  describeRule,
  buildAutomationPrompt
} = require('../src/main/automation/automation-utils');
const { AutomationStore } = require('../src/main/automation/automation-store');

const groups = [{ id: 'g1', name: '项目组' }];
const agents = [
  { id: 'a1', name: '工程成员' },
  { id: 'a2', name: '审查成员' }
];

test('extracts JSON from fenced model output', () => {
  const parsed = extractJson('好的：\n```json\n{"name":"每日跟进"}\n```');
  assert.equal(parsed.name, '每日跟进');
});

test('normalizes natural-language plan references and daily schedule', () => {
  const plan = normalizePlan({
    name: '每日风险跟进',
    goal: '每天检查风险',
    triggerType: 'interval',
    scheduleMode: 'daily',
    at: '9:05',
    groupName: '项目组',
    agentName: '工程成员',
    workflow: [
      { title: '收集更新', detail: '读取任务和仓库状态', kind: 'collect' },
      { title: '分析风险' }
    ],
    feedback: { onComplete: true }
  }, { groups, agents });

  assert.equal(plan.trigger.groupId, 'g1');
  assert.equal(plan.action.agentId, 'a1');
  assert.equal(plan.trigger.scheduleMode, 'daily');
  assert.equal(plan.trigger.at, '09:05');
  assert.equal(plan.workflow.length, 2);
  assert.equal(plan.workflow[0].kind, 'collect');
  assert.equal(plan.feedback.onFailure, true);
});

test('planAutomation calls model and returns executable rule plan', async () => {
  let requestOptions = null;
  const plan = await planAutomation({
    text: '每隔 30 分钟汇总客户反馈并派给审查成员',
    groups,
    agents,
    chat: async request => {
      requestOptions = request;
      return {
        content: JSON.stringify({
          name: '客户反馈跟进',
          triggerType: 'interval',
          scheduleMode: 'interval',
          intervalMinutes: 30,
          groupId: 'g1',
          agentId: '审查成员',
          prompt: '汇总反馈并生成处理清单',
          workflow: [{ title: '汇总', detail: '整理反馈', kind: 'collect' }]
        })
      };
    }
  });

  assert.match(requestOptions.messages[0].content, /JSON/);
  assert.equal(requestOptions.temperature, undefined);
  assert.equal(plan.trigger.intervalMinutes, 30);
  assert.equal(plan.action.agentId, 'a2');
  assert.equal(plan.workflow[0].title, '汇总');
});

test('daily next run uses local clock and describe output', () => {
  const from = new Date(2026, 11, 28, 1, 0, 0);
  const rule = { trigger: { type: 'interval', scheduleMode: 'daily', at: '09:30' } };
  const next = new Date(nextIntervalDate(rule, from));
  assert.equal(next.getHours(), 9);
  assert.equal(next.getMinutes(), 30);
  assert.equal(describeRule(rule), '每日 09:30 执行');
});

test('automation store persists goal, workflow, feedback and daily schedule', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-bot-plan-'));
  const store = new AutomationStore(path.join(dir, 'automations.json'));
  const rule = store.saveRule({
    name: '每日项目简报',
    goal: '持续跟进项目风险',
    workflow: [{ title: '收集', detail: '检查任务状态' }],
    feedback: { summaryInstruction: '按三段输出' },
    trigger: { type: 'interval', scheduleMode: 'daily', at: '08:45', groupId: 'g1' },
    action: { groupId: 'g1', prompt: '生成今日简报' }
  });

  assert.equal(rule.goal, '持续跟进项目风险');
  assert.equal(rule.workflow[0].title, '收集');
  assert.equal(rule.feedback.summaryInstruction, '按三段输出');
  assert.equal(rule.trigger.at, '08:45');
  assert.ok(rule.nextRunAt);

  const reopened = new AutomationStore(path.join(dir, 'automations.json'));
  assert.equal(reopened.listRules()[0].workflow.length, 1);
});

test('automation prompt injects goal, numbered workflow and feedback requirement', () => {
  const prompt = buildAutomationPrompt({
    goal: '跟进客户问题',
    workflow: [
      { title: '收集反馈', detail: '汇总未处理问题' },
      { title: '派单', detail: '安排工程成员' }
    ],
    feedback: { summaryInstruction: '输出风险和下一步' },
    action: { prompt: '执行本轮跟进' }
  });

  assert.match(prompt, /长期目标：跟进客户问题/);
  assert.match(prompt, /1\. 【收集反馈】汇总未处理问题/);
  assert.match(prompt, /2\. 【派单】安排工程成员/);
  assert.match(prompt, /输出风险和下一步/);
});

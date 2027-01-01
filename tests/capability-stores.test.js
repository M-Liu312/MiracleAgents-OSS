'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { MemoryStore } = require('../src/main/memory/memory-store');
const { SkillStore } = require('../src/main/skills/skill-store');
const { AutomationStore } = require('../src/main/automation/automation-store');
const { AutomationEngine } = require('../src/main/automation/automation-engine');
const { isDue, matchesTeamEvent, renderTemplate } = require('../src/main/automation/automation-utils');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ma-capability-'));
}

test('memory store deduplicates, searches Chinese text and records usage', () => {
  const dir = tempDir();
  const store = new MemoryStore(path.join(dir, 'memories.json'));
  const first = store.add({ content: '用户要求工作群名称支持重命名。', source: 'manual' });
  const duplicate = store.add({ content: '用户要求工作群名称支持重命名。', source: 'manual' });
  assert.equal(first.id, duplicate.id);

  store.add({ content: '模型 Key 异常应显示为鉴权失败。', scope: 'agent', agentId: 'agent-1' });
  const found = store.search('工作群怎么改名', { agentId: 'agent-1' });
  assert.match(found[0].content, /重命名/);

  store.touch([first.id]);
  assert.equal(store.list().find(item => item.id === first.id).useCount, 1);
  assert.equal(store.setAutoExtract(false).autoExtract, false);

  const reopened = new MemoryStore(path.join(dir, 'memories.json'));
  assert.equal(reopened.list().length, 2);
  assert.equal(reopened.data.autoExtract, false);
});

test('skill store creates markdown, filters disabled skills and imports directories', async () => {
  const dir = tempDir();
  const skills = new SkillStore(path.join(dir, 'skills'));
  const skill = skills.create({ name: '代码审查', description: '检查风险和测试缺口' });
  assert.match(skill.markdown, /name: 代码审查/);

  const content = skills.enabledContent([skill.id]);
  assert.match(content, /Skill: 代码审查/);
  assert.doesNotMatch(content, /^---/);

  skills.setEnabled(skill.id, false);
  assert.equal(skills.enabledContent([skill.id]), '');

  const source = path.join(dir, 'source-skill');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: 导入技能\n---\n\n导入正文', 'utf8');
  const imported = await skills.importDirectory(source);
  assert.match(imported.markdown, /导入正文/);
  skills.delete(imported.id);
  assert.equal(skills.list().some(item => item.id === imported.id), false);
});

test('automation rules validate schedule and team completion keywords', () => {
  const dir = tempDir();
  const store = new AutomationStore(path.join(dir, 'automations.json'));
  const rule = store.saveRule({
    name: '失败跟进',
    trigger: { type: 'team_run_completed', groupId: 'g1', keywords: '失败, 异常' },
    action: { groupId: 'g1', prompt: '请分析 {{final}}' }
  });

  assert.equal(rule.trigger.keywords.length, 2);
  assert.equal(matchesTeamEvent(rule, {
    type: 'run-completed',
    groupId: 'g1',
    run: { goal: '发布' },
    finalMessage: { content: '构建失败' }
  }), true);
  assert.equal(matchesTeamEvent(rule, {
    type: 'run-completed',
    groupId: 'other',
    finalMessage: { content: '失败' }
  }), false);

  const interval = store.saveRule({
    name: '巡检',
    trigger: { type: 'interval', intervalMinutes: 30 },
    action: { groupId: 'g1', prompt: '巡检' }
  });
  assert.ok(interval.nextRunAt);
  assert.equal(isDue({ ...interval, nextRunAt: new Date(Date.now() - 1000).toISOString() }), true);
  assert.equal(renderTemplate('目标：{{goal}}', { goal: '检查服务' }), '目标：检查服务');

  assert.throws(() => store.saveRule({ action: { groupId: 'g1', prompt: '' } }), /执行指令/);
});

test('automation engine targets one agent, records run and prevents reentry', async () => {
  const dir = tempDir();
  const store = new AutomationStore(path.join(dir, 'automations.json'));
  const rule = store.saveRule({
    name: '指定工程师',
    trigger: { type: 'manual' },
    action: {
      groupId: 'g1',
      agentId: 'engineer',
      providerId: 'provider-b',
      model: 'bot-model',
      reasoningEffort: 'low',
      prompt: '修复失败任务'
    }
  });

  const starts = [];
  let release;
  const orchestrator = {
    start: (payload, emit, options) => {
      starts.push({ payload, options });
      return new Promise(resolve => {
        release = () => resolve({ ok: true, runId: 'run-auto-1' });
      });
    }
  };
  const engine = new AutomationEngine({
    store,
    orchestrator,
    teamStore: { getGroup: () => ({ id: 'g1', name: '研发群' }) }
  });

  const first = engine.runRule(rule.id);
  await Promise.resolve();
  const skipped = await engine.runRule(rule.id);
  assert.equal(skipped.skipped, true);
  release();
  const result = await first;
  assert.equal(result.ok, true);
  assert.equal(starts[0].options.targetAgentId, 'engineer');
  assert.equal(starts[0].options.origin, 'automation');
  assert.deepEqual(starts[0].options.modelOverride, {
    providerId: 'provider-b',
    model: 'bot-model',
    reasoningEffort: 'low'
  });

  const runs = store.listRuns();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'completed');
  assert.equal(runs[0].runId, 'run-auto-1');
});

test('automation engine runs multiple due bots in parallel while isolating reentry', async () => {
  const dir = tempDir();
  const store = new AutomationStore(path.join(dir, 'automations.json'));
  const past = new Date(Date.now() - 1000).toISOString();
  const first = store.saveRule({
    name: '客户反馈 Bot',
    trigger: { type: 'interval', intervalMinutes: 60 },
    action: { groupId: 'g1', prompt: '汇总反馈' }
  });
  const second = store.saveRule({
    name: '代码巡检 Bot',
    trigger: { type: 'interval', intervalMinutes: 120 },
    action: { groupId: 'g2', prompt: '检查仓库' }
  });
  for (const rule of [first, second]) {
    const stored = store.getRule(rule.id);
    stored.nextRunAt = past;
  }
  store.persistNow();

  let active = 0;
  let maxActive = 0;
  const releases = [];
  const startedIds = [];
  const orchestrator = {
    start: (_payload, _emit, options) => {
      startedIds.push(options.automationId);
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise(resolve => {
        releases.push(() => {
          active -= 1;
          resolve({ ok: true, runId: `run-${options.automationId}` });
        });
      });
    }
  };
  const events = [];
  const engine = new AutomationEngine({
    store,
    orchestrator,
    teamStore: { getGroup: () => ({ name: '项目组' }) },
    eventSink: (type, data) => events.push({ type, data })
  });

  const tickPromise = engine.tick();
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(maxActive, 2);
  assert.equal(engine.activeSnapshot().length, 2);
  assert.deepEqual(startedIds.sort(), [first.id, second.id].sort());
  assert.equal(events.filter(event => event.type === 'automation-run-started').length, 2);

  releases.forEach(release => release());
  await tickPromise;

  assert.equal(engine.activeSnapshot().length, 0);
  assert.equal(store.listRuns().length, 2);
  assert.equal(events.filter(event => event.type === 'automation-run-finished').length, 2);
});

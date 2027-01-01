'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  nextIntervalDate,
  normalizeWorkflow,
  normalizeFeedback,
  normalizeTime
} = require('./automation-utils');

function now() {
  return new Date().toISOString();
}

class AutomationStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.writeTimer = null;
    this.data = { version: 1, rules: [], runs: [] };
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.data = {
        version: 1,
        rules: Array.isArray(parsed.rules) ? parsed.rules : [],
        runs: Array.isArray(parsed.runs) ? parsed.runs : []
      };
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(this.filePath, backup); } catch {}
      console.error('[automation-store] 读取失败，已备份:', error.message);
    }
  }

  persistNow() {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  schedulePersist() {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      try { this.persistNow(); } catch (error) {
        console.error('[automation-store] 延迟写入失败:', error.message);
      }
    }, 250);
  }

  listRules() {
    return [...this.data.rules].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  getRule(id) {
    return this.data.rules.find(rule => rule.id === id) || null;
  }

  saveRule(input = {}) {
    const stamp = now();
    const triggerType = ['manual', 'interval', 'startup', 'team_run_completed'].includes(input.trigger?.type)
      ? input.trigger.type
      : 'manual';
    const scheduleMode = input.trigger?.scheduleMode === 'daily' ? 'daily' : 'interval';
    const trigger = {
      type: triggerType,
      groupId: String(input.trigger?.groupId || '').trim(),
      scheduleMode,
      intervalMinutes: Number(input.trigger?.intervalMinutes || 60),
      at: normalizeTime(input.trigger?.at || '09:00'),
      weekdays: Array.isArray(input.trigger?.weekdays)
        ? input.trigger.weekdays.map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6)
        : [],
      keywords: Array.isArray(input.trigger?.keywords)
        ? input.trigger.keywords.map(item => String(item).trim()).filter(Boolean)
        : String(input.trigger?.keywords || '').split(/[,，\n]+/).map(item => item.trim()).filter(Boolean)
    };
    const action = {
      groupId: String(input.action?.groupId || input.groupId || '').trim(),
      agentId: String(input.action?.agentId || '').trim(),
      providerId: String(input.action?.providerId || '').trim(),
      model: String(input.action?.model || '').trim().slice(0, 200),
      reasoningEffort: String(input.action?.reasoningEffort || '').trim().slice(0, 32),
      prompt: String(input.action?.prompt || input.prompt || '').trim().slice(0, 12000)
    };
    const goal = String(input.goal || input.action?.goal || '').trim().slice(0, 4000);
    const workflow = normalizeWorkflow(input.workflow || input.plan?.workflow);
    const feedback = normalizeFeedback(input.feedback || input.action?.feedback);

    if (!action.groupId) throw new Error('请选择执行工作群。');
    if (!action.prompt) throw new Error('请填写自动执行指令。');
    if (triggerType === 'interval' && !(trigger.intervalMinutes >= 1)) {
      throw new Error('执行间隔至少为 1 分钟。');
    }

    if (input.id) {
      const rule = this.getRule(input.id);
      if (!rule) throw new Error('自动化规则不存在。');
      const wasInterval = rule.trigger?.type === 'interval';
      const oldSchedule = `${rule.trigger?.scheduleMode || 'interval'}:${rule.trigger?.intervalMinutes}:${rule.trigger?.at}`;
      const nextSchedule = `${trigger.scheduleMode}:${trigger.intervalMinutes}:${trigger.at}`;
      Object.assign(rule, {
        name: String(input.name || rule.name).trim().slice(0, 80),
        enabled: input.enabled !== false,
        goal,
        workflow,
        feedback,
        trigger,
        action,
        updatedAt: stamp
      });
      if (trigger.type === 'interval' && (!wasInterval || !rule.nextRunAt || oldSchedule !== nextSchedule)) {
        rule.nextRunAt = nextIntervalDate(rule);
      }
      if (trigger.type !== 'interval') rule.nextRunAt = null;
      this.persistNow();
      return rule;
    }

    const rule = {
      id: `auto-${crypto.randomUUID()}`,
      name: String(input.name || '未命名自动化').trim().slice(0, 80),
      enabled: input.enabled !== false,
      goal,
      workflow,
      feedback,
      trigger,
      action,
      lastRunAt: null,
      nextRunAt: trigger.type === 'interval' ? nextIntervalDate({ trigger }) : null,
      createdAt: stamp,
      updatedAt: stamp
    };
    this.data.rules.unshift(rule);
    this.persistNow();
    return rule;
  }

  deleteRule(id) {
    this.data.rules = this.data.rules.filter(rule => rule.id !== id);
    this.persistNow();
    return { ok: true, id };
  }

  markRunStarted(ruleId) {
    const rule = this.getRule(ruleId);
    if (!rule) return null;
    const stamp = now();
    rule.lastRunAt = stamp;
    if (rule.trigger?.type === 'interval') rule.nextRunAt = nextIntervalDate(rule);
    this.persistNow();
    return stamp;
  }

  addRun(record) {
    const run = {
      id: `autorun-${crypto.randomUUID()}`,
      status: 'completed',
      triggerType: 'manual',
      startedAt: now(),
      finishedAt: now(),
      ...record
    };
    this.data.runs.unshift(run);
    if (this.data.runs.length > 200) this.data.runs = this.data.runs.slice(0, 200);
    this.schedulePersist();
    return run;
  }

  listRuns(ruleId) {
    const runs = ruleId ? this.data.runs.filter(run => run.ruleId === ruleId) : this.data.runs;
    return [...runs].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0, 100);
  }

  finalize() {
    this.persistNow();
  }
}

module.exports = { AutomationStore };

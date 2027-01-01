'use strict';

const {
  isDue,
  matchesTeamEvent,
  buildAutomationPrompt
} = require('./automation-utils');

class AutomationEngine {
  constructor({ store, orchestrator, teamStore, eventSink = null, intervalMs = 30000 }) {
    this.store = store;
    this.orchestrator = orchestrator;
    this.teamStore = teamStore;
    this.eventSink = eventSink;
    this.intervalMs = intervalMs;
    this.timer = null;
    this.startupTimer = null;
    this.runningRuleIds = new Set();
    this.activeRuns = new Map();
    this.started = false;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => this.tick().catch(() => {}), this.intervalMs);
    this.startupTimer = setTimeout(() => {
      this.runStartupRules().catch(() => {});
    }, 5000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.timer = null;
    this.startupTimer = null;
    this.started = false;
  }

  async tick() {
    const now = Date.now();
    const dueRules = this.store.listRules().filter(rule => isDue(rule, now));
    // 不同 Bot 并行调度；runRule 内部仍按 ruleId 防重入，避免同一任务堆叠。
    await Promise.allSettled(
      dueRules.map(rule => this.runRule(rule.id, { triggerType: 'interval' }))
    );
  }

  async runStartupRules() {
    const startupRules = this.store.listRules()
      .filter(rule => rule.enabled && rule.trigger?.type === 'startup');
    await Promise.allSettled(
      startupRules.map(rule => this.runRule(rule.id, { triggerType: 'startup' }))
    );
  }

  activeSnapshot() {
    return [...this.activeRuns.entries()].map(([ruleId, run]) => ({ ruleId, ...run }));
  }

  handleTeamEvent(type, payload = {}) {
    if (type !== 'run-completed') return;
    for (const rule of this.store.listRules()) {
      if (matchesTeamEvent(rule, { type, ...payload })) {
        this.runRule(rule.id, { triggerType: 'team_run_completed', event: payload }).catch(() => {});
      }
    }
  }

  async runRule(ruleId, context = {}) {
    const rule = this.store.getRule(ruleId);
    if (!rule || !rule.enabled) return { ok: false, skipped: true };
    if (this.runningRuleIds.has(ruleId)) {
      return {
        ok: false,
        skipped: true,
        reason: 'running',
        error: '该 Bot 正在执行中，本次触发已跳过。'
      };
    }

    this.runningRuleIds.add(ruleId);
    const startedAt = this.store.markRunStarted(ruleId);
    this.activeRuns.set(ruleId, {
      startedAt,
      triggerType: context.triggerType || rule.trigger?.type || 'manual',
      runId: null
    });
    this.eventSink?.('automation-run-started', {
      ruleId,
      ruleName: rule.name,
      startedAt
    });
    const group = this.teamStore?.getGroup(rule.action.groupId);
    const event = context.event || {};
    const run = event.run || {};
    const text = buildAutomationPrompt(rule, {
      goal: run.goal || event.goal || '',
      summary: run.plan?.summary || '',
      final: event.finalMessage?.content || '',
      groupName: group?.name || ''
    });

    try {
      const result = await this.orchestrator.start(
        { groupId: rule.action.groupId, text },
        (type, data) => {
          try {
            this.eventSink?.(type, data);
          } catch {
            // 界面事件广播失败不影响自动化执行。
          }
        },
        {
          origin: 'automation',
          automationId: rule.id,
          targetAgentId: rule.action.agentId || null,
          modelOverride: {
            providerId: rule.action.providerId || '',
            model: rule.action.model || '',
            reasoningEffort: rule.action.reasoningEffort || ''
          }
        }
      );
      const record = this.store.addRun({
        ruleId: rule.id,
        ruleName: rule.name,
        groupId: rule.action.groupId,
        runId: result.runId || null,
        triggerType: context.triggerType || rule.trigger?.type || 'manual',
        status: result.partial ? 'partial' : result.canceled ? 'canceled' : result.ok ? 'completed' : 'failed',
        error: result.error || null,
        summary: result.finalContent ? String(result.finalContent).slice(0, 2000) : null,
        startedAt,
        finishedAt: new Date().toISOString()
      });
      this.eventSink?.('automation-run-finished', record);
      return result;
    } catch (error) {
      const record = this.store.addRun({
        ruleId: rule.id,
        ruleName: rule.name,
        groupId: rule.action.groupId,
        triggerType: context.triggerType || rule.trigger?.type || 'manual',
        status: 'failed',
        error: error.message,
        startedAt,
        finishedAt: new Date().toISOString()
      });
      this.eventSink?.('automation-run-finished', record);
      return { ok: false, error: error.message };
    } finally {
      this.runningRuleIds.delete(ruleId);
      this.activeRuns.delete(ruleId);
      this.store.finalize();
    }
  }
}

module.exports = { AutomationEngine };

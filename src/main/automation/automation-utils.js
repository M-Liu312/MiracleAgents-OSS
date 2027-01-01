'use strict';

function renderTemplate(template, context = {}) {
  return String(template || '')
    .replace(/\{\{\s*goal\s*\}\}/g, context.goal || '')
    .replace(/\{\{\s*summary\s*\}\}/g, context.summary || '')
    .replace(/\{\{\s*final\s*\}\}/g, context.final || '')
    .replace(/\{\{\s*group\s*\}\}/g, context.groupName || '')
    .trim();
}

function matchesKeywords(text, keywords) {
  const source = String(text || '').toLowerCase();
  const list = Array.isArray(keywords)
    ? keywords
    : String(keywords || '').split(/[,，\n]+/);
  const terms = list.map(item => String(item).trim().toLowerCase()).filter(Boolean);
  if (terms.length === 0) return true;
  return terms.some(term => source.includes(term));
}

function intervalMinutes(rule) {
  const minutes = Number(rule?.trigger?.intervalMinutes || rule?.intervalMinutes || 0);
  return Number.isFinite(minutes) ? Math.min(Math.max(minutes, 1), 24 * 60 * 30) : 0;
}

function normalizeTime(value, fallback = '09:00') {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallback;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

function nextDailyDate(rule, from = new Date()) {
  const at = normalizeTime(rule?.trigger?.at);
  const [hour, minute] = at.split(':').map(Number);
  const weekdays = Array.isArray(rule?.trigger?.weekdays)
    ? rule.trigger.weekdays.map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6)
    : [];
  const candidate = new Date(from);
  candidate.setSeconds(0, 0);
  candidate.setHours(hour, minute, 0, 0);
  if (candidate.getTime() <= from.getTime()) candidate.setDate(candidate.getDate() + 1);

  for (let i = 0; i < 14; i += 1) {
    if (weekdays.length === 0 || weekdays.includes(candidate.getDay())) {
      return candidate.toISOString();
    }
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.toISOString();
}

function nextIntervalDate(rule, from = new Date()) {
  if (rule?.trigger?.scheduleMode === 'daily') return nextDailyDate(rule, from);
  const minutes = intervalMinutes(rule);
  if (!minutes) return null;
  return new Date(from.getTime() + minutes * 60000).toISOString();
}

function isDue(rule, now = Date.now()) {
  if (!rule.enabled) return false;
  if (rule.trigger?.type !== 'interval') return false;
  if (!rule.nextRunAt) return true;
  return Date.parse(rule.nextRunAt) <= now;
}

function matchesTeamEvent(rule, event = {}) {
  if (!rule.enabled || rule.trigger?.type !== 'team_run_completed') return false;
  if (event.type !== 'run-completed') return false;
  if (rule.trigger.groupId && event.groupId !== rule.trigger.groupId) return false;

  const run = event.run || {};
  const finalText = event.finalMessage?.content || '';
  const summary = run.plan?.summary || '';
  const text = `${run.goal || ''}\n${summary}\n${finalText}`;
  return matchesKeywords(text, rule.trigger.keywords);
}

function describeRule(rule) {
  switch (rule.trigger?.type) {
    case 'startup': return '应用启动后执行';
    case 'interval':
      if (rule.trigger?.scheduleMode === 'daily') {
        return `每日 ${normalizeTime(rule.trigger.at)} 执行`;
      }
      return `每 ${intervalMinutes(rule)} 分钟执行`;
    case 'team_run_completed': {
      const keywords = Array.isArray(rule.trigger.keywords)
        ? rule.trigger.keywords.join('、')
        : rule.trigger.keywords;
      return `团队任务完成且匹配：${keywords || '全部结果'}`;
    }
    default: return '手动执行';
  }
}

function normalizeWorkflow(nodes) {
  if (!Array.isArray(nodes)) return [];
  return nodes.slice(0, 8).map((node, index) => ({
    id: String(node?.id || `node-${index + 1}`).slice(0, 80),
    title: String(node?.title || `步骤 ${index + 1}`).trim().slice(0, 120),
    detail: String(node?.detail || node?.description || '').trim().slice(0, 800),
    kind: ['trigger', 'collect', 'analyze', 'execute', 'check', 'report'].includes(node?.kind)
      ? node.kind
      : 'task'
  })).filter(node => node.title);
}

function normalizeFeedback(feedback) {
  return {
    onComplete: feedback?.onComplete !== false,
    onFailure: feedback?.onFailure !== false,
    notifyInGroup: feedback?.notifyInGroup !== false,
    summaryInstruction: String(feedback?.summaryInstruction || '').trim().slice(0, 1000)
  };
}

function buildAutomationPrompt(rule, context = {}) {
  const base = renderTemplate(rule.action?.prompt || '', context);
  const workflow = normalizeWorkflow(rule.workflow);
  const feedback = normalizeFeedback(rule.feedback);
  const sections = [base];

  if (rule.goal) {
    sections.push(`长期目标：${String(rule.goal).trim()}`);
  }

  if (workflow.length) {
    sections.push([
      '请按以下可视化工作节点持续推进，不要只给泛泛建议：',
      ...workflow.map((node, index) => `${index + 1}. 【${node.title}】${node.detail}`)
    ].join('\n'));
  }

  sections.push([
    '执行与反馈要求：',
    '- 先判断是否已有足够信息；需要文件、命令或 MCP 工具时，在已授权范围内调用并核验结果。',
    '- 输出简洁人类可读进展：本次完成事项、关键结果/产物路径、未解决风险、下一步计划。',
    '- 不要输出内部工具协议、原始 JSON 或冗长系统提示。'
  ].join('\n'));

  if (feedback.summaryInstruction) {
    sections.push(`额外反馈要求：${feedback.summaryInstruction}`);
  }

  return sections.filter(Boolean).join('\n\n');
}

module.exports = {
  renderTemplate,
  matchesKeywords,
  intervalMinutes,
  normalizeTime,
  nextDailyDate,
  nextIntervalDate,
  isDue,
  matchesTeamEvent,
  describeRule,
  normalizeWorkflow,
  normalizeFeedback,
  buildAutomationPrompt
};

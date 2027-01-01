'use strict';

const { normalizeWorkflow, normalizeFeedback, normalizeTime } = require('./automation-utils');

const TRIGGER_TYPES = new Set(['manual', 'interval', 'startup', 'team_run_completed']);

function clip(value, max) {
  return String(value || '').trim().slice(0, max);
}

function extractJson(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('模型没有返回自动化计划。');

  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {}

  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1));
  }
  throw new Error('无法解析模型生成的自动化计划，请换一种描述或手动配置。');
}

function matchGroup(value, groups = [], fallback = '') {
  const text = clip(value, 120).toLowerCase();
  if (!text) return fallback;
  const byId = groups.find(group => group.id === value || group.id?.toLowerCase() === text);
  if (byId) return byId.id;
  const byName = groups.find(group => group.name?.toLowerCase() === text || group.name?.toLowerCase().includes(text));
  return byName?.id || fallback;
}

function matchAgent(value, agents = []) {
  const text = clip(value, 120).toLowerCase();
  if (!text || ['auto', 'automatic', '自动', '自动分工', '调度官', '总调度'].includes(text)) return '';
  const byId = agents.find(agent => agent.id === value || agent.id?.toLowerCase() === text);
  if (byId) return byId.id;
  const byName = agents.find(agent => agent.name?.toLowerCase() === text || agent.name?.toLowerCase().includes(text));
  return byName?.id || '';
}

function normalizeIntervalMinutes(value, triggerType) {
  const minutes = Number(value);
  if (Number.isFinite(minutes) && minutes >= 1) {
    return Math.min(Math.round(minutes), 30 * 24 * 60);
  }
  return triggerType === 'interval' ? 60 : 60;
}

function normalizePlan(input = {}, context = {}) {
  const groups = context.groups || [];
  const agents = context.agents || [];
  const naturalLanguage = clip(input.naturalLanguage || context.naturalLanguage, 4000);
  const raw = input.plan && typeof input.plan === 'object' ? input.plan : input;

  const triggerType = TRIGGER_TYPES.has(raw.triggerType || raw.trigger?.type)
    ? (raw.triggerType || raw.trigger.type)
    : 'manual';
  const requestedScheduleMode = raw.scheduleMode || raw.trigger?.scheduleMode;
  const scheduleMode = requestedScheduleMode === 'daily' ? 'daily' : 'interval';
  const groupId = matchGroup(
    raw.groupId || raw.groupName || raw.trigger?.groupId || raw.action?.groupId,
    groups,
    context.defaultGroupId || groups[0]?.id || ''
  );
  const agentId = matchAgent(raw.agentId || raw.agentName || raw.action?.agentId, agents);
  const goal = clip(raw.goal || naturalLanguage, 4000);
  const workflow = normalizeWorkflow(raw.workflow || raw.nodes || raw.steps);
  const prompt = clip(
    raw.prompt || raw.instruction || raw.action?.prompt || goal,
    12000
  );

  if (!groupId) throw new Error('请先创建或选择执行工作群。');
  if (!prompt) throw new Error('模型未能生成可执行指令，请补充目标后重试。');

  const keywords = Array.isArray(raw.keywords || raw.trigger?.keywords)
    ? (raw.keywords || raw.trigger.keywords).map(item => clip(item, 80)).filter(Boolean)
    : clip(raw.keywords || raw.trigger?.keywords, 500).split(/[,，\n、]+/).filter(Boolean);

  return {
    name: clip(raw.name || goal || '未命名 Bot 任务', 80),
    enabled: raw.enabled !== false,
    goal,
    workflow,
    feedback: normalizeFeedback(raw.feedback),
    trigger: {
      type: triggerType,
      groupId,
      scheduleMode,
      intervalMinutes: normalizeIntervalMinutes(raw.intervalMinutes || raw.trigger?.intervalMinutes, triggerType),
      at: normalizeTime(raw.at || raw.trigger?.at || '09:00'),
      weekdays: [],
      keywords
    },
    action: {
      groupId,
      agentId,
      prompt
    }
  };
}

function buildPlannerMessages({ text, groups = [], agents = [] }) {
  const groupCatalog = groups.map(group => `${group.id} / ${group.name}`).join('\n') || '无可用工作群';
  const agentCatalog = agents.map(agent => `${agent.id} / ${agent.name}`).join('\n') || '无指定成员，可自动分工';
  return [
    {
      role: 'system',
      content: [
        '你是 MiracleAgents NG 的 Bot 自动化规划器。把用户的自然语言长期任务转换为可执行 JSON 计划。',
        '只输出 JSON，不要 Markdown 解释。无法确定的频率使用保守默认值，并在 workflow 中体现。',
        'trigger.type 只能是 manual、interval、startup、team_run_completed。',
        'interval 支持 scheduleMode="interval" 和分钟数，或 scheduleMode="daily" 和 at="HH:mm"。',
        'team_run_completed 时给出 keywords；startup 表示应用启动后执行；manual 表示仅手动触发。',
        'workflow 给 3-6 个真实工作节点，kind 可选 trigger、collect、analyze、execute、check、report。',
        'feedback 表示完成/失败是否在工作群反馈；prompt 是交给 Agent 的具体任务指令，不能只写“持续跟进”。',
        'groupId 和 agentId 必须从候选目录选择；无法指定 Agent 时返回空字符串。',
        'JSON 结构：',
        '{"name":"","goal":"","triggerType":"interval","scheduleMode":"interval","intervalMinutes":60,"at":"09:00","keywords":[],"groupId":"","agentId":"","prompt":"","workflow":[{"title":"","detail":"","kind":"collect"}],"feedback":{"onComplete":true,"onFailure":true,"notifyInGroup":true,"summaryInstruction":""}}'
      ].join('\n')
    },
    {
      role: 'user',
      content: [
        `可选工作群：\n${groupCatalog}`,
        `可选成员：\n${agentCatalog}`,
        `用户需求：\n${text}`
      ].join('\n\n')
    }
  ];
}

async function planAutomation({ text, groups, agents, defaultGroupId, defaultAgentId, chat }) {
  const naturalLanguage = clip(text, 4000);
  if (!naturalLanguage) throw new Error('请先描述希望 Bot 自动完成的事情。');
  if (typeof chat !== 'function') throw new Error('当前没有可用的模型规划通道。');

  // 规划器不强制发送 temperature：部分 Responses 兼容网关/推理模型会拒绝该参数。
  const result = await chat({
    messages: buildPlannerMessages({ text: naturalLanguage, groups, agents }),
    maxTokens: 2400
  });
  const parsed = extractJson(result.content);
  return normalizePlan(parsed, { naturalLanguage, groups, agents, defaultGroupId, defaultAgentId });
}

module.exports = {
  extractJson,
  normalizePlan,
  buildPlannerMessages,
  planAutomation
};

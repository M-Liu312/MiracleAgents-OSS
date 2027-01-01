'use strict';

const DECISION_SIGNAL = /(记住|以后|后续|默认|必须|不得|不要|不能|别再|偏好|喜欢|不喜欢|决定|确认|采用|选用|选择|改用|换成|放弃|约束|限制|预算|口径|规则|要求|希望|优先级|负责|截止|目标|架构|技术栈|路径|版本|报价|合同|风险|结论|判断|原则|流程)/;
const TRIVIAL_MESSAGE = /^(你好|您好|嗨|hi|hello|谢谢|感谢|好的?|嗯|收到|继续|重试|取消|ok|okay)[。！!.\s]*$/i;
const SECRET_FACT = /(sk-[a-z0-9_-]{16,}|api[_ -]?key\s*[:=]\s*["']?[a-z0-9_-]{12,}|Bearer\s+[a-z0-9._-]{20,})/i;

function clip(text, max = 12000) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function shouldExtractMemories({ userText = '', assistantText = '' } = {}) {
  const user = String(userText || '').trim();
  if (user.length < 4 || TRIVIAL_MESSAGE.test(user)) return false;
  if (DECISION_SIGNAL.test(user)) return true;
  // 较长的需求描述即使没有显式关键词，也可能包含稳定的项目事实或约束。
  return user.length >= 42 && Boolean(String(assistantText || '').trim());
}

function buildMemoryExtractionMessages({ source = 'conversation', userText = '', assistantText = '' } = {}) {
  const sourceLabel = source === 'team-run' ? '专家团队任务' : '任务空间对话';
  return [
    {
      role: 'system',
      content: [
        '你负责从用户与助手的交互中提取值得长期复用的记忆。',
        '重点提取用户明确表达或确认的偏好、关键判断、项目事实、技术/商业选择、约束、预算、责任分工和截止要求。',
        '助手提出但用户尚未确认的建议、一次性执行过程、临时报错、密钥、手机号/证件号等敏感信息不得保存。',
        '每条记忆应是脱离上下文也能理解的一句中文事实，避免“这个”“上述”等指代词；不要保存寒暄。',
        '只输出 JSON：{"memories":["一条可长期复用的事实"]}；没有稳定价值时返回 {"memories":[]}。'
      ].join('\n')
    },
    {
      role: 'user',
      content: [
        `来源：${sourceLabel}`,
        `用户输入：\n${clip(userText, 6000)}`,
        `助手结果：\n${clip(assistantText, 6000)}`
      ].join('\n\n')
    }
  ];
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  try {
    return JSON.parse(candidate);
  } catch {}
  const first = candidate.indexOf('{');
  const last = candidate.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(candidate.slice(first, last + 1));
    } catch {}
  }
  return null;
}

function normalizeFacts(value) {
  const list = Array.isArray(value)
    ? value
    : value?.memories;
  if (!Array.isArray(list)) return [];

  const seen = new Set();
  const facts = [];
  for (const item of list) {
    let fact = typeof item === 'string' ? item : (item?.content || item?.memory || '');
    fact = String(fact)
      .replace(/^[\s\-*•\d.、）)]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);
    if (fact.length < 5 || fact.length > 500) continue;
    if (SECRET_FACT.test(fact)) continue;
    const key = fact.toLocaleLowerCase('zh-CN');
    if (seen.has(key)) continue;
    seen.add(key);
    facts.push(fact);
    if (facts.length >= 12) break;
  }
  return facts;
}

async function extractConversationFacts({
  chat,
  config,
  source = 'conversation',
  userText = '',
  assistantText = '',
  signal,
  runId,
  usageMeta,
  timeoutMs = 30000
} = {}) {
  if (typeof chat !== 'function' || !config?.model) return [];
  if (!shouldExtractMemories({ userText, assistantText })) return [];

  const result = await chat(config, {
    __usageMeta: { ...usageMeta, source: 'memory-extraction', runId },
    signal,
    messages: buildMemoryExtractionMessages({ source, userText, assistantText }),
    temperature: 0.1,
    maxTokens: 800,
    timeoutMs
  });
  const parsed = extractJsonObject(result?.content);
  return normalizeFacts(parsed);
}

module.exports = {
  shouldExtractMemories,
  buildMemoryExtractionMessages,
  normalizeFacts,
  extractConversationFacts
};

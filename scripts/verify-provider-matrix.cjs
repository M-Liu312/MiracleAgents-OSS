'use strict';

// 只在显式请求真实测试时运行。凭据由客户端配置读取，报告不包含请求、回复、地址或错误正文。
const path = require('node:path');
const { app } = require('electron');
const { ConfigStore } = require('../src/main/services/config-store');
const { PROVIDER_DEFS } = require('../src/main/services/model-catalog');
const { normalizeUsage, calculateCost } = require('../src/main/services/usage-store');
const adapter = require('../src/main/adapters/model-direct');
const { validateJsonCompletion } = require('../src/main/adapters/model-completion');
const { teamBudget, teamRequest, TEAM_OUTPUT_LIMIT, DIRECT_TIMEOUT_MS } = require('../src/main/team/request-budget');

const protocols = {
  chat: [adapter.resolveChatCompletionsUrl, adapter.buildChatRequestBody, adapter.extractChatCompletionText],
  responses: [adapter.resolveResponsesUrl, adapter.buildResponsesRequestBody, adapter.extractResponsesText],
  gemini: [adapter.resolveGeminiGenerateUrl, adapter.buildGeminiRequestBody, adapter.extractGeminiText]
};
const validId = value => typeof value === 'string' && /^[a-z0-9._:/-]{1,96}$/i.test(value);

function reason(text) {
  for (const [label, pattern] of [
    ['quota', /insufficient_quota|exceeded your current quota|余额不足|额度不足/i],
    ['rate_limit', /rate.limit|too many requests|限流/i],
    ['reasoning', /reasoning|effort/i],
    ['length', /max[_ ]?(?:output[_ ]?)?tokens/i],
    ['protocol', /endpoint|protocol|接口|responses api/i],
    ['model', /model_not_found|model.*not supported|不支持.*模型|模型.*不支持/i],
    ['access', /forbidden|permission|未授权|无权|权限/i]
  ]) if (pattern.test(text)) return label;
  return 'unknown';
}

function planningSample(config) {
  const { defaultAgents } = require('../src/main/team/team-store');
  const { proseParts, annotateParts } = require('../src/main/team/goal-list');
  const { buildPlannerMessages, extractJsonObject, normalizePlan } = require('../src/main/team/plan-utils');
  const goal = '这是一家虚构的小公司，海外业务多，主要是场地租赁，客户来自多个国家。需要开发财务软件，给我一个需求文档和开发文档';
  const agents = defaultAgents();
  const parts = proseParts(goal);
  const messages = buildPlannerMessages({
    goal: annotateParts(goal, parts), partCount: parts.length, required: parts.flatMap((p, i) => p.required ? [i + 1] : []),
    group: { name: '测试组' }, agents
  });
  return {
    payload: { ...teamRequest(teamBudget(config), messages), timeoutMs: DIRECT_TIMEOUT_MS },
    inspect(content) {
      const parsed = extractJsonObject(content);
      const roles = parsed?.goalRoles;
      const shape = Array.isArray(roles) ? roles.map(item => {
        if (typeof item === 'string') return /^(goal|constraint|context|背景|交付|目标|约束|限制|background|task)$/i.test(item) ? item : 'other_string';
        if (!item || typeof item !== 'object') return typeof item;
        return Object.keys(item).map(k => /^(id|index|part|segment|role|type|label|text|goalId|partId|segmentId|category)$/i.test(k) ? k : '?').join(',');
      }) : typeof roles;
      const info = { shape, steps: parsed?.assignments?.length ?? 0 };
      try {
        const plan = normalizePlan(parsed, goal, agents, 'agent-coordinator', [], parts);
        return { ...info, accepted: true, goals: plan.goalParts?.filter(x => x.role === 'goal').length };
      } catch (error) {
        return { ...info, accepted: false, validation: /分类/.test(error.message) ? 'roles'
          : /编号/.test(error.message) ? 'ids' : /未分配/.test(error.message) ? 'coverage'
          : /复核/.test(error.message) ? 'reviewer' : 'other' };
      }
    }
  };
}

function consultationSample(config) {
  const messages = [
    { role: 'system', content: '你是质量审查员。本次仅提供专业答复。指出依据和不确定性，简明回答。禁止执行操作或调用工具。' },
    { role: 'user', content: '团队目标：为虚构的海外场地租赁企业写需求文档和开发文档。\n同事的具体问题：请用三条短句列出两份文档应如何对应验收，指出需确认的事项。' }
  ];
  return {
    payload: { ...teamRequest(teamBudget(config, TEAM_OUTPUT_LIMIT, 'consult'), messages), timeoutMs: DIRECT_TIMEOUT_MS },
    inspect: content => ({ answerChars: content.trim().length })
  };
}

async function probe(store, providerId, model, makeSample, reasoningEffort) {
  const config = store.resolveRequestConfig({ providerId, model, reasoningEffort });
  const report = { providerId, model, protocol: config.protocol };
  if (!config.apiKey) return { ...report, status: 'credential_unavailable' };
  const { payload, inspect } = makeSample(config);
  report.maxTokens = payload.maxTokens;
  const [url, build, extract] = protocols[config.protocol];
  const start = Date.now();
  try {
    const response = await adapter.httpFetch(url(config.baseUrl, model), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(payload.timeoutMs),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.apiKey },
      body: JSON.stringify(build(config, payload, false))
    });
    report.http = response.status;
    if (!response.ok) {
      report.status = 'http_error';
      report.reason = reason(await response.text());
      return report;
    }
    const data = await response.json();
    const actual = data.model ?? data.modelVersion;
    report.actual = validId(actual) ? actual : null;
    const usage = normalizeUsage(data.usage ?? data.usageMetadata ?? {});
    report.tokens = usage.totalTokens || null;
    report.output = usage.outputTokens;
    report.reasoning = usage.reasoningTokens;
    const price = calculateCost(usage, store.getModelPricing(providerId, report.actual ?? model));
    report.estimate = price.priced ? price.cost : null;
    const content = extract(data);
    validateJsonCompletion(config.protocol, data, content);
    report.status = content?.trim() ? 'content' : 'empty';
    if (report.status === 'content') Object.assign(report, inspect(content));
  } catch (error) {
    report.status = /^(?:[A-Z_]+)$/.test(error.code) ? error.code
      : error.name === 'TimeoutError' ? 'timeout' : report.http ? 'invalid_response' : 'network_error';
  } finally {
    report.ms = Date.now() - start;
  }
  return report;
}

async function main() {
  const store = new ConfigStore();
  const prompt = '只输出 JSON 字符串数组，无解释。按顺序将三句分别标为 context（背景）或 goal（交付）：①团队十人。②请写需求文档。③请写开发文档。';
  const payload = { messages: [{ role: 'user', content: prompt }], maxTokens: 256, timeoutMs: 35000 };
  const inspect = text => {
    let roles;
    try { roles = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')); } catch {}
    return { exact: JSON.stringify(roles) === '["context","goal","goal"]' };
  };
  const selected = process.argv.filter(arg => arg.startsWith('--only=')).map(arg => arg.slice(7));
  const plan = process.argv.includes('--plan');
  const consult = process.argv.includes('--consult');
  const all = process.argv.includes('--all');
  if (all === Boolean(selected.length) || (plan && consult)
      || ((plan || consult) && selected.length !== 1)) throw new Error('inventory');
  const pending = [];
  for (const def of PROVIDER_DEFS) {
    const provider = store.data.providers[def.id];
    if (!provider?.enabled || !store.data.secrets['providerKey:' + def.id]) continue;
    if (provider.baseUrl !== def.baseUrl || provider.protocol !== def.protocol) throw new Error('endpoint');
    const models = new Set(provider.models.map(m => m.id));
    for (const model of models) {
      if (validId(model) && (!selected.length || selected.includes(def.id + ':' + model))) pending.push([def.id, model]);
    }
  }
  if (!pending.length || pending.length > 32 || (selected.length && pending.length !== selected.length)) throw new Error('inventory');
  const makeSample = consult ? consultationSample : plan ? planningSample : () => ({ payload, inspect });
  const reasoningEffort = consult ? 'high' : 'low';
  async function worker() {
    while (pending.length) {
      const [id, model] = pending.shift();
      console.log(JSON.stringify(await probe(store, id, model, makeSample, reasoningEffort)));
    }
  }
  await Promise.all([worker(), worker()]);
}

if (!process.argv.includes('--live')) app.exit(1);
else {
  app.setPath('userData', path.join(app.getPath('appData'), 'MiracleAgents NG'));
  app.whenReady().then(main).then(() => app.quit()).catch(error => {
    console.error(['inventory', 'endpoint'].includes(error.message) ? error.message : 'probe_failed');
    app.exit(1);
  });
}

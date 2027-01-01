'use strict';

const { resolveContextBudget, estimateMessagesTokens, contextBudgetError } = require('../services/context-budget');

const TEAM_OUTPUT_LIMIT = 65536;
const TEAM_ESTIMATED_WINDOW = 65536;
const DIRECT_TIMEOUT_MS = 5 * 60 * 1000;

function teamBudget(config, limit = TEAM_OUTPUT_LIMIT, phase, usage) {
  const initial = resolveContextBudget(config);
  // 只公布独立输入上限的服务，按其可容纳的输入量、基础输出与安全余量估算窗口。
  const inputLimit = Number(config.maxInputTokens);
  let contextWindow = initial.contextWindow;
  if (initial.estimatedWindow && Number.isSafeInteger(inputLimit) && inputLimit > 0) {
    contextWindow = Math.max(initial.contextWindow, Math.ceil((inputLimit + 12000) / 0.92));
  } else if (initial.estimatedWindow && config.protocol !== 'codex-native') {
    contextWindow = TEAM_ESTIMATED_WINDOW;
  }
  const resolve = maxTokens => resolveContextBudget(config, { contextWindow, maxTokens });
  let base = 12000;
  if (phase) {
    base = phase === 'consult' ? 1200 : 1000;
    const reasoning = config.reasoningSupported || usage?.byModel?.some(row =>
      row.providerId === config.providerId && row.model === config.model && row.reasoningTokens > 0);
    const standard = contextWindow >= 65536 ? 16384 : 8192;
    limit = Math.min(limit, reasoning ? 2 * standard : standard);
  }
  const half = Math.floor(contextWindow / 2);
  const declared = Number(config.maxOutputTokens ?? config.capabilities?.maxOutputTokens);
  const preferred = Math.min(limit, Number.isSafeInteger(declared) && declared > 0 ? declared : half);
  const budget = resolve(Math.min(base, preferred, half));
  const maxRequiredInput = resolve(Math.min(4096, budget.outputReserve)).inputTokens;
  return { ...budget, estimatedWindow: initial.estimatedWindow, preferred, maxRequiredInput };
}

// 保留原输入预算。只在消息选定后将空余空间用于输出，服务端要求缩窗后不再扩展。
function teamRequest(budget, messages, used = estimateMessagesTokens(messages, budget), reduced = false) {
  if (used > budget.maxRequiredInput) throw contextBudgetError(used, budget.maxRequiredInput);
  const available = budget.contextWindow - budget.safetyReserve - used;
  const maxTokens = Math.min(available, reduced ? budget.outputReserve : budget.preferred);
  return { messages, maxTokens, __baseMaxTokens: Math.min(maxTokens, budget.outputReserve) };
}

module.exports = { teamBudget, teamRequest, TEAM_OUTPUT_LIMIT, DIRECT_TIMEOUT_MS };

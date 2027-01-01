'use strict';

const { resolveContextBudget } = require('./context-budget');
const { prepareToolContext } = require('./tool-context');

const OVERFLOW_CODES = new Set([
  'context_length_exceeded', 'context_window_exceeded', 'prompt_too_long', 'input_too_long'
]);

function isContextOverflowError(error) {
  if (!error || error.name === 'AbortError' || error.code === 'CHAT_ABORTED') return false;
  const status = Number(error.status || error.statusCode || 0);
  if (![0, 400, 413, 422, 502].includes(status)) return false;
  const code = String(error.upstreamCode || error.code || '').toLowerCase();
  if (OVERFLOW_CODES.has(code)) return true;
  const message = String(error.message || '');
  return /context_length_exceeded|maximum context length|context (?:length|window) (?:is )?exceeded|(?:prompt|input) is too long|input token count .*exceeds|上下文(?:长度|窗口)?(?:已)?超(?:限|出|过)|输入(?:长度|令牌数)超过/i.test(message);
}

// 只从本轮原始记录重新选取消息，不解析或执行工具，也不对已压缩的副本二次裁剪。
function recoverToolContext(input, prepared, error) {
  if (!isContextOverflowError(error) || error.partialContent || error.partialReasoning) return null;
  const used = prepared.diagnostics.estimatedTokens;
  const budget = input.budget ?? resolveContextBudget(input.config, { maxTokens: input.maxTokens });
  const inputTokens = Math.floor(Math.min(used, budget.inputTokens) * 0.75);
  if (inputTokens < 1) return null;
  try {
    const reduced = prepareToolContext({ ...input, budget: { ...budget, inputTokens } });
    return reduced.diagnostics.estimatedTokens < used ? reduced : null;
  } catch (cause) {
    if (cause.code === 'CONTEXT_BUDGET_EXCEEDED') return null;
    throw cause;
  }
}

module.exports = { isContextOverflowError, recoverToolContext };

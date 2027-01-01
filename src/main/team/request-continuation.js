'use strict';

const { DEFAULT_CONTEXT_WINDOW, estimateMessagesTokens, fitText } = require('../services/context-budget');
const { isContextOverflowError } = require('../services/context-recovery');
const { normalizeUsage } = require('../services/usage-store');
const { requireModelContent } = require('../permissions/tool-chat-loop');
const { teamBudget, teamRequest } = require('./request-budget');

const MAX_CONTINUATIONS = 2;
const continueText = { role: 'user', content:
  '上一段正文达到输出上限。请直接接着末尾写完剩余内容，不要重复、重写、加前言或调用工具。已有内容会由客户端拼接。' };

function plainText(text) {
  return typeof text === 'string' && text.trim() && !/<<<|MA_TOOL_CALL/i.test(text)
    && !'<<<MA_TOOL_CALL'.startsWith(text.trimStart());
}

// 只消除足够长且逐字相同的重复边界，不改标点、缩进或换行。
function appendText(prefix, text) {
  if (!plainText(text)) return prefix;
  if (!prefix) return text;
  if (prefix.endsWith(text)) return prefix;
  if (text.startsWith(prefix)) return text;
  const tail = prefix.slice(-1024);
  const first = text.slice(0, 16);
  const match = tail.lastIndexOf(first);
  if (first.length === 16 && match >= 0 && text.startsWith(tail.slice(match))) {
    return prefix + text.slice(tail.length - match);
  }
  return prefix + text;
}

function rejectedLimit(error) {
  return [400, 422].includes(error?.status) && !error.usage && !error.partialContent && !error.partialReasoning
    && (isContextOverflowError(error) || /max[_ -]?(?:output[_ -]?|completion[_ -]?)?tokens|输出 token/i.test(error.message));
}

function nextSegment(budget, messages, prefix) {
  const prior = { role: 'assistant', content: '' };
  const input = [...messages, prior, continueText];
  // 只精简发回模型的草稿副本。原任务、约束、观察结果和本地已生成的正文均保留。
  const room = budget.maxRequiredInput - estimateMessagesTokens(input, budget);
  prior.content = fitText(prefix, room);
  if (!prior.content || !prior.content.endsWith(prefix.slice(-64))) return null;
  return teamRequest(budget, input);
}

// 每个物理请求经原计量入口独立预占、结算。规划、咨询和复核需要完整响应，不能拼接。
async function callTeamApi(send, config, payload, handlers) {
  const { signal, __usageMeta: meta } = payload;
  const canContinue = ['work', 'rework', 'summary'].includes(meta?.phase) || meta?.source === 'agent-chat';
  const deadline = Date.now() + payload.timeoutMs;
  let request = payload;
  let budget = teamBudget(config, request.maxTokens);
  let prefix = '';
  let continuations = 0;
  for (;;) {
    signal?.throwIfAborted();
    const current = request;
    const callbacks = handlers?.onDelta ? { ...handlers, onDelta(delta, full) {
      if (request === current) handlers.onDelta(delta, prefix ? appendText(prefix, full) : full);
    } } : handlers;
    try {
      const result = await send(config, request, callbacks);
      if (!prefix) return result;
      const content = appendText(prefix, requireModelContent(result, signal));
      if (content === prefix) {
        throw new Error('续写包含工具指令或重复正文，已停止。');
      }
      return { ...result, content };
    } catch (error) {
      if (prefix) error.partialContent = appendText(prefix, error.partialContent);
      if (signal?.aborted) throw error;
      if (rejectedLimit(error)) {
        if (!budget.estimatedWindow && request === payload) throw error;
        const limit = Math.min(Math.floor(request.maxTokens / 2), DEFAULT_CONTEXT_WINDOW / 2);
        if (!budget.estimatedWindow || !limit) {
          throw Object.assign(new Error(`模型「${config.model}」仍拒绝本次输入或 ${request.maxTokens} Token 输出上限，请核实模型窗口与输出配置。`),
            { code: 'CONTEXT_BUDGET_EXCEEDED' });
        }
        budget = teamBudget({ ...config, contextWindow: DEFAULT_CONTEXT_WINDOW }, limit);
        const smaller = teamRequest(budget, request.messages);
        request = { ...payload, ...smaller, __baseMaxTokens: Math.min(smaller.__baseMaxTokens, request.__baseMaxTokens) };
      } else {
        if (!canContinue || error.code !== 'OUTPUT_EXHAUSTED' || !plainText(error.partialContent)
            || error.partialContent === prefix || continuations >= MAX_CONTINUATIONS) throw error;
        if (error.outputLimit) {
          const usage = normalizeUsage(error.usage || {});
          if (!usage.inputTokens || !usage.outputTokens) throw error;
        }
        prefix = error.partialContent;
        const next = nextSegment(budget, payload.messages, prefix);
        if (!next) throw error;
        request = { ...payload, ...next };
        continuations++;
      }
      request.timeoutMs = deadline - Date.now();
      if (request.timeoutMs <= 0) throw error;
    }
  }
}

module.exports = { callTeamApi };

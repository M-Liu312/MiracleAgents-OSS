'use strict';

const { directChat, streamChat } = require('../adapters/model-direct');
const { randomUUID } = require('node:crypto');

function createMeteredModelClient({ usageStore, resolvePricing, directImpl = directChat, streamImpl = streamChat }) {
  const wrap = (impl, defaultSource) => async (config, input = {}, handlers) => {
    const { __usageMeta, __baseMaxTokens, ...payload } = input;
    const meta = { source: defaultSource, ...__usageMeta };
    payload.__schedulerSource = meta.source;
    const notifyUsage = () => {
      try {
        meta.onUsageChange?.();
      } catch (error) {
        // 展示失败不能使已经计费的请求被当作模型故障再次发送。
        console.warn('[model-meter] 用量视图更新失败', error?.code || error?.name);
      }
    };

    function settle(current, pricing, result, failure, callId) {
      const usage = result?.usage || failure?.usage;
      if (!usageStore || (!result && !usage)) return;
      const model = result?.model || failure?.model || current.model || 'unknown';
      const actual = model === current.model ? pricing : resolvePricing?.(current.providerId, model);
      usageStore.record({
        id: callId, attemptId: meta.attemptId, attemptNo: meta.attemptNo,
        providerId: current.providerId || 'unknown',
        providerLabel: current.providerLabel || '',
        ...(current.protocol === 'codex-native' && { reasoningEffort: result?.reasoningEffort ?? current.requestedReasoningEffort }),
        model, source: meta.source, conversationId: meta.conversationId,
        runId: meta.runId, taskId: meta.taskId,
        phase: meta.phase, agentId: meta.agentId, agentName: meta.agentName, stepIndex: meta.stepIndex,
        usage, pricing: actual || pricing
      });
    }

    // 在调度放行之后、物理请求发出之前同步预占。每次重试独立结算。
    async function attempt(current, request, send) {
      const pricing = resolvePricing?.(current.providerId, current.model);
      const callId = meta.source === 'team-run' || meta.source === 'automation' ? 'call-' + randomUUID() : undefined;
      const reservation = callId ? { ...meta, callId } : meta;
      let hold;
      try {
        hold = usageStore?.reserve?.(current, request, pricing, reservation);
      } catch (error) {
        // 扩展额度预占不足时，发送前按基础额度重新核算。两次核算都受同一硬上限约束。
        if (error.code !== 'MODEL_BUDGET_EXCEEDED' || !Number.isSafeInteger(__baseMaxTokens)
            || __baseMaxTokens <= 0 || __baseMaxTokens >= request.maxTokens) throw error;
        hold = usageStore.reserve(current, { ...request, maxTokens: __baseMaxTokens }, pricing, reservation);
      }
      let result;
      let failure;
      try {
        if (hold) notifyUsage();
        result = await send(hold ? { ...request, maxTokens: hold.maxTokens } : request);
        return result;
      } catch (error) {
        failure = error;
        if (error?.code === 'OUTPUT_EXHAUSTED' && hold && __baseMaxTokens) error.outputLimit = hold.maxTokens;
        throw error;
      } finally {
        hold?.release();
        try {
          settle(current, pricing, result, failure, callId);
        } finally {
          notifyUsage();
        }
      }
    }

    if (impl === directChat) return directChat(config, payload, attempt);
    if (impl === streamChat) return streamChat(config, payload, handlers, attempt);
    return attempt(config, payload, request => impl(config, request, handlers));
  };

  return { directChat: wrap(directImpl, 'direct'), streamChat: wrap(streamImpl, 'stream') };
}

module.exports = { createMeteredModelClient };

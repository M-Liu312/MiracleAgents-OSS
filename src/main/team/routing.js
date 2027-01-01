'use strict';

function capability(value) {
  return ['routine', 'standard', 'advanced'].includes(value) ? value : 'standard';
}

// 记录执行时的公开配置，避免历史任务随成员设置变化。
function configuredRoute(agent, config, override) {
  const reason = override?.model || override?.providerId ? '使用本次指定模型'
    : agent.model ? '使用成员指定模型' : agent.providerId ? '跟随供应商默认模型' : '跟随全局默认模型';
  return {
    id: agent.id, model: config.model, provider: config.providerLabel || config.providerId || '',
    ...(config.protocol === 'codex-native' && config.requestedReasoningEffort && { codexEffort: config.requestedReasoningEffort }),
    capability: capability(agent.capability), reason, originalAgentId: agent.id, referenceCost: null
  };
}

module.exports = { capability, configuredRoute };

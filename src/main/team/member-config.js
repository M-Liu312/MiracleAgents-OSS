'use strict';

const codex = require('../adapters/codex-native');

function codexBinding(name, model, effort) {
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error(`成员「${name}」尚未选择 codex 模型，请在成员设置中选择。`);
  }
  if (effort != null && effort !== '' && !codex.validEffort(effort)) {
    throw new Error(`成员「${name}」的 codex 推理强度无效，请重新选择。`);
  }
  return { model: model.trim(), codexEffort: effort || null };
}

function memberSelection(input, current) {
  const providerId = String(input.providerId ?? current?.providerId ?? '').trim();
  const previous = providerId === (current?.providerId || '') ? current : null;
  const model = input.model ?? previous?.model ?? '';
  if (providerId === codex.PROVIDER) {
    const effort = input.codexEffort !== undefined ? input.codexEffort
      : model === previous?.model ? previous.codexEffort : null;
    return {
      providerId, reasoningEffort: '',
      ...codexBinding(input.name || current?.name || '新成员', model, effort)
    };
  }
  return {
    providerId, model: String(model).trim(),
    reasoningEffort: String(input.reasoningEffort ?? previous?.reasoningEffort ?? '').trim(),
    ...(current?.providerId === codex.PROVIDER && { codexEffort: null })
  };
}

function resolveAgentConfig(agent, override, getConfig, resolveConfig) {
  const name = agent.name || agent.id;
  if (agent.providerId === codex.PROVIDER) {
    const { model, codexEffort } = codexBinding(name, agent.model, agent.codexEffort);
    if ((override?.providerId && override.providerId !== codex.PROVIDER)
        || (override?.model && override.model !== model) || override?.reasoningEffort
        || (override?.codexEffort && override.codexEffort !== codexEffort)) {
      throw new Error(`成员「${name}」已绑定 codex，不能覆盖模型或推理强度，请在成员设置中修改。`);
    }
    return {
      providerId: codex.PROVIDER, providerLabel: 'codex', protocol: codex.PROVIDER, model,
      ...(codexEffort && { requestedReasoningEffort: codexEffort })
    };
  }
  if (override?.providerId === codex.PROVIDER || override?.codexEffort) {
    throw new Error(`成员「${name}」尚未绑定 codex，请在成员设置中选择模型。`);
  }
  const globalConfig = getConfig();
  const providerId = override?.providerId || agent.providerId || globalConfig.providerId;
  const changedProvider = override?.providerId && override.providerId !== (agent.providerId || globalConfig.providerId);
  const model = override?.model || (!changedProvider && agent.model) || undefined;
  const reasoningEffort = override?.reasoningEffort || (!changedProvider && agent.reasoningEffort) || undefined;
  if (!agent.providerId && !override?.providerId && !model && !reasoningEffort) return globalConfig;

  const config = resolveConfig
    ? resolveConfig({ providerId, model, reasoningEffort })
    : { ...globalConfig, model: model || globalConfig.model, reasoningEffort: reasoningEffort || globalConfig.reasoningEffort };
  if ((providerId && config.providerId !== providerId) || (model && config.model !== model)) {
    throw new Error(`成员「${name}」指定的供应商或模型不可用，请在成员设置中重新选择。`);
  }
  return config;
}

module.exports = { memberSelection, resolveAgentConfig };

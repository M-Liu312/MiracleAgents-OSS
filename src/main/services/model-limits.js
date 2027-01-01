'use strict';

function tokenLimit(value) {
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function manualLimits(input) {
  const limits = {};
  for (const key of ['contextWindow', 'maxOutputTokens']) {
    if (input?.[key] == null || input[key] === '') continue;
    const value = tokenLimit(input[key]);
    if (!value) throw new Error('上下文窗口和输出上限必须是正整数。');
    limits[key] = value;
  }
  return limits;
}

function mergeDiscoveredModels(previous, entries) {
  const existing = new Map(previous.map(item => [item.id, item]));
  const models = new Map();
  for (const entry of entries) {
    const raw = typeof entry === 'string' ? { id: entry } : entry;
    const name = raw?.id || raw?.name || raw?.model;
    if (typeof name !== 'string') continue;
    const id = name.trim().replace(/^models\//, '');
    if (!id || models.has(id)) continue;
    const discoveredLimits = {
      contextWindow: tokenLimit(raw.context_window ?? raw.contextWindow ?? raw.context_length),
      maxOutputTokens: tokenLimit(raw.max_output_tokens ?? raw.maxOutputTokens ?? raw.outputTokenLimit),
      maxInputTokens: tokenLimit(raw.inputTokenLimit ?? raw.max_input_tokens)
    };
    models.set(id, { ...existing.get(id), id, discoveredLimits });
  }
  // 手动配置的模型可能未出现在网关的列表中。
  const ids = [...models.keys()];
  for (const item of existing.values()) {
    if (!models.has(item.id) && (item.manualPricing || Object.keys(item.limits || {}).length)) {
      models.set(item.id, { ...item, discoveredLimits: undefined });
    }
  }
  return { models: [...models.values()], ids };
}

function resolveModelLimits(model) {
  const manual = model?.limits;
  const remote = model?.discoveredLimits;
  const manualWindow = tokenLimit(manual?.contextWindow);
  const contextWindow = manualWindow || tokenLimit(remote?.contextWindow);
  return {
    contextWindow,
    maxInputTokens: manualWindow ? undefined : tokenLimit(remote?.maxInputTokens),
    maxOutputTokens: tokenLimit(manual?.maxOutputTokens) || tokenLimit(remote?.maxOutputTokens),
    windowSource: manualWindow ? 'manual' : contextWindow ? 'provider' : 'estimated'
  };
}

module.exports = { manualLimits, mergeDiscoveredModels, resolveModelLimits };

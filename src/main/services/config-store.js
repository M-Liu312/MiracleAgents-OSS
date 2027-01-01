'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { app, safeStorage } = require('electron');
const { createProfileStorage } = require('./profile-storage');
const { PROVIDER_DEFS, getProviderDef } = require('./model-catalog');

const { manualLimits, mergeDiscoveredModels, resolveModelLimits } = require('./model-limits');

const SECRET_KEYS = new Set(['apiKey']);
const EFFORTS = new Set(['low', 'medium', 'high', 'max']);
const PRICE_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite'];

function manualPrices(prices) {
  if (prices === null) return undefined;
  if (!prices || !Object.hasOwn(prices, 'input') || !Object.hasOwn(prices, 'output')
      || Object.keys(prices).some(key => !PRICE_KEYS.includes(key))) {
    throw new Error('请填写输入和输出单价。');
  }
  for (const value of Object.values(prices)) {
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER
        || Number(value.toFixed(8)) !== value) throw new Error('单价应为非负数，最多 8 位小数。');
  }
  return { ...prices };
}

function cloneModels(models = []) {
  return models
    .map(item => {
      if (typeof item === 'string') return { id: item };
      if (!item || typeof item.id !== 'string') return null;
      return { ...item, id: item.id.trim() };
    })
    .filter(Boolean);
}

function defaultProviders() {
  return Object.fromEntries(PROVIDER_DEFS.map(def => [def.id, {
    id: def.id,
    label: def.label,
    kind: def.kind,
    protocol: def.protocol,
    baseUrl: def.baseUrl,
    reasoningSupported: Boolean(def.reasoning),
    enabled: true,
    selectedModel: def.models[0]?.id || '',
    reasoningEffort: 'medium',
    models: def.models.map(item => ({ ...item })),
    availableModelIds: [],
    updatedAt: null
  }]));
}

class ConfigStore {
  constructor(userData = app.getPath('userData'), storage = createProfileStorage(safeStorage, userData)) {
    this.filePath = path.join(userData, 'ma-ng-settings.json');
    this.storage = storage;
    this.revision = 0;
    this.data = {
      version: 2,
      activeProviderId: 'openai-fan',
      providers: defaultProviders(),
      model: {
        providerLabel: '',
        baseUrl: '',
        model: '',
        reasoningEffort: 'medium',
        apiKeyConfigured: false
      },
      ui: {
        sidebarPinned: true,
        sidebarWidth: 292,
        inspectorOpen: true
      },
      secrets: {}
    };
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const defaults = defaultProviders();
      const storedProviders = raw.providers && typeof raw.providers === 'object' ? raw.providers : {};
      const providers = { ...defaults };

      for (const [id, fallback] of Object.entries(defaults)) {
        const stored = storedProviders[id] || {};
        providers[id] = {
          ...fallback,
          ...stored,
          models: cloneModels(stored.models?.length ? stored.models : fallback.models),
          availableModelIds: Array.isArray(stored.availableModelIds) ? stored.availableModelIds.map(String) : [],
          reasoningSupported: fallback.reasoningSupported,
          updatedAt: stored.updatedAt || null
        };
      }

      for (const [id, stored] of Object.entries(storedProviders)) {
        if (providers[id] || !stored || typeof stored !== 'object') continue;
        providers[id] = {
          id,
          label: stored.label || id,
          kind: stored.kind || 'custom',
          protocol: stored.protocol || 'chat',
          baseUrl: stored.baseUrl || '',
          reasoningSupported: Boolean(stored.reasoningSupported),
          enabled: stored.enabled !== false,
          selectedModel: stored.selectedModel || '',
          reasoningEffort: EFFORTS.has(stored.reasoningEffort) ? stored.reasoningEffort : 'medium',
          models: cloneModels(stored.models),
          availableModelIds: Array.isArray(stored.availableModelIds) ? stored.availableModelIds.map(String) : [],
          updatedAt: stored.updatedAt || null
        };
      }

      let activeProviderId = raw.activeProviderId;
      if (!providers[activeProviderId]) {
        activeProviderId = providers['openai-fan']?.enabled ? 'openai-fan' : Object.keys(providers)[0];
      }

      this.data = {
        ...this.data,
        ...raw,
        activeProviderId,
        providers,
        model: { ...this.data.model, ...(raw.model || {}) },
        ui: { ...this.data.ui, ...(raw.ui || {}) },
        secrets: raw.secrets || {}
      };

      this.migrateLegacyModelIfNeeded();
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(this.filePath, backup); } catch {}
      console.error('[config-store] 配置读取失败，已备份:', error.message);
    }
  }

  migrateLegacyModelIfNeeded() {
    const legacy = this.data.model;
    if (!legacy?.baseUrl || !legacy?.model || this.data.providers['legacy-custom']) return;
    const id = 'legacy-custom';
    this.data.providers[id] = {
      id,
      label: legacy.providerLabel || '自定义 OpenAI 兼容服务',
      kind: 'custom',
      protocol: 'chat',
      baseUrl: legacy.baseUrl,
      reasoningSupported: true,
      enabled: true,
      selectedModel: legacy.model,
      reasoningEffort: legacy.reasoningEffort || 'medium',
      models: [{ id: legacy.model }],
      updatedAt: new Date().toISOString()
    };
    if (this.data.secrets.apiKey) {
      this.data.secrets[`providerKey:${id}`] = this.data.secrets.apiKey;
    }
    if (!this.data.activeProviderId || this.data.activeProviderId === 'openai-fan') {
      this.data.activeProviderId = id;
    }
    this.save();
  }

  save(next = this.data) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600, flush: true });
    fs.renameSync(tmp, this.filePath);
    this.data = next;
    this.revision++;
  }

  getSecret(name) {
    const encrypted = this.data.secrets?.[name];
    if (!encrypted) return '';
    try {
      return this.storage.decryptConfig(Buffer.from(encrypted, 'base64'));
    } catch {
      return '';
    }
  }

  providerCredential(providerId) {
    const name = `providerKey:${providerId}`;
    const legacy = providerId === 'legacy-custom' && !this.data.secrets[name];
    const key = legacy ? 'apiKey' : name;
    const apiKey = this.getSecret(key);
    return { apiKey, apiKeyUnavailable: Boolean(this.data.secrets[key] && !apiKey) };
  }

  getPublicProvider(provider) {
    const def = getProviderDef(provider.id);
    const { apiKey, apiKeyUnavailable } = this.providerCredential(provider.id);
    return {
      ...provider,
      models: ConfigStore.mergeProviderModels(provider),
      apiKeyConfigured: Boolean(apiKey),
      apiKeyUnavailable,
      effortOptions: provider.reasoningSupported ? ['low', 'medium', 'high', 'max'] : [],
      docsHint: def?.label || ''
    };
  }

  static catalogModels(provider) {
    const def = getProviderDef(provider.id);
    const byId = new Map();
    for (const item of def?.models || []) byId.set(item.id, { ...item });
    for (const item of provider.models || []) {
      const existing = byId.get(item.id) || { id: item.id };
      byId.set(item.id, { ...existing, ...item });
    }
    return [...byId.values()];
  }

  static mergeProviderModels(provider) {
    return this.catalogModels(provider).map(model => {
      if (!model.manualPricing) return model;
      // 自定义单价是独立报价。未填写的缓存价格按普通输入计费。
      const { input, output, cacheRead, cacheWrite } = model.manualPricing;
      return { ...model, input, output, cacheRead, cacheWrite };
    });
  }

  setModelPricing({ providerId, modelId, baseUrl, protocol, prices } = {}) {
    const provider = Object.hasOwn(this.data.providers, providerId) && this.data.providers[providerId];
    if (!provider || provider.baseUrl !== baseUrl || provider.protocol !== protocol) {
      throw new Error('供应商连接已变化，请重新打开单价设置。');
    }
    if (typeof modelId !== 'string' || !modelId.trim() || modelId !== modelId.trim()) throw new Error('模型 ID 无效。');
    const manualPricing = manualPrices(prices);
    const models = cloneModels(provider.models);
    let model = models.find(item => item.id === modelId);
    if (!model) {
      model = { id: modelId };
      models.push(model);
    }
    if (manualPricing) model.manualPricing = manualPricing;
    else delete model.manualPricing;
    const updated = { ...provider, models, updatedAt: new Date().toISOString() };
    this.save({ ...this.data, providers: { ...this.data.providers, [providerId]: updated } });
    return this.getPublic();
  }

  getPublic() {
    const active = this.getActiveProvider();
    const providers = Object.values(this.data.providers)
      .sort((a, b) => (getProviderDef(a.id) ? 0 : 1) - (getProviderDef(b.id) ? 0 : 1) || a.label.localeCompare(b.label, 'zh-CN'))
      .map(item => this.getPublicProvider(item));
    return {
      version: this.data.version,
      activeProviderId: this.data.activeProviderId,
      providers,
      model: {
        ...this.data.model,
        apiKeyConfigured: active ? providers.some(item => item.id === active.id && item.apiKeyConfigured) : Boolean(this.getSecret('apiKey'))
      },
      ui: { ...this.data.ui },
      path: this.filePath
    };
  }

  getActiveProvider() {
    return this.data.providers[this.data.activeProviderId] || Object.values(this.data.providers)[0] || null;
  }

  async commitSettings(next, name, apiKey) {
    if (typeof apiKey === 'string' && apiKey.trim()) {
      const revision = this.revision;
      const encrypted = await this.storage.encryptConfig(apiKey.trim());
      if (revision !== this.revision) throw new Error('等待加密期间配置已变更，请检查后重新保存。');
      next.secrets = { ...next.secrets, [name]: encrypted.toString('base64') };
    } else if (apiKey === '') {
      next.secrets = { ...next.secrets };
      delete next.secrets[name];
    }
    this.save(next);
    return this.getPublic();
  }

  update(patch = {}) {
    const next = { ...this.data };
    if (patch.ui) next.ui = { ...next.ui, ...patch.ui };
    if (patch.activeProviderId && this.data.providers[patch.activeProviderId]) {
      next.activeProviderId = patch.activeProviderId;
    }
    if (patch.model) {
      const { apiKey, ...model } = patch.model;
      next.model = { ...this.data.model, ...model };
      if (typeof apiKey === 'string' && (apiKey === '' || apiKey.trim())) next.model.apiKeyConfigured = Boolean(apiKey);
    }
    return this.commitSettings(next, 'apiKey', patch.model?.apiKey);
  }

  setActiveProvider(providerId) {
    if (!this.data.providers[providerId]) throw new Error('供应商不存在。');
    this.data.activeProviderId = providerId;
    this.save();
    return this.getPublic();
  }

  saveProvider(input = {}) {
    const id = String(input.id || '').trim();
    if (!id || !/^[a-z0-9][a-z0-9-_]*$/i.test(id)) throw new Error('供应商 ID 只能包含字母、数字、- 和 _。');
    const baseUrl = String(input.baseUrl || '').trim().replace(/\/+$/, '');
    if (!baseUrl) throw new Error('请填写 API Base URL。');

    const def = getProviderDef(id);
    const existing = this.data.providers[id] || {
      id,
      kind: 'custom',
      protocol: 'chat',
      models: []
    };
    const selectedModel = String(input.selectedModel || existing.selectedModel || '').trim();
    const models = cloneModels(input.models ?? existing.models ?? (selectedModel ? [selectedModel] : []));
    if (selectedModel && !models.some(item => item.id === selectedModel)) models.unshift({ id: selectedModel });

    const protocol = ['chat', 'responses', 'gemini'].includes(input.protocol)
      ? input.protocol : (existing.protocol || def?.protocol || 'chat');
    const changed = baseUrl !== existing.baseUrl || protocol !== existing.protocol;
    if (changed) {
      for (const item of models) {
        delete item.discoveredLimits;
        delete item.limits;
        delete item.manualPricing;
      }
    }
    if (input.limits !== undefined && selectedModel) {
      models.find(item => item.id === selectedModel).limits = manualLimits(input.limits);
    }
    const provider = {
      ...existing,
      label: String(input.label || existing.label || id).trim(),
      kind: input.kind || existing.kind || def?.kind || 'custom',
      protocol,
      availableModelIds: changed ? [] : existing.availableModelIds,
      baseUrl,
      reasoningSupported: typeof input.reasoningSupported === 'boolean'
        ? input.reasoningSupported
        : (existing.reasoningSupported ?? def?.reasoning ?? false),
      enabled: input.enabled !== false,
      selectedModel,
      reasoningEffort: EFFORTS.has(input.reasoningEffort) ? input.reasoningEffort : (existing.reasoningEffort || 'medium'),
      models,
      updatedAt: new Date().toISOString()
    };

    return this.commitSettings({
      ...this.data,
      providers: { ...this.data.providers, [id]: provider },
      activeProviderId: input.makeActive || !this.data.activeProviderId ? id : this.data.activeProviderId
    }, `providerKey:${id}`, input.apiKey);
  }

  updateProviderRuntime(providerId, patch = {}) {
    const provider = this.data.providers[providerId];
    if (!provider) throw new Error('供应商不存在。');
    if (patch.selectedModel !== undefined) provider.selectedModel = String(patch.selectedModel).trim();
    if (EFFORTS.has(patch.reasoningEffort)) provider.reasoningEffort = patch.reasoningEffort;
    if (typeof patch.enabled === 'boolean') provider.enabled = patch.enabled;
    if (Array.isArray(patch.models)) provider.models = cloneModels(patch.models);
    provider.updatedAt = new Date().toISOString();
    this.save();
    return this.getPublic();
  }

  setProviderFetchedModels(providerId, entries = []) {
    const provider = this.data.providers[providerId];
    if (!provider) throw new Error('供应商不存在。');
    const { models, ids } = mergeDiscoveredModels(ConfigStore.catalogModels(provider), entries);
    provider.models = models;
    provider.availableModelIds = ids;
    if (!models.some(item => item.id === provider.selectedModel)) {
      provider.selectedModel = ids[0] || provider.selectedModel || '';
    }
    provider.updatedAt = new Date().toISOString();
    this.save();
    return this.getPublicProvider(provider);
  }

  resolveRequestConfig(override = {}) {
    const requestedId = override.providerId || this.data.activeProviderId;
    const provider = this.data.providers[requestedId] || this.getActiveProvider();

    if (!provider) {
      return {
        ...this.data.model,
        providerId: 'legacy',
        protocol: 'chat',
        reasoningSupported: true,
        reasoningEffort: override.reasoningEffort || this.data.model.reasoningEffort || 'medium',
        apiKey: this.getSecret('apiKey')
      };
    }

    const def = getProviderDef(provider.id);
    const requestedEffort = EFFORTS.has(override.reasoningEffort)
      ? override.reasoningEffort
      : (provider.reasoningEffort || 'medium');
    const supportsReasoning = Boolean(provider.reasoningSupported ?? def?.reasoning);
    const mappedEffort = supportsReasoning
      ? (def?.effortMap?.[requestedEffort] || requestedEffort)
      : null;

    const model = override.model || provider.selectedModel || provider.models?.[0]?.id || '';
    const entry = ConfigStore.mergeProviderModels(provider).find(item => item.id === model);
    return {
      providerId: provider.id,
      providerLabel: provider.label,
      kind: provider.kind,
      protocol: provider.protocol || 'chat',
      baseUrl: provider.baseUrl,
      model,
      ...resolveModelLimits(entry),
      reasoningEffort: mappedEffort,
      requestedReasoningEffort: requestedEffort,
      reasoningSupported: supportsReasoning,
      ...this.providerCredential(provider.id)
    };
  }

  getModelPricing(providerId, modelId) {
    const provider = this.data.providers[providerId];
    if (!provider || !modelId) return null;
    return ConfigStore.mergeProviderModels(provider).find(item => item.id === modelId) || null;
  }

  getModelRequestConfig() {
    return this.resolveRequestConfig();
  }
}

module.exports = { ConfigStore, SECRET_KEYS, EFFORTS };

'use strict';

// 价格单位：元 / 百万 Tokens。
// 示例价格仅用于配置参考，使用前请按实际服务商报价核实。
const OPENAI_COMPATIBLE_MODELS = [
  { id: 'gpt-5.6-sol', input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  { id: 'gpt-5.6-terra', input: 10, output: 60, cacheRead: 1, cacheWrite: 12.5 },
  { id: 'gpt-6-astra', input: 5, output: 25, cacheRead: 1, cacheWrite: 6.25 },
  { id: 'gpt-6-sol', input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  { id: 'gpt-6.1-sol', input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  { id: 'gpt-6.1-terra', input: 0.5, output: 2.5, cacheRead: 0.025, cacheWrite: 0.625 },
  { id: 'gpt-6.2-astra', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  { id: 'gpt-6.2-sol', input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 },
  { id: 'gpt-6.3-astra', input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }
];

const PROVIDER_DEFS = [
  {
    // 该 ID 为历史兼容 ID；alpha.8 起默认承载 OpenAI 官方直连，避免既有 Agent 绑定迁移。
    id: 'openai-fan',
    label: 'OpenAI 官方直连',
    kind: 'openai',
    protocol: 'responses',
    baseUrl: 'https://api.openai.com/v1',
    keyEnv: 'OPENAI_API_KEY',
    reasoning: true,
    models: OPENAI_COMPATIBLE_MODELS
  },
  {
    id: 'openai-relay',
    label: 'OpenAI / Codex 中转站（Custom gateway）',
    kind: 'openai',
    protocol: 'responses',
    baseUrl: 'https://gateway.example.invalid/v1',
    keyEnv: 'GPT_ASTRA_API_KEY',
    reasoning: true,
    models: OPENAI_COMPATIBLE_MODELS
  },
  {
    id: 'deepseek-fan',
    label: 'DeepSeek',
    kind: 'deepseek',
    protocol: 'chat',
    baseUrl: 'https://gateway.example.invalid/v1',
    keyEnv: 'MA_KEY_DEEPSEEK',
    reasoning: false,
    models: [
      { id: 'deepseek-flash', input: 0.4, output: 1.6, cacheRead: 0.008 },
      { id: 'deepseek-v4-flash', input: 0.5, output: 2, cacheRead: 0.01 },
      { id: 'deepseek-v4-pro', input: 2.25, output: 6.75, cacheRead: 0.075 }
    ]
  },
  {
    id: 'hunyuan-fan',
    label: '腾讯混元',
    kind: 'hunyuan',
    protocol: 'chat',
    baseUrl: 'https://gateway.example.invalid/v1',
    keyEnv: 'MA_KEY_HUNYUAN',
    reasoning: false,
    models: [
      { id: 'hy4', input: 3, output: 9, cacheRead: 0.15 },
      { id: 'hy4.1-flash', input: 0.25, output: 1, cacheRead: 0.01 }
    ]
  },
  {
    id: 'gemini-fan',
    label: 'Gemini',
    kind: 'gemini',
    protocol: 'gemini',
    baseUrl: 'https://gateway.example.invalid',
    keyEnv: 'MA_KEY_GEMINI',
    reasoning: false,
    models: [
      { id: 'gemini-3-flash-preview', input: 1.5, output: 9 },
      { id: 'gemini-3.5-flash', input: 4.5, output: 27, cacheRead: 0.45 },
      { id: 'gemini-3.6-flash', input: 2.25, output: 11.25, cacheRead: 0.225 },
      { id: 'gemini-3.7-flash', input: 2.25, output: 11.25, cacheRead: 0.225 },
      { id: 'gemini-3.8-flash', input: 1.125, output: 5.625, cacheRead: 0.113 },
      { id: 'gemini-4-argon', input: 12, output: 60, cacheRead: 0.6 },
      { id: 'gemini-4-carbon', input: 6, output: 30, cacheRead: 0.3 },
      { id: 'gemini-4-hydrogen', input: 2.25, output: 11.25, cacheRead: 0.113 },
      { id: 'gemini-4-neon', input: 4.5, output: 22.5, cacheRead: 0.225 }
    ]
  },
  {
    id: 'kimi-fan',
    label: 'Kimi',
    kind: 'kimi',
    protocol: 'responses',
    baseUrl: 'https://gateway.example.invalid/v1',
    keyEnv: 'MA_KEY_KIMI',
    reasoning: true,
    effortMap: { low: 'low', medium: 'high', high: 'high', max: 'max' },
    models: [
      { id: 'kimi-k3' },
      { id: 'kimi-k2.6' },
      { id: 'kimi-k2.7-code' },
      { id: 'kimi-k3.1-pro' },
      { id: 'kimi-k3.1-pro-highspeed' }
    ]
  }
];

const CATALOG_BY_PROVIDER = Object.fromEntries(PROVIDER_DEFS.map(item => [item.id, item]));

function getProviderDef(id) {
  return CATALOG_BY_PROVIDER[id] || null;
}

function getCatalogModel(providerId, modelId) {
  return getProviderDef(providerId)?.models.find(item => item.id === modelId) || null;
}

module.exports = { PROVIDER_DEFS, CATALOG_BY_PROVIDER, getProviderDef, getCatalogModel };

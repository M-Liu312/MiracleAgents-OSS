'use strict';

// 一次性本机配置脚本：从环境变量读取 Key，通过 Electron safeStorage 写入用户数据目录。
// 不把 Key 写入源码、日志或安装包。
const path = require('node:path');
const { app } = require('electron');
app.setPath('userData', path.join(app.getPath('appData'), 'MiracleAgents NG'));
const { ConfigStore } = require('../src/main/services/config-store');
const { PROVIDER_DEFS } = require('../src/main/services/model-catalog');
const { listModels, directChat } = require('../src/main/adapters/model-direct');

function brief(text, length = 80) {
  return String(text || '').replace(/\s+/g, ' ').slice(0, length);
}

app.whenReady().then(async () => {
  const store = new ConfigStore();
  const summary = [];

  for (const def of PROVIDER_DEFS) {
    const apiKey = process.env[def.keyEnv] || '';
    if (apiKey) {
      await store.saveProvider({
        id: def.id,
        label: def.label,
        kind: def.kind,
        protocol: def.protocol,
        baseUrl: def.baseUrl,
        reasoningSupported: Boolean(def.reasoning),
        selectedModel: def.models[0]?.id || '',
        reasoningEffort: 'medium',
        apiKey,
        makeActive: def.id === 'openai-fan'
      });
      console.log(`SAVED ${def.id}`);
    }

    if (!store.providerCredential(def.id).apiKey) {
      summary.push({ id: def.id, key: false, models: 0, chat: 'skipped' });
      continue;
    }

    let modelCount = 0;
    let config = store.resolveRequestConfig({ providerId: def.id });
    try {
      const entries = await listModels(config);
      const models = store.setProviderFetchedModels(def.id, entries).availableModelIds;
      modelCount = models.length;
      console.log(`MODELS ${def.id} ${modelCount}: ${models.slice(0, 12).join(', ')}`);
    } catch (error) {
      console.log(`MODELS_FAIL ${def.id}: ${brief(error.message, 220)}`);
    }

    config = store.resolveRequestConfig({ providerId: def.id });
    try {
      const started = Date.now();
      const result = await directChat(config, {
        messages: [{ role: 'user', content: '只回复 OK' }],
        maxTokens: 256,
        timeoutMs: 120000
      });
      console.log(`CHAT_OK ${def.id} ${result.model} ${Date.now() - started}ms ${brief(result.content)}`);
      summary.push({ id: def.id, key: true, models: modelCount, chat: true, model: result.model });
    } catch (error) {
      console.log(`CHAT_FAIL ${def.id}: ${brief(error.message, 300)}`);
      summary.push({ id: def.id, key: true, models: modelCount, chat: false, error: brief(error.message, 180) });
    }
  }

  console.log(`SUMMARY ${JSON.stringify(summary)}`);
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});

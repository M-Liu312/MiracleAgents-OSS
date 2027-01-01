'use strict';

const path = require('node:path');
const { app } = require('electron');
app.setPath('userData', path.join(app.getPath('appData'), 'MiracleAgents NG'));
const { ConfigStore } = require('../src/main/services/config-store');
const { streamChat } = require('../src/main/adapters/model-direct');
const { PROVIDER_DEFS } = require('../src/main/services/model-catalog');

app.whenReady().then(async () => {
  const store = new ConfigStore();
  for (const def of PROVIDER_DEFS) {
    const base = store.resolveRequestConfig({ providerId: def.id });
    if (!base.apiKey || !base.model) {
      console.log(`SKIP ${def.id}: missing key/model`);
      continue;
    }

    const config = {
      ...base,
      reasoningEffort: base.reasoningSupported ? 'low' : null
    };
    const started = Date.now();
    let chunks = 0;
    let reasoningChunks = 0;
    let last = '';

    try {
      const result = await streamChat(
        config,
        {
          messages: [{ role: 'user', content: '只回复两个字：成功' }],
          maxTokens: 128
        },
        {
          signal: AbortSignal.timeout(180000),
          onDelta: (_delta, full) => { chunks += 1; last = full; },
          onReasoning: () => { reasoningChunks += 1; }
        }
      );
      console.log(`STREAM_OK ${def.id} protocol=${config.protocol} model=${result.model} ms=${Date.now() - started} chunks=${chunks} reasoning=${reasoningChunks} text=${String(result.content || last).replace(/\s+/g, ' ').slice(0, 80)}`);
    } catch (error) {
      console.log(`STREAM_FAIL ${def.id} ms=${Date.now() - started}: ${String(error.message).slice(0, 300)}`);
    }
  }
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});

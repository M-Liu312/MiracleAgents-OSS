'use strict';

const { pathToFileURL } = require('node:url');
const path = require('node:path');

const entry = file => pathToFileURL(path.join(__dirname, file)).href;
const sessions = new Map();

process.on('disconnect', () => process.exit(0));

async function* answer(options) {
  const id = require('node:crypto').randomUUID();
  const sessionId = options.sessionId || id;
  const history = sessions.get(sessionId) || [];
  const messages = [...history, { role: 'user', content: options.prompt }];
  const signal = options.abortController?.signal;

  let receive;
  try {
    const text = await new Promise((resolve, reject) => {
      receive = data => {
        if (data.id !== id) return;
        if (data.error) reject(new Error(data.error));
        else resolve(data.text);
      };
      process.on('message', receive);
      if (signal) {
        signal.addEventListener('abort', () => {
          if (process.connected) process.send({ cancel: id });
          reject(new Error('已取消'));
        }, { once: true });
      }
      process.send({ id, messages });
    });

    sessions.set(sessionId, [...messages, { role: 'assistant', content: text }].slice(-20));
    if (sessions.size > 80) sessions.delete(sessions.keys().next().value);

    yield { type: 'assistant', session_id: sessionId, message: { role: 'assistant', content: [{ type: 'text', text }] } };
    yield { type: 'result', subtype: 'success', session_id: sessionId, result: text, is_error: false, duration_ms: 0 };
  } catch (error) {
    yield {
      type: 'result',
      subtype: 'error_during_execution',
      session_id: sessionId,
      is_error: true,
      errors: [error.message],
      result: error.message
    };
  } finally {
    if (receive) process.off('message', receive);
  }
}

async function main() {
  if (process.argv[2] === 'core') {
    return import(entry('packages/server/dist/index.js'));
  }

  // 内置 Web 助手不依赖外部 Codex CLI：把一次执行转发给 MiracleAgents 主进程，
  // 由主进程使用模型中心已加密配置的 OpenAI 兼容通道完成回复。
  const { CodexExecutor } = await import(entry('dist/engines/codex/executor.js'));
  const original = CodexExecutor.prototype.startExecution;
  CodexExecutor.prototype.startExecution = function patchedExecution(options) {
    if (this.config?.name !== 'default-assistant') return original.call(this, options);
    return { stream: answer(options), finish() {} };
  };

  await import(entry('dist/index.js'));
}

main().catch(error => {
  console.error(error?.stack || error?.message || String(error));
  process.exit(1);
});

'use strict';

// 本地 stdio 样例。仅处理内存中的文本，不读写业务目录。
const readline = require('node:readline');
const input = readline.createInterface({ input: process.stdin });
const pending = new Map();
let echoes = 0;
let canceled = 0;
const tools = [
  ['echo', '返回输入的短文本'],
  ['slow_echo', '延迟返回，用于验证取消与超时'],
  ['stats', '查看本进程的回显和取消次数']
].map(([name, description]) => ({
  name, description, annotations: { readOnlyHint: true },
  inputSchema: name === 'stats' ? { type: 'object', properties: {} }
    : { type: 'object', properties: { text: { type: 'string', maxLength: 200 } }, required: ['text'] }
}));

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function textResult(id, text, isError = false) {
  reply(id, { content: [{ type: 'text', text }], isError });
}

input.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') {
    return reply(id, { protocolVersion: '2024-11-05', capabilities: { tools: {} },
      serverInfo: { name: 'local-echo', version: '1.0.0' } });
  }
  if (method === 'tools/list') return reply(id, { tools });
  if (method === 'notifications/cancelled' && pending.has(params.requestId)) {
    clearTimeout(pending.get(params.requestId));
    pending.delete(params.requestId);
    canceled++;
    return;
  }
  if (method !== 'tools/call') return;
  if (params.name === 'stats') return textResult(id, JSON.stringify({ echoes, canceled, pending: pending.size }));
  const text = params.arguments?.text;
  if (typeof text !== 'string' || text.length > 200) return textResult(id, '请输入 200 字以内的文本。', true);
  if (params.name === 'echo') {
    echoes++;
    return textResult(id, text);
  }
  if (params.name !== 'slow_echo') return textResult(id, '未知工具', true);
  pending.set(id, setTimeout(() => {
    pending.delete(id);
    echoes++;
    textResult(id, text);
  }, 3000));
});
input.on('close', () => {
  for (const timer of pending.values()) clearTimeout(timer);
});

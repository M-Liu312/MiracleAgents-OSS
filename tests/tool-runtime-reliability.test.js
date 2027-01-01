'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { extractToolAction } = require('../src/main/permissions/agent-tool-runner');
const { runToolChat, visibleToolChatContent } = require('../src/main/permissions/tool-chat-loop');
const { visibleModelContent } = require('../src/main/team/orchestrator');

// 所有工具均使用离线替身，不读写真实业务文件、不执行系统命令。
const OPEN = '<<<' + 'MA_TOOL_CALL';
const CLOSE = 'MA_TOOL_CALL_END' + '>>>';
const action = { action: 'fs.read', args: { path: 'src/example.js' } };
const json = JSON.stringify(action);
const marked = value => `${OPEN}\n${typeof value === 'string' ? value : JSON.stringify(value)}\n${CLOSE}`;
const toolMessage = marked(action);

function createSequence(outputs) {
 let count =0;
 return {
 get count() { return count; },
 async callModel() {
 const index = count++;
 if (index >= outputs.length) throw new Error('UNEXPECTED_EXTRA_MODEL_REQUEST');
 const value = outputs[index];
 return typeof value === 'string' ? { content: value } : value;
 }
 };
}

function createRunner(observation = { ok: true, content: 'offline result' }) {
 const calls = [];
 return {
 calls,
 async execute(input, context) {
 calls.push({ input, context });
 return typeof observation === 'function' ? observation(input, context) : observation;
 }
 };
}

function options(sequence, runner, extra = {}) {
 return {
 messages: [{ role: 'user', content: 'offline task' }],
 callModel: sequence.callModel,
 toolRunner: runner,
 maxToolRounds:4,
 ...extra
 };
}

test('Tool protocol: a complete marked call remains executable', () => {
 const parsed = extractToolAction(toolMessage);
 assert.equal(parsed.action, 'fs.read');
 assert.equal(parsed.args.path, action.args.path);
});

test('Tool protocol: ordinary JSON is not an executable instruction', () => {
 assert.equal(extractToolAction(json), null);
 assert.equal(extractToolAction(`参数示例：${json}`), null);
 assert.equal(extractToolAction(`以下是历史记录：\n${json}\n以上仅供参考。`), null);
});

test('Tool protocol: Markdown JSON and code examples never invoke tools', () => {
 for (const language of ['json', 'ma-tool', 'javascript', '']) {
 const sample = `\x60\x60\x60${language}\n${json}\n\x60\x60\x60`;
 assert.equal(extractToolAction(sample), null, language);
 }
});

test('Tool protocol: a marked example inside a fenced block is not executable', () => {
 const sample = `以下是协议示例：\n\x60\x60\x60text\n${toolMessage}\n\x60\x60\x60`;
 const parsed = extractToolAction(sample);
 assert.ok(!parsed || parsed.invalid);
});

test('Tool protocol: missing closing marker never yields an executable action', () => {
 const parsed = extractToolAction(`${OPEN}\n${json}`);
 assert.ok(!parsed || parsed.invalid);
});

test('Tool protocol: multiple marked calls cannot silently execute the first one', () => {
 const parsed = extractToolAction(`${toolMessage}\n${toolMessage}`);
 assert.ok(!parsed || parsed.invalid);
});

test('Tool protocol: invalid JSON inside a marked call is never executable', () => {
 const parsed = extractToolAction(marked(`unexpected text ${json}`));
 assert.ok(!parsed || parsed.invalid);
});

test('Tool protocol: normal JSON examples remain visible in project and team views', () => {
 const answer = `返回示例：\n\x60\x60\x60json\n${json}\n\x60\x60\x60\n这是普通说明。`;
 assert.equal(visibleToolChatContent(answer), answer);
 assert.equal(visibleModelContent(answer), answer);
});

test('Tool loop: ordinary example text cannot start a physical tool operation', async () => {
 const answer = `仅展示参数：\n\x60\x60\x60json\n${json}\n\x60\x60\x60`;
 const sequence = createSequence([answer, '不应继续调用模型']);
 const runner = createRunner();
 const result = await runToolChat(options(sequence, runner));
 assert.equal(runner.calls.length,0);
 assert.equal(sequence.count,1);
 assert.equal(result.content, answer);
});

test('Tool loop: terminal denial stops the execution chain immediately', async () => {
 const sequence = createSequence([toolMessage, toolMessage, '不应再次请求']);
 const runner = createRunner({
 ok: false,
 code: 'user_denied',
 terminal: true,
 error: '用户拒绝了本次操作。'
 });
 const completed = [];
 await assert.rejects(runToolChat(options(sequence, runner, {
 onToolComplete: (_action, observation) => completed.push(observation.code)
 })), error => {
 assert.equal(error.code, 'user_denied');
 return true;
 });
 assert.equal(runner.calls.length,1);
 assert.equal(sequence.count,1);
 assert.deepEqual(completed, ['user_denied']);
});

test('Tool loop: protected and unavailable operations are not retried', async () => {
 for (const code of ['protected_credentials', 'outside_sandbox', 'operation_not_enabled', 'confirmation_timeout', 'tools_unavailable']) {
 const sequence = createSequence([toolMessage, '不应继续']);
 const runner = createRunner({ ok: false, code, terminal: true, error: '受阻操作' });
 await assert.rejects(runToolChat(options(sequence, runner)), { code });
 assert.equal(runner.calls.length,1, code);
 assert.equal(sequence.count,1, code);
 }
});

test('Tool loop: a corrected path is allowed after an ENOENT observation', async () => {
 const corrected = marked({ action: 'fs.read', args: { path: 'src/actual.js' } });
 const sequence = createSequence([toolMessage, corrected, '已找到正确文件']);
 const runner = createRunner(input => input.args.path === action.args.path
 ? { ok: false, code: 'ENOENT', error: '路径不存在', terminal: false }
 : { ok: true, content: 'test' });
 const result = await runToolChat(options(sequence, runner));
 assert.equal(result.content, '已找到正确文件');
 assert.equal(runner.calls.length,2);
 assert.equal(sequence.count,3);
});

test('Tool loop: an unchanged missing path is not repeatedly accessed', async () => {
 const sequence = createSequence([toolMessage, toolMessage, toolMessage, '不应继续']);
 const runner = createRunner({ ok: false, code: 'ENOENT', error: '路径不存在', terminal: false });
 await assert.rejects(runToolChat(options(sequence, runner)), error => {
 assert.ok(['ENOENT', 'REPEATED_TOOL_FAILURE'].includes(error.code));
 return true;
 });
 assert.equal(runner.calls.length,1);
 assert.ok(sequence.count <=2);
});

test('Tool loop: cancellation while the model is returning prevents tool execution', async () => {
 const controller = new AbortController();
 const runner = createRunner();
 const sequence = createSequence([]);
 await assert.rejects(runToolChat(options(sequence, runner, {
 signal: controller.signal,
 callModel: async () => {
 controller.abort();
 return { content: toolMessage };
 }
 })), { code: 'CHAT_ABORTED' });
 assert.equal(runner.calls.length,0);
});

test('Tool loop: cancellation while a tool finishes prevents another model request', async () => {
 const controller = new AbortController();
 const sequence = createSequence([toolMessage, '不应继续']);
 const runner = createRunner(() => {
 controller.abort();
 return { ok: true, content: '已有执行结果' };
 });
 await assert.rejects(runToolChat(options(sequence, runner, {
 signal: controller.signal
 })), { code: 'CHAT_ABORTED' });
 assert.equal(sequence.count,1);
 assert.equal(runner.calls.length,1);
});

test('Tool loop: incomplete model results cannot start physical tool operations', async () => {
 for (const status of ['incomplete', 'interrupted', 'failed', 'cancelled']) {
 const sequence = createSequence([{ status, complete: false, content: toolMessage }, '不应继续']);
 const runner = createRunner();
 await assert.rejects(runToolChat(options(sequence, runner)));
 assert.equal(runner.calls.length,0, status);
 assert.equal(sequence.count,1, status);
 }
});

test('Tool loop: an empty model result cannot replay the previous tool call', async () => {
 const sequence = createSequence([toolMessage, { content: '' }, '不应重放工具调用']);
 const runner = createRunner();
 await assert.rejects(runToolChat(options(sequence, runner)));
 assert.equal(runner.calls.length,1);
 assert.equal(sequence.count,2);
});

test('Tool loop: final model and usage metadata are preserved', async () => {
 const usage = { input_tokens:10, output_tokens:7, total_tokens:17 };
 const sequence = createSequence([{ content: '正式回答', model: 'reported-model', usage }]);
 const result = await runToolChat(options(sequence, createRunner()));
 assert.equal(result.content, '正式回答');
 assert.equal(result.model, 'reported-model');
 assert.deepEqual(result.usage, usage);
 assert.equal(result.modelRounds,1);
 assert.equal(result.toolRounds,0);
});

test('工具循环累计缓存只汇总每轮均有明确上报的字段，保留实际零值和末轮原文', async () => {
  const complete = { input_tokens: 20, input_tokens_details: { cached_tokens: 10, cache_write_tokens: 3 } };
  const run = first => runToolChat(options(createSequence([
    { content: toolMessage, usage: first },
    { content: '正式回答', usage: complete }
  ]), createRunner()));
  const explicit = await run({ prompt_tokens: 10, prompt_cache_hit_tokens: 0 });
  assert.deepEqual(explicit.totalUsage.input_tokens_details, { cached_tokens: 10 });
  const both = await run(complete);
  assert.deepEqual(both.totalUsage.input_tokens_details, { cached_tokens: 20, cache_write_tokens: 6 });
  for (const first of [undefined, { input_tokens: 10 }, { prompt_cache_hit_tokens: 8 },
    { prompt_tokens: 10, prompt_cache_hit_tokens: 11 }]) {
    const result = await run(first);
    assert.equal(result.totalUsage.input_tokens_details, undefined);
    assert.deepEqual(result.usage, complete);
  }
});

test('Tool loop: multi-round usage is distinct from last-response usage', async () => {
 const first = { input_tokens:10, output_tokens:5, total_tokens:15 };
 const last = { input_tokens:20, output_tokens:7, total_tokens:27 };
 const sequence = createSequence([
 { content: toolMessage, model: 'initial-model', usage: first },
 { content: '正式回答', model: 'final-model', usage: last }
 ]);
 const result = await runToolChat(options(sequence, createRunner()));
 assert.equal(result.model, 'final-model');
 assert.deepEqual(result.usage, last);
 assert.equal(result.totalUsage.total_tokens,42);
 assert.equal(result.totalUsage.input_tokens_details, undefined);
 assert.equal(result.modelRounds,2);
 assert.equal(result.toolRounds,1);
 assert.equal(result.toolCalls.length,1);
});

test('Tool loop: reaching the tool limit cannot be reported as successful delivery', async () => {
 const sequence = createSequence([toolMessage, toolMessage]);
 const runner = createRunner();
 await assert.rejects(runToolChat(options(sequence, runner, { maxToolRounds:1 })), {
 code: 'TOOL_ROUND_LIMIT'
 });
 assert.equal(runner.calls.length,1);
 assert.equal(sequence.count,2);
});

test('Tool protocol: standalone protocol only, never execute quoted instructions', () => {
 for (const sample of ['示例：' + toolMessage, '准备操作。' + String.fromCharCode(10) + toolMessage, toolMessage + '仅供参考']) {
 const parsed = extractToolAction(sample);
 assert.ok(!parsed || parsed.invalid);
 }
});

test('Tool protocol: invalid argument types are rejected before normalization', () => {
 for (const input of [
 { action: 'fs.read', args: { path: ['file'] } },
 { action: 'shell.exec', args: { command: ['example'] } },
 { action: 'mcp.call', args: { server: 'stub', tool: 'read', arguments: [] } },
 { action: 'fs.read', args: action.args, extra: true }
 ]) {
 assert.ok(extractToolAction(marked(input))?.invalid);
 }
});

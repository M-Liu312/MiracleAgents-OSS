'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { estimateMessagesTokens, resolveContextBudget } = require('../src/main/services/context-budget');

const rules = { role: 'system', content: '必须保留的工具权限规则' };
const goal = { role: 'user', content: '继续完成这次任务' };
const history = { role: 'user', content: '旧上下文'.repeat(1200) };
const messages = [rules, history, { role: 'assistant', content: '旧回答' }, goal];
const overflow = () => Object.assign(new Error('maximum context length exceeded'), {
  status: 400, code: 'context_length_exceeded'
});
const done = content => ({ status: 'completed', complete: true, content });
const read = path => done(['<<<' + 'MA_TOOL_CALL', JSON.stringify({ action: 'fs.read', args: { path } }),
  'MA_TOOL_CALL_END' + '>>>'].join('\n'));

test('连续恢复：同一次运行后续工具轮沿用缩小的预算，不再发送已被拒绝的历史', async () => {
  const budget = Object.freeze({ ...resolveContextBudget(), inputTokens: 20000 });
  const requests = [];
  const starts = [];
  const reads = [];
  const result = await runToolChat({
    messages, contextBudget: budget, maxToolRounds: 2,
    onModelActivity({ phase, context }) { if (phase === 'start') starts.push(context); },
    toolRunner: { async execute(action) {
      reads.push(action.args.path);
      return { ok: true, path: action.args.path, content: '有效观察' };
    } },
    async callModel({ messages: input, modelRound }) {
      requests.push(input);
      if (requests.length === 1) throw overflow();
      return modelRound < 2 ? read('source-' + modelRound + '.js') : done('完成');
    }
  });
  const limit = Math.floor(estimateMessagesTokens(messages, budget) * 0.75);
  assert.equal(result.modelRounds, 3);
  assert.equal(requests.length, 4);
  assert.deepEqual(reads, ['source-0.js', 'source-1.js']);
  assert.deepEqual(starts.map(item => item.inputTokens), [budget.inputTokens, limit, limit]);
  for (const input of requests.slice(1)) {
    assert.ok(estimateMessagesTokens(input, budget) <= limit);
    assert.deepEqual(input.slice(0, 2), [rules, goal]);
  }
  assert.match(requests.at(-1).at(-1).content, /不要再调用工具/);
  assert.equal(budget.inputTokens, 20000);
});

test('连续恢复：预算仅属于本次运行，复用配置的新任务仍使用完整窗口', async () => {
  const config = Object.freeze({ contextWindow: 32768, imageTokenEstimate: 700 });
  let attempts = 0;
  await runToolChat({ messages, config, async callModel() {
    if (++attempts === 1) throw overflow();
    return done('恢复');
  } });
  await runToolChat({ messages, config, async callModel({ messages: input }) {
    assert.deepEqual(input, messages);
    return done('新任务');
  } });
  assert.equal(attempts, 2);
});

test('连续恢复：没有显式预算时仍沿用模型图片估算，不丢失当前图片或工具结果', async () => {
  const config = { contextWindow: 32768, imageTokenEstimate: 3700 };
  const budget = resolveContextBudget(config, { maxTokens: 1024 });
  const picture = { role: 'user', content: [{ type: 'text', text: goal.content },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] };
  const input = [...messages.slice(0, -1), picture];
  const starts = [];
  let attempts = 0;
  await runToolChat({
    config, maxTokens: 1024, messages: input, maxToolRounds: 1,
    onModelActivity({ phase, context }) { if (phase === 'start') starts.push(context); },
    toolRunner: { async execute() { return { ok: true, content: '证据已返回' }; } },
    async callModel({ messages: sent, modelRound }) {
      if (++attempts === 1) throw overflow();
      if (modelRound === 0) return read('source.js');
      assert.deepEqual(sent.slice(0, 2), [rules, picture]);
      assert.match(JSON.stringify(sent), /证据已返回/);
      assert.equal(starts.at(-1).estimatedTokens, estimateMessagesTokens(sent, budget));
      return done('完成');
    }
  });
  assert.equal(starts.at(-1).inputTokens, Math.floor(estimateMessagesTokens(input, budget) * 0.75));
  assert.equal(attempts, 3);
});

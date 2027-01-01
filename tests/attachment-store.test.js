'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AttachmentStore } = require('../src/main/services/attachment-store');
const { prepareProjectHistory } = require('../src/main/services/project-history');
const { estimateMessageTokens, resolveContextBudget } = require('../src/main/services/context-budget');

const budget = { ...resolveContextBudget(), inputTokens: 256 };
const file = name => ({ kind: 'text', name, relativePath: `pending/${name}` });
const user = (id, content, attachments = []) => ({ id, role: 'user', content, attachments });

// 使用真实的消息组装逻辑，仅替换磁盘读取，不接触用户附件。
function makeStore(readText) {
  const store = Object.create(AttachmentStore.prototype);
  store.readText = readText;
  return store;
}

test('附件：已取消的请求不开始读取文件', async () => {
  let reads = 0;
  const store = makeStore(() => { reads += 1; return '正文'; });
  await assert.rejects(store.buildUserContent(user('u', '问题', [file('a.txt')]), {
    budget, maxMessageTokens: 256, signal: AbortSignal.abort()
  }), { code: 'CHAT_ABORTED', retryable: false });
  assert.equal(reads, 0);
});

test('附件：读取中取消不能被转为普通附件错误，也不读取后续文件', async () => {
  const controller = new AbortController();
  const reads = [];
  const store = makeStore(item => {
    reads.push(item.name);
    controller.abort();
    throw controller.signal.reason;
  });
  await assert.rejects(store.buildUserContent(user('u', '问题', [file('a.txt'), file('b.txt')]), {
    budget, maxMessageTokens: 256, signal: controller.signal
  }), { code: 'CHAT_ABORTED', retryable: false });
  assert.deepEqual(reads, ['a.txt']);
});

test('附件：当前轮超预算时明确失败，不继续读取下一份附件', async () => {
  const reads = [];
  const store = makeStore(item => { reads.push(item.name); return '内容'.repeat(2000); });
  const currentMessage = user('u', '问题', [file('a.txt'), file('b.txt')]);
  await assert.rejects(prepareProjectHistory({
    messages: [currentMessage], currentMessage, attachmentStore: store, budget
  }), { code: 'CONTEXT_BUDGET_EXCEEDED', retryable: false });
  assert.deepEqual(reads, ['a.txt']);
});

test('历史附件超时后跳过剩余旧附件，保留 Craft 用户要求并丢弃旧回答', async t => {
  const reads = [];
  const slow = Promise.withResolvers();
  const store = makeStore(item => { reads.push(item.name); return slow.promise; });
  const currentMessage = user('now', '当前问题');
  const messages = [user('one', '原始要求', [file('a.txt')]), user('two', '补充说明', [file('b.txt')]),
    { role: 'assistant', content: '旧回答' }, currentMessage];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = prepareProjectHistory({ messages, currentMessage, attachmentStore: store, budget, preserveUserText: true });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(10_000);
  const { history } = await result;
  slow.resolve('迟到正文');
  assert.deepEqual(reads, ['b.txt']);
  assert.deepEqual(history.slice(0, 2).map(m => m.content), ['原始要求', '补充说明']);
  assert.doesNotMatch(JSON.stringify(history), /旧回答|迟到正文/);
});

test('附件：旧轮超预算时连同回答一起跳过，保留当前轮并停止展开该轮', async () => {
  const reads = [];
  const store = makeStore(item => { reads.push(item.name); return '内容'.repeat(2000); });
  const old = user('old', '以前的问题', [file('a.txt'), file('b.txt')]);
  const currentMessage = user('now', '当前问题');
  const result = await prepareProjectHistory({
    messages: [old, { role: 'assistant', content: '旧回答' }, currentMessage],
    currentMessage, attachmentStore: store, budget
  });
  assert.deepEqual(reads, ['a.txt']);
  assert.equal(result.diagnostics.omittedTurns, 1);
  assert.deepEqual(result.history, [{ role: 'user', content: [{ type: 'text', text: '当前问题' }] }]);
});

test('附件：恰好满足预算时完整保留正文和结尾；少一个 token 时明确失败', async () => {
  const body = 'abc'.repeat(21000) + '末尾标记';
  const store = makeStore(() => body);
  const message = user('u', '问题', [file('a.txt')]);
  const expected = [{ type: 'text', text: `问题\n\n<attachment name="a.txt" type="text">\n${body}\n</attachment>` }];
  const limit = estimateMessageTokens({ role: 'user', content: expected }, budget);
  const largeBudget = { ...budget, inputTokens: limit };
  assert.deepEqual(await store.buildUserContent(message, {
    budget: largeBudget, maxMessageTokens: limit
  }), expected);
  await assert.rejects(store.buildUserContent(message, {
    budget: largeBudget, maxMessageTokens: limit - 1
  }), { code: 'CONTEXT_BUDGET_EXCEEDED' });
});

test('多附件混排时逐次剩余额度与完整估算一致，保留换行、图片和跨字符权重', async () => {
  const items = [file('一.txt'), { kind: 'image', name: '图.png', mimeType: 'image/png' },
    file('two.txt'), file('缺失.txt'), file('end.txt')];
  const limits = [];
  const store = makeStore((item, signal, available) => {
    limits.push(available);
    if (item.name === '缺失.txt') throw new Error('文件不存在');
    return 'a值😀\n b!'.repeat(9);
  });
  store.readDataUrl = async () => 'data:image/png;base64,QQ==';
  const options = { budget: { ...budget, imageTokens: 13 }, maxMessageTokens: 5000 };
  const build = attachments => store.buildUserContent(user('u', '  说明 A🙂  ', attachments), options);
  const cost = content => estimateMessageTokens({ role: 'user', content }, options.budget);
  const expected = [];
  for (const [index, item] of items.entries()) {
    if (item.kind === 'text') expected.push(5000 - cost(await build(items.slice(0, index))));
  }
  limits.length = 0;
  const actual = await build(items);
  assert.deepEqual(limits, expected);
  assert.match(actual[0].text, /说明 A🙂\n\n<attachment.*一\.txt[\s\S]*缺失\.txt[\s\S]*end\.txt/);
  assert.equal(actual[1].type, 'image');
  options.maxMessageTokens = cost(actual);
  assert.deepEqual(await build(items), actual);
  options.maxMessageTokens--;
  await assert.rejects(build(items), { code: 'CONTEXT_BUDGET_EXCEEDED', requiredTokens: cost(actual) });
});

test('仅图片时占位文字在最后加入，达到六张后保留超限提示', async () => {
  const store = makeStore();
  let reads = 0;
  store.readDataUrl = async () => 'image-' + ++reads;
  const image = { kind: 'image', name: '图.png', mimeType: 'image/png' };
  const build = n => store.buildUserContent(user('u', '', Array(n).fill(image)));
  assert.equal((await build(1))[0].text, '请查看并处理所附图片。');
  const result = await build(7);
  assert.equal(result.length, 7);
  assert.equal(reads, 7);
  assert.match(result[0].text, /最多附带 6 张图片/);
});

test('附件：普通文件读取失败仍可处理下一份文件', async () => {
  const store = makeStore(item => {
    if (item.name === 'a.txt') throw new Error('文件不存在');
    return '第二份正文';
  });
  const blocks = await store.buildUserContent(user('u', '问题', [file('a.txt'), file('b.txt')]), {
    budget, maxMessageTokens: 256
  });
  assert.match(blocks[0].text, /a\.txt.*读取失败/);
  assert.match(blocks[0].text, /第二份正文/);
});

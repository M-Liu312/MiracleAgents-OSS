'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
 MAX_HISTORY_MESSAGES,
 MAX_HISTORY_IMAGES,
 MAX_HISTORY_IMAGE_BYTES,
 collectProjectTurns,
 prepareProjectHistory
} = require('../src/main/services/project-history');
const {
 resolveContextBudget,
 estimateMessagesTokens,
 contextBudgetError
} = require('../src/main/services/context-budget');

function user(id, content, attachments = []) {
 return { id, role: 'user', content, attachments };
}

function assistant(id, content, extra = {}) {
 return { id, role: 'assistant', content, ...extra };
}

function image(id, size =1024) {
 return { id, name: `${id}.png`, kind: 'image', size };
}

function textFile(id) {
 return { id, name: `${id}.txt`, kind: 'text', size:120 };
}

function createStore() {
 const calls = [];
 return {
 calls,
 async buildUserContent(message, options) {
 calls.push({ id: message.id, options });
 const blocks = [{ type: 'text', text: message.content || '附件内容' }];
 for (const attachment of message.attachments || []) {
 if (attachment.kind === 'image') {
 blocks.push({ type: 'image', dataUrl: 'data:image/png;base64,AAAA' });
 } else if (attachment.kind === 'text') {
 blocks.push({ type: 'text', text: `附件：${attachment.name}` });
 }
 }
 return blocks;
 }
 };
}

const systemMessages = [{ role: 'system', content: '遵守当前项目权限和用户要求。' }];

function prepare(messages, extra = {}) {
 return prepareProjectHistory({
 messages,
 currentMessage: messages.at(-1),
 systemMessages,
 attachmentStore: createStore(),
 ...extra
 });
}

test('项目历史：只读取历史范围内的附件，不处理全部历史', async () => {
 const messages = [];
 for (let index =0; index <100; index +=1) {
 messages.push(user(`u${index}`, `问题 ${index}`, [textFile(`file${index}`)]));
 messages.push(assistant(`a${index}`, `回答 ${index}`));
 }
 messages.push(user('latest', '继续当前任务'));
 const store = createStore();
 const result = await prepare(messages, { attachmentStore: store });
 assert.ok(result.history.length <= MAX_HISTORY_MESSAGES);
 assert.ok(store.calls.length <20);
 assert.ok(store.calls.length >0);
 assert.equal(store.calls.some(call => call.id === 'u0'), false);
 assert.equal(result.history.at(-1).content[0].text, '继续当前任务');
});

test('项目历史：无附件消息不调用附件读取服务', async () => {
 const store = createStore();
 const result = await prepare([
 user('u1', '原始需求'),
 assistant('a1', '已有结果'),
 user('u2', '继续完成')
 ], { attachmentStore: store });
 assert.equal(store.calls.length,0);
 assert.equal(result.history.length,3);
 assert.equal(result.diagnostics.retainedTurns,2);
});

test('项目历史：当前消息之后的内容不得混入正在准备的请求', async () => {
 const first = user('u1', '第一条要求');
 const current = user('u2', '本轮要求');
 const future = user('u3', '后续要求', [textFile('future')]);
 const store = createStore();
 const result = await prepare([first, current, future], {
 currentMessage: current,
 attachmentStore: store
 });
 assert.equal(result.history.at(-1).content[0].text, '本轮要求');
 assert.equal(store.calls.length,0);
 assert.equal(JSON.stringify(result.history).includes('后续要求'), false);
});

test('项目历史：排除失败、取消和未完成的模型回答', async () => {
 const messages = [
 user('u1', '任务目标'),
 assistant('a1', '失败内容', { error: true }),
 assistant('a2', '取消内容', { canceled: true }),
 assistant('a3', '中断内容', { run: { status: 'interrupted' } }),
 assistant('a4', '未完成内容', { run: { status: 'running' } }),
 assistant('a5', '已验证结果', { run: { status: 'completed' } }),
 user('u2', '继续执行')
 ];
 const result = await prepare(messages);
 const answers = result.history.filter(item => item.role === 'assistant');
 assert.deepEqual(answers.map(item => item.content), ['已验证结果']);
});

test('项目历史：不保留缺少对应用户消息的孤立回答', () => {
 const current = user('u1', '当前问题');
 const turns = collectProjectTurns([
 assistant('a0', '缺少对应问题的旧回答'), current
 ], current);
 assert.equal(turns.length,1);
 assert.equal(turns[0].answers.length,0);
});

test('项目历史：系统规则和当前需求优先于全部旧消息', async () => {
 const current = user('latest', '请保留当前明确的修改要求。');
 const budget = resolveContextBudget();
 const expectedCurrent = [{
 role: 'user', content: [{ type: 'text', text: current.content }]
 }];
 const required = estimateMessagesTokens([...systemMessages, ...expectedCurrent], budget);
 const result = await prepare([
 user('old', '旧历史'.repeat(1000)),
 assistant('old-answer', '历史回答'.repeat(1000)),
 current
 ], { budget: { ...budget, inputTokens: required } });
 assert.deepEqual(result.history, expectedCurrent);
 assert.equal(result.diagnostics.remainingTokens,0);
 assert.equal(result.diagnostics.omittedTurns,1);
});

test('项目历史：必要内容超限时不读取任何历史附件', async () => {
 const store = createStore();
 await assert.rejects(prepare([
 user('old', '旧历史', [textFile('old')]),
 user('latest', '当前用户要求'.repeat(1000), [textFile('latest')])
 ], {
 attachmentStore: store,
 budget: { ...resolveContextBudget(), inputTokens:100 }
 }), { code: 'CONTEXT_BUDGET_EXCEEDED' });
 assert.equal(store.calls.length,0);
});

test('项目历史：历史大图片超过字节预算时跳过读取', async () => {
 const store = createStore();
 const result = await prepare([
 user('old', '历史图片', [image('large', MAX_HISTORY_IMAGE_BYTES +1)]),
 user('latest', '当前问题')
 ], { attachmentStore: store });
 assert.equal(store.calls.length,0);
 assert.equal(result.diagnostics.skippedAttachmentReads,1);
 assert.equal(result.diagnostics.omittedTurns,1);
});

test('项目历史：当前图片优先占用跨历史图片数量预算', async () => {
 const store = createStore();
 const images = Array.from({ length: MAX_HISTORY_IMAGES }, (_, index) => image(`image${index}`));
 const result = await prepare([
 user('old', '旧图片', [image('old')]),
 user('latest', '最新图片', images)
 ], { attachmentStore: store });
 assert.deepEqual(store.calls.map(call => call.id), ['latest']);
 assert.equal(result.diagnostics.skippedAttachmentReads,1);
 assert.equal(result.history.at(-1).content.filter(block => block.type === 'image').length, MAX_HISTORY_IMAGES);
});

test('项目历史：附件读取获得取消信号和剩余输入预算', async () => {
 const store = createStore();
 const controller = new AbortController();
 const budget = resolveContextBudget();
 await prepare([user('latest', '分析附件', [textFile('file')])], {
 attachmentStore: store,
 signal: controller.signal,
 budget
 });
 assert.equal(store.calls.length,1);
 assert.equal(store.calls[0].options.signal, controller.signal);
 assert.equal(store.calls[0].options.budget, budget);
 assert.equal(store.calls[0].options.maxMessageTokens,
 budget.inputTokens - estimateMessagesTokens(systemMessages, budget));
});

test('项目历史：取消发生在准备之前时不执行附件读取', async () => {
 const controller = new AbortController();
 controller.abort();
 const store = createStore();
 await assert.rejects(prepare([user('latest', '分析附件', [textFile('file')])], {
 attachmentStore: store,
 signal: controller.signal
 }), { code: 'CHAT_ABORTED' });
 assert.equal(store.calls.length,0);
});

test('项目历史：附件读取过程中取消后不继续准备剩余历史', async () => {
 const controller = new AbortController();
 let calls =0;
 const store = {
 async buildUserContent(message) {
 calls +=1;
 controller.abort();
 return [{ type: 'text', text: message.content }];
 }
 };
 await assert.rejects(prepare([
 user('old', '旧附件', [textFile('old')]),
 user('latest', '新附件', [textFile('latest')])
 ], {
 signal: controller.signal,
 attachmentStore: store
 }), { code: 'CHAT_ABORTED' });
 assert.equal(calls,1);
});

test('项目历史：旧附件实际展开后超限可以省略，但当前任务继续', async () => {
 const store = {
 async buildUserContent() {
 throw contextBudgetError(50000,1000);
 }
 };
 const result = await prepare([
 user('old', '历史附件', [textFile('old')]),
 user('latest', '继续当前任务')
 ], { attachmentStore: store });
 assert.equal(result.history.length,1);
 assert.equal(result.diagnostics.omittedTurns,1);
 assert.equal(result.history[0].content[0].text, '继续当前任务');
});

test('项目历史：当前附件超限时不能静默省略当前附件', async () => {
 const store = {
 async buildUserContent() {
 return [{ type: 'text', text: '附件正文'.repeat(10000) }];
 }
 };
 await assert.rejects(prepare([
 user('latest', '分析当前附件', [textFile('latest')])
 ], { attachmentStore: store }), { code: 'CONTEXT_BUDGET_EXCEEDED' });
});

test('项目历史：未知附件异常不能伪装为预算超限', async () => {
 const store = {
 async buildUserContent() {
 throw Object.assign(new Error('附件存储服务异常'), { code: 'ATTACHMENT_STORE_ERROR' });
 }
 };
 await assert.rejects(prepare([
 user('old', '历史附件', [textFile('old')]),
 user('latest', '继续任务')
 ], { attachmentStore: store }), { code: 'ATTACHMENT_STORE_ERROR' });
});

test('项目历史：上下文准备不改变原始持久化消息对象', async () => {
 const messages = [
 user('u1', '首轮问题', [textFile('history')]),
 assistant('a1', '首轮回答'),
 user('u2', '最新问题', [image('current')])
 ];
 const original = JSON.stringify(messages);
 await prepare(messages);
 assert.equal(JSON.stringify(messages), original);
});

test('项目历史：诊断信息只保存统计量，不保存用户正文或附件内容', async () => {
 const result = await prepare([
 user('u1', '不应出现在诊断信息中的用户文字', [textFile('private-file')])
 ]);
 const diagnostics = JSON.stringify(result.diagnostics);
 assert.equal(diagnostics.includes('用户文字'), false);
 assert.equal(diagnostics.includes('private-file'), false);
 assert.equal(diagnostics.includes('data:image'), false);
 assert.ok(result.diagnostics.estimatedTokens <= result.diagnostics.inputTokens);
});

test('项目历史：拒绝缺失当前消息或非法预算', async () => {
 const current = user('latest', '当前问题');
 assert.throws(() => collectProjectTurns([], current), /未出现/);
 assert.throws(() => collectProjectTurns([current], null), TypeError);
 await assert.rejects(prepare([current], {
 budget: { inputTokens: -1 }
 }), TypeError);
});

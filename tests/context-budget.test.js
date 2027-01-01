'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
 DEFAULT_CONTEXT_WINDOW,
 DEFAULT_OUTPUT_RESERVE,
 DEFAULT_IMAGE_TOKENS,
 MESSAGE_OVERHEAD,
 TRUNCATION_MARKER,
 resolveContextBudget,
 estimateTextTokens,
 estimateContentTokens,
 estimateMessageTokens,
 estimateMessagesTokens,
 fitText,
 contextBudgetError,
 selectMessageGroups
} = require('../src/main/services/context-budget');

const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const system = content => ({ role: 'system', content });
const group = (messages, options = {}) => ({ messages, ...options });

test('未声明模型窗口时使用本地规划值并明确标记为估算', () => {
 const budget = resolveContextBudget();
 assert.equal(budget.contextWindow, DEFAULT_CONTEXT_WINDOW);
 assert.equal(budget.outputReserve, DEFAULT_OUTPUT_RESERVE);
 assert.equal(budget.estimatedWindow, true);
 assert.equal(budget.inputTokens + budget.outputReserve + budget.safetyReserve, budget.contextWindow);
});

test('模型声明的上下文和输出能力优先于默认值', () => {
 const budget = resolveContextBudget({
 capabilities: { contextWindow:65536, maxOutputTokens:8192 }
 }, { maxTokens:12000 });
 assert.equal(budget.contextWindow,65536);
 assert.equal(budget.outputReserve,8192);
 assert.equal(budget.estimatedWindow, false);
 assert.equal(budget.safetyReserve, Math.ceil(65536 *0.08));
});

test('显式请求预算可以覆盖模型窗口规划值', () => {
 const budget = resolveContextBudget({ contextWindow:65536 }, {
 contextWindow:16384, maxTokens:2048
 });
 assert.equal(budget.contextWindow,16384);
 assert.equal(budget.outputReserve,2048);
 assert.equal(budget.estimatedWindow, false);
});

test('无效窗口配置不产生 NaN 或负数预算', () => {
 for (const value of [0, -1, NaN, Infinity, 'invalid',1.5, null]) {
 const budget = resolveContextBudget({ contextWindow: value });
 assert.equal(budget.contextWindow, DEFAULT_CONTEXT_WINDOW);
 assert.ok(Number.isSafeInteger(budget.inputTokens));
 assert.ok(budget.inputTokens >=0);
 }
});

test('输出预留大于窗口时输入预算归零而非负数', () => {
 const budget = resolveContextBudget({ contextWindow:4096 }, { maxTokens:8192 });
 assert.equal(budget.inputTokens,0);
});

test('英文、数字、空格、标点及中文估算均可执行', () => {
 assert.equal(estimateTextTokens(''),0);
 assert.equal(estimateTextTokens(null),0);
 assert.equal(estimateTextTokens('abc'),1);
 assert.equal(estimateTextTokens('123'),1);
 assert.equal(estimateTextTokens(' '),1);
 assert.equal(estimateTextTokens('!!!'),2);
 assert.equal(estimateTextTokens('中文'),3);
 assert.equal(estimateTextTokens('😀'),3);
 assert.ok(estimateTextTokens('function test() { return42; }') >0);
});

test('文本权重按码点计算，连续表情和孤立代理项保持原估算', () => {
 assert.equal(estimateTextTokens('🙂🚀'), 6);
 assert.equal(estimateTextTokens('\ud800a\udfff'), 5);
 assert.equal(estimateTextTokens('a中!\t🚀'), 6);
});

test('空消息和空消息列表估算为零', () => {
 assert.equal(estimateMessageTokens(null),0);
 assert.equal(estimateMessageTokens(undefined),0);
 assert.equal(estimateMessagesTokens([]),0);
});

test('图片按图片预算估算，不按 Base64 字符数计算', () => {
 const small = [{ type: 'image', dataUrl: 'data:image/png;base64,AAAA' }];
 const large = [{ type: 'image', dataUrl: 'data:image/png;base64,' + 'A'.repeat(500000) }];
 assert.equal(estimateContentTokens(small), DEFAULT_IMAGE_TOKENS +4);
 assert.equal(estimateContentTokens(large), estimateContentTokens(small));
 assert.equal(estimateContentTokens(large, { imageTokens:900 }),904);
});

test('多模态消息同时计入文本、图片和封装开销', () => {
 const content = [
 { type: 'text', text: '请分析这张图片' },
 { type: 'image', dataUrl: 'data:image/png;base64,AAAA' }
 ];
 assert.equal(estimateMessageTokens(user(content)),
 MESSAGE_OVERHEAD + estimateTextTokens(content[0].text) + DEFAULT_IMAGE_TOKENS +8);
});

test('工具调用参数和工具调用 ID不能绕过上下文计量', () => {
 const plain = assistant('');
 const withTools = {
 ...plain,
 tool_calls: [{ id: 'call-1', function: { name: 'read', arguments: '{"path":"a.js"}' } }]
 };
 assert.ok(estimateMessageTokens(withTools) > estimateMessageTokens(plain));
 assert.ok(estimateMessageTokens({ role: 'tool', content: 'ok', tool_call_id: 'call-1' })
 > estimateMessageTokens({ role: 'tool', content: 'ok' }));
});

test('预算足够时不改变原始文本', () => {
 const text = '原始需求\n保持已有权限约束。\n测试通过后交付。';
 assert.equal(fitText(text, estimateTextTokens(text)), text);
 assert.equal(fitText(text,100000), text);
});

test('长日志压缩保留首尾和明确省略标记', () => {
 const text = '日志开始\n' + '中间运行记录'.repeat(2000) + '\n测试结果：失败';
 const shortened = fitText(text,180);
 assert.ok(shortened.startsWith('日志开始'));
 assert.ok(shortened.endsWith('测试结果：失败'));
 assert.ok(shortened.includes(TRUNCATION_MARKER));
 assert.ok(estimateTextTokens(shortened) <=180);
});

test('极小预算不输出超出预算的截断标记', () => {
 const text = '这是不可完整容纳的长文本'.repeat(100);
 assert.equal(fitText(text,0), '');
 assert.equal(fitText(text, -1), '');
 assert.equal(fitText(text,1), '');
});

test('混合 Unicode 文本压缩不会切断代理对', () => {
 const text = '🚀中文ABC😀日志\n'.repeat(1000);
 for (let limit =30; limit <=250; limit +=7) {
 const result = fitText(text, limit);
 assert.ok(estimateTextTokens(result) <= limit);
 assert.equal(Buffer.from(result, 'utf8').toString('utf8'), result);
 }
});

test('系统指令和开发者指令即使未标记 required也必须保留', () => {
 const rules = system('必须遵守工作空间权限。');
 const developer = { role: 'developer', content: '禁止自动发布。' };
 const goal = user('修复当前项目。');
 const required = [rules, developer, goal];
 const result = selectMessageGroups([
 group([rules]),
 group([developer]),
 group([user('旧历史'.repeat(100))]),
 group([goal], { required: true })
 ], { inputTokens: estimateMessagesTokens(required) });
 assert.deepEqual(result.messages, required);
 assert.deepEqual(result.selectedIndexes, [0,1,3]);
 assert.deepEqual(result.omittedIndexes, [2]);
 assert.equal(result.remainingTokens,0);
});

test('必要上下文超出预算时明确失败且禁止盲目重试', () => {
 const goal = user('用户的完整需求'.repeat(100));
 assert.throws(() => selectMessageGroups([
 group([goal], { required: true })
 ], { inputTokens:50 }), error => {
 assert.equal(error.code, 'CONTEXT_BUDGET_EXCEEDED');
 assert.equal(error.retryable, false);
 assert.ok(error.requiredTokens > error.inputTokens);
 return true;
 });
});

test('相同优先级的历史记录优先保留最近消息', () => {
 const entries = ['111', '222', '333', '444'].map(value => group([user(value)]));
 const result = selectMessageGroups(entries, {
 inputTokens: estimateMessageTokens(user('111')) *2
 });
 assert.deepEqual(result.selectedIndexes, [2,3]);
 assert.deepEqual(result.messages.map(item => item.content), ['333', '444']);
});

test('高优先级证据优先于更近的低优先级历史', () => {
 const entries = [
 group([user('111')], { priority:10 }),
 group([user('222')], { priority:1 }),
 group([user('333')], { priority:1 })
 ];
 const result = selectMessageGroups(entries, {
 inputTokens: estimateMessageTokens(user('111')) *2
 });
 assert.deepEqual(result.selectedIndexes, [0,2]);
 assert.deepEqual(result.messages.map(item => item.content), ['111', '333']);
});

test('工具调用及观察结果作为完整组保留或一起省略', () => {
 const goal = user('请继续检查。');
 const action = assistant('工具调用记录');
 const observation = user('工具执行记录'.repeat(100));
 const entries = [group([goal], { required: true }), group([action, observation])];
 const limited = selectMessageGroups(entries, {
 inputTokens: estimateMessagesTokens([goal, action])
 });
 assert.deepEqual(limited.messages, [goal]);
 const complete = selectMessageGroups(entries, {
 inputTokens: estimateMessagesTokens([goal, action, observation])
 });
 assert.deepEqual(complete.messages, [goal, action, observation]);
});

test('大体积可选组无法容纳时仍可以选择其他小组', () => {
 const small = user('小段证据');
 const large = user('历史日志'.repeat(5000));
 const result = selectMessageGroups([
 group([small]), group([large], { priority:10 })
 ], { inputTokens: estimateMessageTokens(small) });
 assert.deepEqual(result.messages, [small]);
 assert.deepEqual(result.omittedIndexes, [1]);
});

test('长对话模拟：100轮历史选择不改变原数组且不超预算', () => {
 const groups = Array.from({ length:100 }, (_, index) => group([
 user(`问题 ${index}：${'项目需求'.repeat(20)}`),
 assistant(`回答 ${index}：${'分析结果'.repeat(50)}`)
 ]));
 const goal = user('继续完成目前的任务，并保留之前确认的约束。');
 groups.push(group([goal], { required: true }));
 const original = JSON.stringify(groups);
 const result = selectMessageGroups(groups, { inputTokens:4096 });
 assert.ok(result.estimatedTokens <=4096);
 assert.equal(result.messages.at(-1), goal);
 assert.ok(result.omittedIndexes.length >0);
 assert.equal(result.estimatedTokens + result.remainingTokens,4096);
 assert.equal(JSON.stringify(groups), original);
});

test('32轮超长工具日志模拟：最新证据完整保留且总预算受控', () => {
 const rules = system('保留任务目标，遵守权限。');
 const goal = user('检查项目并给出验证结果。');
 const groups = [group([rules]), group([goal], { required: true })];
 for (let index =0; index <32; index +=1) {
 groups.push(group([
 assistant(`第 ${index +1}轮工具调用`),
 user(`第 ${index +1}轮结果：` + '测试日志'.repeat(1500))
 ], { required: index ===31 }));
 }
 const budget = resolveContextBudget({}, { maxTokens:12000 });
 const result = selectMessageGroups(groups, budget);
 assert.equal(result.messages[0], rules);
 assert.equal(result.messages[1], goal);
 assert.equal(result.messages.at(-1), groups.at(-1).messages[1]);
 assert.equal(result.messages.at(-2), groups.at(-1).messages[0]);
 assert.ok(result.estimatedTokens <= budget.inputTokens);
 assert.ok(result.omittedIndexes.length >0);
});

test('拒绝非法消息组及非法预算参数', () => {
 assert.throws(() => selectMessageGroups('invalid', { inputTokens:100 }), TypeError);
 assert.throws(() => selectMessageGroups([{}], { inputTokens:100 }), TypeError);
 assert.throws(() => selectMessageGroups([], { inputTokens: -1 }), TypeError);
 assert.throws(() => selectMessageGroups([], { inputTokens: Infinity }), TypeError);
 assert.throws(() => selectMessageGroups([], { inputTokens: NaN }), TypeError);
});

test('预算错误只携带数量和错误分类，不携带用户原始文本', () => {
 const error = contextBudgetError(10000,5000);
 assert.equal(error.requiredTokens,10000);
 assert.equal(error.inputTokens,5000);
 assert.equal(error.retryable, false);
 assert.equal(error.code, 'CONTEXT_BUDGET_EXCEEDED');
 assert.equal(Object.hasOwn(error, 'messages'), false);
 assert.equal(Object.hasOwn(error, 'content'), false);
});

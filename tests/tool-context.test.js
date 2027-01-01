'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
 resolveContextBudget,
 estimateMessagesTokens,
 TRUNCATION_MARKER
} = require('../src/main/services/context-budget');
const {
 createToolRound,
 summarizeCompletedRound,
 groupBaseMessages,
 prepareNextToolContext,
 prepareToolContext
} = require('../src/main/services/tool-context');

const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const system = content => ({ role: 'system', content });
const rules = system('遵守现有权限约束，不自动批准操作。');
const goal = user('修复项目并验证结果，保留用户手动修改。');
const baseMessages = [rules, goal];
const budgetFor = inputTokens => ({ ...resolveContextBudget(), inputTokens });

test('团队返工只释放旧对话，预算再少一个 Token 也不得丢弃原派单和草稿', () => {
  const revision = [goal, assistant('完整草稿'), user('请修订格式')];
  const input = { baseMessages: [rules, user('旧请求'), assistant('旧回复'), ...revision], requiredTurn: goal };
  const limit = estimateMessagesTokens([rules, ...revision]);
  const result = prepareToolContext({ ...input, budget: budgetFor(limit) });
  assert.deepEqual(result.messages, [rules, ...revision]);
  assert.equal(result.diagnostics.omittedHistoryGroups, 1);
  assert.throws(() => prepareToolContext({ ...input, budget: budgetFor(limit - 1) }), {
    code: 'CONTEXT_BUDGET_EXCEEDED', message: /任务要求及依赖材料/, requiredTokens: limit
  });
});

test('输入明细按发送内容归类，增量追加和最后交付不修改前次统计', () => {
  const old = [user('先检查目录'), assistant('核对完成')];
  const input = { baseMessages: [rules, ...old, goal], budget: budgetFor(5000), rounds: [], priorEntries: [] };
  const first = prepareNextToolContext(input);
  const next = round(1);
  const finalInstruction = user('请交付');
  const last = prepareNextToolContext({ ...input, rounds: [next], finalInstruction }, first);
  assert.deepEqual(last.diagnostics.breakdown, {
    rules: estimateMessagesTokens([rules, finalInstruction]), goal: estimateMessagesTokens([goal]),
    history: estimateMessagesTokens(old), tools: estimateMessagesTokens(next.messages), attachments: 0
  });
  assert.equal(first.diagnostics.breakdown.tools, 0);
  assert.equal(last.diagnostics.appendedPrefixTokens, first.diagnostics.estimatedTokens);
  assert.equal(last.diagnostics.estimatedTokens, estimateMessagesTokens(last.messages));
});

test('历史附件压缩为受保护文字后，附件用量归零，工具明细只计实际摘要', () => {
  const plain = user('保留原要求');
  const attached = user(plain.content + '旧附件内容'.repeat(900));
  const result = prepareToolContext({
    baseMessages: [rules, attached, assistant('旧结论'), goal], budget: budgetFor(1600),
    requiredTexts: new Map([[attached, plain]]), attachmentTextCosts: new Map([[attached, estimateMessagesTokens([plain])]]),
    rounds: [round(1, { repeats: 3000 }), round(2)]
  });
  assert.equal(result.diagnostics.breakdown.attachments, 0);
  assert.equal(result.diagnostics.breakdown.history, estimateMessagesTokens([plain]));
  assert.equal(result.diagnostics.summarizedRounds, 1);
  assert.equal(result.diagnostics.breakdown.tools, estimateMessagesTokens(result.messages.slice(3)));
  assert.equal(result.diagnostics.estimatedTokens, estimateMessagesTokens(result.messages));
});

function round(index, options = {}) {
 const action = options.action || 'fs.read';
 const status = options.status || 'completed';
 const path = `src/example-${index}.js`;
 const observation = options.observation || {
 ok: status === 'completed',
 path,
 size:1024,
 content: `记录开始-${index}\n${'测试日志'.repeat(options.repeats ??20)}\n记录结束-${index}`
 };
 return createToolRound({
 assistantContent: `已完成的工具请求-${index}`,
 observationContent: JSON.stringify(observation),
 record: {
 id: `tool-${index}`,
 action,
 path,
 status,
 code: observation.code || null,
 observation
 }
 });
}

function prepare(rounds, inputTokens, extra = {}) {
 return prepareToolContext({
 baseMessages,
 rounds,
 budget: budgetFor(inputTokens),
 ...extra
 });
}

test('工具上下文：无工具记录时保持原始系统规则和用户要求', () => {
 const result = prepare([],4096);
 assert.deepEqual(result.messages, baseMessages);
 assert.equal(result.diagnostics.toolRounds,0);
 assert.equal(result.diagnostics.summarizedRounds,0);
 assert.equal(result.diagnostics.latestCompressed, false);
 assert.equal(result.diagnostics.estimatedTokens, estimateMessagesTokens(baseMessages));
});

test('工具上下文：预算充足时完整保留每轮请求与观察结果', () => {
 const rounds = [round(1), round(2), round(3)];
 const expected = [...baseMessages, ...rounds.flatMap(item => item.messages)];
 const result = prepare(rounds,16384);
 assert.deepEqual(result.messages, expected);
 assert.equal(result.diagnostics.estimatedTokens, result.diagnostics.originalTokens);
 assert.equal(result.diagnostics.summarizedRounds,0);
});

test('工具上下文：预算恰好等于原文成本时不压缩', () => {
 const rounds = [round(1), round(2)];
 const original = [...baseMessages, ...rounds.flatMap(item => item.messages)];
 const budget = estimateMessagesTokens(original);
 const result = prepare(rounds, budget);
 assert.deepEqual(result.messages, original);
 assert.equal(result.diagnostics.remainingTokens,0);
});

test('工具上下文：32轮长日志不会使发给模型的消息突破输入预算', () => {
 const rounds = Array.from({ length:32 }, (_, index) => round(index +1, { repeats:1000 }));
 const result = prepare(rounds,16384);
 const stats = result.diagnostics;
 assert.equal(stats.toolRounds,32);
 assert.ok(stats.originalTokens > stats.inputTokens);
 assert.ok(stats.estimatedTokens <= stats.inputTokens);
 assert.equal(stats.estimatedTokens + stats.remainingTokens, stats.inputTokens);
 assert.ok(stats.summarizedRounds >0);
 assert.equal(result.messages[0], rules);
 assert.equal(result.messages[1], goal);
 assert.deepEqual(result.messages.slice(-2), rounds.at(-1).messages);
 assert.equal(stats.latestCompressed, false);
 assert.ok(result.messages.some(item => item.content.includes('运行时历史工具记录摘要')));
});

test('工具上下文：压缩后保留最近的连续完整工具轮次，不产生孤立结果', () => {
 const rounds = Array.from({ length:8 }, (_, index) => round(index +1, { repeats:300 }));
 const result = prepare(rounds,6000);
 const firstRetained = result.diagnostics.summarizedRounds;
 assert.ok(firstRetained >0);
 assert.ok(firstRetained < rounds.length);
 const retained = rounds.slice(firstRetained).flatMap(item => item.messages);
 assert.deepEqual(result.messages.slice(-retained.length), retained);
 for (const item of rounds.slice(0, firstRetained)) {
 assert.equal(result.messages.includes(item.messages[0]), false);
 assert.equal(result.messages.includes(item.messages[1]), false);
 }
});

test('工具上下文：最近观察结果超长时保留首尾证据及压缩标记', () => {
 const latest = round(1, { repeats:5000 });
 const result = prepare([latest],1600);
 assert.equal(result.diagnostics.latestCompressed, true);
 assert.ok(result.diagnostics.estimatedTokens <=1600);
 const last = result.messages.at(-1);
 assert.equal(last.role, 'user');
 assert.ok(last.content.includes('最近一轮工具结果，已压缩'));
 assert.ok(last.content.includes('记录开始-1'));
 assert.ok(last.content.includes('记录结束-1'));
 assert.ok(last.content.includes(TRUNCATION_MARKER));
 assert.equal(result.messages.includes(latest.messages[0]), false);
});

test('工具上下文：达到工具上限后的最终答复指令始终位于末尾', () => {
 const ending = user('已达到工具调用上限，请基于已有结果输出最终答复。');
 const rounds = [round(1, { repeats:2000 }), round(2, { repeats:2000 })];
 const result = prepare(rounds,2500, { finalInstruction: ending });
 assert.equal(result.messages.at(-1), ending);
 assert.equal(result.messages.filter(item => item === ending).length,1);
 assert.ok(result.diagnostics.estimatedTokens <=2500);
 assert.equal(result.messages[0], rules);
 assert.equal(result.messages[1], goal);
});

test('工具上下文：历史问答按整轮省略，不影响当前任务', () => {
 const oldQuestion = user('旧用户问题'.repeat(500));
 const oldAnswer = assistant('已过期的历史回答'.repeat(500));
 const recentQuestion = user('近期问题');
 const recentAnswer = assistant('近期验证结果');
 const messages = [rules, oldQuestion, oldAnswer, recentQuestion, recentAnswer, goal];
 const expected = [rules, recentQuestion, recentAnswer, goal];
 const result = prepare([], estimateMessagesTokens(expected), { baseMessages: messages });
 assert.deepEqual(result.messages, expected);
 assert.equal(result.diagnostics.omittedHistoryGroups,1);
});

test('工具上下文：开发者指令和系统规则不能因历史压缩被移除', () => {
 const developer = { role: 'developer', content: '禁止自动发布或修改系统配置。' };
 const messages = [rules, developer, user('历史'.repeat(3000)), assistant('旧回答'), goal];
 const expected = [rules, developer, goal];
 const result = prepare([], estimateMessagesTokens(expected), { baseMessages: messages });
 assert.deepEqual(result.messages, expected);
});

test('工具上下文：必要规则及当前任务超限时禁止静默截断', () => {
 assert.throws(() => prepare([],20), error => {
 assert.equal(error.code, 'CONTEXT_BUDGET_EXCEEDED');
 assert.equal(error.retryable, false);
 assert.ok(error.requiredTokens > error.inputTokens);
 return true;
 });
});

test('工具上下文：剩余空间无法表达最近证据时明确报错', () => {
 const remaining = estimateMessagesTokens(baseMessages) +10;
 assert.throws(() => prepare([round(1, { repeats:500 })], remaining), {
 code: 'CONTEXT_BUDGET_EXCEEDED'
 });
});

test('工具上下文：文件写入摘要保留路径和状态，不包含写入正文', () => {
 const entry = createToolRound({
 assistantContent: 'WRITE_PAYLOAD_NOT_FOR_SUMMARY',
 observationContent: 'RAW_OBSERVATION_NOT_FOR_SUMMARY',
 record: {
 action: 'fs.write',
 path: 'src/example.js',
 status: 'completed',
 observation: { ok: true, size:200, content: 'PRIVATE_FILE_CONTENT' }
 }
 });
 const summary = summarizeCompletedRound(entry,0);
 assert.equal(summary.action, 'fs.write');
 assert.equal(summary.path, 'src/example.js');
 assert.equal(summary.size,200);
 assert.equal(summary.executed, true);
 assert.equal(summary.mayHaveSideEffects, true);
 const serialized = JSON.stringify(summary);
 assert.equal(serialized.includes('WRITE_PAYLOAD'), false);
 assert.equal(serialized.includes('RAW_OBSERVATION'), false);
 assert.equal(serialized.includes('PRIVATE_FILE_CONTENT'), false);
});

test('工具上下文：命令执行摘要保留真实退出码而不复制命令和输出', () => {
 const entry = round(1, {
 action: 'shell.exec',
 observation: {
 ok: true,
 command: 'PRIVATE_COMMAND',
 stdout: 'PRIVATE_STDOUT',
 stderr: 'PRIVATE_STDERR',
 exitCode:1
 }
 });
 const summary = summarizeCompletedRound(entry,0);
 assert.equal(summary.exitCode,1);
 assert.equal(summary.mayHaveSideEffects, true);
 assert.equal(JSON.stringify(summary).includes('PRIVATE_'), false);
});

test('工具上下文：MCP 摘要不复制调用参数和完整响应', () => {
 const entry = round(1, {
 action: 'mcp.call',
 observation: {
 ok: true,
 arguments: { message: 'PRIVATE_ARGUMENT' },
 content: 'PRIVATE_MCP_RESULT'
 }
 });
 const summary = summarizeCompletedRound(entry,0);
 assert.equal(summary.action, 'mcp.call');
 assert.equal(summary.mayHaveSideEffects, true);
 assert.equal(JSON.stringify(summary).includes('PRIVATE_'), false);
});

test('工具上下文：只读工具不会被错误标记为有副作用', () => {
 for (const action of ['fs.read', 'fs.list']) {
 const summary = summarizeCompletedRound(round(1, { action }),0);
 assert.equal(summary.mayHaveSideEffects, undefined);
 assert.equal(summary.status, 'completed');
 }
});

test('工具上下文：已失败的操作保留失败分类而不会变成成功结果', () => {
 const entry = round(1, {
 status: 'failed',
 observation: { ok: false, code: 'ENOENT', error: '目标文件不存在。' }
 });
 const summary = summarizeCompletedRound(entry,4);
 assert.equal(summary.round,5);
 assert.equal(summary.status, 'failed');
 assert.equal(summary.code, 'ENOENT');
 assert.equal(summary.error, '目标文件不存在。');
});

test('工具上下文：无效调用轮次标记为未执行，不产生虚假操作证据', () => {
 const invalid = createToolRound({
 assistantContent: 'invalid request',
 observationContent: '工具调用参数无效。'
 });
 assert.deepEqual(summarizeCompletedRound(invalid,0), {
 round:1, status: 'invalid', executed: false
 });
});

test('工具上下文：拒绝将未结束的操作加入历史或摘要', () => {
 const pending = { action: 'fs.write', status: 'running' };
 assert.throws(() => createToolRound({
 assistantContent: 'pending', observationContent: 'pending', record: pending
 }), /未完成/);
 assert.throws(() => summarizeCompletedRound({ record: pending },0), /尚未结束/);
 const invalid = { ...round(1), record: pending };
 assert.throws(() => prepare([invalid],4096), /未结束/);
});

test('工具上下文：拒绝缺失或顺序错误的工具轮次', () => {
 assert.throws(() => prepare([{ messages: [assistant('仅有请求')] }],4096), TypeError);
 assert.throws(() => prepare([{ messages: [user('结果'), assistant('请求')] }],4096), TypeError);
 assert.throws(() => createToolRound({ assistantContent:123, observationContent: '结果' }), TypeError);
});

test('工具上下文：原生工具调用与对应结果整组保护', () => {
 const messages = [
 rules,
 user('读取已有资料'),
 { role: 'assistant', content: '', tool_calls: [{ id: 'native-1', function: { name: 'read' } }] },
 { role: 'tool', content: '已读取内容'.repeat(300), tool_call_id: 'native-1' },
 goal
 ];
 const groups = groupBaseMessages(messages);
 assert.equal(groups.length,1);
 assert.equal(groups[0].required, true);
 assert.deepEqual(groups[0].messages, messages);
 assert.throws(() => prepare([],200, { baseMessages: messages }), {
 code: 'CONTEXT_BUDGET_EXCEEDED'
 });
});

test('工具上下文：取消后不再生成下一轮模型输入', () => {
 const controller = new AbortController();
 controller.abort();
 assert.throws(() => prepare([round(1)],4096, { signal: controller.signal }), {
 code: 'CHAT_ABORTED', retryable: false
 });
});

test('工具上下文：压缩过程不修改原始工具记录和基础消息', () => {
 const rounds = [round(1, { repeats:5000 }), round(2, { repeats:3000 })];
 const original = JSON.stringify({ baseMessages, rounds });
 const result = prepare(rounds,2500);
 assert.ok(result.diagnostics.estimatedTokens < result.diagnostics.originalTokens);
 assert.equal(JSON.stringify({ baseMessages, rounds }), original);
});

test('工具上下文：预算诊断不包含对话、路径、工具参数或观察正文', () => {
 const result = prepare([round(1), round(2)],4096);
 const serialized = JSON.stringify(result.diagnostics);
 for (const fragment of ['src/example', '测试日志', '修复项目', '权限约束', 'fs.read']) {
 assert.equal(serialized.includes(fragment), false);
 }
});

test('工具上下文：非法预算及非法基础消息明确失败', () => {
 assert.throws(() => prepare([], -1), TypeError);
 assert.throws(() => prepare([], Infinity), TypeError);
 assert.throws(() => prepare([], NaN), TypeError);
 assert.throws(() => prepare([],4096, { baseMessages: null }), TypeError);
 assert.throws(() => prepare([],4096, { baseMessages: [{}] }), TypeError);
 assert.throws(() => prepare(null,4096), TypeError);
});

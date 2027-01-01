'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TeamStore } = require('../src/main/team/team-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');

const engineer = { agentId: 'agent-engineer', task: '检查工程文件', dependsOn: [] };
const writer = { agentId: 'agent-writer', task: '整理独立报告', dependsOn: [] };
const open = '<<<' + 'MA_TOOL_CALL';
const close = 'MA_TOOL_CALL_END' + '>>>';
const fileCall = `${open}\n${JSON.stringify({ action: 'fs.read', args: { path: 'src/example.js' } })}\n${close}`;

function fixture({ assignments = [engineer], stream, execute, planner, maxToolRounds =4 }) {
 const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-team-runtime-'));
 const store = new TeamStore(path.join(dir, 'team.json'));
 const events = [];
 const requests = [];
 const operations = [];
 const plans = [];
 const orchestrator = new TeamOrchestrator({
 store,
 getConfig: () => ({ apiKey: 'offline-only', model: 'stub-model', baseUrl: 'https://offline.invalid/v1' }),
 maxToolRounds,
 maxParallelAgents:2,
 directChatImpl: async (_config, request) => {
 plans.push(request);
 if (planner) return planner(request);
 return { content: JSON.stringify({ summary: '离线测试', assignments }) };
 },
 streamChatImpl: async (_config, request, handlers) => {
 const synthesis = request.messages[0].content.includes('综合各成员结果');
 const index = requests.length;
 requests.push({ synthesis, request });
 const result = await stream({ request, handlers, synthesis, index });
 if (typeof result === 'string') {
 handlers?.onDelta?.(result, result);
 return { content: result };
 }
 return result;
 }
 });
 if (execute) {
 orchestrator.toolRunner = {
 describeContext: () => '仅限离线工具替身',
 execute: async (action, context) => {
 operations.push({ action, context });
 return execute(action, context);
 }
 };
 }
 return {
 store, events, requests, operations, plans, orchestrator,
 run: () => orchestrator.start(
 { groupId: 'group-default', text: '执行离线回归任务' },
 (type, payload) => events.push({ type, payload })
 ),
 latest: () => store.snapshot().runs[0],
 messages: () => store.listMessages('group-default'),
 eventCount: type => events.filter(event => event.type === type).length
 };
}

test('Team: all members failing cannot produce a successful final answer', async () => {
 const f = fixture({
 assignments: [engineer, writer],
 stream: async () => { throw new Error('离线模拟：上游暂不可用'); }
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(f.latest().status, 'failed');
 assert.deepEqual(f.latest().steps.map(step => step.status), ['failed', 'failed']);
 assert.equal(f.eventCount('run-failed'),1);
 assert.equal(f.eventCount('run-completed'),0);
 assert.equal(f.eventCount('synthesis-started'),0);
 assert.equal(f.messages().some(message => message.kind === 'final-answer'), false);
});

test('Team: failed prerequisite plus skipped dependent is not a successful run', async () => {
 const f = fixture({
 assignments: [engineer, { ...writer, dependsOn: [0] }],
 stream: async () => { throw Object.assign(new Error('额度不足'), { status:429 }); }
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(f.latest().status, 'failed');
 assert.deepEqual(f.latest().steps.map(step => step.status), ['failed', 'skipped']);
 assert.equal(f.requests.length,1);
 assert.equal(f.eventCount('step-skipped'),1);
 assert.equal(f.eventCount('run-completed'),0);
});

test('Team: independent successful work survives another member failure without a completion trigger', async () => {
 const f = fixture({
 assignments: [engineer, writer],
 stream: async ({ index, synthesis, request }) => {
 if (synthesis) {
 assert.doesNotMatch(JSON.stringify(request.messages), /FAILURE_SENTINEL/);
 return '保留的有效成果';
 }
 if (index ===0) throw new Error('FAILURE_SENTINEL');
 return '保留的有效成果';
 }
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(result.partial, true);
 assert.equal(f.latest().status, 'partial');
 assert.equal(f.latest().steps.filter(step => step.status === 'completed').length,1);
 assert.equal(f.latest().steps.filter(step => step.status === 'failed').length,1);
 assert.match(result.finalContent, /保留的有效成果/);
 assert.doesNotMatch(result.finalContent, /FAILURE_SENTINEL/);
 assert.equal(f.eventCount('run-partial'),1);
 assert.equal(f.eventCount('run-completed'),0);
 assert.equal(f.eventCount('run-failed'),0);
 assert.ok(f.messages().some(message => message.kind === 'agent-result' && message.content === '保留的有效成果'));
});

test('Team: completed text beginning with an error-like phrase remains legitimate output', async () => {
 const f = fixture({
 stream: async ({ synthesis }) => synthesis ? '已核实是示例文本' : '该成员执行失败：这是文案示例，不是实际错误。'
 });
 const result = await f.run();
 assert.equal(result.ok, true);
 assert.equal(f.latest().status, 'completed');
 assert.equal(f.eventCount('synthesis-started'),1);
 assert.equal(f.eventCount('run-completed'),1);
 assert.equal(result.finalContent, '已核实是示例文本');
});

test('Team: user denial terminates the member loop and cannot be converted to success', async () => {
 const f = fixture({
 stream: async ({ index }) => index ===0 ? fileCall : '不应发起后续模型请求',
 execute: async () => ({ ok: false, terminal: true, code: 'user_denied', error: '用户拒绝操作' })
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(f.operations.length,1);
 assert.equal(f.requests.length,1);
 assert.equal(f.eventCount('tool-started'),1);
 assert.equal(f.eventCount('tool-completed'),1);
 assert.equal(f.latest().steps[0].status, 'failed');
 assert.equal(f.latest().steps[0].toolCalls[0].status, 'failed');
 assert.equal(f.latest().steps[0].toolCalls[0].code, 'user_denied');
 assert.equal(f.eventCount('run-completed'),0);
});

test('Team: repeated ENOENT is blocked before a second physical read', async () => {
 const f = fixture({
 stream: async () => fileCall,
 execute: async () => ({ ok: false, terminal: false, code: 'ENOENT', error: '路径不存在' })
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(f.operations.length,1);
 assert.equal(f.requests.length,2);
 assert.equal(f.latest().steps[0].status, 'failed');
});

test('Team: incomplete result cannot execute even a syntactically valid tool message', async () => {
 const f = fixture({
 stream: async () => ({ content: fileCall, complete: false, status: 'interrupted' }),
 execute: async () => ({ ok: true, content: '不应执行' })
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(f.operations.length,0);
 assert.equal(f.requests.length,1);
 assert.equal(f.eventCount('step-completed'),0);
});

test('Team: empty model result cannot replay a previous tool call', async () => {
 const f = fixture({
 stream: async ({ index }) => index ===0 ? fileCall : { content: '' },
 execute: async () => ({ ok: true, content: '离线结果' })
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(f.operations.length,1);
 assert.equal(f.requests.length,2);
 assert.equal(f.latest().steps[0].status, 'failed');
});

test('Team: reaching tool limit is not a completed expert delivery', async () => {
 const f = fixture({
 maxToolRounds:1,
 stream: async () => fileCall,
 execute: async () => ({ ok: true, content: '离线结果' })
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(f.operations.length,1);
 assert.equal(f.requests.length,2);
 assert.equal(f.latest().steps[0].status, 'failed');
 assert.equal(f.eventCount('run-completed'),0);
});

test('Team: planner receives the same run cancellation signal as members', async () => {
 const f = fixture({ stream: async ({ synthesis }) => synthesis ? '最终汇总' : '有效结果' });
 const result = await f.run();
 assert.equal(result.ok, true);
 assert.ok(f.plans[0].signal instanceof AbortSignal);
 assert.equal(f.plans[0].signal, f.requests[0].request.signal);
});

test('Team: planner cancellation cannot start a fallback plan', async () => {
 const f = fixture({
 planner: async () => { throw Object.assign(new Error('已停止'), { code: 'CHAT_ABORTED' }); },
 stream: async () => '不应进入成员执行'
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(result.canceled, true);
 assert.equal(f.latest().status, 'canceled');
 assert.equal(f.requests.length,0);
 assert.equal(f.eventCount('run-canceled'),1);
 assert.equal(f.eventCount('run-completed'),0);
});

test('Team: failed synthesis does not commit a partial model answer as final', async () => {
 const f = fixture({
 stream: async ({ synthesis }) => synthesis
 ? { content: '半截汇总', status: 'incomplete', complete: false }
 : '完整成员交付物'
 });
 const result = await f.run();
 assert.equal(result.ok, false);
 assert.equal(f.eventCount('run-completed'),0);
 assert.equal(f.messages().some(message => message.kind === 'final-answer' && message.content === '半截汇总'), false);
 assert.ok(f.messages().some(message => message.kind === 'agent-result' && message.content === '完整成员交付物'));
});

test('Team: tool records preserve status but do not persist raw observation payloads', async () => {
 const f = fixture({
 stream: async ({ index, synthesis }) => synthesis ? '已汇总' : index ===0 ? fileCall : '已读取',
 execute: async () => ({ ok: true, content: 'RAW_TOOL_OBSERVATION_SENTINEL' })
 });
 const result = await f.run();
 assert.equal(result.ok, true);
 assert.equal(f.operations.length,1);
 const record = f.latest().steps[0].toolCalls[0];
 assert.equal(record.status, 'completed');
 assert.equal(record.action, 'fs.read');
 assert.doesNotMatch(JSON.stringify(record), /RAW_TOOL_OBSERVATION_SENTINEL/);
 for (const event of f.events.filter(item => item.type === 'tool-completed')) {
 assert.doesNotMatch(JSON.stringify(event.payload), /RAW_TOOL_OBSERVATION_SENTINEL/);
 }
});

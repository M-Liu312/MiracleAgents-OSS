'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateMessagesTokens, estimateMessageTokens, resolveContextBudget } = require('../src/main/services/context-budget');
const { prepareProjectHistory } = require('../src/main/services/project-history');
const { createToolRound, prepareToolContext } = require('../src/main/services/tool-context');
const { buildProjectMessages } = require('../src/main/services/project-prompts');
const {
  buildChatRequestBody, buildResponsesRequestBody, buildGeminiRequestBody
} = require('../src/main/adapters/model-direct');

const user = content => ({ role: 'user', content });
const assistant = content => ({ role: 'assistant', content });
const budget = resolveContextBudget();

test('复现 alpha.10 第 17 轮 32041 / 26050，孤立旧回答不得挤掉最近命令证据', () => {
  const message = (role, tokens) => ({ role, content: 'abc'.repeat(tokens - 12) });
  const rules = message('system', 2144);
  const orphan = message('assistant', 22827);
  const goal = message('user', 63);
  const baseMessages = [rules, orphan, goal];
  assert.equal(budget.inputTokens, 26050);
  assert.equal(estimateMessagesTokens(baseMessages), 25034);

  const command = output => createToolRound({
    assistantContent: 'abc', observationContent: output,
    record: { action: 'shell.exec', status: 'completed', observation: { ok: true } }
  });
  const previous = Array.from({ length: 16 }, () => command('abc'.repeat(10000)));
  const probe = prepareToolContext({
    baseMessages: [goal], rounds: [...previous, command('abc')], budget: { inputTokens: 8000 }
  });
  const ledgerCost = estimateMessageTokens(probe.messages[1]);
  const latest = command('abc'.repeat(32041 - 25034 - ledgerCost - 25));
  assert.equal(25034 + ledgerCost + estimateMessagesTokens(latest.messages), 32041);
  // 旧算法只剩 210，连压缩说明、最近结果摘要及 96 Tokens 最小节选都放不下。
  assert.equal(26050 - 25034 - ledgerCost, 210);
  const result = prepareToolContext({ baseMessages, rounds: [...previous, latest], budget });
  assert.deepEqual(result.messages.slice(0, 2), [rules, goal]);
  assert.deepEqual(result.messages.slice(-2), latest.messages);
  assert.equal(result.diagnostics.toolRounds, 17);
  assert.ok(result.diagnostics.estimatedTokens <= 26050);
  assert.deepEqual(buildProjectMessages({ history: [orphan, goal] }).slice(1), [goal]);
});

test('Craft 保留 30 条之外的原始目标、后续要求及当前任务，不重读旧附件', async () => {
  const messages = [{ ...user('原始目标，不得发布'), attachments: [{ kind: 'text' }] }];
  for (let i = 1; i <= 20; i++) messages.push(user('约束' + i), assistant('历史分析'.repeat(300)));
  const currentMessage = user('继续本轮验证');
  messages.push(currentMessage);
  const systemMessages = [{ role: 'system', content: '系统要求' }, { role: 'developer', content: '开发约束' }];
  const { history, requiredTexts } = await prepareProjectHistory({
    messages, currentMessage, systemMessages, preserveUserText: true,
    attachmentStore: { buildUserContent() { assert.fail('不应读取旧附件'); } }
  });
  const baseMessages = [...systemMessages, ...history];
  const result = prepareToolContext({ baseMessages, requiredTexts, budget: { inputTokens: 750 } });
  assert.deepEqual(result.messages.slice(0, 2), systemMessages);
  assert.deepEqual(result.messages.slice(2).map(m => typeof m.content === 'string' ? m.content : m.content[0].text),
    messages.filter(m => m.role === 'user').map(m => m.content));
  assert.throws(() => prepareToolContext({ baseMessages, requiredTexts, budget: { inputTokens: 100 } }),
    error => error.code === 'CONTEXT_BUDGET_EXCEEDED' && error.breakdown.history > 100
      && error.message.includes('之前的用户要求') && !error.message.includes('不得发布'));
});

test('详细账本过大时压缩为路径索引，保留写入、真实命令退出码、测试统计及收尾指令', () => {
  const rounds = Array.from({ length: 95 }, (_, i) => createToolRound({
    assistantContent: 'private arguments', observationContent: 'private output'.repeat(800),
    record: i === 20 ? {
      action: 'shell.exec', status: 'completed',
      observation: { command: 'node --test', code: 0, stdout: 'ℹ tests 323\nℹ pass 323\nℹ fail 0\n' }
    } : {
      action: i === 0 ? 'fs.write' : 'fs.read', path: 'src/long-location/file.js', status: 'completed'
    }
  }));
  rounds.push(createToolRound({
    assistantContent: 'last', observationContent: 'last evidence',
    record: { action: 'fs.read', status: 'completed' }
  }));
  const finalInstruction = user('立即交付');
  const input = { baseMessages: [user('目标')], rounds, finalInstruction, budget: { inputTokens: 2800 } };
  const result = prepareToolContext(input);
  assert.equal(result.diagnostics.compactCheckpoint, true);
  assert.ok(estimateMessagesTokens(result.messages) <= 2800);
  const ledger = result.messages[1].content;
  assert.match(ledger, /file\.js/);
  assert.match(ledger, /fs.write/);
  assert.match(ledger, /"exitCode":0/);
  assert.match(ledger, /"pass":323/);
  assert.doesNotMatch(ledger, /private/);
  assert.equal(result.messages.at(-1), finalInstruction);
  assert.equal(rounds[0].messages[0].content, 'private arguments');
});

test('96 轮经 Chat、Responses、Gemini 请求适配后仍保留开头指令、超长目标和所有工具对', () => {
  const goal = 'a'.repeat(120001) + '末尾要求';
  const messages = [{ role: 'developer', content: '不得发布' }, user([{ type: 'text', text: goal }])];
  for (let i = 1; i <= 96; i++) messages.push(assistant('call ' + i), user('result ' + i));
  const chat = buildChatRequestBody({}, { messages });
  assert.equal(chat.messages.length, 194);
  assert.equal(chat.messages[0].role, 'system');
  assert.equal(chat.messages[1].content[0].text, goal);
  const responses = buildResponsesRequestBody({}, { messages });
  assert.equal(responses.instructions, '不得发布');
  assert.equal(responses.input.length, 193);
  assert.equal(responses.input[0].content[0].text, goal);
  const gemini = buildGeminiRequestBody({}, { messages });
  assert.equal(gemini.contents.length, 193);
  assert.equal(gemini.contents[0].parts[0].text, goal);
  assert.equal(gemini.contents.at(-1).parts[0].text, 'result 96');
});

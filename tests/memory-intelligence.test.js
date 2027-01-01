'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const {
  shouldExtractMemories,
  normalizeFacts,
  extractConversationFacts
} = require('../src/main/memory/memory-intelligence');
const { buildProjectMessages } = require('../src/main/services/project-prompts');
const { MemoryStore } = require('../src/main/memory/memory-store');

test('memory extraction only runs for stable judgments or sufficiently detailed requirements', () => {
  assert.equal(shouldExtractMemories({ userText: '好的', assistantText: 'ok' }), false);
  assert.equal(shouldExtractMemories({ userText: '继续', assistantText: '...' }), false);
  assert.equal(shouldExtractMemories({ userText: '以后默认使用官方 API。' }), true);
  assert.equal(
    shouldExtractMemories({
      userText: '请把这个页面的三栏宽度做成可拖拽并记住用户调整结果。',
      assistantText: '可以实现。'
    }),
    true
  );
});

test('memory extraction parses JSON, removes bullets and drops secrets', async () => {
  let called = 0;
  const chat = async () => {
    called += 1;
    return {
      content: [
        '```json',
        JSON.stringify({
          memories: [
            '- 用户要求 Bot 执行模型可单独覆盖 Agent 模型。',
            'API Key 是 sk-abcdefghijklmnopqrstuvwxyz123456',
            '',
            '用户要求 Bot 执行模型可单独覆盖 Agent 模型。'
          ]
        }),
        '```'
      ].join('\n')
    };
  };

  const facts = await extractConversationFacts({
    chat,
    config: { model: 'test-model' },
    source: 'project-chat',
    userText: '以后 Bot 要能单独选择执行模型。',
    assistantText: '已完成设计。'
  });

  assert.equal(called, 1);
  assert.deepEqual(facts, ['用户要求 Bot 执行模型可单独覆盖 Agent 模型。']);
});

test('trivial conversation does not invoke extraction model', async () => {
  let called = 0;
  const facts = await extractConversationFacts({
    chat: async () => { called += 1; return { content: '{"memories":[]}' }; },
    config: { model: 'test-model' },
    userText: '谢谢',
    assistantText: '不客气'
  });
  assert.deepEqual(facts, []);
  assert.equal(called, 0);
});

test('project prompt injects relevant long-term memory as system context', () => {
  const messages = buildProjectMessages({
    mode: 'craft',
    history: [{ role: 'user', content: '继续实现' }],
    memoryContext: '1. 安装包禁止写入构建机绝对路径。'
  });
  assert.match(messages[0].content, /长期记忆/);
  assert.match(messages[0].content, /禁止写入构建机绝对路径/);
});

test('memory store treats punctuation-only variants as duplicates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-memory-'));
  const store = new MemoryStore(path.join(dir, 'memories.json'));
  const first = store.add({ content: '用户要求：所有安装包禁止写入构建机绝对路径。', source: 'manual' });
  const second = store.add({ content: '用户要求所有安装包禁止写入构建机绝对路径', source: 'auto-project' });
  assert.equal(second.id, first.id);
  assert.equal(store.list().length, 1);
});

test('normalizeFacts accepts object items and caps output', () => {
  const facts = normalizeFacts({
    memories: [{ content: '第一条稳定偏好。' }, '第二条稳定约束。']
  });
  assert.deepEqual(facts, ['第一条稳定偏好。', '第二条稳定约束。']);
});

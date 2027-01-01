const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectChatStore } = require('../src/main/services/project-store');
const { buildProjectMessages, getModeRequestOptions } = require('../src/main/services/project-prompts');

function tempStore() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-ng-modes-')), 'chats.json');
  return { file, store: new ProjectChatStore(file) };
}

test('builds Ask/Plan/Craft system instructions while preserving conversation roles', () => {
  const messages = buildProjectMessages({
    mode: 'plan',
    history: [
      { role: 'user', content: '帮我重构接口' },
      { role: 'assistant', content: '请先说明约束。' }
    ]
  });

  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /Plan 模式/);
  assert.equal(messages[1].content, '帮我重构接口');
  assert.equal(messages.at(-1).role, 'assistant');
});

test('Craft prompt requires real tool results and injects tool context', () => {
  const withoutTools = buildProjectMessages({ mode: 'craft', history: [] });
  assert.match(withoutTools[0].content, /没有真实工具返回时/);
  assert.doesNotMatch(withoutTools[0].content, /fs\.write/);

  const withTools = buildProjectMessages({
    mode: 'craft',
    history: [],
    toolContext: '文件工具：fs.read / fs.write'
  });
  assert.match(withTools[0].content, /fs\.write/);
});

test('injects caller-provided read-only tool context in Ask mode', () => {
  const messages = buildProjectMessages({
    mode: 'ask',
    history: [],
    toolContext: '文件工具：fs.list / fs.read'
  });
  assert.match(messages[0].content, /fs\.read/);
});

test('uses mode sampling defaults only for chat protocols that accept them', () => {
  assert.equal(getModeRequestOptions('ask', 'chat').temperature, 0.2);
  assert.equal(getModeRequestOptions('plan', 'chat').temperature, 0.1);
  assert.equal(getModeRequestOptions('craft', 'chat').temperature, 0.35);
  assert.deepEqual(getModeRequestOptions('craft', 'responses'), {});
});

test('preserves multimodal user content blocks in model messages', () => {
  const image = { type: 'image', dataUrl: 'data:image/png;base64,QUJD', mimeType: 'image/png' };
  const messages = buildProjectMessages({
    mode: 'craft',
    history: [{ role: 'user', content: [{ type: 'text', text: '请看附件' }, image] }]
  });
  assert.deepEqual(messages[1].content, [{ type: 'text', text: '请看附件' }, image]);
});

test('persists attachments and derives attachment-only conversation title', () => {
  const { store } = tempStore();
  const conversation = store.createConversation({ mode: 'ask' });
  const result = store.appendMessage(conversation.id, {
    role: 'user',
    content: '',
    attachments: [{ id: 'att-1', name: '需求说明.md', kind: 'text', relativePath: 'pending/a.md' }]
  });
  assert.equal(result.message.attachments[0].name, '需求说明.md');
  assert.match(result.conversation.title, /需求说明\.md/);
});

test('persists conversation mode, message mode and pin ordering', () => {
  const { file, store } = tempStore();
  const first = store.createConversation({ mode: 'ask' });
  const second = store.createConversation({ mode: 'craft' });

  store.appendMessage(first.id, { role: 'user', content: '第一个任务', mode: 'plan' });
  store.setMode(first.id, 'plan');
  store.setPinned(first.id, true);
  store.finalize();

  const reopened = new ProjectChatStore(file);
  const list = reopened.listConversations();
  assert.equal(list[0].id, first.id);
  assert.equal(list[0].pinned, true);
  assert.equal(list[0].mode, 'plan');
  assert.equal(list[1].mode, 'craft');
  assert.equal(reopened.getConversation(first.id).messages[0].mode, 'plan');
  assert.equal(second.pinned, false);
});

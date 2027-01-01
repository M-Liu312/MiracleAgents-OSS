const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectChatStore, conversationSummary } = require('../src/main/services/project-store');

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-ng-store-')), 'chats.json');
}

test('creates, titles and persists project conversations', () => {
  const file = tempFile();
  const store = new ProjectChatStore(file);
  const conversation = store.createConversation();

  assert.equal(conversation.title, '新的任务');
  const appended = store.appendMessage(conversation.id, { role: 'user', content: '  帮我审查这段代码  ' });
  assert.equal(appended.conversation.title, '帮我审查这段代码');
  assert.equal(appended.message.role, 'user');

  store.persistNow();
  const reopened = new ProjectChatStore(file);
  assert.equal(reopened.listConversations().length, 1);
  assert.equal(reopened.getConversation(conversation.id).messages[0].content, '  帮我审查这段代码  ');
});

test('renames and deletes conversations', () => {
  const store = new ProjectChatStore(tempFile());
  const first = store.createConversation();
  const second = store.createConversation();

  store.renameConversation(first.id, '  新标题  ');
  assert.equal(store.getConversation(first.id).title, '新标题');
  assert.throws(() => store.renameConversation(first.id, '   '), /名称不能为空/);
  assert.equal(store.getConversation(first.id).title, '新标题');

  store.deleteConversation(second.id);
  assert.equal(store.listConversations().length, 1);
  assert.throws(() => store.deleteConversation(second.id), /不存在/);
});

test('产物检索按项目与任务隔离，折叠历史与同一路径的最新记录和详情一致', t => {
  const file = tempFile();
  const store = new ProjectChatStore(file);
  t.after(() => { store.finalize(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
  const first = store.createConversation({ projectId: 'alpha' });
  const other = store.createConversation({ projectId: 'beta' });
  const shared = { type: 'file', id: 'old', name: 'Report.MD', path: 'docs\\Report.MD', size: 1 };
  const changed = { ...shared, size: 10, id: 'new' };
  const dir = { type: 'directory', id: 'folder', path: 'docs', name: 'docs' };
  const append = (task, artifacts) => store.appendMessage(task.id, {
    role: 'assistant', content: '不应出现在检索结果', run: { artifacts, steps: [] }
  });
  append(first, [shared, dir]);
  append(first, [changed]);
  append(other, [shared]);
  for (let i = 0; i < 65; i++) store.appendMessage(first.id, { role: 'user', content: '后续问题' });
  assert.deepEqual(store.readMessages(first.id).artifacts, [changed, dir]);
  assert.deepEqual(store.searchArtifacts(' DOCS/report ', 'alpha').items, [
    { conversationId: first.id, type: 'file', name: shared.name, path: shared.path }
  ]);
  assert.equal(store.searchArtifacts('report').items.length, 2);
  assert.equal(store.searchArtifacts('docs', 'alpha').items.length, 2);
  assert.deepEqual(store.searchArtifacts('', 'unknown').items, []);
  assert.deepEqual(store.searchArtifacts('后续问题').items, []);
  store.deleteConversation(first.id);
  assert.deepEqual(store.searchArtifacts('', 'alpha').items, []);
});

test('产物分页在筛选后计算偏移，拒绝无效参数', t => {
  const file = tempFile();
  const store = new ProjectChatStore(file);
  t.after(() => { store.finalize(); fs.rmSync(path.dirname(file), { recursive: true, force: true }); });
  const conversation = store.createConversation();
  const artifacts = Array.from({ length: 102 }, (_, i) => {
    const name = i + (i % 2 ? '.ts' : '.js');
    return { id: 'same-legacy-id', name, path: 'src/' + name, type: 'file' };
  });
  store.appendMessage(conversation.id, { role: 'assistant', content: 'ok', run: { artifacts } });
  const first = store.searchArtifacts('.ts', 'default');
  assert.equal(first.items.length, 50);
  assert.equal(first.nextOffset, 50);
  const last = store.searchArtifacts('.ts', 'default', first.nextOffset);
  assert.deepEqual(last.items.map(item => item.name), ['101.ts']);
  assert.equal(last.nextOffset, null);
  assert.throws(() => store.searchArtifacts('', ''), /项目标识/);
  assert.throws(() => store.searchArtifacts(null), /关键词/);
  for (const offset of [-1, 1.5, '1', null]) {
    assert.throws(() => store.searchArtifacts('', undefined, offset), /分页/);
  }
});

test('updates streamed assistant message state', () => {
  const store = new ProjectChatStore(tempFile());
  const conversation = store.createConversation();
  const { message } = store.appendMessage(conversation.id, { role: 'assistant', content: '部分内容' });
  store.updateMessage(conversation.id, message.id, { content: '完整内容', canceled: true });

  const saved = store.getConversation(conversation.id).messages[0];
  assert.equal(saved.content, '完整内容');
  assert.equal(saved.canceled, true);
});

test('persists structured run trace on assistant messages', () => {
  const file = tempFile();
  const store = new ProjectChatStore(file);
  const conversation = store.createConversation();
  const run = {
    requestId: 'run-1',
    status: 'completed',
    steps: [{ id: 'tool-1', type: 'tool', label: '写入文件', status: 'completed' }],
    artifacts: [{ id: 'artifact-1', type: 'file', path: 'C:\\tmp\\demo.txt' }]
  };

  store.appendMessage(conversation.id, { role: 'user', content: '执行任务' });
  store.appendMessage(conversation.id, { role: 'assistant', content: '已完成', run });
  store.persistNow();

  const reopened = new ProjectChatStore(file);
  const saved = reopened.getConversation(conversation.id).messages.at(-1);
  assert.equal(saved.run.requestId, 'run-1');
  assert.equal(saved.run.steps[0].label, '写入文件');
  assert.equal(saved.run.artifacts[0].path, 'C:\\tmp\\demo.txt');
});

test('任务列表不含正文，按游标读取 60 条，追加后向前翻页无遗漏或重复', t => {
  const store = new ProjectChatStore(tempFile());
  t.after(() => store.finalize());
  const item = store.createConversation();
  const messages = Array.from({ length: 125 }, (_, i) => ({
    id: 'm-' + i, role: 'assistant', content: '正文 ' + i,
  }));
  item.messages = messages;
  const summary = conversationSummary(item);
  assert.equal(summary.messageCount, 125);
  assert.equal('messages' in summary, false);
  const recent = store.readMessages(item.id);
  assert.deepEqual(recent.messages, messages.slice(-60));
  assert.equal(recent.earlier, 65);
  store.appendMessage(item.id, { role: 'user', content: '新消息' });
  const middle = store.readMessages(item.id, { beforeId: recent.messages[0].id });
  const first = store.readMessages(item.id, { beforeId: middle.messages[0].id });
  assert.equal(middle.earlier, 5);
  assert.equal(first.earlier, 0);
  assert.deepEqual([...first.messages, ...middle.messages, ...recent.messages], messages.slice(0, 125));
  assert.deepEqual(store.readMessages(item.id, { firstId: 'm-5' }).messages, messages.slice(5));
  assert.deepEqual(store.readMessages(item.id, { all: true }).messages, messages);
});

test('搜索覆盖未加载正文，旧产物按路径保留最新状态，跨会话游标不泄漏消息', t => {
  const store = new ProjectChatStore(tempFile());
  t.after(() => store.finalize());
  const item = store.createConversation();
  const other = store.createConversation({ title: '另一个任务' });
  const artifact = { type: 'file', path: 'old.txt', size: 42 };
  item.messages = Array.from({ length: 65 }, (_, i) => ({
    id: 'm-' + i, role: 'assistant', content: i ? '短消息' : 'PrivatePrefix',
    run: { artifacts: i < 2 ? [{ ...artifact, size: i ? 42 : 1 }] : [] }
  }));
  assert.deepEqual(store.searchConversations(' privateprefix '), [item.id]);
  assert.deepEqual(store.searchConversations('另一个'), [other.id]);
  assert.deepEqual(store.readMessages(item.id).artifacts, [artifact]);
  assert.throws(() => store.readMessages(other.id, { beforeId: 'm-4' }), /找不到/);
  assert.throws(() => store.readMessages(item.id, { all: 'false' }), /参数/);
  assert.throws(() => store.searchConversations({}), /关键词/);
  assert.throws(() => store.readMessages('deleted'), /不存在/);
});

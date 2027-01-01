'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ts = require('typescript');
const { TeamStore } = require('../src/main/team/team-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { SkillStore } = require('../src/main/skills/skill-store');
const { ProjectChatStore } = require('../src/main/services/project-store');
const { UsageStore } = require('../src/main/services/usage-store');

const handlers = new Map();
const renderer = new EventEmitter();
const sender = { isDestroyed: () => false, send: (channel, data) => renderer.emit(channel, {}, data) };
let api;
const shell = {};
const electron = require.resolve('electron');
const original = require.cache[electron];
let registerIpc;
try {
  require.cache[electron] = { loaded: true, exports: {
    app: { on() {} }, shell, BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle(channel, fn) {
      assert.ok(!handlers.has(channel), '重复注册 ' + channel);
      handlers.set(channel, fn);
    } },
    ipcRenderer: renderer,
    contextBridge: { exposeInMainWorld(name, value) {
      assert.equal(name, 'ma');
      api = value;
    } }
  } };
  ({ registerIpc } = require('../src/main/ipc/register-ipc'));
  require('../src/preload/preload');
} finally {
  if (original) require.cache[electron] = original;
  else delete require.cache[electron];
}

function setup(t, services = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-contract-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  handlers.clear();
  registerIpc({ paths: { userData: () => root, skillsDir: () => root, workspaceDir: () => root }, ...services });
  renderer.invoke = async (channel, ...args) => handlers.get(channel)({ sender }, ...args);
}

const methods = () => Object.entries(api).flatMap(([group, entries]) =>
  Object.entries(entries).map(([name, fn]) => ({ key: group + '.' + name, name, fn })));

test('预加载桥与 MaApi 的命名空间、方法及参数个数一致', () => {
  const file = require.resolve('../src/preload/types.d.ts');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const declaration = source.statements.find(item => ts.isInterfaceDeclaration(item) && item.name.text === 'MaApi');
  const typed = declaration.members.flatMap(group => group.type.members.map(member =>
    group.name.text + '.' + member.name.text + '/' + member.type.parameters.length));
  assert.deepEqual(methods().map(({ key, fn }) => key + '/' + fn.length).sort(), typed.sort());
});

test('预加载请求均有唯一主进程处理器，事件只转发数据且能独立退订', t => {
  setup(t);
  const channels = new Set();
  renderer.invoke = channel => channels.add(channel);
  for (const { name, key, fn } of methods()) {
    if (!name.startsWith('on')) {
      fn();
      continue;
    }
    const calls = [];
    const off = fn((...args) => calls.push(args));
    const second = fn(() => {});
    const [channel] = renderer.eventNames();
    assert.equal(renderer.listenerCount(channel), 2, key);
    renderer.emit(channel, { sender }, { value: key });
    off();
    off();
    assert.equal(renderer.listenerCount(channel), 1, key);
    renderer.emit(channel, { sender }, {});
    second();
    assert.deepEqual(calls, [[{ value: key }]], key);
    assert.deepEqual(renderer.eventNames(), [], key);
  }
  assert.deepEqual([...channels].sort(), [...handlers.keys()].sort());
});

test('原生对话隔离 API 配置、自动记忆与历史附件，按账号返回用量记账', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-native-ipc-'));
  const projectStore = new ProjectChatStore(path.join(root, 'projects.json'));
  const usageStore = new UsageStore(path.join(root, 'usage.json'));
  t.after(() => {
    projectStore.finalize();
    usageStore.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const requests = [];
  const codexClient = {
    listModels: async () => ({ models: [{ id: 'local', isDefault: true }] }),
    async streamChat(config, payload, handlers) {
      requests.push({ config, payload });
      handlers.onDelta('原生', '原生');
      return { content: '原生回复', model: config.model, reasoningEffort: 'low',
        usage: { inputTokens: 100, outputTokens: 8, cacheReadTokens: 40 } };
    }
  };
  setup(t, { projectStore, usageStore, codexClient, fileTools: {},
    store: { resolveRequestConfig() { assert.fail('不应调用 API'); } },
    memoryStore: { search() { assert.fail('不应读取全局记忆'); } } });
  const { models } = await api.projectChat.codexModels();
  const { id } = await api.projectChat.create({
    mode: 'plan', model: models[0].id, providerId: 'codex-native', reasoningEffort: 'medium'
  });
  projectStore.appendMessage(id, { role: 'user', content: '前一轮', attachments: [{ relativePath: 'secret.txt' }] });
  const query = { conversationId: id, requestId: 'r1', text: '制定计划' };
  await assert.rejects(api.projectChat.send({ ...query, mode: 'craft' }), /绑定项目目录/);
  const result = await api.projectChat.send(query);
  assert.equal(result.ok, true, result.error);
  assert.equal(requests[0].config.apiKey, undefined);
  assert.ok(!requests[0].config.requestedReasoningEffort, '旧版 API 默认强度不得覆盖 codex 模型默认值');
  assert.match(JSON.stringify(requests[0].payload.messages), /前一轮/);
  assert.doesNotMatch(JSON.stringify(requests[0].payload.messages), /secret.txt|MA_TOOL_CALL/);
  const saved = projectStore.getConversation(id).messages.at(-1);
  assert.equal(saved.run.context.toolsEnabled, false);
  assert.equal(saved.run.reasoningEffort, 'low');
  assert.equal(saved.reasoningEffort, 'low');
  const [row] = usageStore.runRecords('r1');
  assert.equal(row.providerId, 'codex-native');
  assert.equal(row.cacheReadTokens, 40);
  assert.equal(row.priced, false);
  for (const kind of ['monthlyCostLimit', 'monthlyTokenLimit']) {
    usageStore.updateBudget({ enabled: true, hardStop: true, monthlyCostLimit: null, [kind]: 1000000 });
    const denied = await api.projectChat.send({ ...query, requestId: kind });
    assert.ok(!denied.ok && denied.error.includes('硬预算'), denied.error);
  }
  assert.equal(requests.length, 1);
  assert.equal(usageStore.reservations.size, 0);
});

async function nativeProject(t, execute, approve = () => false) {
  const { PermissionStore } = require('../src/main/permissions/permission-store');
  const { PermissionService } = require('../src/main/permissions/permission-service');
  const { FileTools } = require('../src/main/permissions/file-tools');
  const { CommandTools } = require('../src/main/permissions/command-tools');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-native-project-')));
  const dir = path.join(root, 'work');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'original');
  const store = new PermissionStore(path.join(root, 'permissions.json'));
  const projectStore = new ProjectChatStore(path.join(root, 'projects.json'));
  t.after(() => {
    projectStore.finalize();
    store.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const grant = store.addFolder({ path: dir, access: 'write' });
  const permissions = new PermissionService({ store, sandboxDir: path.join(root, 'sandbox'), requestTimeoutMs: 1000 });
  const project = await projectStore.registerProject(dir, permissions);
  const requests = [];
  const commands = [];
  permissions.on('request', request => {
    requests.push(request);
    const approved = approve(request, () => store.updateFolder(grant.id, { access: 'read' }));
    if (approved !== undefined) permissions.resolveRequest(request.id,
      typeof approved === 'object' ? approved : { approved, remember: 'session' });
  });
  const commandTools = new CommandTools({ permissions, sandboxDir: permissions.sandboxDir, spawnImpl(command) {
    commands.push(command);
    const child = new EventEmitter();
    queueMicrotask(() => child.emit('close', 0, null));
    return child;
  } });
  let account = 'test-user';
  setup(t, { projectStore, permissionService: permissions, fileTools: new FileTools({ permissions }), commandTools,
    codexClient: { async streamChat(config, payload) {
      assert.equal(config.session, undefined);
      config.bindAccount(account);
      await execute((action, args) => payload.invokeTool({ action, args }), file, payload.messages, config);
      return { model: config.model, content: '完成' };
    } } });
  const { id } = await api.projectChat.create({ mode: 'craft', projectId: project.id, providerId: 'codex-native', model: 'local' });
  const send = (input = {}) => api.projectChat.send({ conversationId: id, requestId: 'exec', text: '测试', codexResume: true, ...input });
  const resume = async (input = {}) => send({ text: '', resumeId: (await api.projectChat.list())[0].checkpoint.id, ...input });
  return { send, resume, setAccount(value) { account = value; }, file, commands, requests, permissions,
    run: () => projectStore.getConversation(id).messages.at(-1).run };
}

test('codex 项目执行保留明确选择的原生推理档位，运行记录与实际请求一致', async t => {
  const project = await nativeProject(t, async (_, file, messages, config) => {
    assert.equal(config.requestedReasoningEffort, 'xhigh');
  });
  const result = await project.send({ codexEffort: 'xhigh', reasoningEffort: 'medium' });
  assert.ok(result.ok, result.error);
  assert.equal(project.run().reasoningEffort, 'xhigh');
});

test('codex 写入前预览仅返回变化行，确认期间的外部改动不会被覆盖', async t => {
  const project = await nativeProject(t, async (tool, file) => {
    fs.writeFileSync(file, 'head\r\nold\r\nend');
    await tool('fs.read', { path: 'a.txt' });
    await tool('fs.write', { path: 'a.txt', content: 'head\r\nnew\r\nend' });
  }, request => {
    fs.writeFileSync(request.targetPath, 'external');
    return true;
  });
  const result = await project.send({ previewWrites: true });
  assert.match(result.error, /变化/);
  assert.equal(fs.readFileSync(project.file, 'utf8'), 'external');
  assert.deepEqual(project.requests[0].preview.rows, [
    { sign: '-', line: 2, text: 'old', ending: 'CRLF' }, { sign: '+', line: 2, text: 'new', ending: 'CRLF' }
  ]);
  assert.equal(project.requests[0].allowSession, false);
});

test('codex 预览保护敏感内容、限制过长差异并区分末行换行', () => {
  const { writePreview } = require('../src/main/permissions/write-preview');
  assert.ok(writePreview('.env', '', 'sensitive').hidden);
  assert.doesNotMatch(JSON.stringify(writePreview('a', 'password=private', 'token=secret')), /private|secret/);
  const large = writePreview('a', 'x\n'.repeat(1200), 'y\n'.repeat(1200));
  assert.ok(large.block && large.truncated && large.rows.length === 100);
  assert.deepEqual(writePreview('a', 'x\n', 'x').rows.map(row => row.ending), ['LF', 'EOF']);
});

test('codex 恢复核对账号、模型与最后一次写入，沿用答案和预览偏好，命令不重放', async t => {
  let attempts = 0;
  const project = await nativeProject(t, async (tool, file, messages) => {
    if (++attempts === 1) {
      await tool('user.ask', { question: '格式？', options: ['Markdown', 'Word'] });
      await tool('fs.read', { path: 'a.txt' });
      await tool('fs.write', { path: 'a.txt', content: 'update-1' });
      await tool('fs.write', { path: 'a.txt', content: 'update-2' });
      await tool('shell.exec', { command: 'echo proof', cwd: '.' });
      throw new Error('模拟断线');
    }
    assert.match(JSON.stringify(messages), /Word/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'update-2');
    const retry = await tool('fs.write', { path: 'a.txt', content: 'unread' });
    assert.equal(retry.code, 'read_required');
    await tool('fs.write', { path: 'new.txt', content: 'done' });
  }, request => request.kind === 'question' ? { approved: true, choice: 1 } : true);
  assert.match((await project.send({ previewWrites: true })).error, /断线/);
  assert.equal((await api.projectChat.list())[0].checkpoint.recovery, 'verify');
  await assert.rejects(project.resume({ model: 'other' }), /原 codex 模型/);
  fs.writeFileSync(project.file, 'external');
  assert.match((await project.resume()).error, /无法核实/);
  assert.equal(attempts, 1);
  fs.writeFileSync(project.file, 'update-2');
  project.setAccount('another');
  assert.match((await project.resume()).error, /账号/);
  project.setAccount('test-user');
  const result = await project.resume();
  assert.equal(result.ok, true, result.error);
  assert.equal(attempts, 2);
  assert.equal(project.requests.filter(r => r.kind === 'file' && r.preview).length, 3);
  assert.equal(project.requests.filter(r => r.kind === 'question').length, 1);
  assert.deepEqual(project.commands, ['echo proof']);
  assert.equal(project.run().context.restored.length, 5);
  assert.equal((await api.projectChat.list())[0].checkpoint, null);
});

test('codex 恢复阻止相同命令重放，拒绝提问不会触发后续操作', async t => {
  for (const reject of [true, false]) {
    const project = await nativeProject(t, async tool => {
      if (reject) await tool('user.ask', { question: '需求？', options: ['A', 'B'] });
      await tool('shell.exec', { command: 'echo only-once', cwd: '.' });
      throw new Error('模拟断线');
    }, request => request.kind === 'command');
    assert.equal((await project.send()).ok, false);
    if (reject) await assert.rejects(project.resume(), /人工核实/);
    else assert.match((await project.resume()).error, /重复执行/);
    assert.deepEqual(project.commands, reject ? [] : ['echo only-once']);
  }
});

test('codex 读后改写，命令每次单独授权，拒绝后阻止续执行', async t => {
  const command = { command: 'echo test', cwd: '.' };
  let first = true;
  const project = await nativeProject(t, async tool => {
    await tool('fs.read', { path: 'a.txt' });
    await tool('fs.write', { path: 'a.txt', content: 'updated' });
    await tool('shell.exec', command);
    await tool('shell.exec', command);
  }, () => {
    const approved = first;
    first = false;
    return approved;
  });
  const result = await project.send();
  assert.equal(result.ok, false);
  assert.match(result.error, /拒绝/);
  assert.deepEqual(project.commands, ['echo test']);
  assert.deepEqual(project.requests.map(r => [r.allowRun, r.allowSession]), [[false, false], [false, false]]);
  assert.equal(fs.readFileSync(project.file, 'utf8'), 'updated');
  assert.equal(project.run().artifacts.length, 1);
  assert.equal((await api.projectChat.list())[0].checkpoint.recovery, 'blocked');
});

test('codex 大幅缩减文件、危险命令均需单次授权，拒绝不会产生副作用', async t => {
  for (const file of [true, false]) {
    const project = await nativeProject(t, async tool => {
      if (!file) return tool('shell.exec', { command: 'echo git push', cwd: '.' });
      await tool('fs.read', { path: 'a.txt' });
      await tool('fs.write', { path: 'a.txt', content: '' });
    });
    const result = await project.send();
    assert.match(result.error, /拒绝/);
    assert.deepEqual(project.requests.map(r => [r.kind, r.risk, r.allowRun, r.allowSession]),
      [[file ? 'file' : 'command', 'high', false, false]]);
    assert.equal(fs.readFileSync(project.file, 'utf8'), 'original');
    assert.deepEqual(project.commands, []);
  }
});

test('codex 敏感项目文件逐次确认，拒绝后不回传正文', async t => {
  let delivered = false;
  const project = await nativeProject(t, async (tool, file) => {
    fs.writeFileSync(path.join(path.dirname(file), '.env'), 'fixture');
    await tool('fs.read', { path: '.env' });
    delivered = true;
  });
  const result = await project.send();
  assert.match(result.error, /拒绝/);
  assert.equal(delivered, false);
  assert.deepEqual(project.requests.map(r => [r.operation, r.risk, r.allowSession]), [['read', 'high', false]]);
  assert.doesNotMatch(JSON.stringify(project.run()), /fixture/);
});

test('codex 在审批期间撤权或取消不会启动进程，也不保留待审批项', async t => {
  for (const cancel of [true, false]) {
    const project = await nativeProject(t, tool => tool('shell.exec', { command: 'echo test', cwd: '.' }),
      (_, revoke) => {
        if (cancel) { void api.projectChat.cancel('exec'); return; }
        revoke();
        return true;
      });
    const result = await project.send();
    assert.equal(result.ok, false);
    assert.equal(result.canceled, cancel);
    assert.equal(project.requests.length, 1);
    assert.equal(project.permissions.pendingRequests.size, 0);
    assert.deepEqual(project.commands, []);
  }
});

test('codex 拒绝项目越界及读取后遭外部修改的写入', async t => {
  for (const outside of [true, false]) {
    const project = await nativeProject(t, async (tool, file) => {
      if (outside) return tool('fs.write', { path: '../escape.txt', content: 'blocked' });
      await tool('fs.read', { path: 'a.txt' });
      fs.writeFileSync(file, 'external');
      await tool('fs.write', { path: 'a.txt', content: 'blocked' });
    });
    const result = await project.send();
    assert.equal(result.ok, false);
    assert.match(result.error, outside ? /项目|目录/ : /变化/);
    assert.equal(fs.existsSync(path.join(project.file, '../../escape.txt')), false);
    assert.equal(fs.readFileSync(project.file, 'utf8'), outside ? 'original' : 'external');
    assert.deepEqual(project.requests, []);
  }
});

test('codex 不完整的文本读取不能解锁覆盖，普通新文件可以创建', async t => {
  const observed = [];
  const project = await nativeProject(t, async (tool, file) => {
    for (const content of [Buffer.from([255, 0]), 'a'.repeat(20001)]) {
      fs.writeFileSync(file, content);
      observed.push((await tool('fs.read', { path: 'a.txt' })).code);
      observed.push((await tool('fs.write', { path: 'a.txt', content: 'b'.repeat(6000) })).code);
    }
    await tool('fs.write', { path: 'new.txt', content: 'created' });
  });
  const result = await project.send();
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(observed, ['incomplete_file', 'read_required', 'incomplete_file', 'read_required']);
  assert.equal(fs.readFileSync(project.file, 'utf8'), 'a'.repeat(20001));
  assert.equal(fs.readFileSync(path.join(path.dirname(project.file), 'new.txt'), 'utf8'), 'created');
});

function setupEffortChat(t, streamChat) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-effort-'));
  const projectStore = new ProjectChatStore(path.join(root, 'projects.json'));
  t.after(() => {
    projectStore.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  setup(t, { projectStore, codexClient: { streamChat } });
  return projectStore;
}

test('codex 拒绝格式无效的档位，不创建或改写会话，不发送消息', async t => {
  const projectStore = setupEffortChat(t, assert.fail);
  const config = { providerId: 'codex-native', model: 'local' };
  await assert.rejects(api.projectChat.create({ ...config, codexEffort: { value: 'high' } }), /推理强度/);
  assert.equal((await api.projectChat.list()).length, 0);
  const { id } = await api.projectChat.create({ ...config, codexEffort: 'low' });
  await assert.rejects(api.projectChat.update(id, { codexEffort: 'bad value' }), /推理强度/);
  await assert.rejects(api.projectChat.send({ conversationId: id, text: '测试', codexEffort: ['high'] }), /推理强度/);
  assert.equal(projectStore.getConversation(id).codexEffort, 'low');
  assert.equal(projectStore.getConversation(id).messages.length, 0);
});

test('codex 会话独立保存所选强度，支持本轮改选、显式清空和切换模型', async t => {
  const requests = [];
  setupEffortChat(t, async config => {
    requests.push(config.requestedReasoningEffort || null);
    return { content: '完成', model: config.model };
  });
  const initial = await api.projectChat.create({ providerId: 'codex-native', model: 'first', codexEffort: 'ultra' });
  const { id } = initial;
  assert.equal(initial.codexEffort, 'ultra');
  const send = async patch => {
    const reply = await api.projectChat.send({ conversationId: id, text: '测试', ...patch });
    assert.ok(reply.ok, reply.error);
    return reply.conversation;
  };
  await send();
  assert.equal((await send({ codexEffort: 'xhigh' })).codexEffort, 'xhigh');
  await send();
  assert.ok(!(await send({ codexEffort: null })).codexEffort);
  await send();
  assert.deepEqual(requests, ['ultra', 'xhigh', 'xhigh', null, null]);
  assert.equal((await api.projectChat.update(id, { model: 'second', codexEffort: 'low' })).codexEffort, 'low');
  assert.ok(!(await api.projectChat.update(id, { model: 'third' })).codexEffort);
  await api.projectChat.update(id, { codexEffort: 'persistent' });
  assert.ok(!(await api.projectChat.update(id, { providerId: 'openai' })).codexEffort);
});

test('codex 发送前撤销推理档位视作未发送，重选后沿用原线程且历史排除失败消息', async t => {
  const requests = [];
  setupEffortChat(t, async (config, payload) => {
    const effort = config.requestedReasoningEffort;
    requests.push({ effort, previous: config.session?.previous, messages: payload.messages });
    if (effort === 'ultra') {
      throw Object.assign(new Error('推理强度已失效'), { code: 'CODEX_EFFORT_UNAVAILABLE' });
    }
    config.session?.onComplete({ scope: 'scope', threadId: 'thread', turnId: 'turn-' + requests.length });
    return { content: '实际答复', model: config.model, reasoningEffort: effort };
  });
  const { id } = await api.projectChat.create({ mode: 'ask', providerId: 'codex-native', model: 'local', codexEffort: 'low' });
  const send = (text, codexResume = true) => api.projectChat.send({ conversationId: id, text, codexResume });
  assert.ok((await send('首次成功')).ok);
  await api.projectChat.update(id, { codexEffort: 'ultra' });
  const failed = await send('未发送的问题');
  assert.equal(failed.ok, false);
  assert.equal(failed.unsent, true);
  await api.projectChat.update(id, { codexEffort: 'high' });
  const retried = await send('改选后继续');
  assert.ok(retried.ok, retried.error);
  assert.equal(requests[2].effort, 'high');
  assert.equal(requests[2].previous.threadId, 'thread');
  assert.equal(requests[2].previous.turnId, 'turn-1');
  assert.doesNotMatch(JSON.stringify(requests[2].messages), /未发送的问题|推理强度已失效/);
  assert.ok((await send('回到本地历史', false)).ok);
  assert.match(JSON.stringify(requests[3].messages), /改选后继续/);
  assert.doesNotMatch(JSON.stringify(requests[3].messages), /未发送的问题|推理强度已失效/);
});

test('codex 续接绑定仅由主进程保存，重启不重复传历史，换模型后解除绑定', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-thread-'));
  const file = path.join(root, 'projects.json');
  const requests = [];
  const codexClient = {
    async streamChat(config, payload) {
      requests.push({ previous: config.session?.previous, messages: payload.messages, effort: config.requestedReasoningEffort });
      config.session?.onComplete({ scope: 'private-scope', threadId: 'private-thread', turnId: 't' + requests.length });
      return { content: '原生答复', model: config.model };
    }
  };
  let projectStore = new ProjectChatStore(file);
  t.after(() => {
    projectStore.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  setup(t, { projectStore, codexClient });
  const { id } = await api.projectChat.create({ mode: 'ask', model: 'model1', providerId: 'codex-native' });
  await api.projectChat.update(id, { codexEffort: 'max' });
  const input = { conversationId: id, codexResume: true, codexThread: { threadId: 'untrusted' } };
  const first = await api.projectChat.send({ ...input, text: '上次内容' });
  assert.ok(first.ok, first.error);
  assert.equal(requests[0].previous, undefined);
  assert.doesNotMatch(JSON.stringify([first, await api.projectChat.list(), await api.projectChat.messages(id)]), /private-thread|private-scope/);
  projectStore.finalize();
  projectStore = new ProjectChatStore(file);
  setup(t, { projectStore, codexClient });
  const second = await api.projectChat.send({ ...input, text: '接着说' });
  assert.ok(second.ok, second.error);
  assert.equal(requests[1].effort, 'max');
  assert.equal(requests[1].previous.turnId, 't1');
  assert.equal(requests[1].previous.threadId, 'private-thread');
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /上次内容|原生答复/);
  projectStore.appendMessage(id, { role: 'user', content: '状态未知' });
  await assert.rejects(api.projectChat.send({ ...input, text: '停止重放' }), /不同步/);
  assert.equal(requests.length, 2);
  await api.projectChat.update(id, { model: 'model2' });
  assert.equal(projectStore.getConversation(id).codexThread, undefined);
  const third = await api.projectChat.send({ ...input, codexResume: false, text: '普通问答' });
  assert.ok(third.ok, third.error);
  assert.equal(requests[2].previous, undefined);
  assert.equal(projectStore.getConversation(id).codexThread, undefined);
});

test('打开技能、沙箱与数据目录都返回明确的成功或失败结果', async t => {
  setup(t);
  const open = () => Promise.all([api.skills.openDir(), api.permissions.openSandbox(), api.shell.openPath('test')]);
  shell.openPath = async () => '';
  for (const result of await open()) assert.equal(result.ok, true);
  shell.openPath = async () => '目录不可用';
  for (const result of await open()) assert.deepEqual(result, { ok: false, error: '目录不可用' });
  shell.openPath = async () => { throw new Error('打开失败'); };
  for (const result of await open()) assert.deepEqual(result, { ok: false, error: '打开失败' });
});

test('MetaBot 的启动、停止与重启保持一致的错误格式，启动失败保留可用状态', async t => {
  const status = { version: 'offline' };
  const supervisor = {
    start: async () => { throw new Error('启动失败'); },
    stopAll: async () => { throw new Error('停止失败'); },
    restartBridge: async () => status,
    status: async () => status
  };
  setup(t, { metabotSupervisor: supervisor });
  assert.deepEqual(await api.metabot.start(), { ok: false, error: '启动失败', status });
  assert.deepEqual(await api.metabot.stop(), { ok: false, error: '停止失败' });
  assert.deepEqual(await api.metabot.restartBridge(), { ok: true, status });
});

const groupId = 'group-default';
const agentId = 'agent-engineer';
const runId = 'review';
const threadKey = 'review:0';
const thread = { groupId, scope: 'thread', runId, threadKey };

test('团队 IPC：并行输出只发送各步最新正文，费用不催发，步骤结束和取消先交接正文', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let send;
  setup(t, { orchestrator: { start(_args, emit) { send = emit; } } });
  const events = [];
  t.after(api.team.onEvent(e => events.push(e)));
  await api.team.send({ groupId, text: '校对' });
  const data = { groupId, runId, agentId };
  for (let i = 0; i < 120; i++) send('agent-delta', { ...data, stepIndex: i % 4, content: '稿' + i });
  send('run-usage', { ...data, usage: { calls: 4 } });
  assert.deepEqual(events.map(e => e.type), ['run-usage']);
  send('step-verification', { ...data, stepIndex: 1 });
  assert.deepEqual(events.slice(1).map(e => e.content ?? e.type), ['稿117', 'step-verification']);
  t.mock.timers.tick(20);
  assert.deepEqual(events.slice(3).map(e => e.content), ['稿116', '稿118', '稿119']);
  send('agent-delta', { ...data, stepIndex: 0, content: '更正' });
  send('step-completed', { ...data, stepIndex: 0, content: '完成' });
  send('synthesis-delta', { ...data, content: '汇总草稿' });
  send('synthesis-delta', { ...data, content: '最新汇总' });
  send('run-canceled', data);
  t.mock.timers.tick(100);
  assert.deepEqual(events.slice(6).map(e => e.content ?? e.type), ['更正', '完成', '最新汇总', 'run-canceled']);
});

test('团队 IPC：恢复和独立追问分开提交，同名步骤与线程不会互相覆盖', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resume, reply;
  setup(t, { orchestrator: {
    resume(_id, emit) { resume = emit; },
    chatWithAgent(_args, emit) { reply = emit; }
  } });
  const received = [];
  t.after(api.team.onEvent(e => received.push(e.content ?? e.type)));
  await api.team.resume(runId);
  await api.team.agentSend({ groupId, agentId, text: '追问' });
  const data = { groupId, runId, agentId, stepIndex: 0 };
  resume('agent-delta', { ...data, content: '恢复原稿' });
  resume('agent-delta', { ...data, content: '恢复改稿' });
  reply('agent-message-delta', { ...data, threadKey, content: '待纠正' });
  reply('agent-message-delta', { ...data, threadKey, content: '短' });
  reply('agent-message-failed', { ...data, threadKey, error: '中断' });
  assert.deepEqual(received, ['短', 'agent-message-failed']);
  resume('run-paused', data);
  t.mock.timers.tick(50);
  assert.deepEqual(received, ['短', 'agent-message-failed', '恢复改稿', 'run-paused']);
});

test('同一步骤返工后旧尝试迟到的流帧不覆盖本轮合并结果', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { createTeamEventSink } = require('../src/main/ipc/team-ipc');
  const frames = [];
  const publish = createTeamEventSink((_, data) => frames.push([data.attemptId, data.content]));
  const step = { groupId, runId, stepIndex: 0 };
  publish('agent-delta', { ...step, attemptId: 'new', content: '新' });
  publish('agent-delta', { ...step, attemptId: 'new', content: '新版本' });
  publish('agent-delta', { ...step, attemptId: 'old', content: '迟到正文' });
  t.mock.timers.tick(16);
  assert.deepEqual(frames, [['new', '新版本'], ['old', '迟到正文']]);
});

test('自动化并行输出：同一步骤编号按群和运行隔离，窗口发送异常不影响其余任务', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { createTeamEventSink } = require('../src/main/ipc/team-ipc');
  const warnings = t.mock.method(console, 'warn', () => {});
  const sent = [];
  const publish = createTeamEventSink((type, data) => {
    if (data.groupId === 'closed') throw new Error('窗口已销毁');
    sent.push(data.content ?? type);
  });
  const step = { groupId, runId, stepIndex: 0 };
  publish('agent-delta', { ...step, groupId: 'closed', content: '旧窗口' });
  publish('agent-delta', { ...step, content: '原任务' });
  publish('agent-delta', { ...step, groupId: 'other', content: '另一个群' });
  publish('agent-delta', { ...step, runId: 'other', content: '同群另一任务' });
  publish('automation-run-started', { groupId });
  publish('run-completed', { groupId, runId });
  assert.deepEqual(sent, ['automation-run-started', '原任务', 'run-completed']);
  t.mock.timers.tick(20);
  assert.equal(warnings.mock.callCount(), 1);
  assert.deepEqual(sent.slice(3), ['另一个群', '同群另一任务']);
});

function teamFixture(t, streamChatImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-team-ipc-'));
  const file = path.join(dir, 'team.json');
  const store = new TeamStore(file);
  t.after(() => {
    store.finalize();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  store.data.runs.push({ id: runId, groupId, status: 'completed', steps: [{ index: 0, agentId, task: '整理报告' }] });
  store.appendMessage(groupId, { id: 'main', role: 'user', content: '主会话' });
  store.appendMessage(groupId, { id: 'reply', role: 'assistant', kind: 'agent-result', runId, threadKey, content: '报告' });
  store.persistNow();
  const orchestrator = new TeamOrchestrator({
    store, getConfig: () => ({ apiKey: 'offline', model: 'offline' }), streamChatImpl
  });
  setup(t, { teamStore: store, orchestrator });
  return { store, orchestrator, disk: () => fs.readFileSync(file, 'utf8') };
}

test('通过 IPC 卸载技能同步清理所有相关成员绑定，保留模型与其他技能', async t => {
  const { store, orchestrator } = teamFixture(t);
  const skillStore = new SkillStore(path.join(path.dirname(store.filePath), 'skills'));
  setup(t, { teamStore: store, orchestrator, skillStore });
  const first = await api.skills.create({ name: '检查' });
  const other = await api.skills.create({ name: '记录' });
  const members = store.data.agents.slice(0, 2);
  for (const agent of members) {
    await api.team.saveAgent({ ...agent, model: 'fixed', skillIds: [first.id, other.id] });
  }
  const persist = store.persistNow;
  try {
    store.persistNow = () => { throw new Error('绑定写入失败'); };
    await assert.rejects(api.skills.remove(first.id), /绑定写入失败/);
    assert.ok(skillStore.readSkill(first.id));
    assert.deepEqual(members[0].skillIds, [first.id, other.id]);
  } finally {
    store.persistNow = persist;
  }
  assert.ok((await api.skills.remove(first.id)).ok);
  const reopened = new TeamStore(store.filePath);
  for (const agent of members) {
    assert.deepEqual(reopened.getAgent(agent.id).skillIds, [other.id]);
    assert.equal(reopened.getAgent(agent.id).model, 'fixed');
  }
});

test('缺失或冲突的消息范围不得退回主会话，错误请求不改写磁盘', async t => {
  const { store, disk } = teamFixture(t);
  store.data.runs.push({ id: 'another', groupId: 'other-group', steps: [{ index: 0 }] });
  store.persistNow();
  const before = disk();
  const invalid = [
    { groupId }, { scope: 'main' }, { groupId, scope: 'unknown' }, { ...thread, scope: 'main' },
    { ...thread, threadKey: 'unknown:0', runId: 'unknown' }, { ...thread, threadKey: 'invalid' },
    { ...thread, threadKey: 'another:0', runId: 'another' },
    { ...thread, threadKey: ' ' }, { ...thread, runId: 'other' }, { ...thread, threadKey: 'review:2' }
  ];
  for (const input of invalid) {
    assert.equal((await api.team.clearMessages(input)).ok, false, JSON.stringify(input));
    assert.equal((await api.team.deleteMessages({ ...input, ids: ['main', 'reply'] })).ok, false);
  }
  assert.equal((await api.team.deleteMessages({ ...thread, ids: ['reply', null] })).ok, false);
  assert.equal((await api.team.clearMessages({ groupId, scope: 'main', ids: ['main'] })).ok, false);
  assert.equal(disk(), before);
  assert.deepEqual(store.listMessages(groupId).map(item => item.id), ['main', 'reply']);
});

test('旧运行已移除时仍可删除原成员消息，不能凭空写入清空标记', async t => {
  const { store } = teamFixture(t);
  assert.ok((await api.team.deleteRun(runId)).ok);
  assert.equal((await api.team.clearMessages(thread)).removed, 1);
  assert.deepEqual(store.listMessages(groupId).map(message => message.id), ['main']);
  assert.deepEqual(store.getGroup(groupId).clearedThreadKeys, [threadKey]);
});

test('删除或清空写盘失败时保留消息、群状态和线程标记', async t => {
  const { store, disk } = teamFixture(t);
  const before = structuredClone(store.data);
  const file = disk();
  const persist = store.persistNow;
  try {
    store.persistNow = () => { throw new Error('模拟写入失败'); };
    assert.equal((await api.team.deleteMessages({ groupId, scope: 'main', ids: ['main'] })).ok, false);
    assert.equal((await api.team.clearMessages(thread)).ok, false);
    assert.deepEqual(store.data, before);
    assert.equal(disk(), file);
  } finally {
    store.persistNow = persist;
  }
});

test('成员追问期间禁止清空、删除消息或移除所属记录，回复结束后仅清空该线程', async t => {
  const gate = Promise.withResolvers();
  const { store, orchestrator } = teamFixture(t, () => gate.promise);
  const pending = api.team.agentSend({ groupId, agentId, runId, stepIndex: 0, threadKey, text: '补充细节' });
  assert.ok(orchestrator.isThreadActive(threadKey));
  try {
    assert.equal((await api.team.clearMessages(thread)).ok, false);
    assert.equal((await api.team.deleteMessages({ ...thread, ids: ['reply'] })).ok, false);
    assert.equal((await api.team.deleteRun(runId)).ok, false);
    await assert.rejects(api.team.deleteGroup(groupId), /回复/);
    assert.ok(store.listMessages(groupId).some(item => item.id === 'reply'));
  } finally {
    gate.resolve({ content: '已补充' });
  }
  assert.equal((await pending).ok, true);
  assert.deepEqual(await api.team.clearMessages(thread), { ok: true, removed: 3, scope: 'thread' });
  assert.deepEqual(store.listMessages(groupId).map(item => item.id), ['main']);
  assert.deepEqual(store.getGroup(groupId).clearedThreadKeys, [threadKey]);
});

test('省略运行 ID 也不能修改执行中的步骤，运行结束后按会话精确删除', async t => {
  const { orchestrator, store } = teamFixture(t);
  orchestrator.activeRuns.set(runId, { run: { groupId } });
  const input = { groupId, scope: 'thread', threadKey };
  assert.equal((await api.team.clearMessages(input)).ok, false);
  assert.equal((await api.team.deleteMessages({ ...input, ids: ['reply'] })).ok, false);
  assert.equal((await api.team.clearMessages({ groupId, scope: 'main' })).ok, false);
  orchestrator.activeRuns.clear();
  assert.equal((await api.team.deleteMessages({ ...input, ids: ['reply', 'main'] })).removed, 1);
  assert.deepEqual(store.listMessages(groupId).map(item => item.id), ['main']);
});

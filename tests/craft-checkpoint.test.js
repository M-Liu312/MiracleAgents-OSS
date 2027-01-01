'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectChatStore } = require('../src/main/services/project-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { FileTools } = require('../src/main/permissions/file-tools');
const { ModelRequestScheduler, modelRequestScheduler } = require('../src/main/services/model-request-scheduler');
const { requestWithRetry } = require('../src/main/adapters/model-retry');
const { TeamStore } = require('../src/main/team/team-store');
const { estimateMessagesTokens, resolveContextBudget } = require('../src/main/services/context-budget');
const {
  CraftCheckpointStore, advanceCheckpoint, createCheckpoint, actionKey, fingerprint, reconcilePending, recoveryMode
} = require('../src/main/services/craft-checkpoint');

test('codex 审批中退出可重新请求，批准之后退出则阻止未知命令', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-approval-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new CraftCheckpointStore(root);
  const conversation = { id: 'chat', messages: [{ id: 'goal', role: 'user' }] };
  const state = { ...createCheckpoint('chat', 'goal', 'scope'), model: 'local',
    nativeExecution: true, nativeAccount: fingerprint('account') };
  const runner = { workspace: { path: root }, execute() { assert.fail('不应执行旧请求'); } };
  for (const action of ['shell.exec', 'user.ask', 'fs.write']) {
    const pending = { action, key: 'key', round: 1, awaitingApproval: true,
      ...(action === 'fs.write' && { path: 'proof.txt', contentHash: fingerprint('proof') }) };
    store.save({ ...state, pending });
    const reopened = new CraftCheckpointStore(root);
    assert.equal(reopened.describe(conversation).nextAction, 'request_again');
    assert.equal(reopened.describe(conversation).recovery, 'resume');
    const after = await reconcilePending(reopened.load(conversation), runner, { codex: true }, new AbortController().signal);
    assert.equal(after.pending, null);
    assert.equal(after.entries[0].summary.executed, false);
    assert.equal(after.entries[0].summary.code, 'approval_interrupted');
    assert.equal(after.progress.completedRounds, 1);
    assert.equal(recoveryMode(after), 'resume');
  }
  const pending = { action: 'shell.exec', key: 'key', round: 1 };
  assert.equal(recoveryMode({ ...state, pending }), 'blocked');
  assert.throws(() => store.save({ ...state, pending: { ...pending, awaitingApproval: 'yes' } }), /检查点/);
});

test('codex 崩溃时只核实在途写入，不会重放在途命令或继承文件写入许可', async () => {
  const root = path.resolve('.');
  const calls = [];
  const runner = { workspace: { path: root }, async execute(action, context) {
    calls.push(action.action);
    assert.equal(context.fileVersions, undefined);
    return { ok: true, path: path.join(root, 'proof.txt'), content: 'proof' };
  } };
  const args = { path: 'proof.txt', content: 'proof' };
  const key = actionKey({ action: 'fs.write', args }, root);
  const initial = { ...createCheckpoint('chat', 'task', 'scope'), model: 'local',
    nativeExecution: true, nativeAccount: fingerprint('account') };
  const pending = { key, round: 1, action: 'fs.write', path: args.path, contentHash: fingerprint(args.content) };
  const verify = patch => reconcilePending({ ...initial, pending: { ...pending, ...patch } }, runner,
    { codex: true, fileVersions: new Map() }, new AbortController().signal);
  assert.equal(recoveryMode({ ...initial, nativeAccount: null }), 'blocked');
  assert.equal(recoveryMode({ ...initial, pending }), 'verify');
  const restored = await verify({});
  assert.equal(restored.entries[0].summary.verified, true);
  assert.equal(restored.progress.completedRounds, 1);
  await assert.rejects(verify({ contentHash: fingerprint('changed') }), /无法核实/);
  await assert.rejects(verify({ action: 'shell.exec' }), /人工核实/);
  assert.deepEqual(calls, ['fs.read', 'fs.read']);
});

// 仅替换 Electron 注册表和外部 I/O；走真实 IPC、项目消息存储、权限工具适配和批次主循环。
const electron = require.resolve('electron');
const handlers = new Map();
const revealed = [];
const original = require.cache[electron];
require.cache[electron] = { loaded: true, exports: {
  ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
  BrowserWindow: { fromWebContents: sender => sender, getAllWindows: () => [] },
  dialog: { showOpenDialog: sender => ({ canceled: !sender.path, filePaths: [sender.path] }) },
  shell: { showItemInFolder: target => revealed.push(target) },
  app: { on() {}, getPath: () => os.tmpdir() }
} };
const { registerIpc } = require('../src/main/ipc/register-ipc');
if (original) require.cache[electron] = original;
else delete require.cache[electron];

const done = content => ({ content, status: 'completed', complete: true });
const tool = (action, args) => done('<<<MA_TOOL_CALL\n' + JSON.stringify({ action, args }) + '\nMA_TOOL_CALL_END>>>');
const write = n => tool('fs.write', { path: 'src/' + n + '.js', content: 'private-body-' + n });
const offline = () => { throw Object.assign(new Error('模拟断网'), { code: 'ECONNRESET' }); };

function fixture(t, mode = 'craft', observe) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-craft-'));
  const file = path.join(root, 'chats.json');
  const state = new CraftCheckpointStore(root);
  const writes = [];
  const reads = [];
  const grants = [];
  const batches = [];
  const progress = [];
  const stream = [];
  const stores = [];
  const roots = [{ path: 'src', access: 'write' }];
  const event = { sender: {
    isDestroyed: () => false,
    send(_name, payload) {
      observe?.(payload);
      if (payload.type === 'delta' || payload.type === 'reasoning') stream.push(payload);
      if (payload.type === 'done') assert.equal('messages' in payload.conversation, false);
      const context = payload.patch?.diagnostics?.toolContext;
      if (payload.type.startsWith('tool-')) {
        progress.push([payload.type, payload.patch.completedRounds, batches.at(-1).batch.limit]);
      }
      if (payload.type === 'run-updated' && context) batches.push(context);
    }
  } };
  const project = new ProjectChatStore(file);
  const conversation = project.createConversation({ mode });
  const id = conversation.id;
  const fileTools = {
    permissions: { roots: () => roots },
    async writeText(target, content, context) {
      writes.push({ target, context });
      return { path: target, ok: true, size: content.length, content: 'private-output'.repeat(260) };
    },
    async readText(target, context) {
      reads.push({ target, context });
      return { path: target, content: 'private-body-1' };
    }
  };
  let store;
  let serial = 0;
  function open(streamChat, config = {}, services = {}) {
    store?.finalize();
    store = new ProjectChatStore(file);
    stores.push(store);
    registerIpc({
      projectStore: store, paths: { userData: () => root }, fileTools,
      store: { resolveRequestConfig: () => ({
        model: 'offline', protocol: 'responses', providerId: 'offline', apiKey: 'private-test-key',
        contextWindow: 9216, ...config
      }) },
      permissionService: { on() {}, cancelRun: value => grants.push(value) },
      modelClient: { streamChat },
      ...services
    });
  }
  const list = () => {
    const item = handlers.get('project-chat:list')()[0];
    assert.equal('messages' in item, false);
    const page = handlers.get('project-chat:messages')(event, { id: item.id, options: { all: true } });
    assert.equal(item.messageCount, page.messages.length);
    return { ...item, messages: page.messages };
  };
  const send = (data = {}) => handlers.get('project-chat:send')(event, {
    conversationId: id, requestId: 'run-' + ++serial, mode, ...data
  });
  const resume = () => send({ resumeId: list().checkpoint.id });
  const cancel = () => handlers.get('project-chat:cancel')(event, { requestId: 'run-' + serial });
  t.after(() => {
    for (const item of stores) item.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const trace = (message, stepId, overrides) => handlers.get('project-chat:trace')(event, {
    conversationId: id, assistantMessageId: message.id, runId: message.run.id, stepId, ...overrides
  });
  return { root, open, list, send, cancel, resume, state, writes, reads, grants, batches, roots, fileTools, id, stream, progress, trace };
}

function boundProject(t) {
  const f = fixture(t);
  const dir = fs.realpathSync.native(f.root);
  const store = new PermissionStore(path.join(dir, 'permissions.json'));
  const permissions = new PermissionService({ store, sandboxDir: path.join(dir, 'sandbox') });
  const folder = path.join(dir, 'project');
  fs.mkdirSync(folder);
  const grant = store.addFolder({ path: folder, access: 'write' });
  const services = { permissionService: permissions, fileTools: new FileTools({ permissions }) };
  const open = (model, extra) => f.open(model, {}, { ...services, ...extra });
  const pick = target => handlers.get('workspaces:pick')({ sender: { path: target } });
  const bind = projectId => handlers.get('project-chat:bind')(null, { id: f.id, projectId });
  return { ...f, open, pick, bind, folder, store, grant };
}

test('项目 IPC 按目录隔离置顶、标题和全文搜索，兼容未指定目录的旧请求', async t => {
  const f = boundProject(t);
  f.open(async () => done('验收口令'));
  const project = await f.pick(f.folder);
  await f.bind(project.id);
  await f.send({ text: '检查项目' });
  const create = handlers.get('project-chat:create');
  const other = await create(null, { title: '验收口令' });
  const pinned = await create(null, { projectId: project.id, title: '交付记录' });
  await handlers.get('project-chat:update')(null, { id: pinned.id, patch: { pinned: true } });
  const list = id => handlers.get('project-chat:list')(null, id).map(item => item.id);
  const search = id => handlers.get('project-chat:search')(null, '验收口令', id);
  assert.deepEqual(list(project.id), [pinned.id, f.id]);
  assert.deepEqual(list('default'), [other.id]);
  assert.equal(list().length, 3);
  assert.deepEqual(search(project.id), [f.id]);
  assert.deepEqual(search('default'), [other.id]);
  assert.deepEqual(new Set(search()), new Set([f.id, other.id]));
  assert.deepEqual(list('missing'), []);
  assert.deepEqual(search('missing'), []);
  for (const id of [null, '', ' default', {}]) {
    assert.throws(() => list(id), /项目标识/);
    assert.throws(() => search(id), /项目标识/);
  }
});

test('正式目录 IPC 仅接受已授权的原生选择，产物按记录定位并重新检查授权', async t => {
  const f = boundProject(t);
  let attempt = 0;
  f.open(async () => attempt++ ? done('已完成') : write(1));
  assert.equal(await f.pick(), null);
  await assert.rejects(f.pick(f.root), /授权/);
  await assert.rejects(f.bind(f.folder), /失效/);
  const project = await f.pick(f.folder);
  assert.deepEqual(handlers.get('workspaces:list')(), [project]);
  await f.bind(project.id);
  assert.equal((await f.send({ text: '写入一个文件' })).ok, true);
  await assert.rejects(f.bind('default'), /新建任务/);
  const artifact = f.list().messages.at(-1).run.artifacts[0];
  const search = scope => handlers.get('project-chat:artifacts')(null, 'SRC/1.Js', scope, 0);
  assert.deepEqual(search(project.id), { items: [
    { conversationId: f.id, path: artifact.path, name: '1.js', type: 'file' }
  ], nextOffset: null });
  assert.deepEqual(search('default').items, []);
  const show = (id, expectedPath = artifact.path) =>
    handlers.get('workspaces:artifact')(null, { conversationId: f.id, artifactId: id, expectedPath });
  await assert.rejects(show('missing'), /找不到/);
  await assert.rejects(show(artifact.id, f.folder), /找不到/);
  await show(artifact.id);
  assert.equal(revealed.at(-1), path.join(f.folder, 'src', '1.js'));
  f.store.removeFolder(f.grant.id);
  await assert.rejects(show(artifact.id), /权限/);
  assert.equal(search(project.id).items.length, 1);
  f.store.addFolder({ path: f.folder, access: 'read' });
  await show(artifact.id);
  assert.equal(revealed.at(-1), artifact.path);
});

test('项目目录等待期间保留取消与互斥，迟到的磁盘结果不能发起模型调用', { timeout: 5000 }, async t => {
  const f = boundProject(t);
  let requests = 0;
  f.open(async () => { requests++; return done('完成'); });
  const project = await f.pick(f.folder);
  await f.bind(project.id);
  const delayed = Promise.withResolvers();
  const realpath = fs.promises.realpath;
  const lookup = t.mock.method(fs.promises, 'realpath', (target, ...args) =>
    target === f.folder ? delayed.promise : realpath(target, ...args));
  const first = f.send({ text: '检查目录' });
  assert.equal(lookup.mock.callCount(), 1);
  await assert.rejects(f.send({ text: '重复请求' }), /正在处理/);
  assert.equal(handlers.get('project-chat:cancel')(null, { requestId: 'run-1' }).ok, true);
  await assert.rejects(first, /取消/);
  delayed.resolve(f.folder);
  lookup.mock.restore();
  assert.equal(f.list().messages.length, 0);
  assert.equal(requests, 0);
  assert.equal((await f.send({ text: '重新检查' })).ok, true);
  assert.equal(requests, 1);
});

test('项目模型实际排队才提示，获准后清除，立即执行和迟到回调均不误报', { timeout: 5000 }, async t => {
  const scheduler = new ModelRequestScheduler({ global: 1 });
  t.mock.method(modelRequestScheduler, 'run', (job, execute) => scheduler.run(job, execute));
  t.after(() => scheduler.close());
  const release = Promise.withResolvers();
  const busy = scheduler.run({}, () => release.promise);
  const waits = [];
  const f = fixture(t, 'craft', event => {
    if (event.type === 'wait-changed') waits.push(event.wait);
  });
  let calls = 0;
  let late;
  f.open((config, payload, callbacks) => {
    late = callbacks;
    return requestWithRetry(config, payload, callbacks, async () => {
      calls++;
      return done('完成');
    });
  });
  const first = f.send({ text: '检查模型队列' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(waits, ['queued']);
  assert.equal(calls, 0);
  release.resolve();
  await busy;
  assert.equal((await first).ok, true);
  assert.deepEqual(waits, ['queued', null]);
  late.onSchedule({ phase: 'queued' });
  late.onDelta('旧回复', '旧回复');
  assert.equal((await f.send({ text: '直接执行' })).ok, true);
  assert.deepEqual(waits, ['queued', null]);
  assert.deepEqual(f.stream, []);
  assert.equal(calls, 2);
});

test('项目模型退避期间提示等待重试，恢复生成前清除且不传输上游错误', async t => {
  const events = [];
  const f = fixture(t, 'craft', event => {
    if (event.type === 'wait-changed' || (event.type === 'delta' && event.delta)) events.push(event);
  });
  let attempts = 0;
  f.open((config, payload, callbacks) => requestWithRetry(config, {
    ...payload, retryBaseDelayMs: 5
  }, callbacks, async () => {
    if (++attempts === 1) throw Object.assign(new Error('private-upstream'), { status: 502 });
    callbacks.onDelta('完成', '完成');
    return done('完成');
  }));
  const result = await f.send({ text: '短暂断流后继续' });
  assert.equal(result.ok, true);
  assert.equal(attempts, 2);
  assert.deepEqual(events.map(event => event.type === 'delta' ? event.delta : event.wait), ['retry', null, '完成']);
  assert.doesNotMatch(JSON.stringify(events), /private-upstream/);
  assert.equal(f.list().messages.at(-1).run.modelRounds, 1);
});

function networkModel(send, isOnline = () => false) {
  return (config, payload, callbacks) => requestWithRetry(config, { ...payload, retryDelayMs: 0 },
    callbacks, send, undefined, { isOnline });
}

test('短暂断网释放模型名额，联网后复用同一输入，不重复已完成写入', async t => {
  const events = [];
  const f = fixture(t, 'craft', event => {
    if (event.type === 'wait-changed') events.push(event);
  });
  const requests = [];
  const waits = [];
  t.mock.method(require('node:timers/promises'), 'setTimeout', async ms => {
    waits.push([ms, modelRequestScheduler.snapshot().active]);
  });
  f.open(networkModel(async (_, { messages }) => {
    requests.push(messages);
    if (requests.length === 1) return write(1);
    if (requests.length === 2) throw Error('net::ERR_INTERNET_DISCONNECTED');
    return done('完成');
  }, () => waits.length >= 2));
  const result = await f.send({ text: '写入后检查' });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(waits, [[1000, 0], [1000, 0]]);
  assert.deepEqual(events.map(e => e.wait), ['network', null]);
  assert.doesNotMatch(JSON.stringify(events), /ERR_INTERNET/);
  assert.equal(requests.length, 3);
  assert.equal(requests[1], requests[2]);
  assert.equal(f.writes.length, 1);
  assert.equal(result.message.run.modelRounds, 2);
});

test('持续离线 60 秒停止重发，重启后从已完成写入继续', async t => {
  const f = fixture(t);
  let waited = 0;
  let calls = 0;
  t.mock.method(require('node:timers/promises'), 'setTimeout', async ms => { waited += ms; });
  f.open(networkModel(async () => {
    if (++calls === 1) return write(1);
    throw Error('net::ERR_NETWORK_CHANGED');
  }));
  const result = await f.send({ text: '保存文件并核对' });
  assert.match(result.error, /网络仍未连接/);
  assert.equal(waited, 60000);
  assert.equal(calls, 2);
  assert.equal(f.state.load(f.list()).status, 'interrupted');
  assert.equal(f.list().checkpoint.completedRounds, 1);
  f.open(async (_, { messages }) => {
    assert.match(JSON.stringify(messages), /src\/1\.js/);
    return done('已核对');
  });
  assert.equal((await f.resume()).ok, true);
  assert.equal(f.writes.length, 1);
});

test('网络等待期间可立即取消并保留暂停检查点', { timeout: 5000 }, async t => {
  const waiting = Promise.withResolvers();
  const f = fixture(t, 'craft', event => {
    if (event.type === 'wait-changed' && event.wait === 'network') waiting.resolve();
  });
  let calls = 0;
  f.open(networkModel(async () => {
    calls++;
    throw Error('net::ERR_INTERNET_DISCONNECTED');
  }));
  const pending = f.send({ text: '等网络' });
  await waiting.promise;
  assert.equal(f.cancel().ok, true);
  assert.equal((await pending).canceled, true);
  assert.equal(f.state.load(f.list()).status, 'paused');
  assert.equal(calls, 1);
});

test('排队取消保留检查点，恢复时只响应本次授权，审批结束不留下等待状态', { timeout: 5000 }, async t => {
  const events = [];
  const f = fixture(t, 'craft', event => {
    if (event.type === 'wait-changed') events.push(event);
  });
  const permissions = new PermissionService({
    store: new PermissionStore(path.join(f.root, 'permission.json')), sandboxDir: path.join(f.root, 'sandbox')
  });
  const file = path.join(f.root, 'private-draft.txt');
  const scheduler = new ModelRequestScheduler({ global: 1 });
  t.after(() => scheduler.close());
  const release = Promise.withResolvers();
  const busy = scheduler.run({}, () => release.promise);
  let calls = 0;
  f.open((config, payload, callbacks) => scheduler.run({
    config, signal: payload.signal, onState: callbacks.onSchedule
  }, async () => ++calls === 1 ? tool('fs.write', { path: file, content: '已确认' }) : done('交付')),
  {}, { permissionService: permissions, fileTools: new FileTools({ permissions }) });
  const pending = f.send({ text: '生成草稿' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events.map(e => e.wait), ['queued']);
  assert.ok(f.cancel().ok);
  assert.ok((await pending).canceled);
  release.resolve();
  await busy;
  assert.equal(calls, 0);
  const unrelated = permissions.requestDecision({ operation: 'read' }, { runId: 'run-1', conversationId: f.id });
  const approval = Promise.withResolvers();
  permissions.once('request', approval.resolve);
  const resumed = f.resume();
  const request = await approval.promise;
  assert.notEqual(request.context.runId, 'run-2');
  assert.deepEqual(events.map(e => [e.requestId, e.wait]), [['run-1', 'queued'], ['run-2', 'approval']]);
  assert.equal(fs.existsSync(file), false);
  permissions.resolveRequest(permissions.pendingSnapshot().requests[0].id, { approved: true });
  await unrelated;
  assert.equal(events.length, 2);
  permissions.resolveRequest(request.id, { approved: true });
  assert.equal((await resumed).ok, true);
  assert.deepEqual(events.map(e => e.wait), ['queued', 'approval', null]);
  assert.doesNotMatch(JSON.stringify(events), /private-draft|已确认|resume-/);
  assert.equal(fs.readFileSync(file, 'utf8'), '已确认');
  assert.equal(f.list().checkpoint, null);
});

test('授权等待中停止任务会撤销待办，旧弹窗迟到确认不能写入或更新状态', { timeout: 5000 }, async t => {
  const events = [];
  const f = fixture(t, 'craft', event => events.push(event.type === 'wait-changed' ? event.wait : event.type));
  const permissions = new PermissionService({
    store: new PermissionStore(path.join(f.root, 'permission.json')), sandboxDir: path.join(f.root, 'sandbox')
  });
  const file = path.join(f.root, 'cancelled.txt');
  const approval = Promise.withResolvers();
  permissions.once('request', approval.resolve);
  f.open(async () => tool('fs.write', { path: file, content: '不可写入' }), {},
    { permissionService: permissions, fileTools: new FileTools({ permissions }) });
  const pending = f.send({ text: '待确认操作' });
  const request = await approval.promise;
  assert.equal(events.at(-1), 'approval');
  assert.ok(f.cancel().ok);
  assert.ok((await pending).canceled);
  assert.equal(permissions.pendingSnapshot().requests.length, 0);
  assert.equal(permissions.resolveRequest(request.id, { approved: true }).ok, false);
  assert.equal(events.at(-1), 'canceled');
  assert.equal(fs.existsSync(file), false);
});

test('团队 IPC 快照仅返回消息摘要，按成员读取不混入总调度正文', t => {
  const f = fixture(t);
  const teamStore = new TeamStore(path.join(f.root, 'team.json'));
  f.open(offline, {}, { teamStore });
  const groupId = 'group-default';
  teamStore.appendMessage(groupId, { role: 'user', content: '主消息' });
  teamStore.appendMessage(groupId, { role: 'user', kind: 'agent-user', threadKey: 'run:0', content: '追问' });
  teamStore.finalize();
  const snapshot = handlers.get('team:snapshot')();
  assert.equal('messages' in snapshot, false);
  assert.equal(snapshot.messageStats[groupId].count, 2);
  const read = threadKey => handlers.get('team:messages')(null, { groupId, threadKey }).messages.map(m => m.content);
  assert.deepEqual(read(null), ['主消息']);
  assert.deepEqual(read('run:0'), ['追问']);
});

test('工作群共用已登记目录，存在运行记录时拒绝换绑，仅定位验收通过的文件', async t => {
  const f = boundProject(t);
  const teamStore = new TeamStore(path.join(f.root, 'team.json'));
  f.open(offline, { teamStore });
  const project = await f.pick(f.folder);
  const save = projectId => handlers.get('team:group-save')(null, { id: 'group-default', projectId });
  await assert.rejects(save('missing'), /失效/);
  const group = await save(project.id);
  const file = path.join(f.folder, 'report.md');
  fs.writeFileSync(file, 'report');
  teamStore.upsertRun({ id: 'run', projectId: group.projectId, groupId: group.id, steps: [
    { index: 0, verification: { status: 'passed', verifiedFiles: [file] } },
    { index: 1, verification: { status: 'unverified', verifiedFiles: [file] } }
  ] });
  teamStore.finalize();
  await assert.rejects(save('default'), /新建工作群/);
  const show = stepIndex => handlers.get('workspaces:artifact')(null, { runId: 'run', stepIndex, fileIndex: 0 });
  await show(0);
  assert.equal(revealed.at(-1), file);
  await assert.rejects(show(1), /找不到/);
  f.store.removeFolder(f.grant.id);
  await assert.rejects(show(0), /权限/);
});

test('自动模式经项目选择器绑定后可直接写入，直接 IPC 伪造工作区无效', async t => {
  const f = boundProject(t);
  f.store.removeFolder(f.grant.id);
  f.store.setLevel('auto');
  let calls = 0;
  f.open(async () => calls++ ? done('交付') : write(1));
  const selected = await f.pick(f.folder);
  await f.bind(selected.id);
  const check = handlers.get('permissions:check')(null, {
    operation: 'write', targetPath: f.folder, context: { workspace: selected }
  });
  assert.equal(check.allowed, false);
  await f.send({ text: '生成脚本' });
  assert.equal(fs.readFileSync(path.join(f.folder, 'src', '1.js'), 'utf8'), 'private-body-1');
  assert.equal(f.store.get().folders.length, 0);
});

test('项目提问独立显示等待回答，断网重启后恢复所选方案', { timeout: 5000 }, async t => {
  const waits = [];
  const f = fixture(t, 'craft', event => {
    if (event.type === 'wait-changed') waits.push(event.wait);
  });
  const permissions = new PermissionService({
    store: new PermissionStore(path.join(f.root, 'permission.json')), sandboxDir: path.join(f.root, 'sandbox'),
    requestTimeoutMs: 2000
  });
  const services = { permissionService: permissions, fileTools: new FileTools({ permissions }) };
  let calls = 0;
  f.open(async () => calls++ ? offline() : tool('user.ask', {
    question: '选择导出格式', options: ['表格', '精简文档']
  }), {}, services);
  permissions.once('request', request => {
    assert.equal(handlers.get('permissions:resolve')(null, { id: request.id, approved: true, choice: 1 }).ok, true);
  });
  assert.match((await f.send({ text: '整理报告' })).error, /模拟断网/);
  assert.deepEqual(waits, ['question', null]);
  let context;
  f.open(async (_config, payload) => {
    context = JSON.stringify(payload.messages);
    return done('继续交付');
  }, {}, services);
  await f.resume();
  assert.match(context, /精简文档/);
  assert.doesNotMatch(context, /表格/);
});

test('绑定项目断网重启后先核对目录，拒绝相对路径改成绝对路径的重复写入', async t => {
  const f = boundProject(t);
  let attempts = 0;
  f.open(async () => attempts++ ? offline() : write(1));
  const project = await f.pick(f.folder);
  await f.bind(project.id);
  assert.match((await f.send({ text: '生成脚本' })).error, /模拟断网/);
  await assert.rejects(f.bind('default'), /新建任务/);
  const target = path.join(f.folder, 'src', '1.js');
  fs.writeFileSync(target, '手动修改');
  f.open(async () => tool('fs.write', { path: target, content: 'private-body-1' }));
  fs.renameSync(f.folder, f.folder + '-moved');
  await assert.rejects(f.resume(), /项目目录/);
  fs.renameSync(f.folder + '-moved', f.folder);
  assert.match((await f.resume()).error, /阻止重复/);
  assert.equal(fs.readFileSync(target, 'utf8'), '手动修改');
});

test('恢复前目录被替换或撤权时保留原检查点，原盘重新授权后只继续一次', async t => {
  const f = boundProject(t);
  let attempts = 0;
  f.open(async () => attempts++ ? offline() : write(1));
  await f.bind((await f.pick(f.folder)).id);
  assert.match((await f.send({ text: '生成脚本' })).error, /模拟断网/);
  const saved = f.list().checkpoint.id;
  let resumed = 0;
  f.open(async () => { resumed++; return done('已完成'); });
  fs.renameSync(f.folder, f.folder + '-offline');
  fs.mkdirSync(f.folder);
  await assert.rejects(f.resume(), /替换/);
  assert.deepEqual(fs.readdirSync(f.folder), []);
  fs.rmdirSync(f.folder);
  fs.renameSync(f.folder + '-offline', f.folder);
  f.store.removeFolder(f.grant.id);
  await assert.rejects(f.resume(), /权限/);
  assert.equal(f.list().checkpoint.id, saved);
  assert.equal(resumed, 0);
  f.store.addFolder({ path: f.folder, access: 'write' });
  assert.equal((await f.resume()).ok, true);
  assert.equal(resumed, 1);
  assert.equal(f.list().messages.filter(m => m.role === 'user').length, 1);
  assert.equal(fs.readFileSync(path.join(f.folder, 'src', '1.js'), 'utf8'), 'private-body-1');
});

test('正式 Craft IPC 第 32 轮后断网，重载磁盘进度，跨两批压缩到 96 轮并交付', async t => {
  const f = fixture(t);
  let attempts = 0;
  const model = async (_, { messages }) => {
    assert.ok(estimateMessagesTokens(messages) <= f.batches.at(-1).inputTokens);
    assert.ok(JSON.stringify(messages).includes('修复项目，禁止发布'));
    if (++attempts === 33) offline();
    if (attempts === 34) {
      assert.match(JSON.stringify(messages), /src\/1.js/);
      assert.match(JSON.stringify(messages), /src\/32.js/);
    }
    if (f.writes.length === 96) {
      assert.match(messages.at(-1).content, /不要再调用工具/);
      return done('已交付');
    }
    return write(f.writes.length + 1);
  };
  f.open(model);
  const failed = await f.send({ text: '修复项目，禁止发布' });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /模拟断网/);
  assert.equal(f.writes.length, 32);
  const checkpoint = f.state.load(f.list());
  assert.equal(checkpoint.progress.completedRounds, 32);
  assert.equal(checkpoint.progress.currentBatch, 2);
  assert.equal(checkpoint.status, 'interrupted');
  assert.doesNotMatch(JSON.stringify(checkpoint), /private-|禁止发布/);
  f.open(model);
  const result = await f.resume();
  assert.equal(result.ok, true, result.error);
  assert.equal(attempts, 98);
  assert.equal(result.message.run.toolRounds, 96);
  assert.equal(result.message.run.completedRounds, 96);
  for (const n of [1, 32, 33, 64, 65, 70, 96]) {
    const limit = Math.ceil(n / 32) * 32;
    assert.deepEqual(f.progress[2 * n - 2], ['tool-started', n - 1, limit]);
    assert.deepEqual(f.progress[2 * n - 1], ['tool-completed', n, limit]);
  }
  for (const context of f.batches) {
    assert.equal(Object.values(context.breakdown).reduce((sum, tokens) => sum + tokens, 0), context.estimatedTokens);
    assert.equal(context.remainingTokens + context.estimatedTokens, context.inputTokens);
  }
  assert.equal(result.message.run.context.restored.length, 32);
  assert.equal(f.trace(result.message).length, 129);
  assert.equal(f.trace(result.message)[0].round, 33);
  assert.equal(f.trace(failed.message).at(-1).status, 'failed');
  assert.equal(result.message.run.artifacts.length, 96);
  assert.equal(f.writes.length, 96);
  assert.equal(new Set(f.writes.map(w => w.target)).size, 96);
  assert.notEqual(f.writes[31].context.runId, f.writes[32].context.runId);
  assert.deepEqual(f.grants, [f.writes[0].context.runId, f.writes[32].context.runId]);
  assert.deepEqual(f.batches.filter(b => b.batch.extended).map(b => b.batch.limit), [64, 64, 96]);
  assert.ok(f.batches.some(b => b.compactCheckpoint), JSON.stringify(f.batches.at(-1)));
  assert.equal(f.list().messages.filter(m => m.role === 'user').length, 1);
  assert.equal(f.list().checkpoint, null);
  assert.equal(fs.existsSync(f.state.file(f.id)), false);
  await assert.rejects(f.send({ resumeId: checkpoint.id }), /已过期/);
});

test('正式 IPC 工具详情在运行中和重启后均隐藏凭据，执行参数和模型证据保持原样', async t => {
  const events = [];
  const previews = [];
  const f = fixture(t, 'craft', event => {
    events.push(JSON.stringify(event));
    if (event.type === 'tool-started' || event.type === 'tool-completed') {
      previews.push(f.trace({ id: event.assistantMessageId, run: { id: event.requestId } }, event.patch.steps.at(-1).id));
    }
  });
  const command = 'npm test --token demo-cli';
  let attempts = 0;
  f.open(async (_config, { messages }) => {
    if (!attempts++) return tool('shell.exec', { command });
    assert.match(JSON.stringify(messages), /demo-output/);
    return done('测试完成');
  }, {}, { commandTools: { execute: async args => {
    assert.equal(args.command, command);
    return { ok: true, code: 0, command, stdout: 'API_KEY=demo-output\nTests passed' };
  } } });
  const result = await f.send({ text: '执行测试并总结' });
  assert.ok(result.ok, result.error);
  assert.equal(previews.length, 2);
  assert.match(previews[0].args.command, /npm test/);
  assert.match(previews[1].observation.stdout, /Tests passed/);
  f.open(offline);
  const saved = f.trace(result.message, previews[1].id);
  assert.deepEqual(saved, previews[1]);
  assert.doesNotMatch(JSON.stringify([events, previews, result, saved]), /demo-cli|demo-output/);
  assert.doesNotMatch(fs.readFileSync(path.join(f.root, 'chats.json'), 'utf8'), /demo-cli|demo-output/);
});

test('96 轮轨迹传输与按需读取', async t => {
  const sizes = [];
  const artifacts = new Set();
  const steps = [];
  const f = fixture(t, 'craft', event => {
    const json = JSON.stringify(event);
    assert.doesNotMatch(json, /private-output|private-body/);
    if (event.type === 'run-ready' || event.patch) sizes.push(Buffer.byteLength(json));
    if (event.patch) {
      assert.equal('run' in event, false);
      const { offset, steps: changes, artifact } = event.patch;
      assert.ok(changes.length <= 2 && offset <= steps.length);
      steps.splice(offset, steps.length - offset, ...changes);
      if (artifact) artifacts.add(artifact.id);
      if (event.type === 'tool-completed') {
        const detail = f.trace({ id: event.assistantMessageId, run: { id: event.requestId } }, steps.at(-1).id);
        assert.match(detail.observation.content, /^private-output/);
      }
    }
  });
  f.open(async () => f.writes.length === 96 ? done('已交付') : write(f.writes.length + 1));
  const result = await f.send({ text: '依次写入 96 个模块，汇总结果' });
  assert.equal(result.ok, true, result.error);
  assert.equal(f.writes.length, 96);
  assert.equal(sizes.length, 290);
  assert.equal(artifacts.size, 96);
  assert.equal(steps.length, 193);
  assert.equal(new Set(steps.map(step => step.id)).size, 193);
  assert.equal(steps.at(-1).status, 'running');
  assert.ok(steps.slice(0, -1).every(step => step.status === 'completed'));
  assert.equal(result.message.run.stepCount, 193);
  assert.deepEqual(result.message.run.steps, []);
  f.open(offline);
  const message = f.list().messages.at(-1);
  const saved = f.trace(message);
  assert.equal(saved.at(-1).status, 'completed');
  assert.deepEqual(saved.slice(0, -1), steps.slice(0, -1));
  assert.doesNotMatch(JSON.stringify([saved, message]), /private-output|private-body/);
  assert.equal(f.trace(message, saved[1].id).args.path, 'src/1.js');
  assert.match(f.trace(message, saved.at(-2).id).observation.content, /^private-output/);
  assert.throws(() => f.trace(message, saved[0].id), /工具步骤/);
  assert.throws(() => f.trace(message, 'missing'), /工具步骤/);
  for (const key of ['conversationId', 'assistantMessageId', 'runId']) {
    assert.throws(() => f.trace(message, saved[1].id, { [key]: 'other' }), /执行记录/);
  }
  assert.equal(f.writes.length, 96);
  console.log('Trace JSON bytes', { events: sizes.length, total: sizes.reduce((a, b) => a + b, 0),
    peak: Math.max(...sizes), history: Buffer.byteLength(JSON.stringify(f.list().messages)) });
});

test('恢复后无效工具请求占用轮数，但不计入实际工具调用', async t => {
  const f = fixture(t);
  let calls = 0;
  f.open(async () => ++calls === 1 ? tool('fs.read', {}) : offline());
  const interrupted = await f.send({ text: '检查文件' });
  assert.match(interrupted.error, /模拟断网/);
  assert.equal(f.list().checkpoint.completedRounds, 1);
  f.open(async () => f.reads.length ? done('已检查') : tool('fs.read', { path: 'src/1.js' }));
  const result = await f.resume();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.message.run.completedRounds, 2);
  assert.equal(result.message.run.toolRounds, 1);
  assert.equal(f.reads.length, 1);
});

test('正式 Ask、Plan IPC 保持只读和 32 轮硬上限', async t => {
  for (const mode of ['ask', 'plan']) {
    const f = fixture(t, mode);
    f.open(async () => tool('fs.read', { path: 'src/' + f.reads.length }));
    const result = await f.send({ text: '检查项目' });
    assert.match(result.error, /轮数上限/);
    assert.equal(f.reads.length, 32);
    assert.equal(f.batches.at(-1).batch.maxToolRounds, 32);
    assert.equal(f.list().checkpoint, null);
    f.open(async () => write(1));
    assert.match((await f.send({ text: '写文件' })).error, /未开放/);
    assert.equal(f.writes.length, 0);
  }
});

test('取消发生在工具返回前也保存已完成操作，恢复禁止重复写入', async t => {
  const f = fixture(t);
  const execute = f.fileTools.writeText;
  f.fileTools.writeText = async (...args) => {
    const result = await execute(...args);
    assert.equal(f.cancel().ok, true);
    return result;
  };
  f.open(async () => write(1));
  const canceled = await f.send({ text: '写文件' });
  assert.equal(canceled.canceled, true);
  assert.equal(f.trace(canceled.message).at(-1).status, 'completed');
  assert.equal(f.state.load(f.list()).status, 'paused');
  assert.equal(f.list().checkpoint.completedRounds, 1);
  f.open(async () => write(1));
  assert.match((await f.resume()).error, /阻止重复/);
  assert.equal(f.writes.length, 1);
  assert.equal(f.list().checkpoint.recovery, 'blocked');
});

test('恢复前核对权限范围、任务及模式，拒绝跨任务或并发提交', async t => {
  const f = fixture(t);
  f.open(offline);
  await f.send({ text: '检查项目' });
  const resumeId = f.list().checkpoint.id;
  await assert.rejects(f.send({ resumeId, mode: 'ask' }), /Craft/);
  await assert.rejects(f.send({ resumeId, text: '新任务' }), /单独恢复/);
  await assert.rejects(f.send({ resumeId: 'other' }), /过期/);
  f.roots[0].access = 'read';
  f.open(async () => assert.fail('授权范围改变不能发起请求'));
  assert.match((await f.resume()).error, /授权目录/);
  f.roots[0].access = 'write';
  f.open(async () => done('完成'));
  const first = f.resume();
  await assert.rejects(f.send({ resumeId }), /重复提交/);
  assert.equal((await first).ok, true);
});

test('崩溃遗留待写入操作，仅在授权读回内容一致后计入已完成，绝不重写', async t => {
  const f = fixture(t);
  f.open(offline);
  await f.send({ text: '写文件' });
  const pending = {
    key: actionKey({ action: 'fs.write', args: { path: 'src/1.js', content: 'private-body-1' } }),
    action: 'fs.write', round: 1, path: 'src/1.js', contentHash: fingerprint('private-body-1')
  };
  const initial = f.state.load(f.list());
  f.state.save(advanceCheckpoint(initial, { pending: { ...pending, contentHash: fingerprint('different') } }));
  assert.equal(f.list().checkpoint.recovery, 'verify');
  assert.match((await f.resume()).error, /无法核实/);
  f.state.save(advanceCheckpoint(initial, { pending }));
  f.open(async (_, { messages }) => {
    assert.match(JSON.stringify(messages), /verified/);
    return done('已核实');
  });
  const result = await f.resume();
  assert.equal(result.ok, true, result.error);
  assert.equal(result.message.run.toolRounds, 1);
  assert.equal(f.reads.length, 2);
  assert.equal(f.writes.length, 0);
});

test('未确认命令、MCP、损坏或越界的检查点一律停止，删除会话清理进度', async t => {
  const f = fixture(t);
  f.open(offline);
  await f.send({ text: '执行测试' });
  const initial = f.state.load(f.list());
  for (const action of ['shell.exec', 'mcp.call']) {
    f.state.save(advanceCheckpoint(initial, { pending: { action, key: 'k', round: 1 } }));
    assert.equal(f.list().checkpoint.recovery, 'blocked');
    await assert.rejects(f.resume(), /先|核实/);
  }
  const invalid = createCheckpoint(f.id, initial.userMessageId, 'scope');
  invalid.progress.completedRounds = 97;
  assert.throws(() => f.state.save(invalid), /损坏/);
  fs.writeFileSync(f.state.file(f.id), '{');
  assert.equal(f.list().checkpoint.reason, 'invalid_checkpoint');
  handlers.get('project-chat:delete')(null, { id: f.id });
  assert.equal(fs.existsSync(f.state.file(f.id)), false);
});

test('Craft 检查点字段损坏即停止，旧恢复入口不能绕过校验或触发请求', async t => {
  const f = fixture(t);
  f.open(async () => f.writes.length ? offline() : write(1));
  await f.send({ text: '保留写入证据' });
  const file = f.state.file(f.id);
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  let requests = 0;
  f.open(async () => { requests++; return write(1); });
  for (const change of [
    point => { point.entries[0].key = fingerprint('另一项写入'); },
    point => { point.entries[0].summary.status = 'failed'; },
    point => { point.progress.completedRounds = 0; point.entries = []; },
    point => { delete point.checksum; },
    point => { point.version = 1; },
    point => { point.version = 99; }
  ]) {
    const value = structuredClone(snapshot);
    change(value);
    const damaged = JSON.stringify(value);
    fs.writeFileSync(file, damaged);
    assert.equal(f.list().checkpoint.reason, 'invalid_checkpoint');
    await assert.rejects(f.send({ resumeId: snapshot.id }), /损坏|不兼容/);
    assert.equal(fs.readFileSync(file, 'utf8'), damaged);
  }
  fs.writeFileSync(file, '{');
  await assert.rejects(f.send({ resumeId: snapshot.id }), /损坏/);
  assert.equal(requests, 0);
  assert.equal(f.writes.length, 1);
});

test('旧版 Craft 检查点只在成功进入续接后升级，断网重启保留轮次与重复写入保护', async t => {
  const f = fixture(t);
  f.open(async () => f.writes.length ? offline() : write(1));
  await f.send({ text: '继续原任务' });
  const file = f.state.file(f.id);
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete legacy.checksum;
  legacy.version = 1;
  fs.writeFileSync(file, JSON.stringify(legacy));
  assert.equal(f.list().checkpoint.completedRounds, 1);
  f.roots[0].access = 'read';
  assert.match((await f.resume()).error, /授权目录/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), legacy);
  f.roots[0].access = 'write';
  f.open(offline);
  assert.equal((await f.resume()).ok, false);
  const upgraded = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(upgraded.version, 2);
  assert.ok(upgraded.checksum);
  assert.equal(upgraded.id, legacy.id);
  assert.deepEqual(upgraded.entries, legacy.entries);
  f.open(async () => write(1));
  assert.match((await f.resume()).error, /阻止重复/);
  assert.equal(f.writes.length, 1);
});

test('核实未确认写入时即使内容相同，操作指纹不匹配也不得恢复', async t => {
  const f = fixture(t);
  f.open(offline);
  await f.send({ text: '检查写入' });
  const initial = f.state.load(f.list());
  const pending = { action: 'fs.write', round: 1, path: 'src/1.js', contentHash: fingerprint('private-body-1'),
    key: actionKey({ action: 'fs.write', args: { path: 'src/2.js', content: 'private-body-1' } }) };
  f.state.save(advanceCheckpoint(initial, { pending }));
  let calls = 0;
  f.open(async () => { calls++; return done('交付'); });
  assert.match((await f.resume()).error, /无法核实/);
  assert.equal(f.list().checkpoint.recovery, 'verify');
  pending.key = actionKey({ action: 'fs.write', args: { path: pending.path, content: 'private-body-1' } });
  f.state.save(advanceCheckpoint(initial, { pending }));
  f.fileTools.readText = async () => ({ path: 'src/another.js', content: 'private-body-1' });
  assert.match((await f.resume()).error, /无法核实/);
  assert.equal(f.list().checkpoint.recovery, 'verify');
  assert.equal(calls, 0);
  assert.equal(f.writes.length, 0);
});

test('旧检查点中的空步骤和不合法的待执行字段返回统一损坏提示', async t => {
  const f = fixture(t);
  f.open(async () => f.writes.length ? offline() : write(1));
  await f.send({ text: '读取历史版本' });
  const initial = f.state.load(f.list());
  for (const patch of [{ entries: [null] }, { pending: false }, { entries: [{ ...initial.entries[0], key: {} }] }]) {
    fs.writeFileSync(f.state.file(f.id), JSON.stringify({ ...initial, version: 1, ...patch }));
    assert.equal(f.list().checkpoint.reason, 'invalid_checkpoint');
    await assert.rejects(f.send({ resumeId: initial.id }), /检查点数据损坏/);
  }
});

test('在第 96 轮后恢复只可交付，模型再次要求工具时不增加预算', async t => {
  const f = fixture(t);
  f.open(offline);
  await f.send({ text: '检查项目' });
  let state = f.state.load(f.list());
  for (let round = 1; round <= 96; round++) {
    state = advanceCheckpoint(state, {
      finished: { key: String(round), summary: { round, action: 'fs.read', status: 'completed' } }
    });
  }
  f.state.save(state);
  assert.equal(f.list().checkpoint.nextAction, 'final_answer');
  f.open(async (_, { messages }) => {
    assert.match(messages.at(-1).content, /不要再调用工具/);
    return write(97);
  });
  assert.match((await f.resume()).error, /轮数上限/);
  assert.equal(f.batches.at(-1).batch.reason, 'hard_limit');
  assert.equal(f.writes.length, 0);
  assert.equal(f.list().checkpoint.recovery, 'blocked');
  await assert.rejects(f.resume(), /核实/);
});

test('恢复后批次末尾的失败或重复保护依然有效', async t => {
  for (const reason of ['failure_streak', 'repeated_request']) {
    const f = fixture(t);
    f.open(offline);
    await f.send({ text: '执行检查' });
    let state = f.state.load(f.list());
    for (let round = 1; round <= 32; round++) {
      const status = round >= 30 && reason === 'failure_streak' ? 'failed' : 'completed';
      state = advanceCheckpoint(state, {
        finished: { key: round >= 30 ? 'same' : String(round), summary: { round, action: 'fs.read', status } }
      });
    }
    f.state.save(state);
    f.open(async () => write(33));
    assert.equal((await f.resume()).ok, false);
    assert.equal(f.batches.at(-1).batch.reason, reason);
    assert.equal(f.writes.length, 0);
  }
});

test('用量超限时保存真实进度与原因，禁止隐式重试', async t => {
  const f = fixture(t);
  let calls = 0;
  f.open(async () => {
    if (++calls === 1) return write(1);
    throw Object.assign(new Error('已达到费用上限'), { code: 'MODEL_BUDGET_EXCEEDED' });
  });
  const result = await f.send({ text: '写文件' });
  assert.equal(result.ok, false);
  assert.equal(calls, 2);
  assert.equal(f.writes.length, 1);
  assert.equal(f.list().checkpoint.nextAction, 'check_budget');
  assert.equal(f.list().checkpoint.completedRounds, 1);
});

test('已完成操作后本地上下文不足，扩大模型窗口可接续且不重放', async t => {
  const f = fixture(t);
  f.open(async () => tool('fs.write', { path: 'very-long/'.repeat(600) + 'test', content: 'test' }),
    { contextWindow: 4096 });
  const result = await f.send({ text: '写文件' });
  assert.equal(result.ok, false);
  assert.match(result.error, /工具执行证据/);
  assert.equal(f.list().checkpoint.nextAction, 'check_context');
  assert.equal(f.writes.length, 1);
  f.open(async () => done('完成'), { contextWindow: 32768, model: 'larger' });
  assert.equal((await f.resume()).ok, true);
  assert.equal(f.writes.length, 1);
});

test('同一模型修正窗口后，恢复使用新预算并保留原任务和写入证据', async t => {
  const f = fixture(t);
  const target = 'very-long/'.repeat(900) + 'done.txt';
  f.open(async () => tool('fs.write', { path: target, content: 'test' }), { contextWindow: 4096 });
  const start = await f.send({ text: '保留现有文件并记录结果' });
  assert.match(start.error, /工具执行证据/);
  assert.equal(f.list().checkpoint.nextAction, 'check_context');

  const config = { contextWindow: 32768 };
  f.open(async (_, { messages }) => {
    assert.ok(messages.some(m => m.role === 'user' && m.content[0]?.text === '保留现有文件并记录结果'));
    assert.ok(messages.some(m => m.content.includes(target)));
    return done('完成');
  }, config);
  const resumed = await f.resume();
  assert.equal(resumed.ok, true, resumed.error);
  assert.equal(f.batches.at(-1).inputTokens, resolveContextBudget(config).inputTokens);
  assert.equal(f.writes.length, 1);
  assert.equal(f.list().checkpoint, null);
});

test('上游缩窗重试立即更新真实请求明细，保持原轮次和工具执行次数', async t => {
  const f = fixture(t);
  let calls = 0;
  f.open(async (_, { messages }) => {
    if (++calls === 1) return write(1);
    if (calls === 2) throw Object.assign(new Error('context_length_exceeded'), { status: 400 });
    const retry = f.batches.at(-1);
    assert.equal(retry.retry, true);
    assert.ok(retry.inputTokens < f.batches.at(-2).inputTokens);
    assert.equal(retry.estimatedTokens, estimateMessagesTokens(messages));
    return done('完成');
  }, { contextWindow: 32768 });
  const result = await f.send({ text: '逐项检查' });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls, 3);
  assert.equal(f.writes.length, 1);
  assert.equal(result.message.run.modelRounds, 2);
  assert.equal(f.trace(result.message).length, 3);
  assert.match(f.trace(result.message).at(-1).label, /重试/);
  assert.equal(result.message.run.completedRounds, 1);
  assert.deepEqual(f.list().messages.at(-1).run.context.diagnostics.toolContext, f.batches.at(-1));
});

test('同模型恢复沿用上游纠正的较小预算，后续本地缩窗仍生效', async t => {
  const f = fixture(t);
  let calls = 0;
  f.open(async () => {
    if (++calls === 1) return write(1);
    if (calls === 2) throw Object.assign(new Error('context_length_exceeded'), { status: 400 });
    if (calls === 3) return write(2);
    return offline();
  }, { contextWindow: 32768 });
  await f.send({ text: '逐项检查' });
  const saved = f.state.load(f.list());
  assert.equal(saved.progress.completedRounds, 2);
  assert.ok(saved.upstreamInputTokens < resolveContextBudget({ contextWindow: 32768 }).inputTokens);
  f.open(offline, { contextWindow: 65536 });
  assert.match((await f.resume()).error, /模拟断网/);
  assert.equal(f.batches.at(-1).inputTokens, saved.upstreamInputTokens);
  const config = { contextWindow: 4096, maxInputTokens: saved.upstreamInputTokens - 1 };
  f.open(async () => done('完成'), config);
  assert.equal((await f.resume()).ok, true);
  assert.equal(f.batches.at(-1).inputTokens, resolveContextBudget(config).inputTokens);
  assert.equal(f.writes.length, 2);
});

test('Alpha.11 检查点仅在原运行能证实是本地预算时解除旧上限', async t => {
  const f = fixture(t);
  f.open(async () => f.writes.length ? offline() : write(1));
  await f.send({ text: '检查旧任务' });
  const conversation = f.list();
  const old = f.state.load(conversation);
  const inputTokens = conversation.messages.at(-1).run.context.diagnostics.inputTokens;
  f.state.save({ ...old, inputTokens });
  assert.equal(f.state.load(conversation).upstreamInputTokens, undefined);
  const crashed = { ...conversation, messages: conversation.messages.slice(0, -1) };
  assert.equal(f.state.load(crashed).upstreamInputTokens, inputTokens);
  f.state.save({ ...old, inputTokens: inputTokens - 500 });
  assert.equal(f.state.load(conversation).upstreamInputTokens, inputTokens - 500);
  assert.throws(() => f.state.save({ ...old, upstreamInputTokens: -1 }), /损坏/);
});

test('恢复时密钥不可读，保留原检查点并禁止调用，修复凭据后继续', async t => {
  const f = fixture(t);
  f.open(async () => f.writes.length ? offline() : write(1));
  await f.send({ text: '保留原任务' });
  const original = f.state.load(f.list());
  let calls = 0;
  const reply = async () => { calls++; return done('交付'); };
  f.open(reply, { apiKey: '', apiKeyUnavailable: true });
  await assert.rejects(f.resume(), /无法读取已保存的 API Key/);
  assert.equal(calls, 0);
  assert.deepEqual(f.state.load(f.list()), original);
  f.open(reply);
  assert.equal((await f.resume()).ok, true);
  assert.equal(calls, 1);
  assert.equal(f.writes.length, 1);
});

test('流式断开不执行半途返回的工具指令，保留正常文字且不向历史泄漏参数', async t => {
  const f = fixture(t);
  let partialContent = write(2).content;
  f.open(async () => {
    if (!f.writes.length) return write(1);
    throw Object.assign(new Error('net::ERR_INCOMPLETE_CHUNKED_ENCODING'), { partialContent });
  });
  const halted = await f.send({ text: '继续写入' });
  assert.equal(halted.ok, false);
  assert.doesNotMatch(JSON.stringify(f.list()), /private-body-2|src\/2\.js/);
  assert.equal(f.list().checkpoint.completedRounds, 1);
  partialContent = '已核对第一项';
  assert.equal((await f.resume()).message.content, partialContent);
  assert.equal(f.writes.length, 1);
});

async function attachVersion(f) {
  const { AttachmentStore } = require('../src/main/services/attachment-store');
  const store = new AttachmentStore(f.root);
  const file = path.join(f.root, 'version.txt');
  fs.writeFileSync(file, '附件旧版本');
  const item = await store.importFile(file);
  return { item, copy: store.resolve(item.relativePath) };
}

test('重启后历史附件相同则复用，内容变化只保留原要求，恢复原版后可再次复用', async t => {
  const f = fixture(t);
  const { item, copy } = await attachVersion(f);
  f.open(async () => done('历史答复'));
  assert.ok((await f.send({ text: '保留原要求', attachments: [item] })).ok);
  const inputs = [];
  const interrupt = async (_, { messages }) => {
    inputs.push(JSON.stringify(messages));
    offline();
  };
  f.open(interrupt);
  assert.match((await f.send({ text: '汇总' })).error, /模拟断网/);
  const checkpoint = f.state.load(f.list());
  assert.equal(checkpoint.historyAttachments.length, 1);
  assert.doesNotMatch(JSON.stringify(checkpoint), /附件旧版本|历史答复/);
  f.open(interrupt);
  assert.match((await f.resume()).error, /模拟断网/);
  fs.writeFileSync(copy, '附件新版本');
  f.open(interrupt);
  assert.match((await f.resume()).error, /模拟断网/);
  fs.writeFileSync(copy, '附件旧版本');
  f.open(async (_, { messages }) => { inputs.push(JSON.stringify(messages)); return done('完成'); });
  assert.ok((await f.resume()).ok);
  for (const text of [inputs[0], inputs[1], inputs[3]]) {
    assert.match(text, /附件旧版本.*历史答复/);
  }
  assert.match(inputs[2], /保留原要求/);
  assert.doesNotMatch(inputs[2], /附件[新旧]版本|历史答复/);
});

test('当前附件同长度替换时禁止恢复，原版恢复后沿用原检查点', async t => {
  const { AttachmentStore } = require('../src/main/services/attachment-store');
  // 复现短时间内等长覆盖、文件时间戳未变化时的缓存键碰撞。
  const cachedPart = AttachmentStore.prototype.cachedPart;
  t.mock.method(AttachmentStore.prototype, 'cachedPart', function (handle, version, ...args) {
    return cachedPart.call(this, handle, 'same-file-version', ...args);
  });
  const f = fixture(t);
  const { item, copy } = await attachVersion(f);
  f.open(offline);
  assert.match((await f.send({ text: '检查附件', attachments: [item] })).error, /模拟断网/);
  const id = f.list().checkpoint.id;
  fs.writeFileSync(copy, '附件新版本');
  const inputs = [];
  f.open(async (_, { messages }) => { inputs.push(JSON.stringify(messages)); return done('完成'); });
  assert.match((await f.resume()).error, /当前附件已变化/);
  assert.equal(inputs.length, 0);
  assert.equal(f.list().checkpoint.id, id);
  fs.writeFileSync(copy, '附件旧版本');
  const restored = await f.resume();
  assert.ok(restored.ok, restored.error);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0], /附件旧版本/);
});

test('Craft 准备附件时取消，下一条指令不会重新发送已撤回的文件或用户要求', async t => {
  const { AttachmentStore } = require('../src/main/services/attachment-store');
  const f = fixture(t);
  const file = path.join(f.root, 'private.txt');
  fs.writeFileSync(file, '撤回的文件正文');
  const item = await new AttachmentStore(f.root).importFile(file);
  const requests = [];
  f.open(async (_, { messages }) => { requests.push(JSON.stringify(messages)); return done('完成'); });
  const entered = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const read = t.mock.method(AttachmentStore.prototype, 'readPart');
  read.mock.mockImplementationOnce(() => { entered.resolve(); return delayed.promise; });
  const pending = f.send({ text: '已撤回的要求', attachments: [item] });
  await entered.promise;
  f.cancel();
  try {
    const result = await pending;
    assert.ok(result.canceled && result.unsent);
    assert.equal(requests.length, 0);
    assert.ok((await f.send({ text: '另一项任务' })).ok);
    assert.equal(read.mock.callCount(), 1);
    assert.doesNotMatch(requests[0], /撤回|private\.txt/);
  } finally {
    delayed.resolve('撤回的文件正文');
    await new Promise(resolve => setImmediate(resolve));
  }
});

test('Craft 当前附件超时不发模型请求，保留未发送记录，重试不等迟到结果', async t => {
  const { AttachmentStore } = require('../src/main/services/attachment-store');
  const f = fixture(t);
  const file = path.join(f.root, 'slow.txt');
  fs.writeFileSync(file, '真实附件正文');
  const item = await new AttachmentStore(f.root).importFile(file);
  const requests = [];
  f.open(async (_, { messages }) => { requests.push(JSON.stringify(messages)); return done('完成'); });
  const entered = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const read = t.mock.method(AttachmentStore.prototype, 'readPart');
  read.mock.mockImplementationOnce(() => { entered.resolve(); return delayed.promise; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const payload = { text: '阅读这份附件', attachments: [item] };
  const pending = f.send(payload);
  await entered.promise;
  t.mock.timers.tick(10_000);
  try {
    const stopped = await pending;
    assert.match(stopped.error, /附件.*超时/);
    assert.equal(stopped.unsent, true);
    assert.equal(f.list().messages[0].unsent, true);
    assert.equal(requests.length, 0);
    const result = await f.send(payload);
    assert.ok(result.ok, result.error);
    assert.equal(read.mock.callCount(), 2);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /真实附件正文/);
    assert.equal(requests[0].split(payload.text).length, 2);
  } finally {
    delayed.resolve('旧结果');
    await new Promise(resolve => setImmediate(resolve));
  }
});

test('Craft 附件预算拒绝后重启并扩大窗口，重发只读取选中段，保留未发送记录', async t => {
  const { AttachmentStore, PART_BYTES } = require('../src/main/services/attachment-store');
  const f = fixture(t);
  const file = path.join(f.root, 'example.txt');
  fs.writeFileSync(file, 'excluded'.padEnd(PART_BYTES, 'a') + 'selected-tail');
  const item = await new AttachmentStore(f.root).importFile(file);
  const requests = [];
  const model = async (_, { messages }) => {
    requests.push(JSON.stringify(messages));
    return done('完成');
  };
  f.open(model);
  const text = '仅分析所选材料';
  const rejected = await f.send({ text, attachments: [item] });
  assert.equal(rejected.inputTooLarge, true, rejected.error);
  assert.equal(requests.length, 0);
  f.open(model, { contextWindow: 65536 });
  const retry = await f.send({ text, attachments: [{ ...item, part: 2 }] });
  assert.equal(retry.ok, true, retry.error);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].includes('excluded'), false);
  assert.equal(requests[0].split(text).length, 2);
  assert.match(requests[0], /selected-tail/);
  assert.equal(retry.message.run.context.attachments[0].part, 2);
  const { breakdown, estimatedTokens } = retry.message.run.context.diagnostics.toolContext;
  assert.ok(breakdown.attachments > 0);
  assert.equal(breakdown.goal, estimateMessagesTokens([{ role: 'user', content: [{ type: 'text', text }] }]));
  assert.equal(estimatedTokens, estimateMessagesTokens(JSON.parse(requests[0])));
  const messages = f.list().messages;
  assert.equal(messages[0].unsent, true);
  assert.equal(messages[0].attachments[0].relativePath, item.relativePath);
  assert.equal(messages[2].attachments[0].part, 2);
});

test('项目 IPC 按增量传输正文和推理，纠正前文后仍可完整重建，返回值不夹带消息列表', async t => {
  const f = fixture(t, 'ask');
  const chunk = '逐字核对🙂'.repeat(4);
  const expected = '修正' + chunk.repeat(200);
  f.open(async (_config, _request, hooks) => {
    hooks.onDelta('草稿', '草稿');
    hooks.onReasoning('分析', '分析');
    hooks.onDelta('修正', '修正');
    hooks.onReasoning('完成', '分析完成');
    let full = '修正';
    for (let i = 0; i < 200; i++) {
      full += chunk;
      hooks.onDelta(chunk, full);
    }
    return done(full);
  });
  const result = await f.send({ text: '核对消息' });
  assert.ok(result.ok, result.error);
  const combined = type => f.stream.filter(event => event.type === type)
    .reduce((text, event) => event.replace ? event.delta : text + event.delta, '');
  assert.equal(combined('delta'), expected);
  assert.equal(combined('reasoning'), '分析完成');
  assert.equal(result.message.content, expected);
  assert.equal(result.conversation.messageCount, 2);
  assert.equal('messages' in result.conversation, false);
  assert.equal(f.stream.reduce((sum, event) => sum + event.delta.length, 0), expected.length + 6);
  assert.ok(f.stream.every(event => !('content' in event)));
});

test('独立工具协议不进入增量消息，下一轮正文从头开始', async t => {
  const f = fixture(t);
  let round = 0;
  f.open(async (_config, _request, hooks) => {
    if (++round === 1) {
      const call = write(1);
      hooks.onDelta('<<<', '<<<');
      hooks.onDelta(call.content.slice(3), call.content);
      return call;
    }
    hooks.onDelta('已完成', '已完成');
    return done('已完成');
  });
  const result = await f.send({ text: '创建文件' });
  assert.ok(result.ok, result.error);
  assert.equal(f.writes.length, 1);
  assert.doesNotMatch(JSON.stringify(f.stream), /MA_TOOL_CALL|private-body|fs.write/);
  assert.equal(f.stream.at(-1).replace, true);
  assert.equal(f.stream.at(-1).delta, '已完成');
});

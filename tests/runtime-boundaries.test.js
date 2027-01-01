'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { McpStore } = require('../src/main/mcp/mcp-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { CommandTools } = require('../src/main/permissions/command-tools');
const { AgentToolRunner } = require('../src/main/permissions/agent-tool-runner');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-boundary-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('父目录、会话和运行授权均不能代替凭据单次确认', t => {
  const home = workspace(t);
  const data = { level: 'full', folders: [{ path: home, access: 'write' }] };
  const service = new PermissionService({
    homeDir: home, store: { get: () => data }, sandboxDir: path.join(home, 'project')
  });
  const context = { runId: 'r', taskId: 't' };
  service.rememberGrant({ sessionKey: service.sessionKey(context), rootPath: home });
  service.rememberRunGrant({ runId: 'r', scope: 'file-read', grant: { access: 'read' } });
  const check = operation => service.check({ operation, path: path.join(home, '.ssh', 'config'), context });
  assert.equal(check('read').code, 'credential_read_confirmation');
  assert.equal(check('list').allowRun, false);
  assert.equal(check('stat').allowSession, false);
  assert.equal(check('create').code, 'protected_credentials');
  if (process.platform === 'win32') {
    assert.equal(service.check({ operation: 'write', path: path.join(home, '.SSH', 'keys') }).allowed, false);
  }
  data.folders = [];
  assert.equal(check('read').requiresConfirmation, true);
  data.level = 'sandbox';
  assert.equal(check('read').code, 'outside_sandbox');
  assert.equal(service.check({ operation: 'read', path: path.join(home, 'notes'), context }).allowed, false);
});

const storage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async text => Buffer.from('fixture-' + text),
  decryptStringAsync: async bytes => ({ result: bytes.toString().slice(8) })
};
function legacy(t) {
  const file = path.join(workspace(t), 'mcp.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, servers: [
    { id: 's', name: 'demo', command: 'node', args: ['local.js'], env: { KEY: 'test-value' } }
  ] }));
  return file;
}

test('MCP 迁移后只向界面返回状态，保留、替换、清空相互独立', async t => {
  const file = legacy(t);
  const store = await McpStore.open(file, storage);
  assert.equal(fs.readFileSync(file, 'utf8').includes('test-value'), false);
  const [server] = store.list();
  assert.equal(server.envConfigured, true);
  assert.equal(server.env, undefined);
  assert.equal(server.encryptedEnv, undefined);
  assert.equal((await store.save({ ...server, name: 'new' })).env, undefined);
  const reopened = await McpStore.open(file, storage);
  assert.deepEqual(await reopened.environment('s'), { KEY: 'test-value' });
  await assert.rejects(store.save({ ...server, command: 'other' }));
  await assert.rejects(store.save({ ...server, args: ['changed'] }));
  await store.save({ ...server, env: { KEY: 'replacement' } });
  assert.deepEqual(await store.environment('s'), { KEY: 'replacement' });
  assert.equal((await store.save({ ...server, env: {} })).envConfigured, false);
  assert.deepEqual(await store.environment('s'), {});
});

test('MCP 安全存储不可用或迁移失败时原文件不变，禁止覆盖', async t => {
  const file = legacy(t);
  const before = fs.readFileSync(file, 'utf8');
  const store = await McpStore.open(file, { isAsyncEncryptionAvailable: async () => false });
  assert.ok(store.loadError);
  await assert.rejects(store.save({ command: 'other' }));
  assert.throws(() => store.remove('s'));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(JSON.stringify(store.list()).includes('test-value'), false);
});

test('MCP 解密拒绝向被替换的命令传递原环境变量', async t => {
  const file = legacy(t);
  await McpStore.open(file, storage);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.servers[0].command = 'changed';
  fs.writeFileSync(file, JSON.stringify(data));
  const changed = await McpStore.open(file, storage);
  await assert.rejects(changed.environment('s'), /重新填写/);
  assert.equal(changed.get('s').envConfigured, true);
});

test('MCP 加密过程中删除服务不会被异步保存复活', async t => {
  const store = await McpStore.open(legacy(t), storage);
  const pending = store.save({ ...store.get('s'), envText: 'KEY=changed' });
  store.remove('s');
  await assert.rejects(pending, /已变更/);
  assert.deepEqual(store.list(), []);
});

test('取消先于命令授权完成时不创建进程', async () => {
  const abort = new AbortController();
  let started = false;
  const commands = new CommandTools({
    permissions: { authorizeCommand() { abort.abort(); return {}; } },
    spawnImpl() { started = true; throw Error('unexpected'); }
  });
  await assert.rejects(commands.execute({ command: 'echo example' }, {}, abort.signal), { code: 'CHAT_ABORTED' });
  assert.equal(started, false);
});

test('正常退出会等待命令进程与清理程序收尾，拒绝新命令', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  let spawned, finish;
  const started = new Promise(resolve => { spawned = resolve; });
  const killed = new Promise(resolve => { finish = resolve; });
  const commands = new CommandTools({
    permissions: { authorizeCommand: () => ({}) },
    spawnImpl() { spawned(); return child; }
  });
  let stops = 0;
  commands.killTree = () => { stops++; return killed; };
  const command = { command: 'echo example' };
  const result = commands.execute(command).catch(error => error);
  await started;
  let done = false;
  const closing = commands.shutdown().then(() => { done = true; });
  child.emit('close', 0, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  await assert.rejects(commands.execute(command), { code: 'CHAT_ABORTED' });
  finish(true);
  await closing;
  assert.equal(stops, 1);
  assert.equal((await result).cleanupConfirmed, true);
  assert.equal((await result).code, 'CHAT_ABORTED');
  assert.equal(commands.running.size, 0);
});

test('命令超时且进程树无法确认清理时保留风险提示并阻止恢复', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  const commands = new CommandTools({
    permissions: { authorizeCommand: () => ({}) }, spawnImpl: () => child
  });
  commands.killTree = async () => { setImmediate(() => child.emit('close', 0, null)); return false; };
  let last, output;
  await assert.rejects(runToolChat({
    nativeTools: true, messages: [{ role: 'user', content: 'test' }],
    toolRunner: new AgentToolRunner({ commandTools: commands }),
    callModel: ({ invokeTool }) => invokeTool({ action: 'shell.exec', args: { command: 'echo test', timeoutMs: 1000 } }),
    onToolComplete: (_, observation) => { output = observation; },
    onCheckpoint: update => { last = update; }
  }), { code: 'COMMAND_TIMEOUT', message: /未能确认全部进程/ });
  assert.equal(output.cleanupConfirmed, false);
  assert.equal(output.ok, false);
  assert.equal(last.blocked, true);
  assert.equal(last.finished.summary.timedOut, true);
  assert.equal(last.finished.summary.cleanupConfirmed, false);
  assert.equal(commands.running.size, 0);
});

test('等待审批和批准放行均须先保存，写盘失败时禁止启动命令', async t => {
  const root = workspace(t);
  for (const failAt of [true, false]) {
    const permissions = new PermissionService({ sandboxDir: root, store: { get: () => ({ folders: [], level: 'scoped' }) } });
    const states = [];
    let spawned = false;
    const commands = new CommandTools({ permissions, sandboxDir: root,
      spawnImpl() { spawned = true; throw new Error('unexpected'); } });
    permissions.on('request', request => {
      states.push('visible');
      permissions.resolveHead(request.id, { approved: true });
    });
    await assert.rejects(commands.execute({ command: 'echo test' }, { codex: true, onApprovalState(waiting) {
      states.push(waiting);
      if (waiting === failAt) throw new Error('模拟落盘失败');
    } }), /模拟落盘失败/);
    assert.deepEqual(states, failAt ? [true] : [true, 'visible', false]);
    assert.equal(spawned, false);
    assert.equal(permissions.pendingRequests.size, 0);
  }
});

test('原生审批状态写盘失败是终止错误，不允许模型继续派发', async t => {
  const root = workspace(t);
  const permissions = new PermissionService({ sandboxDir: root, store: { get: () => ({ folders: [], level: 'scoped' }) } });
  let final, continued = false;
  const commands = new CommandTools({ permissions, sandboxDir: root, spawnImpl: () => assert.fail('禁止执行') });
  await assert.rejects(runToolChat({
    nativeTools: true, executeContext: { codex: true }, messages: [{ role: 'user', content: 'test' }],
    toolRunner: new AgentToolRunner({ commandTools: commands }),
    async callModel({ invokeTool }) {
      await invokeTool({ action: 'shell.exec', args: { command: 'echo test' } });
      continued = true;
    },
    onCheckpoint(update) {
      if (update.pending?.awaitingApproval) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      final = update;
    }
  }), { code: 'CHECKPOINT_WRITE_FAILED' });
  assert.equal(continued, false);
  assert.equal(final.blocked, true);
  assert.equal(permissions.pendingRequests.size, 0);
});

test('主循环取消时终止命令树并阻止自动恢复未核实的副作用', async () => {
  const abort = new AbortController();
  const child = Object.assign(new EventEmitter(), { pid: 123 });
  const commands = new CommandTools({
    permissions: { authorizeCommand: () => ({}) },
    spawnImpl() {
      setImmediate(() => { abort.abort(); setImmediate(() => child.emit('close', 0)); });
      return child;
    }
  });
  let killed = 0;
  commands.killTree = pid => { assert.equal(pid, child.pid); killed++; };
  let last;
  await assert.rejects(runToolChat({
    messages: [{ role: 'user', content: 'test' }], signal: abort.signal,
    toolRunner: new AgentToolRunner({ commandTools: commands }),
    callModel: async () => ({ content: '<<<MA_TOOL_CALL\n{"action":"shell.exec","args":{"command":"echo test"}}\nMA_TOOL_CALL_END>>>' }),
    onCheckpoint: value => { last = value; }
  }), { code: 'CHAT_ABORTED' });
  assert.equal(killed, 1);
  assert.equal(last.blocked, true);
});

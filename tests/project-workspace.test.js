'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ProjectChatStore } = require('../src/main/services/project-store');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { AgentToolRunner } = require('../src/main/permissions/agent-tool-runner');
const { FileTools } = require('../src/main/permissions/file-tools');
const { CommandTools } = require('../src/main/permissions/command-tools');

async function setup(t, access = 'write') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-binding-')));
  const dir = path.join(root, 'work');
  fs.mkdirSync(dir);
  const store = new PermissionStore(path.join(root, 'access.json'));
  const permissions = new PermissionService({ store, sandboxDir: path.join(root, 'sandbox') });
  const file = path.join(root, 'chats.json');
  const projects = new ProjectChatStore(file);
  t.after(() => {
    projects.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const grant = store.addFolder({ path: dir, access });
  const project = await projects.registerProject(dir, permissions);
  const workspace = await projects.workspace(project.id, permissions);
  const runner = new AgentToolRunner({
    workspace, fileTools: new FileTools({ permissions }),
    commandTools: new CommandTools({ permissions, sandboxDir: permissions.sandboxDir })
  });
  const write = (file, content, context) => runner.execute({ action: 'fs.write', args: { path: file, content } }, context);
  return { dir, store, projects, permissions, grant, file, workspace, runner, write };
}

test('目录标识持久化，旧会话不自动绑定，重名目录互相独立', async t => {
  const { dir, projects, permissions, file, workspace } = await setup(t);
  const second = path.join(permissions.sandboxDir, 'work');
  fs.mkdirSync(second);
  assert.notEqual((await projects.registerProject(second, permissions)).id, workspace.id);
  assert.equal((await projects.registerProject(dir, permissions)).id, workspace.id);
  const task = projects.createConversation();
  projects.bindProject(task.id, workspace.id);
  const opened = new ProjectChatStore(file);
  assert.deepEqual(await opened.workspace(opened.getConversation(task.id).projectId, permissions), workspace);
  assert.equal(opened.listProjects()[0].identity, undefined);
  await assert.rejects(opened.workspace('missing', permissions), /失效/);
  const old = file + '.v2';
  fs.writeFileSync(old, JSON.stringify({ version: 2, conversations: [task] }));
  assert.equal(new ProjectChatStore(old).getConversation(task.id).projectId, 'default');
});

test('相对路径和命令默认目录指向绑定项目，拒绝越界及指向另一授权目录的链接', async t => {
  const { dir, runner, permissions, write } = await setup(t);
  assert.ok(runner.describeContext().includes(dir));
  assert.ok(!runner.describeContext().includes(permissions.sandboxDir));
  assert.ok((await write('sub/a.txt', 'hello')).ok);
  assert.equal(fs.readFileSync(path.join(dir, 'sub/a.txt'), 'utf8'), 'hello');
  permissions.authorizeCommand = async ({ cwd }) => ({ cwd });
  const result = await runner.execute({ action: 'shell.exec', args: { command: 'node -p "process.cwd()"' } });
  assert.equal(result.stdout.trim(), dir);
  assert.equal((await write('../sandbox/escape', 'no')).code, 'workspace_outside');
  const link = path.join(dir, 'link');
  try {
    fs.symlinkSync(permissions.sandboxDir, link, 'junction');
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
    t.diagnostic('当前环境不允许创建目录联接，模拟系统解析出的越界目标。');
    fs.mkdirSync(link);
    const resolve = fs.promises.realpath;
    t.mock.method(fs.promises, 'realpath', name => name === link ? permissions.sandboxDir : resolve(name));
  }
  assert.equal((await write('link/sub/escape', 'no')).code, 'workspace_outside');
  assert.equal((await runner.execute({ action: 'fs.list', args: { path: 'link' } })).terminal, true);
  assert.deepEqual(fs.readdirSync(permissions.sandboxDir), []);
});

test('只读项目禁止写入与执行命令，撤销授权后停止读取', async t => {
  const { runner, write, store, grant } = await setup(t, 'read');
  assert.doesNotMatch(runner.describeContext(), /fs\.write|fs\.mkdir|shell\.exec/);
  assert.ok((await runner.execute({ action: 'fs.list', args: { path: '.' } })).ok);
  assert.equal((await write('test', 'no')).code, 'workspace_readonly');
  assert.equal((await runner.execute({ action: 'shell.exec', args: { command: 'node -v' } })).code, 'workspace_readonly');
  store.removeFolder(grant.id);
  assert.equal((await runner.execute({ action: 'fs.list', args: { path: '.' } })).code, 'workspace_unauthorized');
});

test('断连不重建项目或回退沙箱，原目录重新连接后按最新授权执行', async t => {
  const { dir, runner, store, grant, permissions, write } = await setup(t);
  const offline = dir + '-offline';
  fs.renameSync(dir, offline);
  assert.equal((await write('lost.txt', 'no')).code, 'workspace_unavailable');
  assert.equal(fs.existsSync(dir), false);
  fs.mkdirSync(dir);
  assert.equal((await write('wrong.txt', 'no')).code, 'workspace_unavailable');
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmdirSync(dir);
  store.removeFolder(grant.id);
  fs.renameSync(offline, dir);
  assert.equal((await write('revoked.txt', 'no')).code, 'workspace_unauthorized');
  store.addFolder({ path: dir, access: 'read' });
  assert.ok((await runner.execute({ action: 'fs.list', args: { path: '.' } })).ok);
  assert.equal((await write('readonly.txt', 'no')).code, 'workspace_readonly');
  assert.equal((await runner.execute({ action: 'shell.exec', args: { command: 'node -v' } })).code, 'workspace_readonly');
  store.addFolder({ path: dir, access: 'write' });
  assert.ok((await write('ok.txt', 'yes')).ok);
  assert.deepEqual(fs.readdirSync(dir), ['ok.txt']);
  assert.deepEqual(fs.readdirSync(permissions.sandboxDir), []);
});

test('项目目录检查超时后忽略迟到结果，未登记目录且可重新选择', async t => {
  const { projects, dir, permissions } = await setup(t);
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub);
  const delayed = Promise.withResolvers();
  const lookup = t.mock.method(fs.promises, 'realpath', () => delayed.promise);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = projects.registerProject(sub, permissions);
  t.mock.timers.tick(10_000);
  await assert.rejects(pending, { code: 'workspace_timeout' });
  delayed.resolve(sub);
  lookup.mock.restore();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(projects.listProjects().length, 1);
  assert.equal((await projects.registerProject(sub, permissions)).path, sub);
});

test('读取中撤权不返回正文，列目录期间取消不继续读取文件属性', { timeout: 5000 }, async t => {
  const { runner, store, dir, grant } = await setup(t);
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'private');
  const read = t.mock.method(fs.promises, 'readFile', async () => {
    store.removeFolder(grant.id);
    return Buffer.from('private');
  });
  const result = await runner.execute({ action: 'fs.read', args: { path: 'secret.txt' } });
  assert.equal(result.code, 'workspace_unauthorized');
  assert.equal(result.content, undefined);
  read.mock.restore();
  store.addFolder({ path: dir, access: 'read' });
  const controller = new AbortController();
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const stat = t.mock.method(fs.promises, 'lstat');
  t.mock.method(fs.promises, 'readdir', () => {
    started.resolve();
    return delayed.promise;
  });
  const listing = runner.execute({ action: 'fs.list', args: { path: '.' } }, {}, controller.signal);
  await started.promise;
  controller.abort();
  assert.equal((await listing).code, 'CHAT_ABORTED');
  delayed.resolve(fs.readdirSync(dir, { withFileTypes: true }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stat.mock.callCount(), 0);
});

test('绑定项目的工具前缀不随无关授权目录增删而变化', async t => {
  const { dir, store, runner } = await setup(t);
  const before = runner.describeContext();
  const other = path.join(path.dirname(dir), 'another-project');
  fs.mkdirSync(other);
  const grant = store.addFolder({ path: other, access: 'write' });
  assert.equal(runner.describeContext(), before);
  assert.doesNotMatch(before, /another-project/);
  store.removeFolder(grant.id);
  assert.equal(runner.describeContext(), before);
});

test('授权返回前项目被撤销或目录被同名替换，不写入新目录', async t => {
  const { permissions, write, dir, grant, store } = await setup(t);
  permissions.authorize = async input => {
    const decision = permissions.check(input);
    store.removeFolder(grant.id);
    return decision;
  };
  assert.equal((await write('a', 'no')).code, 'workspace_unauthorized');
  store.addFolder({ path: dir, access: 'write' });
  fs.renameSync(dir, dir + '-old');
  fs.mkdirSync(dir);
  assert.equal((await write('b', 'no')).code, 'workspace_unavailable');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.deepEqual(fs.readdirSync(dir + '-old'), []);
});

test('提交前等待目标核对时取消或撤权，保留原文件并清理临时文件', { timeout: 5000 }, async t => {
  const { dir, runner, store, grant } = await setup(t);
  const file = path.join(dir, 'draft.txt');
  fs.writeFileSync(file, 'original');
  const realpath = fs.promises.realpath;
  const controller = new AbortController();
  const delayed = Promise.withResolvers();
  const lookup = t.mock.method(fs.promises, 'realpath', async (target, ...args) => {
    if (target !== file || !fs.readdirSync(dir).some(name => name.startsWith('draft.txt.ma-tmp-'))) {
      return realpath(target, ...args);
    }
    if (!controller.signal.aborted) {
      controller.abort();
      return delayed.promise;
    }
    store.removeFolder(grant.id);
    return file;
  });
  const action = { action: 'fs.write', args: { path: 'draft.txt', content: 'changed' } };
  assert.equal((await runner.execute(action, {}, controller.signal)).code, 'CHAT_ABORTED');
  delayed.resolve(file);
  assert.equal((await runner.execute(action)).code, 'workspace_unauthorized');
  lookup.mock.restore();
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(dir), ['draft.txt']);
});

test('并行写入只允许一个成功，同轮跨步骤禁止覆盖，原步骤可返工', async t => {
  const { write, dir } = await setup(t);
  const writes = await Promise.all([write('a.txt', 'a'), write('./a.txt', 'b')]);
  assert.equal(writes.filter(item => item.ok).length, 1);
  assert.equal(writes.find(item => !item.ok).code, 'write_conflict');
  const writeOwners = new Map();
  const owner = { stepIndex: 0, writeOwners };
  assert.ok((await write('a.txt', 'first', owner)).ok);
  assert.equal((await write(path.join(dir, 'a.txt'), 'second', { writeOwners, stepIndex: 1 })).code, 'write_conflict');
  assert.ok((await write('a.txt', 'rework', owner)).ok);
  assert.deepEqual(fs.readdirSync(dir), ['a.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'rework');
});

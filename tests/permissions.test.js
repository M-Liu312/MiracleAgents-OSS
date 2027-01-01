'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService, isInside } = require('../src/main/permissions/permission-service');
const { FileTools } = require('../src/main/permissions/file-tools');

function tempDir(prefix = 'ma-perm-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setup(level = 'scoped') {
  const root = tempDir();
  const userData = path.join(root, 'userData');
  const sandbox = path.join(userData, 'workspace');
  const home = path.join(root, 'home');
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const store = new PermissionStore(path.join(userData, 'permissions.json'));
  store.setLevel(level);
  const permissions = new PermissionService({
    store,
    sandboxDir: sandbox,
    homeDir: home,
    protectedWritePaths: [userData]
  });
  return { root, userData, sandbox, home, store, permissions };
}

test('permission store persists folder grants and requires explicit disk root confirmation', () => {
  const { store, root } = setup();
  const folder = path.join(root, 'documents');
  fs.mkdirSync(folder, { recursive: true });

  const saved = store.addFolder({ path: folder, access: 'read' });
  assert.equal(saved.access, 'read');
  assert.equal(store.get().folders.length, 1);

  store.updateFolder(saved.id, { access: 'write' });
  assert.equal(store.get().folders[0].access, 'write');

  const reopened = new PermissionStore(path.join(path.dirname(store.filePath), 'permissions.json'));
  assert.equal(reopened.get().folders[0].path, folder);

  const diskRoot = path.parse(folder).root;
  assert.throws(
    () => store.addFolder({ path: diskRoot, access: 'write' }),
    error => error.code === 'root_confirmation_required'
  );

  const rootGrant = store.addFolder({
    path: diskRoot,
    access: 'write',
    allowRoot: true
  });
  assert.equal(rootGrant.access, 'write');
  assert.match(rootGrant.name, /全盘/);
});

test('sandbox writes are allowed and outside scoped access requires confirmation', () => {
  const { permissions, sandbox, home } = setup('scoped');

  const sandboxDecision = permissions.check({
    path: path.join(sandbox, 'a.txt'),
    operation: 'write'
  });
  assert.equal(sandboxDecision.allowed, true);
  assert.equal(sandboxDecision.code, 'sandbox');

  const outside = permissions.check({
    path: path.join(home, 'report.txt'),
    operation: 'write'
  });
  assert.equal(outside.allowed, false);
  assert.equal(outside.requiresConfirmation, true);
});

test('folder access level distinguishes read and write grants', () => {
  const { permissions, store, root } = setup('sandbox');
  const readOnly = path.join(root, 'read-only');
  const writable = path.join(root, 'writable');
  fs.mkdirSync(readOnly, { recursive: true });
  fs.mkdirSync(writable, { recursive: true });
  store.addFolder({ path: readOnly, access: 'read' });
  store.addFolder({ path: writable, access: 'write' });

  assert.equal(permissions.check({ path: path.join(readOnly, 'a.txt'), operation: 'read' }).allowed, true);
  const writeDenied = permissions.check({ path: path.join(readOnly, 'a.txt'), operation: 'write' });
  assert.equal(writeDenied.allowed, false);
  assert.equal(writeDenied.code, 'outside_sandbox');

  assert.equal(permissions.check({ path: path.join(writable, 'b.txt'), operation: 'write' }).allowed, true);
});

test('full access covers all disks while still blocking credential and app database writes', () => {
  const { permissions, root, home, userData, sandbox } = setup('full');
  const outsideHome = path.join(root, 'another-drive-projects', 'a.txt');

  assert.equal(
    permissions.check({ path: path.join(home, 'project', 'a.txt'), operation: 'write' }).allowed,
    true
  );
  const outsideDecision = permissions.check({ path: outsideHome, operation: 'write' });
  assert.equal(outsideDecision.allowed, true);
  assert.equal(outsideDecision.code, 'full_access');

  const sshWrite = permissions.check({ path: path.join(home, '.ssh', 'id_rsa'), operation: 'write' });
  assert.equal(sshWrite.allowed, false);
  assert.equal(sshWrite.code, 'protected_credentials');

  const appDbWrite = permissions.check({ path: path.join(userData, 'team.json'), operation: 'write' });
  assert.equal(appDbWrite.allowed, false);
  assert.equal(appDbWrite.code, 'protected_app_data');

  assert.equal(
    permissions.check({ path: path.join(sandbox, 'output.txt'), operation: 'write' }).allowed,
    true
  );
});

test('session grant allows repeated writes under an approved folder', async () => {
  const { permissions, home } = setup('scoped');
  const projectDir = path.join(home, 'project');
  fs.mkdirSync(projectDir, { recursive: true });

  permissions.rememberGrant({
    sessionKey: permissions.sessionKey({ taskId: 'task-1' }),
    rootPath: projectDir,
    access: 'write'
  });

  const second = await permissions.authorize({
    path: path.join(projectDir, 'sub', 'b.txt'),
    operation: 'write',
    context: { taskId: 'task-1' }
  });
  assert.equal(second.allowed, true);
  assert.equal(second.code, 'session_grant');
});

test('run grant allows repeated file mutations across folders and agents until cleared', async () => {
  const { permissions, home } = setup('scoped');
  const contextA = { runId: 'trun-run-1', taskId: 'trun-run-1', agentId: 'engineer' };
  const contextB = { runId: 'trun-run-1', taskId: 'trun-run-1', agentId: 'reviewer' };

  const firstRequestPromise = new Promise(resolve => permissions.once('request', resolve));
  const firstWrite = permissions.authorize({
    path: path.join(home, 'project-a', 'a.txt'),
    operation: 'write',
    context: contextA
  });
  const request = await firstRequestPromise;
  assert.equal(request.allowRun, true);
  assert.equal(request.runScope, 'file-write');
  assert.equal(request.context.runId, 'trun-run-1');
  permissions.resolveRequest(request.id, { approved: true, remember: 'run' });
  assert.equal((await firstWrite).code, 'run_grant');

  const second = await permissions.authorize({
    path: path.join(home, 'project-b', 'nested', 'b.md'),
    operation: 'mkdir',
    context: contextB
  });
  assert.equal(second.allowed, true);
  assert.equal(second.code, 'run_file_grant');

  const otherRunCheck = permissions.check({
    path: path.join(home, 'project-c', 'c.txt'),
    operation: 'write',
    context: { runId: 'trun-run-2', agentId: 'engineer' }
  });
  assert.equal(otherRunCheck.requiresConfirmation, true);

  permissions.clearRunGrants('trun-run-1');
  const afterClear = permissions.check({
    path: path.join(home, 'project-a', 'd.txt'),
    operation: 'write',
    context: contextA
  });
  assert.equal(afterClear.requiresConfirmation, true);
});

test('run grant cannot bypass protected application or credential writes', () => {
  const { permissions, home, userData } = setup('scoped');
  const context = { runId: 'trun-protected', agentId: 'engineer' };
  permissions.rememberRunGrant({ runId: 'trun-protected', scope: 'file-write' });

  const appData = permissions.check({
    path: path.join(userData, 'team.json'),
    operation: 'write',
    context
  });
  assert.equal(appData.allowed, false);
  assert.equal(appData.code, 'protected_app_data');

  const credentials = permissions.check({
    path: path.join(home, '.ssh', 'id_rsa'),
    operation: 'write',
    context
  });
  assert.equal(credentials.allowed, false);
  assert.equal(credentials.code, 'protected_credentials');
});

test('sensitive credential reads do not offer broad run grant', () => {
  const { permissions, home } = setup('scoped');
  const decision = permissions.check({
    path: path.join(home, '.ssh', 'config'),
    operation: 'read',
    context: { runId: 'trun-read' }
  });
  assert.equal(decision.code, 'credential_read_confirmation');
  assert.equal(decision.allowRun, false);
});

test('file tools write and read only through permission layer', async () => {
  const { permissions, sandbox } = setup('sandbox');
  const files = new FileTools({ permissions });
  const target = path.join(sandbox, 'nested', 'note.txt');

  const written = await files.writeText(target, 'hello sandbox');
  assert.equal(written.ok, true);
  const read = await files.readText(target);
  assert.equal(read.content, 'hello sandbox');

  await assert.rejects(
    files.writeText(path.join(os.tmpdir(), `outside-${Date.now()}.txt`), 'x'),
    error => error.code === 'outside_sandbox' || error.code === 'confirmation_required'
  );
});

test('API 团队文件回执只标记排他新建，已读原文覆盖与无版本写入均不算新建', async t => {
  const { permissions, sandbox, root, store } = setup('sandbox');
  t.after(() => {
    store.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const files = new FileTools({ permissions });
  const file = path.join(sandbox, '需求文档.md');
  const member = { runId: 'team-api', groupId: 'group-default', agentId: 'agent-writer', fileVersions: new Map() };
  assert.equal((await files.writeText(file, '初稿', member)).created, true);
  const next = { ...member, fileVersions: new Map() };
  await assert.rejects(files.writeText(file, '跳过回读', next), { code: 'read_required' });
  assert.equal((await files.readText(file, next)).content, '初稿');
  assert.equal((await files.writeText(file, '修订后的需求文档', next)).created, false);
  assert.equal(fs.readFileSync(file, 'utf8'), '修订后的需求文档');
  const plain = await files.writeText(path.join(sandbox, '无版本记录.md'), '普通写入');
  assert.ok(!Object.hasOwn(plain, 'created'));
});

test('path containment is case-insensitive on Windows semantics helper', () => {
  const root = path.join(os.tmpdir(), 'project');
  assert.equal(isInside(root, path.join(root, 'src', 'a.ts')), true);
  assert.equal(isInside(root, path.join(os.tmpdir(), 'other', 'a.ts')), false);
});

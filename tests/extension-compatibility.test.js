'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { SkillStore } = require('../src/main/skills/skill-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { AgentToolRunner } = require('../src/main/permissions/agent-tool-runner');
const { McpStore } = require('../src/main/mcp/mcp-store');
const { McpManager, toolRisk } = require('../src/main/mcp/mcp-manager');

const examples = path.resolve(__dirname, '../examples/extensions');
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-extension-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

test('本地 Skill 只注入已绑定成员，停用后重启仍生效，卸载保留导入源', async t => {
  const dir = temporary(t);
  const source = path.join(examples, 'review-note');
  const skills = new SkillStore(dir);
  const skill = await skills.importDirectory(source);
  const team = new TeamOrchestrator({ skillStore: skills });
  const agent = { id: 'reviewer', skillIds: [skill.id] };
  const context = () => team.contextFor(agent, '验收');
  assert.match(context(), /每条结论附上/);
  assert.doesNotMatch(team.contextFor({ id: 'writer', skillIds: [] }, '验收'), /每条结论附上/);
  skills.setEnabled(skill.id, false);
  team.skillStore = new SkillStore(dir);
  assert.doesNotMatch(context(), /每条结论附上/);
  team.skillStore.setEnabled(skill.id, true);
  assert.match(context(), /每条结论附上/);
  team.skillStore.delete(skill.id);
  assert.doesNotMatch(context(), /每条结论附上/);
  const again = await team.skillStore.importDirectory(source);
  assert.notEqual(again.id, skill.id);
  assert.doesNotMatch(context(), /每条结论附上/);
  assert.ok(fs.existsSync(path.join(source, 'SKILL.md')));
});

test('技能状态损坏时不注入指令，保留原文件供修复', t => {
  const dir = temporary(t);
  const original = new SkillStore(dir);
  const { id } = original.create({ name: '验收记录' });
  original.setEnabled(id, false);
  const backup = fs.readFileSync(original.stateFile, 'utf8');
  for (const damaged of ['{', '{"version":1,"disabled":[]}', '{"version":2,"disabled":{}}']) {
    fs.writeFileSync(original.stateFile, damaged);
    const store = new SkillStore(dir);
    assert.equal(store.enabledContent([id]), '');
    assert.equal(store.list()[0].enabled, false);
    assert.throws(() => store.setEnabled(id, true), /skills-state.json/);
    assert.equal(fs.readFileSync(original.stateFile, 'utf8'), damaged);
  }
  fs.writeFileSync(original.stateFile, backup);
  const repaired = new SkillStore(dir);
  assert.equal(repaired.enabledContent([id]), '');
  assert.equal(repaired.setEnabled(id, true).enabled, true);
});

test('Skill 只接受技能根下的独立目录，拒绝目录链接和不明确的导入来源', async t => {
  const root = temporary(t);
  const skills = new SkillStore(path.join(root, 'installed'));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'SKILL.md'), '本地说明');
  for (const id of ['.', '..', '../source', 'invalid/path']) {
    assert.throws(() => skills.skillDir(id), /标识/);
  }
  const link = path.join(root, 'link');
  fs.symlinkSync(source, link, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(skills.importDirectory(link), /链接/);
  const nested = path.join(root, 'nested');
  fs.mkdirSync(nested);
  fs.writeFileSync(path.join(nested, 'SKILL.md'), '本地说明');
  fs.symlinkSync(source, path.join(nested, 'ref'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(skills.importDirectory(nested), /链接/);
  await assert.rejects(skills.importDirectory(root), /多个/);
  assert.deepEqual(skills.list(), []);
});

async function fixture(t, options = {}) {
  const dir = temporary(t);
  const policy = new PermissionStore(path.join(dir, 'permissions.json'));
  const permissions = new PermissionService({ store: policy, sandboxDir: path.join(dir, 'workspace'), requestTimeoutMs: 2000 });
  const store = await McpStore.open(path.join(dir, 'mcp.json'));
  const script = path.join(dir, 'local echo.cjs');
  fs.copyFileSync(path.join(examples, 'local-echo.cjs'), script);
  const server = await store.save({ name: 'Local Echo', command: process.execPath, args: [script] });
  const manager = new McpManager({ store, permissions, ...options });
  t.after(() => manager.stopAll());
  const context = { runId: 'review', taskId: 'review' };
  const runner = new AgentToolRunner({ mcpManager: manager });
  const call = (tool, args = {}, signal) => runner.execute({
    action: 'mcp.call', args: { server: server.id, tool, arguments: args }
  }, context, signal);
  const stats = async () => JSON.parse((await call('stats')).text);
  const approve = (approved, remember = 'once') => permissions.once('request', request =>
    permissions.resolveRequest(request.id, { approved, remember }));
  await manager.start(server.id);
  return { manager, store, server, permissions, policy, call, stats, approve };
}

test('stdio 样例在拒绝后未收到请求，未知工具不派发，冲突的只读提示不能覆盖变更风险', async t => {
  const { call, stats, policy, approve, permissions } = await fixture(t);
  approve(false);
  assert.equal((await call('echo', { text: '拒绝' })).code, 'user_denied');
  policy.setToolPolicies({ mcpAccess: 'allow_readonly' });
  assert.equal((await stats()).echoes, 0);
  assert.equal((await call('echo', { text: '同意' })).text, '同意');
  assert.equal((await call('echo', { text: 42 })).ok, false);
  assert.equal((await stats()).echoes, 1);
  assert.equal((await call('unknown')).code, 'mcp_tool_denied');
  assert.equal(permissions.pendingSnapshot().requests.length, 0);
  assert.equal(toolRisk({ name: 'save_note', annotations: { readOnlyHint: true } }).destructive, true);
});

test('停用、重新启用和卸载会撤销旧授权，后续调用不能复用已停用的进程', async t => {
  const { call, manager, server, store, approve } = await fixture(t);
  approve(true, 'run');
  assert.equal((await call('echo', { text: '首次' })).ok, true);
  assert.equal((await call('stats')).ok, true);
  await store.save({ ...server, enabled: false });
  assert.equal(manager.connections.size, 0);
  assert.deepEqual(manager.tools(), []);
  assert.equal((await call('echo', { text: '停用' })).ok, false);
  await store.save(server);
  approve(false);
  assert.equal((await call('echo', { text: '启用' })).code, 'user_denied');
  approve(true, 'session');
  assert.equal((await call('echo', { text: '会话授权' })).ok, true);
  store.remove(server.id);
  assert.equal(manager.connections.size, 0);
  assert.equal((await call('echo')).ok, false);
  await store.save(server);
  approve(false);
  assert.equal((await call('echo', { text: '重新安装' })).code, 'user_denied');
});

test('审批期间更改配置会撤销待办，旧确认和旧进程退出均不能影响新连接', async t => {
  const { manager, call, store, server, permissions } = await fixture(t);
  const old = manager.connections.get(server.id).child;
  const pending = call('echo', { text: '旧请求' });
  await tick();
  const [request] = permissions.pendingSnapshot().requests;
  assert.ok(request);
  await store.save({ ...server, name: 'New Echo' });
  assert.equal(permissions.pendingSnapshot().requests.length, 0);
  assert.equal(permissions.resolveRequest(request.id, { approved: true }).ok, false);
  assert.equal((await pending).ok, false);
  await manager.start(server.id);
  old.emit('close', 0, null);
  assert.equal(manager.statuses()[0].status, 'ready');
});

test('服务停止期间完成的环境读取不能再启动进程', async t => {
  const { manager, store, server } = await fixture(t);
  await manager.stop(server.id);
  const gate = Promise.withResolvers();
  store.environment = () => gate.promise;
  const starting = manager.start(server.id);
  await tick();
  await manager.stop(server.id);
  gate.resolve({});
  await assert.rejects(starting, /停止|关闭|变更/);
  assert.equal(manager.connections.size, 0);
});

test('普通运行授权仅适用于原服务，取消待审批的请求不会泄漏到其他服务', async t => {
  const { call, server, store, permissions, manager, approve } = await fixture(t);
  approve(true, 'run');
  assert.equal((await call('stats')).ok, true);
  const second = await store.save({ ...server, id: 'other', name: 'Other Echo' });
  await manager.start(second.id);
  const signal = new AbortController();
  const pending = manager.callTool(second.id, 'stats', {}, { runId: 'review' }, signal.signal);
  await tick();
  const [request] = permissions.pendingSnapshot().requests;
  assert.equal(request.mcp.serverId, second.id);
  signal.abort();
  await assert.rejects(pending, /取消/);
  assert.equal(permissions.resolveRequest(request.id, { approved: true }).ok, false);
  assert.equal((await call('stats')).ok, true);
});

test('取消和超时仅终止对应请求，其他操作继续使用原连接', async t => {
  const { call, stats, policy, manager, server } = await fixture(t, { callTimeoutMs: 400 });
  policy.setToolPolicies({ mcpAccess: 'allow_readonly' });
  const controller = new AbortController();
  const first = call('slow_echo', { text: '取消' }, controller.signal);
  await tick();
  controller.abort();
  assert.equal((await first).code, 'CHAT_ABORTED');
  assert.equal((await call('slow_echo', { text: '超时' })).code, 'mcp_timeout');
  assert.deepEqual(await stats(), { echoes: 0, canceled: 2, pending: 0 });
  assert.equal(manager.connections.get(server.id).pending.size, 0);
  assert.equal((await call('echo', { text: '完成' })).text, '完成');
});

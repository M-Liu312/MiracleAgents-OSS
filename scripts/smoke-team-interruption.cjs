'use strict';

// 离线注入退出时机。子进程跳过正常关闭和 finally，父进程从磁盘重新加载。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TeamStore } = require('../src/main/team/team-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { FileTools } = require('../src/main/permissions/file-tools');
const { CommandTools } = require('../src/main/permissions/command-tools');
const { ProjectChatStore } = require('../src/main/services/project-store');

const interrupted = 73;
const command = 'echo MA_INTERRUPTION';
const scenarios = ['approval', 'precommit', 'write', 'command'];
const teamCatalog = async () => ({ accountScope: 'offline', models: [{ id: 'offline' }] });

async function child(mode) {
  assert.ok(scenarios.includes(mode) && path.basename(process.cwd()).startsWith('ma-interrupt-'));
  const root = process.cwd();
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir);
  const store = new TeamStore(path.join(root, 'team.json'));
  const projectStore = new ProjectChatStore(path.join(root, 'projects.json'));
  const permissions = new PermissionService({ store: new PermissionStore(path.join(root, 'policy.json')), sandboxDir: dir });
  const project = await projectStore.registerProject(dir, permissions);
  const id = 'agent-coordinator';
  const group = store.saveGroup({ name: '中断测试', memberIds: [id], coordinatorId: id, projectId: project.id });
  store.saveAgent({ ...store.getAgent(id), providerId: 'codex-native', model: 'offline' });
  permissions.on('request', request => {
    assert.equal(request.context.agentId, id);
    if (mode === 'approval' && request.operation === 'write') process.exit(interrupted);
    const approved = mode === 'command'
      ? request.command === command && request.cwd === project.path
      : request.operation === 'write' && request.targetPath === path.join(project.path, 'proof.txt');
    permissions.resolveRequest(request.id, { approved });
  });
  const fileTools = new FileTools({ permissions });
  const commandTools = new CommandTools({ permissions, fileTools, sandboxDir: dir });
  // 工具已经完成，但其调用者尚未收到回执。
  const target = mode === 'command' ? commandTools : fileTools;
  const method = mode === 'command' ? 'execute' : 'writeText';
  const original = target[method].bind(target);
  target[method] = async (...args) => {
    if (mode === 'precommit') {
      const context = args[2];
      const save = context.beforeCommitText;
      args[2] = { ...context, beforeCommitText(file, content) {
        save(file, content);
        process.exit(interrupted);
      } };
    }
    const result = await original(...args);
    assert.ok(result.ok && ['write', 'command'].includes(mode));
    if (mode === 'command') assert.equal(result.stdout.trim(), 'MA_INTERRUPTION');
    process.exit(interrupted);
  };
  const team = new TeamOrchestrator({ store, projectStore, fileTools, commandTools,
    codexClient: {
      teamCatalog,
      async streamChat(config, payload) {
        if (!payload.invokeTool) return { model: config.model,
          content: JSON.stringify({ assignments: [{ agentId: id, task: '验证中断',
            ...(mode !== 'command' && { acceptance: { files: [path.join(project.path, 'proof.txt')] } }) }] }) };
        await payload.invokeTool(mode === 'command' ? { action: 'shell.exec', args: { command, cwd: '.' } }
          : { action: 'fs.write', args: { path: 'proof.txt', content: 'one' } });
        assert.fail('未触发预期退出');
      }
    }
  });
  const result = await team.start({ groupId: group.id, text: '验证中断' });
  assert.fail(result.error || '未触发预期退出');
}

async function verifyWrite(root, store, run, file, mode) {
  assert.equal(run.status, 'paused');
  assert.equal(run.steps[0].toolCalls[0].code, 'verify_write');
  const projectStore = new ProjectChatStore(path.join(root, 'projects.json'));
  const permissions = new PermissionService({ store: new PermissionStore(path.join(root, 'policy.json')),
    sandboxDir: path.dirname(file) });
  const fileTools = new FileTools({ permissions });
  const commandTools = new CommandTools({ permissions, fileTools, sandboxDir: permissions.sandboxDir });
  let work = 0;
  permissions.on('request', () => assert.fail('已获批的文件不能再次申请写入'));
  const team = new TeamOrchestrator({ store, projectStore, fileTools, commandTools,
    codexClient: { teamCatalog, async streamChat(config, payload) {
      work++;
      assert.ok(payload.invokeTool, '恢复时不应重复规划');
      assert.ok(!payload.teamActions.includes('fs.write') && !payload.teamActions.includes('shell.exec'));
      assert.match(JSON.stringify(payload.messages), /复用/);
      return { model: config.model, content: '已核实' };
    } }
  });
  if (mode === 'precommit') {
    assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
    await assert.rejects(team.resume(run.id), /无法读取/);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), []);
    assert.equal(work, 0);
  } else {
    assert.equal(fs.readFileSync(file, 'utf8'), 'one');
    fs.writeFileSync(file, 'two');
    await assert.rejects(team.resume(run.id), /已变化/);
    assert.equal(work, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), 'two');
    fs.writeFileSync(file, 'one');
    const before = fs.statSync(file, { bigint: true });
    const result = await team.resume(run.id);
    assert.ok(result.ok, result.error);
    assert.equal(work, 1);
    const step = store.data.runs[0].steps[0];
    assert.equal(step.toolCalls.length, 1);
    assert.equal(step.toolCalls[0].code, 'write_verified');
    assert.deepEqual(step.verification.verifiedFiles, [file]);
    const after = fs.statSync(file, { bigint: true });
    assert.equal(after.ino, before.ino);
    assert.equal(after.mtimeNs, before.mtimeNs);
  }
  await commandTools.shutdown();
  projectStore.finalize();
  console.log(mode, work ? 'verified and reused' : 'missing file blocked', 'no replay');
}

async function verify(mode) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-interrupt-')));
  try {
    const child = spawnSync(process.execPath, [__filename, mode], {
      cwd: root, timeout: 15000, windowsHide: true, encoding: 'utf8'
    });
    assert.equal(child.status, interrupted, child.error?.message || child.stderr);
    const store = new TeamStore(path.join(root, 'team.json'));
    const [run] = store.data.runs;
    const [call] = run.steps[0].toolCalls;
    const file = path.join(root, 'project', 'proof.txt');
    if (mode === 'write' || mode === 'precommit') {
      await verifyWrite(root, store, run, file, mode);
      store.finalize();
      return;
    }
    assert.equal(run.status, 'failed');
    assert.equal(call.status, 'interrupted');
    assert.equal(Boolean(call.uncertain), mode !== 'approval');
    if (mode === 'approval') assert.equal(call.code, 'approval_interrupted');
    assert.ok(!store.data.checkpoints[run.id]);
    await assert.rejects(new TeamOrchestrator({ store }).resume(run.id), /未暂停/);
    assert.ok(!fs.existsSync(file));
    store.finalize();
    console.log(mode, call.code || 'unverified', 'no replay');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main() {
  if (process.argv[2]) return child(process.argv[2]);
  for (const mode of scenarios) await verify(mode);
}
main().catch(error => { console.error(error); process.exitCode = 1; });

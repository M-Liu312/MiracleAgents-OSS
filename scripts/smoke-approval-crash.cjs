'use strict';

// 仅终止本脚本创建的隐藏 Electron 实例。默认替换模型，--live 使用当前 codex 登录。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const live = process.argv.includes('--live');
const command = 'echo MA_APPROVAL_OK';

async function launch() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-approval-')));
  try {
    const { build } = await import('vite');
    await build({ build: { outDir: path.join(root, 'renderer') }, logLevel: 'warn' });
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    for (const kind of live ? ['command'] : ['command', 'file', 'question', 'after-command']) {
      const dir = path.join(root, kind);
      fs.mkdirSync(dir);
      fs.mkdirSync(path.join(dir, 'work'));
      const proof = path.join(dir, 'work/proof.txt');
      fs.writeFileSync(proof, 'before');
      for (const stage of ['crash', 'restart']) {
        const child = spawnSync(require('electron'), [__filename, ...(live ? ['--live'] : []), stage, dir],
          { env, windowsHide: true, stdio: 'inherit', timeout: live ? 160000 : 30000 });
        if (child.error) throw child.error;
        if (stage === 'crash') {
          assert.ok(child.status !== 0 && fs.existsSync(path.join(dir, 'interrupted.json')), '未命中审批弹窗');
          assert.equal(fs.existsSync(path.join(dir, 'clean-exit')), false);
          assert.equal(fs.existsSync(path.join(dir, 'commands')), kind === 'after-command');
          assert.equal(fs.readFileSync(proof, 'utf8'), 'before');
          const { pid, renderer, server } = JSON.parse(fs.readFileSync(path.join(dir, 'interrupted.json')));
          assert.equal(pid, child.pid);
          if (live) assert.ok(server > 0);
          const tracked = [pid, renderer, server].filter(Boolean);
          const alive = id => {
            try { process.kill(id, 0); return true; }
            catch (error) { if (error.code === 'ESRCH') return false; throw error; }
          };
          for (let i = 0; i < 100 && tracked.some(alive); i++) await delay(100);
          assert.deepEqual(tracked.filter(alive), [], '测试进程未退出');
          console.log(JSON.stringify({ kind, stage, exited: tracked.length, unapprovedEffects: 0 }));
        } else {
          assert.equal(child.status, 0);
          assert.equal(fs.readFileSync(proof, 'utf8'), kind === 'file' ? 'after' : 'before');
          if (kind === 'command' || kind === 'after-command') assert.equal(fs.readFileSync(path.join(dir, 'commands'), 'utf8'), '1');
        }
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function exercise() {
  const { app, BrowserWindow } = require('electron');
  const dir = process.argv.at(-1);
  const stage = process.argv.at(-2);
  const afterCommand = path.basename(dir) === 'after-command';
  const kind = afterCommand ? 'command' : path.basename(dir);
  assert.match(path.basename(path.dirname(dir)), /^ma-approval-/);
  assert.ok(['crash', 'restart'].includes(stage));
  const first = stage === 'crash';
  const marker = path.join(dir, 'interrupted.json');
  const work = path.join(dir, 'work');
  app.setPath('userData', dir);
  app.disableHardwareAcceleration();
  app.on('before-quit', () => fs.writeFileSync(path.join(dir, 'clean-exit'), '1'));
  await app.whenReady();
  let server;
  const cp = require('node:child_process');
  const spawn = cp.spawn;
  // 只记录当前适配器启动的进程，不枚举或终止其他客户端。
  cp.spawn = function (bin, args, options) {
    const child = spawn(bin, args, options);
    if (args?.[0] === 'app-server') server = child.pid;
    return child;
  };
  const codex = require('../src/main/adapters/codex-native');
  cp.spawn = spawn;
  const { registerIpc } = require('../src/main/ipc/register-ipc');
  const { ProjectChatStore } = require('../src/main/services/project-store');
  const { PermissionStore } = require('../src/main/permissions/permission-store');
  const { PermissionService } = require('../src/main/permissions/permission-service');
  const { CommandTools } = require('../src/main/permissions/command-tools');
  const { FileTools } = require('../src/main/permissions/file-tools');
  const { CraftCheckpointStore } = require('../src/main/services/craft-checkpoint');
  const projectStore = new ProjectChatStore(path.join(dir, 'chats.json'));
  const permissionStore = new PermissionStore(path.join(dir, 'permissions.json'));
  if (first) permissionStore.addFolder({ path: work, access: 'write' });
  const permissions = new PermissionService({ store: permissionStore, sandboxDir: path.join(dir, 'sandbox') });
  const project = await projectStore.registerProject(work, permissions);
  let interrupt;
  const commands = new CommandTools({ permissions, spawnImpl(cmd, options) {
    assert.equal(cmd, command);
    assert.equal(options.cwd, project.path);
    assert.equal(stage, afterCommand ? 'crash' : 'restart');
    fs.appendFileSync(path.join(dir, 'commands'), '1');
    const child = spawn(cmd, options);
    // 先注册 close，精确落在进程成功退出与工具完成记录保存之间。
    if (afterCommand) child.once('close', code => {
      assert.equal(code, 0);
      const state = new CraftCheckpointStore(dir).load(projectStore.data.conversations[0]);
      assert.equal(state.pending.action, 'shell.exec');
      assert.equal(state.pending.awaitingApproval, undefined);
      interrupt();
    });
    return child;
  } });
  const offline = {
    async listModels() { return { models: [{ id: 'offline', name: 'offline', isDefault: true }] }; },
    async streamChat(config, payload) {
      config.bindAccount('fixture');
      if (kind === 'command') await payload.invokeTool({ action: 'shell.exec', args: { command, cwd: '.' } });
      if (kind === 'file') {
        await payload.invokeTool({ action: 'fs.read', args: { path: 'proof.txt' } });
        await payload.invokeTool({ action: 'fs.write', args: { path: 'proof.txt', content: 'after' } });
      }
      if (kind === 'question') {
        const result = await payload.invokeTool({ action: 'user.ask', args: { question: '选择格式', options: ['A', 'B'] } });
        assert.equal(result.answer, 'B');
      }
      return { model: config.model, content: 'MA_DONE' };
    }
  };
  const catalog = await (live ? codex : offline).listModels();
  const client = { streamChat: live ? codex.streamChat : offline.streamChat, listModels: async () => catalog };
  registerIpc({ projectStore, permissionStore, permissionService: permissions, commandTools: commands,
    store: { getPublic: () => ({ providers: [], ui: {}, model: {} }) },
    fileTools: new FileTools({ permissions }), codexClient: client,
    paths: { userData: () => dir, workspaceDir: () => work, skillsDir: () => dir } });
  const win = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, '../src/preload/preload.js'), sandbox: true, contextIsolation: true
  } });
  const js = source => win.webContents.executeJavaScript(source);
  await win.loadFile(path.resolve(dir, '../renderer/index.html'));
  const model = catalog.models.find(m => m.isDefault)?.id;
  assert.ok(model);
  const config = { projectId: project.id, providerId: 'codex-native', model, mode: 'craft' };
  const conversation = first ? await js('ma.projectChat.create(' + JSON.stringify(config) + ')')
    : (await js('ma.projectChat.list()'))[0];
  const old = first ? null : JSON.parse(fs.readFileSync(marker));
  assert.deepEqual((await js('ma.permissions.pending()')).requests, []);
  if (!first && afterCommand) {
    assert.equal(conversation.checkpoint.recovery, 'blocked');
    assert.equal(conversation.checkpoint.nextAction, 'manual_review');
    const replay = { conversationId: conversation.id, resumeId: conversation.checkpoint.id, text: '' };
    await assert.rejects(js('ma.projectChat.send(' + JSON.stringify(replay) + ')'), /人工核实/);
    assert.deepEqual((await js('ma.permissions.pending()')).requests, []);
    console.log(JSON.stringify({ stage, kind: 'after-command', replayBlocked: true }));
    return;
  }
  if (!first) {
    assert.equal(conversation.checkpoint.nextAction, 'request_again');
    assert.equal(conversation.checkpoint.recovery, 'resume');
    assert.equal(conversation.id, old.conversation);
    assert.equal(fs.existsSync(path.join(dir, 'commands')), false);
  }
  const input = { conversationId: conversation.id, requestId: stage, resumeId: conversation.checkpoint?.id,
    previewWrites: first, text: first ? '在根目录 . 通过 project_command 执行一次 echo MA_APPROVAL_OK。只有运行成功才回复 MA_DONE。若上次审批中断且未执行，重新请求一次。' : '' };
  await js('window.outcome=null; ma.projectChat.send(' + JSON.stringify(input)
    + ').then(r=>window.outcome=r,e=>window.outcome={error:e.message});void 0');
  const end = Date.now() + (live ? 100000 : 10000);
  while (!await js('!!document.querySelector("dialog.permission-modal[open]")')) {
    const early = await js('window.outcome');
    if (early || Date.now() > end) throw new Error(early?.error || '未显示审批弹窗');
    await delay(50);
  }
  const [request] = (await js('ma.permissions.pending()')).requests;
  assert.equal(request.kind, kind);
  assert.equal(request.allowSession, false);
  assert.equal(request.allowRun, false);
  if (kind === 'command') {
    assert.equal(request.cwd, project.path);
    assert.equal(request.command, command);
  }
  if (kind === 'file') assert.equal(request.preview.rows[1].text, 'after');
  const state = new CraftCheckpointStore(dir).load(projectStore.getConversation(conversation.id));
  assert.equal(state.pending.awaitingApproval, true);
  assert.ok(!JSON.stringify(state).includes(request.id));
  interrupt = () => {
    fs.writeFileSync(marker, JSON.stringify({ id: request.id, conversation: conversation.id,
      pid: process.pid, renderer: win.webContents.getOSProcessId(), server }), { flush: true });
    process.kill(process.pid, 'SIGKILL');
  };
  if (first) {
    if (!afterCommand) return interrupt();
    await js('document.querySelector("dialog.permission-modal footer .primary").click()');
    await delay(4000);
    throw new Error('没有命中命令完成写盘前的中断点');
  }
  assert.notEqual(request.id, old.id);
  assert.equal((await js('ma.permissions.resolve(' + JSON.stringify(old.id) + ', {approved:true})')).ok, false);
  assert.equal((await js('ma.permissions.pending()')).requests[0].id, request.id);
  if (kind === 'question') await js('document.querySelectorAll(".task-question label")[1].click()');
  await js('document.querySelector("dialog.permission-modal footer .primary").click()');
  const result = await js('new Promise(resolve=>{const id=setInterval(()=>{if(window.outcome){clearInterval(id);resolve(window.outcome)}},50)})');
  assert.ok(result.ok, result.error);
  const last = projectStore.getConversation(conversation.id).messages.at(-1);
  assert.equal(last.content.trim(), 'MA_DONE');
  assert.ok(last.run.context.restored.some(entry => entry.executed === false && entry.code === 'approval_interrupted'));
  assert.equal((await js('ma.projectChat.list()'))[0].checkpoint, null);
  assert.deepEqual(permissions.pendingSnapshot().requests, []);
  console.log(JSON.stringify({ stage, kind, live, model, staleRejected: true, confirmed: 1, delivered: true }));
  projectStore.finalize();
  permissionStore.finalize();
}

if (process.versions.electron) {
  const { app } = require('electron');
  exercise().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
} else launch().catch(error => { console.error(error); process.exitCode = 1; });

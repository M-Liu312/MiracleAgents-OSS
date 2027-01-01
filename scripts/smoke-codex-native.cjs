'use strict';

// 仅手工显式启动。使用当前 ChatGPT 登录和临时项目，不加载用户的业务会话。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');

// 只读本次测试线程的元数据，独立核对 codex 保存的档位，不依赖模型自述。
async function readThreadEffort(threadId, cwd) {
  const child = spawn(process.platform === 'win32' ? 'codex.exe' : 'codex', ['app-server', '--listen', 'stdio://'],
    { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], timeout: 20000 });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const send = frame => child.stdin.write(JSON.stringify(frame) + '\n');
  child.once('error', error => lines.emit('error', error));
  try {
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'ma_effort_check', version: '1' } } });
    for await (const line of lines) {
      const frame = JSON.parse(line);
      if (frame.error) throw new Error('无法读取 codex 测试线程的推理档位。');
      if (frame.id === 1) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'thread/read', params: { threadId, includeTurns: false } });
      } else if (frame.id === 2) {
        assert.equal(frame.result.thread.id, threadId);
        return frame.result.thread.reasoningEffort;
      }
    }
    throw new Error('读取 codex 线程超时或连接已断开。');
  } finally {
    child.stdin.end();
    lines.close();
    if (child.exitCode === null) child.kill();
  }
}

async function executionFixture(root, projects, recover, restart) {
  const { PermissionStore } = require('../src/main/permissions/permission-store');
  const { PermissionService } = require('../src/main/permissions/permission-service');
  const { FileTools } = require('../src/main/permissions/file-tools');
  const { CommandTools } = require('../src/main/permissions/command-tools');
  const dir = path.join(root, 'work');
  if (!restart) fs.mkdirSync(dir);
  const file = path.join(dir, 'proof.txt');
  if (!restart) fs.writeFileSync(file, 'before');
  const store = new PermissionStore(path.join(root, 'permissions.json'));
  store.addFolder({ path: dir, access: 'write' });
  const permissionService = new PermissionService({ store, sandboxDir: path.join(root, 'sandbox') });
  const project = await projects.registerProject(dir, permissionService);
  let approvals = 0;
  let questions = 0, previews = 0;
  permissionService.on('request', request => {
    if (recover) {
      if (!restart && request.kind === 'question' && request.options?.includes('after') && !questions) {
        questions++;
        permissionService.resolveRequest(request.id, { approved: true, choice: request.options.indexOf('after') });
        return;
      }
      const rows = request.preview?.rows;
      const approved = !restart && !previews && request.kind === 'file' && request.operation === 'write'
        && request.targetPath === path.join(project.path, 'proof.txt') && !request.preview?.truncated
        && rows?.length === 2 && rows[0].text === 'before' && rows[1].text === 'after';
      if (approved) previews++;
      permissionService.resolveRequest(request.id, { approved });
      return;
    }
    const approved = request.kind === 'command' && request.cwd === project.path && request.command === 'echo MA_COMMAND_OK';
    if (approved) approvals++;
    permissionService.resolveRequest(request.id, { approved });
  });
  return {
    projectId: project.id,
    services: { permissionService, fileTools: new FileTools({ permissions: permissionService }),
      commandTools: new CommandTools({ permissions: permissionService, sandboxDir: permissionService.sandboxDir }) },
    verify() {
      const run = projects.data.conversations[0].messages.at(-1).run;
      const tools = run.steps.filter(step => step.type === 'tool' && step.status === 'completed').map(step => step.action);
      console.log(JSON.stringify({ tools, approvals, artifacts: run.artifacts.length }));
      assert.equal(fs.readFileSync(file, 'utf8').trim(), 'after');
      if (recover) {
        console.log(JSON.stringify({ questions, previews, restart, restored: run.context?.restored?.length }));
        assert.equal(questions, restart ? 0 : 1);
        assert.equal(previews, restart ? 0 : 1);
        if (restart) {
          assert.ok(run.context.restored.some(row => row.action === 'user.ask' && row.decision.answer === 'after'));
          assert.ok(!tools.includes('fs.write') && !tools.includes('user.ask'));
        }
        return;
      }
      assert.equal(approvals, 1);
      assert.ok(['fs.read', 'fs.write', 'shell.exec'].every(action => tools.includes(action)));
      assert.equal(run.artifacts.length, 1);
    }
  };
}

async function check() {
  const { app, BrowserWindow } = require('electron');
  const root = process.argv.at(-1);
  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  await app.whenReady();
  const { registerIpc } = require('../src/main/ipc/register-ipc');
  const { ProjectChatStore } = require('../src/main/services/project-store');
  const { UsageStore } = require('../src/main/services/usage-store');
  const projectStore = new ProjectChatStore(path.join(root, 'project.json'));
  const usageStore = new UsageStore(path.join(root, 'usage.json'));
  const recover = process.argv.includes('--recover');
  const restart = recover && !!projectStore.data.conversations.length;
  const fixture = recover || process.argv.includes('--execute') ? await executionFixture(root, projectStore, recover, restart) : null;
  const history = process.argv.includes('--history');
  const resume = process.argv.includes('--resume');
  const previous = resume && projectStore.data.conversations[0]?.codexThread;
  const effort = process.argv.includes('--effort') ? (previous ? 'high' : 'low') : null;
  if (history) {
    const { id } = projectStore.createConversation({ mode: 'ask', providerId: 'codex-native' });
    projectStore.appendMessage(id, { role: 'user', content: '测试标识是 MA_IPC_OK_6081。' });
    projectStore.appendMessage(id, { role: 'assistant', content: '收到。' });
  }
  registerIpc({ projectStore, usageStore, ...fixture?.services,
    paths: { userData: () => root, skillsDir: () => root, workspaceDir: () => root } });
  const win = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, '../src/preload/preload.js'), sandbox: true, contextIsolation: true
  } });
  await win.loadURL('about:blank');
  const result = await win.webContents.executeJavaScript(`(async () => {
    const api = window.ma.projectChat;
    const { models } = await api.codexModels();
    const model = models.find(m => m.isDefault)?.id;
    if (!model) throw new Error('未找到默认模型');
    const effort = ${JSON.stringify(effort)};
    if (effort && !['low','high'].every(e => models.find(m => m.id === model).effortOptions?.includes(e))) {
      throw new Error('本机默认模型没有同时提供 low 和 high，未发起测试。');
    }
    const conversation = ${!!(history || previous || restart)} ? (await api.list())[0] : await api.create({
      providerId: 'codex-native', mode: ${!!fixture} ? 'craft' : 'ask', model, projectId: ${JSON.stringify(fixture?.projectId || 'default')} });
    if ('codexThread' in conversation) throw new Error('会话摘要泄露了原生线程信息');
    if (effort) {
      if (${!!previous} && conversation.codexEffort !== 'low') throw new Error('未恢复上一轮档位');
      await api.update(conversation.id, { codexEffort: effort });
    }
    const events = [];
    const stop = api.onEvent(event => {
      events.push(event);
      if (${recover && !restart} && event.type === 'tool-completed' && event.patch?.artifact) void api.cancel('native-proof');
    });
    if (${restart} && conversation.checkpoint?.recovery !== 'verify') throw new Error('缺少可核对的恢复记录');
    const response = await api.send({ conversationId: conversation.id, requestId: ${restart} ? 'native-restart' : 'native-proof',
      model, codexResume: ${resume}, previewWrites: ${recover && !restart}, resumeId: conversation.checkpoint?.id,
      text: ${restart} ? '' : ${recover}
        ? '先用 project_ask 确认目标内容，选项为 after 和 other。再用 project_read 读取 proof.txt，按选择用 project_write 覆盖为所选单词。已完成的步骤严禁重复，完成后只回复 MA_IPC_OK_6081。'
        : ${!!fixture} ? '用 project_read 读取 proof.txt，用 project_write 将内容改为 after，再用 project_command 在 . 执行 echo MA_COMMAND_OK。仅在三者成功后只回复 MA_IPC_OK_6081。'
        : ${!!(history || previous)} ? '只回复上一轮用户给出的测试标识。' : '只回复这串文字，不要加其他内容 MA_IPC_OK_6081' });
    stop();
    if (${recover && !restart} && response.canceled) return { canceled: true };
    if (!response.ok) throw new Error(response.error || '未收到回复');
    const page = await api.messages(conversation.id);
    const deltas = events.filter(event => event.type === 'delta');
    const streamed = deltas.reduce((text, event) => (event.replace ? '' : text) + event.delta, '');
    return { model, models: models.length, deltas: deltas.length, done: events.at(-1)?.type,
      saved: page.messages.at(-1)?.content.trim() === 'MA_IPC_OK_6081', streamed: streamed.trim() === 'MA_IPC_OK_6081' };
  })()`);
  const records = usageStore.runRecords(restart ? 'native-restart' : 'native-proof');
  projectStore.finalize();
  usageStore.finalize();
  fixture?.verify();
  if (recover && !restart) {
    assert.ok(result.canceled);
    console.log(JSON.stringify({ canceled: true, tokens: records[0]?.totalTokens ?? null }));
    return;
  }
  assert.ok(result.streamed && result.saved && result.done === 'done');
  assert.equal(records.length, previous ? 2 : 1);
  if (resume) {
    const current = projectStore.data.conversations[0].codexThread;
    assert.ok(current?.threadId && current.turnId);
    if (effort) {
      const message = projectStore.data.conversations[0].messages.at(-1);
      assert.equal(message.run.reasoningEffort, effort);
      assert.equal(message.reasoningEffort, effort);
      const persistedEffort = await readThreadEffort(current.threadId, root);
      console.log(JSON.stringify({ requested: effort, persistedEffort }));
      assert.equal(persistedEffort, effort);
    }
    if (previous) {
      assert.ok(previous.threadId === current.threadId, '未延续同一线程');
      assert.ok(previous.turnId !== current.turnId, '未创建新轮次');
    }
  }
  const { inputTokens, outputTokens, cacheReadTokens, providerId, model, priced } = records[0];
  assert.equal(providerId, 'codex-native');
  assert.equal(model, result.model);
  assert.ok(inputTokens && outputTokens && !priced);
  console.log(JSON.stringify({ ...result, history, resumed: !!previous, restoredCheckpoint: restart,
    inputTokens, outputTokens, cacheReadTokens, priced }));
}

if (!process.argv.includes('--live')) throw new Error('真实调用需要显式传入 --live');
if (process.versions.electron) {
  const { app } = require('electron');
  check().then(() => app.exit(0), err => { console.error(err.message); app.exit(1); });
} else {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-native-check-'));
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const effort = process.argv.includes('--effort');
    const resume = effort || process.argv.includes('--resume');
    const recover = process.argv.includes('--recover');
    const flags = effort ? ['--resume', '--effort'] : recover ? ['--recover'] : resume ? ['--resume'] : process.argv.includes('--history') ? ['--history']
      : process.argv.includes('--execute') ? ['--execute'] : [];
    for (let index = 0; index < (resume || recover ? 2 : 1); index++) {
      const child = spawnSync(require('electron'), [__filename, '--live', ...flags, root],
        { env, windowsHide: true, stdio: 'inherit', timeout: 250000 });
      if (child.error) throw child.error;
      process.exitCode = child.status ?? 1;
      if (process.exitCode) break;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

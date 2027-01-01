'use strict';

// node scripts/smoke-craft.cjs — 使用两个隔离的 Electron 进程，不读用户会话或调用上游。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

async function offlineTeam({ root, stage, safeStorage, permissions, projectStore, fileTools, evaluate }) {
  const { TeamStore } = require('../src/main/team/team-store');
  const { TeamOrchestrator } = require('../src/main/team/orchestrator');
  const { UsageStore } = require('../src/main/services/usage-store');
  const { createMeteredModelClient } = require('../src/main/services/model-meter');
  const usageStore = new UsageStore(path.join(root, 'team-usage.json'));
  const teamStore = new TeamStore(path.join(root, 'team.json'), usageStore, safeStorage);
  const dir = path.join(root, 'team-project');
  const file = path.join(dir, 'result.txt');
  if (stage === 'start') {
    fs.mkdirSync(dir);
    permissions.store.addFolder({ path: dir, access: 'write' });
    const project = await projectStore.registerProject(dir, permissions);
    teamStore.saveGroup({ id: 'group-default', projectId: project.id, runCostLimit: 1 });
  }
  const calls = [];
  const resolvePricing = () => ({ input: 1, output: 2 });
  const reply = content => ({ content, usage: { prompt_tokens: 100, completion_tokens: 10 } });
  const request = async (_, { messages }) => {
    const system = messages[0].content;
    if (system.includes('并行任务规划器')) {
      calls.push('plan');
      return reply(JSON.stringify({ assignments: [
        { agentId: 'agent-writer', task: '写入文件' },
        { agentId: 'agent-reviewer', task: '检查成果', dependsOn: [0], acceptance: { review: 'protected-review-marker' } }
      ] }));
    }
    if (system.includes('团队验收员')) {
      calls.push('review');
      assert.match(JSON.stringify(messages), /protected-review-marker/);
      return reply(JSON.stringify({ passed: true, feedback: '核对通过' }));
    }
    if (system.includes('综合各成员结果')) {
      calls.push('summary');
      return reply('team-done');
    }
    if (stage === 'resume') {
      calls.push('verify');
      assert.match(JSON.stringify(messages), /first-output/);
      return reply('verified');
    }
    if (calls.length === 1) {
      calls.push('write');
      const response = await evaluate('window.ma.team.snapshot().then(s => window.ma.team.pause(s.runs[0].id))');
      assert.ok(response.ok);
      return reply('<<<MA_TOOL_CALL\n{"action":"fs.write","args":{"path":"result.txt","content":"persisted"}}\nMA_TOOL_CALL_END>>>');
    }
    calls.push('finish');
    return reply('first-output');
  };
  const client = createMeteredModelClient({ usageStore, resolvePricing, directImpl: request, streamImpl: request });
  const orchestrator = new TeamOrchestrator({
    store: teamStore, projectStore, fileTools, usageStore, resolvePricing,
    getConfig: () => ({ providerId: 'test', model: 'test', apiKey: 'offline-test' }),
    directChatImpl: client.directChat, streamChatImpl: client.streamChat
  });
  async function check() {
    const response = await evaluate(stage === 'start'
      ? 'window.ma.team.send({groupId:"group-default",text:"offline-team",runCostLimit:0.5})'
      : 'window.ma.team.snapshot().then(s => window.ma.team.resume(s.runs[0].id))');
    const snapshot = await evaluate('window.ma.team.snapshot()');
    assert.equal(snapshot.runs.length, 1);
    const [run] = snapshot.runs;
    assert.equal(response.runId, run.id);
    assert.equal(run.runCostLimit, 0.5);
    assert.equal(run.status, stage === 'start' ? 'paused' : 'completed', response.error);
    assert.equal(run.usage.calls, stage === 'start' ? 3 : 6);
    assert.deepEqual(calls, stage === 'start' ? ['plan', 'write', 'finish'] : ['verify', 'review', 'summary']);
    assert.equal(fs.readFileSync(file, 'utf8'), 'persisted');
    assert.doesNotMatch(fs.readFileSync(teamStore.filePath, 'utf8'), /protected-review-marker|offline-test/);
    assert.equal(snapshot.checkpoints, undefined);
    console.log(stage, 'team IPC, encrypted criteria and billing OK', run.usage.calls);
  }
  return { teamStore, orchestrator, check };
}

if (!process.versions.electron) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-ipc-'));
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    for (const stage of ['start', 'resume']) {
      const child = spawnSync(require('electron'), [__filename, root, stage], {
        env, stdio: 'inherit', windowsHide: true, timeout: 60000
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, stage);
      const files = fs.readdirSync(path.join(root, 'workspace'));
      assert.equal(files.length, stage === 'start' ? 32 : 96);
      for (let index = 1; index <= files.length; index++) {
        const file = path.join(root, 'workspace', index + '.txt');
        assert.equal(fs.readFileSync(file, 'utf8'), 'offline-' + index);
      }
      console.log(stage, 'verified files:', files.length);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
} else {
  const { app, BrowserWindow, safeStorage } = require('electron');
  const { McpStore } = require('../src/main/mcp/mcp-store');
  const [root, stage] = process.argv.slice(-2);
  const { registerIpc } = require('../src/main/ipc/register-ipc');
  const { ProjectChatStore } = require('../src/main/services/project-store');
  const { FileTools } = require('../src/main/permissions/file-tools');
  const { CommandTools } = require('../src/main/permissions/command-tools');
  const { PermissionService } = require('../src/main/permissions/permission-service');
  const { PermissionStore } = require('../src/main/permissions/permission-store');
  const { estimateMessagesTokens } = require('../src/main/services/context-budget');
  app.setPath('userData', root);
  app.disableHardwareAcceleration();
  let exitingAtBoundary = false;
  app.whenReady().then(async () => {
    const mcpFile = path.join(root, 'mcp-servers.json');
    if (stage === 'start') {
      fs.writeFileSync(mcpFile, JSON.stringify({ version: 1, servers: [
        { id: 'fixture', command: 'node', env: { EXAMPLE: 'offline-fixture-value' } }
      ] }));
    }
    const mcpStore = await McpStore.open(mcpFile, safeStorage);
    assert.equal(mcpStore.loadError, null);
    assert.equal((await mcpStore.environment('fixture')).EXAMPLE, 'offline-fixture-value');
    assert.ok(!fs.readFileSync(mcpFile, 'utf8').includes('offline-fixture-value'));
    console.log(stage, 'MCP safeStorage OK');
    const sandboxDir = path.join(root, 'workspace');
    const permissions = new PermissionService({
      store: new PermissionStore(path.join(root, 'permissions.json')), sandboxDir
    });
    const projectStore = new ProjectChatStore(path.join(root, 'chats.json'));
    const commands = new CommandTools({ sandboxDir, permissions: {
      authorizeCommand({ command }) {
        assert.ok(['node --version', 'npm --version'].includes(command));
        return { cwd: sandboxDir };
      }
    } });
    for (const command of ['node --version', 'npm --version']) {
      const result = await commands.execute({ command });
      assert.ok(result.ok, result.stderr);
      console.log(stage, command, result.stdout.trim());
    }
    let rounds = stage === 'start' ? 0 : 32;
    const { UsageStore } = require('../src/main/services/usage-store');
    const { createMeteredModelClient } = require('../src/main/services/model-meter');
    const usageStore = new UsageStore(path.join(root, 'usage.json'));
    const usage = { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 60 };
    usageStore.updateBudget({ enabled: true, monthlyTokenLimit: 100000, hardStop: true });
    assert.equal(usageStore.summary().totals.calls, rounds);
    const fileTools = new FileTools({ permissions });
    const team = await offlineTeam({ root, stage, safeStorage, permissions, projectStore, fileTools,
      evaluate: code => win.webContents.executeJavaScript(code) });
    registerIpc({
      orchestrator: team.orchestrator, teamStore: team.teamStore,
      usageStore,
      mcpStore, mcpManager: { tools: () => [], statuses: () => [] },
      projectStore, paths: { userData: () => root }, fileTools,
      permissionService: permissions,
      store: { resolveRequestConfig: () => ({ model: 'offline', apiKey: 'stub', providerId: 'offline' }) },
      modelClient: createMeteredModelClient({
        usageStore, resolvePricing: () => ({ input: 10, output: 20, cacheRead: 1 }),
        async streamImpl(_, { messages, maxTokens }) {
          assert.equal(maxTokens, 4096);
          assert.equal(usageStore.reservations.size, 1);
          assert.ok(estimateMessagesTokens(messages) <= 26050);
          assert.match(JSON.stringify(messages), /offline-goal/);
          if (stage === 'start' && rounds === 32) {
            // 跳过正常收尾，只有已经落盘的状态能用于下次恢复。
            exitingAtBoundary = true;
            app.exit(0);
            return new Promise(() => {});
          }
          if (rounds === 96) {
            assert.match(messages.at(-1).content, /不要再调用工具/);
            return { content: 'offline-done', usage };
          }
          const file = path.join(sandboxDir, ++rounds + '.txt');
          assert.equal(fs.existsSync(file), false);
          const action = { action: 'fs.write', args: { path: file, content: 'offline-' + rounds } };
          return { usage, content: '<<<MA_TOOL_CALL\n' + JSON.stringify(action) + '\nMA_TOOL_CALL_END>>>' };
        }
      })
    });
    const win = new BrowserWindow({
      show: false, webPreferences: {
        preload: path.resolve(__dirname, '../src/preload/preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true
      }
    });
    await win.loadURL('data:text/html,<meta charset="utf-8"><title>Offline IPC</title>');
    await team.check();
    if (stage === 'resume') {
      usageStore.updateBudget({ monthlyTokenLimit: 32 * 110 + 1 });
      const blocked = await win.webContents.executeJavaScript(`(async () => {
        const chat = window.ma.projectChat;
        const [item] = await chat.list();
        const response = await chat.send({
          conversationId: item.id, mode: 'craft', requestId: 'limited', text: '', resumeId: item.checkpoint.id
        });
        const [after] = await chat.list();
        return [response.ok, after.checkpoint.nextAction, after.checkpoint.completedRounds];
      })()`);
      assert.deepEqual(blocked, [false, 'check_budget', 32]);
      assert.equal(usageStore.summary().totals.calls, 32);
      usageStore.updateBudget({ monthlyTokenLimit: 100000 });
      console.log('budget stop preserved checkpoint at round 32');
    }
    const result = await win.webContents.executeJavaScript(`(async () => {
      const { servers } = await window.ma.mcp.list();
      if (!servers[0].envConfigured || 'env' in servers[0] || 'encryptedEnv' in servers[0]) throw Error('MCP IPC exposure');
      const chat = window.ma.projectChat;
      const [existing] = await chat.list();
      const conversation = existing || await chat.create({ mode: 'craft' });
      if (existing && existing.checkpoint?.completedRounds !== 32) throw Error('checkpoint missing');
      const response = await chat.send({
        conversationId: conversation.id, mode: 'craft', requestId: 'smoke-' + (existing ? 2 : 1),
        text: existing ? '' : 'offline-goal', resumeId: existing?.checkpoint.id
      });
      const { run } = response.message;
      const ref = { conversationId: conversation.id, runId: run.id, assistantMessageId: response.message.id };
      const steps = await chat.steps(ref);
      const detail = await chat.step(ref, steps.at(-2).id);
      if (run.steps.length || run.stepCount !== 129 || steps.length !== 129 || steps[0].round !== 33
        || steps.some(step => step.args || step.observation || step.status !== 'completed')
        || detail.round !== 96 || !detail.args.path.endsWith('96.txt')) throw Error('恢复后工具轨迹不完整');
      return [response.ok, response.error, response.message.content, response.message.run.toolRounds,
        (await chat.list())[0].checkpoint, response.message.run.taskUsage];
    })()`);
    assert.equal(stage, 'resume');
    const task = result.pop();
    assert.deepEqual(result, [true, undefined, 'offline-done', 96, null]);
    console.log('resumed trace OK: 129 summaries, round 96 details');
    assert.equal(task.calls, 97);
    assert.equal(task.totalTokens, 97 * 110);
    assert.equal(task.cacheHitRatio, 0.6);
    assert.equal(task.cost, 0.06402);
    assert.equal(usageStore.reservations.size, 0);
    assert.equal(new Set(usageStore.data.records.map(item => item.runId)).size, 2);
    console.log('cross-restart billing OK', task.calls, task.totalTokens, task.cost);
    app.exit(0);
  }).catch(error => {
    if (exitingAtBoundary && /Render frame was disposed/.test(error.message)) return;
    console.error(error);
    app.exit(1);
  });
}

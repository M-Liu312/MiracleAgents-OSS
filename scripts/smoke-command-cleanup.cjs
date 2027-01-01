'use strict';

// 只运行临时目录中的两个限时 Node 进程。--default-timeout 使用产品默认的完整超时。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { CommandTools, DEFAULT_TIMEOUT_MS } = require('../src/main/permissions/command-tools');
const { AgentToolRunner } = require('../src/main/permissions/agent-tool-runner');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { identifyDirectory } = require('../src/main/services/project-workspace');

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
}

async function check(kind) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-tree-')));
  const work = path.join(root, 'project');
  fs.mkdirSync(work);
  const store = new PermissionStore(path.join(root, 'permissions.json'));
  store.addFolder({ path: work, access: 'write' });
  const permissions = new PermissionService({ store, sandboxDir: path.join(root, 'sandbox') });
  const workspace = await identifyDirectory(work);
  const command = 'node parent.cjs';
  const ids = [];
  const commands = new CommandTools({ permissions, spawnImpl(...args) {
    const child = spawn(...args);
    ids.push(child.pid);
    return child;
  } });
  const abort = new AbortController();
  const timeoutMs = process.argv.includes('--default-timeout') ? DEFAULT_TIMEOUT_MS : 2500;
  const start = Date.now();
  let approvals = 0, final, observation;
  const records = [];
  permissions.on('request', request => {
    const approved = request.kind === 'command' && request.cwd === work && request.command === command && !approvals;
    if (approved) approvals++;
    permissions.resolveHead(request.id, { approved });
  });
  try {
    const duration = (kind === 'timeout' ? timeoutMs : 5000) + 12000;
    const sleeper = 'setTimeout(() => {}, ' + duration + ');';
    fs.writeFileSync(path.join(work, 'parent.cjs'), [
      "require('node:fs').writeFileSync('parent.pid', String(process.pid));",
      "require('node:child_process').spawn(process.execPath, ['child.cjs'], { windowsHide: true, stdio: 'ignore' });",
      sleeper
    ].join('\n'));
    fs.writeFileSync(path.join(work, 'child.cjs'),
      "require('node:fs').writeFileSync('child.pid', String(process.pid));\n" + sleeper);
    const run = runToolChat({
      nativeTools: true, executeContext: { codex: true }, signal: abort.signal,
      messages: [{ role: 'user', content: '临时命令清理验收' }],
      toolRunner: new AgentToolRunner({ commandTools: commands, workspace }),
      onCheckpoint(update) { final = update; if (update.pending) records.push(Boolean(update.pending.awaitingApproval)); },
      onToolComplete(_, output) { observation = output; },
      async callModel({ invokeTool }) {
        const args = { command, cwd: '.' };
        if (!process.argv.includes('--default-timeout')) args.timeoutMs = timeoutMs;
        await invokeTool({ action: 'shell.exec', args });
        throw new Error('意外继续执行');
      }
    }).catch(error => error);
    const until = start + Math.min(timeoutMs - 200, 8000);
    while (!fs.existsSync(path.join(work, 'child.pid')) && Date.now() < until) await delay(25);
    for (const name of ['parent', 'child']) {
      const pid = Number(fs.readFileSync(path.join(work, name + '.pid'), 'utf8'));
      assert.ok(Number.isSafeInteger(pid) && pid > 0 && alive(pid));
      ids.push(pid);
    }
    assert.ok(ids.length >= 3 && ids.every(alive));
    if (kind === 'cancel') abort.abort();
    if (kind === 'quit') await commands.shutdown();
    const result = await run;
    const elapsed = Date.now() - start;
    assert.equal(approvals, 1);
    assert.deepEqual(records, [false, true, false]);
    assert.equal(result.code, kind === 'timeout' ? 'COMMAND_TIMEOUT' : 'CHAT_ABORTED', result.message);
    assert.ok(final.blocked && observation.cleanupConfirmed);
    if (kind === 'timeout') assert.ok(observation.timedOut && elapsed >= timeoutMs - 10);
    assert.equal(commands.running.size, 0);
    assert.equal(permissions.pendingRequests.size, 0);
    for (let i = 0; i < 50 && ids.some(alive); i++) await delay(50);
    const remaining = ids.filter(alive);
    assert.deepEqual(remaining, []);
    console.log(JSON.stringify({ kind, elapsed, observed: ids.length, remaining, code: result.code, blocked: final.blocked }));
  } finally {
    abort.abort();
    await commands.shutdown();
    store.finalize();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

(async () => {
  for (const kind of ['cancel', 'quit', 'timeout']) await check(kind);
})().catch(error => { console.error(error); process.exitCode = 1; });

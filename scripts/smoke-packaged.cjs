'use strict';

// Run the actual packaged renderer, preload, IPC and HTTP adapter with a fresh profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

async function renderer(profile, app, source) {
  const marker = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 150 && app.exitCode === null; i++) {
    await delay(200);
    if (!fs.existsSync(marker)) continue;
    const port = Number(fs.readFileSync(marker, 'utf8').split('\n')[0]);
    if (!port) continue;
    const pages = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json());
    const page = pages.find(p => p.type === 'page' && p.url.startsWith('file:') &&
      p.url.includes(source ? '/dist/renderer/index.html' : 'app.asar'));
    if (!page) continue;
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket, 'open');
    return socket;
  }
  throw Error('Packaged renderer did not start, exit=' + app.exitCode);
}

async function evaluate(socket, expression) {
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: {
    expression, awaitPromise: true, returnByValue: true
  } }));
  const [event] = await once(socket, 'message', { signal: AbortSignal.timeout(120000) });
  const { result, error } = JSON.parse(event.data);
  if (error || result.exceptionDetails) throw Error(JSON.stringify(error || result.exceptionDetails));
  return result.result.value;
}

async function withClient(binary, profile, check, { source = false, version = require('../package.json').version } = {}) {
  fs.rmSync(path.join(profile, 'DevToolsActivePort'), { force: true });
  const env = { ...process.env, MIRACLEAGENTS_METABOT_AUTOSTART: '0' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.VITE_DEV_SERVER_URL;
  const root = path.resolve(__dirname, '..');
  const child = spawn(binary, [...(source ? [root] : []), '--ma-data-dir=' + profile, '--user-data-dir=' + profile,
    '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0'], { env, windowsHide: true, stdio: 'ignore' });
  const exited = once(child, 'exit');
  let socket;
  try {
    socket = await renderer(profile, child, source);
    // DevTools can expose the page before navigation has installed the preload bridge.
    let info;
    for (let attempt = 0; attempt < 100 && !info; attempt++) {
      info = await evaluate(socket, 'window.ma?.app?.info?.()');
      if (!info) await delay(100);
    }
    assert.ok(info, 'Packaged preload bridge did not initialize');
    assert.equal(info.packaged, !source);
    assert.equal(info.version, version);
    assert.equal(info.userData, profile);
    assert.equal(info.resourcesPath, source ? root : path.join(path.dirname(binary), 'resources'));
    console.log(source ? 'Source client' : 'Packaged client', info.version, 'pid', child.pid);
    return await check(socket, child);
  } finally {
    if (!child.killed && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ id: 2, method: 'Page.close' }));
      socket.close();
    }
    await Promise.race([exited, delay(5000, null, { ref: false })]);
    if (child.exitCode === null && !child.killed) child.kill();
    await exited;
  }
}

function verifyFiles(workspace, count) {
  assert.equal(fs.readdirSync(workspace).length, count);
  for (let i = 1; i <= count; i++) {
    assert.equal(fs.readFileSync(path.join(workspace, i + '.txt'), 'utf8'), 'offline-' + i);
  }
}

function verifyUpgradePrefix(first, resumed, previousVersion) {
  assert.deepEqual(resumed.slice(1), first.slice(1));
  const [oldSystem, current] = [first, resumed].map(messages => JSON.parse(messages[0]));
  assert.equal(oldSystem.role, 'system');
  assert.equal(current.role, 'system');
  const originalPaths = '- 优先用下列绝对路径。目录不存在时先列出已知父目录，不要连续猜测多个用户名。';
  const shortPaths = '- 有明确的文件短路径时优先使用短路径，否则使用下列绝对路径。目录不存在时先列出已知父目录，不要猜测用户名。';
  assert.ok(current.content.split('\n').includes(shortPaths));
  if (previousVersion === '0.7.2') {
    // 这次升级只改变路径提示，其他内容连同权限和目录须逐字一致。
    assert.ok(oldSystem.content.split('\n').includes(originalPaths));
    assert.equal(current.content, oldSystem.content.replace(originalPaths, shortPaths));
  }
  // 0.6.8 精简了五行说明并调整位置。仍逐行比对模式、调用协议、工具列表、高风险审批和全部环境路径。
  const stable = content => {
    const lines = content.split('\n').filter(Boolean);
    const instructions = lines.filter(line =>
      /^(你可以通过受控工具操作本机授权资源|调用工具时只输出一个完整调用块|运行环境事实（|运行环境（|- 访问文件前优先使用下方|- 优先用下列绝对路径|如果角色设定中存在|工具可用性以当前模式|工具返回后继续推理|禁止删除文件、执行未列出的系统管理操作)/.test(line));
    assert.equal(instructions.length, 5);
    const environment = lines.filter(line => /^- (平台：|当前用户主目录：|shell.exec 默认工作目录：|可访问根目录：|应用沙箱 )/.test(line));
    return { environment, tools: lines.filter(line => !environment.includes(line) && !instructions.includes(line)) };
  };
  const stablePrompt = content => stable(content.replace(shortPaths, originalPaths));
  assert.deepEqual(stablePrompt(current.content), stablePrompt(oldSystem.content));
  assert.match(current.content, /仍须通过权限确认。未获工具结果不得声称已完成/);
  assert.match(current.content, /禁止删除文件、执行未列出的系统管理操作或读取密钥目录/);
}

function ledgerIds(profile, count, requirePending = false) {
  const file = path.join(profile, 'model-usage.json');
  const base = JSON.parse(fs.readFileSync(file, 'utf8'));
  const pending = fs.existsSync(file + '.pending') ? JSON.parse(fs.readFileSync(file + '.pending', 'utf8')) : null;
  if (requirePending) assert.ok(pending?.records.length);
  if (pending) {
    assert.ok(base.revision);
    assert.equal(pending.base, base.revision);
  }
  const ids = new Set([...base.records, ...(pending?.records ?? [])].map(row => row.id));
  assert.ok(!ids.has(undefined));
  assert.equal(base.records.length + (pending?.records.length ?? 0), count);
  assert.equal(ids.size, count);
  console.log('Usage on disk', { committed: base.records.length, pending: pending?.records.length ?? 0 });
  return ids;
}

async function main() {
  const source = process.argv[2] === '--source';
  const binary = fs.realpathSync(source ? require('electron') : process.argv[2]);
  const cold = process.argv.includes('--cold-restart');
  const network = process.argv.includes('--network-revoke');
  const upgrade = process.argv.indexOf('--upgrade-from');
  const restart = network || cold || upgrade !== -1 || process.argv.includes('--restart');
  if (upgrade !== -1 && (source || cold || network || process.argv.includes('--first-save'))) {
    throw new Error('跨版本恢复需单独运行。');
  }
  const previousBinary = upgrade === -1 ? binary : fs.realpathSync(process.argv[upgrade + 1]);
  const version = upgrade === -1 ? undefined : process.argv[upgrade + 2];
  if (upgrade !== -1 && (!version || previousBinary === binary)) throw new Error('请指定旧版程序及版本号。');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-packaged-'));
  const profile = path.join(root, 'profile');
  const current = check => withClient(binary, profile, check, { source });
  const beforeRestart = upgrade === -1 ? current : check => withClient(previousBinary, profile, check, { version });
  const workspace = network ? path.join(root, 'external') : path.join(profile, 'workspace');
  fs.mkdirSync(profile);
  fs.mkdirSync(workspace);
  let calls = 0;
  let requests = 0;
  let appended = 0;
  let previous;
  let first;
  let resumedPrefix;
  let restoredEvidence;
  let priorIds;
  const interruptedInputs = new Set();
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (!body.includes('offline-goal') || req.url !== '/v1/chat/completions' ||
        req.headers.authorization !== 'Bearer offline-test' || calls >= 97) {
      res.writeHead(400).end();
      return;
    }
    requests++;
    // 等第 32 个结果已落盘，在下一次 HTTP 请求尚无响应时模拟进程退出。
    if (network && requests >= 33 && requests <= 35) {
      interruptedInputs.add(JSON.stringify(JSON.parse(body).messages));
      const action = { action: 'fs.write', args: { path: path.join(workspace, 'partial.txt'), content: 'never' } };
      const content = '<<<MA_TOOL_CALL\n' + JSON.stringify(action) + '\nMA_TOOL_CALL_END>>>';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
      setTimeout(() => res.destroy(), 60);
      return;
    }
    if (!network && restart && requests === 33) {
      server.emit('boundary');
      return;
    }
    const messages = JSON.parse(body).messages.map(m => JSON.stringify(m));
    first ??= messages;
    if (previous && messages.length > previous.length && previous.every((m, i) => messages[i] === m)) appended++;
    previous = messages;
    if (restart && calls === 32) {
      resumedPrefix = messages.slice(0, first.length);
      restoredEvidence = body.includes('32.txt');
    }
    const index = ++calls;
    const action = { action: 'fs.write', args: { path: path.join(workspace, index + '.txt'), content: 'offline-' + index } };
    const content = index === 97 ? 'offline-done' : '<<<MA_TOOL_CALL\n' + JSON.stringify(action) + '\nMA_TOOL_CALL_END>>>';
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
    // 97 次响应中 33 次未报告、32 次明确为零、32 次各命中 80。
    if (index % 3 !== 1) usage.prompt_tokens_details = { cached_tokens: index % 3 === 0 ? 80 : 0 };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }], usage }) + '\n\ndata: [DONE]\n\n');
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const configure = `await window.ma.memories.setAutoExtract(false);
      await window.ma.providers.save({ id: 'offline', baseUrl: 'http://127.0.0.1:${server.address().port}/v1',
        selectedModel: 'offline', apiKey: 'offline-test', makeActive: true });`;
    if (process.argv.includes('--first-save')) {
      await current(async (socket, child) => {
        const start = Date.now();
        await evaluate(socket, `(async () => { ${configure} })()`);
        assert.ok(child.kill('SIGKILL'));
        console.log('Terminated immediately after first save, save time (ms)', Date.now() - start);
      });
      const configured = await current(socket =>
        evaluate(socket, 'window.ma.settings.get().then(s => s.providers.find(p => p.id === "offline")?.apiKeyConfigured)'));
      assert.equal(configured, true);
      assert.equal(requests, 0);
      console.log('Credential available after cold crash without re-entry.');
      return;
    }
    const existingProfile = restart && !cold;
    if (existingProfile) {
      await beforeRestart(socket => evaluate(socket, `(async () => { ${configure} })()`));
    }
    const start = `const { projectChat } = window.ma;
      ${existingProfile ? '' : configure}
      const conversation = await projectChat.create({ mode: 'craft' });
      const payload = { conversationId: conversation.id, mode: 'craft',
        providerId: 'offline', model: 'offline', text: 'offline-goal' };`;
    if (network) {
      const stopped = await current(socket => evaluate(socket, `(async () => {
        const { permissions } = window.ma;
        const grant = await permissions.addFolder({ path: ${JSON.stringify(workspace)}, access: 'write' });
        if (!grant.ok) throw Error('Temporary grant failed');
        ${start}
        const response = await projectChat.send(payload);
        const [item] = await projectChat.list();
        if (JSON.stringify(item.messages ?? (await projectChat.messages(item.id, { all: true })).messages).includes('partial.txt')) throw Error('Partial tool arguments in history');
        await permissions.removeFolder(grant.folder.id);
        return [response.ok, item.checkpoint?.completedRounds, item.checkpoint?.id, response.error];
      })()`));
      assert.deepEqual(stopped.slice(0, 2), [false, 32]);
      assert.ok(stopped[2]);
      assert.equal(requests, 35, '断流后请求数 ' + requests + '，客户端报告 ' + stopped[3]);
      assert.equal(interruptedInputs.size, 1, '三次断流请求必须使用相同的模型输入');
      verifyFiles(workspace, 32);
      const denied = await current(socket => evaluate(socket, `(async () => {
        const { permissions, projectChat } = window.ma;
        const [item] = await projectChat.list();
        const response = await projectChat.send({ conversationId: item.id, mode: 'craft', resumeId: item.checkpoint.id });
        const [after] = await projectChat.list();
        const restored = await permissions.addFolder({ path: ${JSON.stringify(workspace)}, access: 'write' });
        return [response.ok, /授权目录/.test(response.error), after.checkpoint?.id, restored.ok];
      })()`));
      assert.deepEqual(denied, [false, true, stopped[2], true]);
      assert.equal(requests, 35);
      verifyFiles(workspace, 32);
      console.log('Three interrupted streams, no partial write. Revoked access stopped resume before HTTP.');
    } else if (restart) {
      await beforeRestart(async (socket, child) => {
        const boundary = once(server, 'boundary', { signal: AbortSignal.timeout(90000) });
        await evaluate(socket, `(async () => { ${start} void projectChat.send(payload); })()`);
        await boundary;
        assert.equal(calls, 32);
        assert.ok(child.kill('SIGKILL'));
      });
      priorIds = ledgerIds(profile, 32, upgrade === -1);
      verifyFiles(workspace, 32);
      console.log('Profile after interruption', {
        localState: fs.existsSync(path.join(profile, 'Local State')),
        settings: fs.existsSync(path.join(profile, 'ma-ng-settings.json'))
      });
      const blocked = await current(async socket => {
        const config = await evaluate(socket, `(async () => {
          const state = await window.ma.settings.get();
          const [item] = await window.ma.projectChat.list();
          return { active: state.activeProviderId, provider: item.providerId,
            configured: state.providers.find(p => p.id === 'offline')?.apiKeyConfigured };
        })()`);
        console.log('Reloaded offline provider', config);
        assert.equal(config.active, 'offline');
        assert.equal(config.provider, 'offline');
        assert.equal(config.configured, true);
        return evaluate(socket, `(async () => {
          const { projectChat, usage } = window.ma;
          const [item] = await projectChat.list();
          if (item.checkpoint?.completedRounds !== 32) throw Error('Missing checkpoint');
          await usage.updateBudget({ enabled: true, hardStop: true, monthlyTokenLimit: 32 * 110 + 1 });
          const response = await projectChat.send({ conversationId: item.id, mode: 'craft', resumeId: item.checkpoint.id });
          const [after] = await projectChat.list();
          await usage.updateBudget({ monthlyTokenLimit: 100000 });
          return [response.ok, after.checkpoint.nextAction, after.checkpoint.completedRounds];
        })()`);
      });
      assert.deepEqual(blocked, [false, 'check_budget', 32]);
      assert.equal(requests, 33);
      verifyFiles(workspace, 32);
      console.log('Crash and budget stop preserved round 32 without a new request.');
    }
    const resume = `const { projectChat } = window.ma;
      const [conversation] = await projectChat.list();
      const payload = { conversationId: conversation.id, mode: 'craft', resumeId: conversation.checkpoint.id };`;
    const result = await current(socket => evaluate(socket, `(async () => {
      ${restart ? resume : start}
      const response = await projectChat.send(payload);
      const item = (await projectChat.list()).find(c => c.id === conversation.id);
      const run = response.message?.run;
      return { ok: response.ok, error: response.error, text: response.message?.content,
        rounds: run?.toolRounds, billed: run?.taskUsage?.calls, restored: run?.context?.restored?.length || 0,
        cache: { calls: run?.taskUsage?.cacheReportedCalls, input: run?.taskUsage?.cacheInputTokens,
          read: run?.taskUsage?.cacheReadTokens, ratio: run?.taskUsage?.cacheHitRatio },
        goals: (item.messages ?? (await projectChat.messages(item.id, { all: true })).messages).filter(m => m.role === 'user').length,
        checkpoint: Boolean(item.checkpoint), rendered: document.body.innerText.length > 0 };
    })()`));
    console.log({ requests, calls, appended, ...result });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.text, 'offline-done');
    assert.equal(result.rounds, 96);
    assert.equal(result.restored, restart ? 32 : 0);
    assert.equal(result.goals, 1);
    assert.equal(requests, network ? 100 : restart ? 98 : 97);
    assert.equal(calls, 97);
    assert.equal(result.billed, calls);
    assert.deepEqual(result.cache, { calls: 64, input: 6400, read: 2560, ratio: 0.4 });
    assert.equal(result.checkpoint, false);
    assert.equal(result.rendered, true);
    if (restart) {
      if (upgrade === -1) assert.deepEqual(resumedPrefix, first);
      else verifyUpgradePrefix(first, resumedPrefix, version);
      assert.ok(restoredEvidence);
    }
    const ids = ledgerIds(profile, 97);
    if (priorIds) assert.ok(priorIds.isSubsetOf(ids));
    verifyFiles(workspace, 96);
    console.log('Verified 96 unique writes in a temporary workspace.');
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { withClient, evaluate };

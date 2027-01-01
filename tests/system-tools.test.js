'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { CommandTools } = require('../src/main/permissions/command-tools');
const { classifyCommand, commandSignature } = require('../src/main/permissions/command-policy');
const { AgentToolRunner } = require('../src/main/permissions/agent-tool-runner');
const { McpStore } = require('../src/main/mcp/mcp-store');
const { McpManager, toolRisk } = require('../src/main/mcp/mcp-manager');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupPermissions() {
  const root = tempDir('ma-system-perm-');
  const userData = path.join(root, 'userData');
  const sandbox = path.join(userData, 'workspace');
  const home = path.join(root, 'home');
  fs.mkdirSync(sandbox, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const store = new PermissionStore(path.join(userData, 'permissions.json'));
  const permissions = new PermissionService({
    store,
    sandboxDir: sandbox,
    homeDir: home,
    protectedWritePaths: [userData]
  });
  return { root, userData, sandbox, home, store, permissions };
}

test('classifies destructive, network and ordinary commands', () => {
  assert.equal(classifyCommand('Remove-Item -Recurse -Force .\\build').highRisk, true);
  assert.equal(classifyCommand('git push origin main --force').highRisk, true);
  assert.equal(classifyCommand('npm install react').network, true);
  assert.equal(classifyCommand('node -v').risk, 'normal');
});

test('command policy can be disabled and protected cwd is rejected', async () => {
  const { permissions, store, sandbox, userData } = setupPermissions();
  store.setToolPolicies({ commandAccess: 'deny' });

  await assert.rejects(
    permissions.authorizeCommand({ command: 'node -v', cwd: sandbox }),
    error => error.code === 'commands_disabled'
  );

  store.setToolPolicies({ commandAccess: 'confirm' });
  await assert.rejects(
    permissions.authorizeCommand({ command: 'dir', cwd: userData }),
    error => error.code === 'protected_app_data'
  );
});

test('normal command can use task session grant but high risk asks every time', async () => {
  const { permissions, sandbox } = setupPermissions();
  const context = { taskId: 'run-1', agentId: 'engineer', conversationId: 'group-1' };
  const signature = commandSignature('node -v', sandbox);

  permissions.rememberCustomGrant({
    sessionKey: permissions.sessionKey(context),
    grantType: 'command',
    grantId: signature,
    grant: { command: 'node -v', cwd: sandbox }
  });

  const allowed = await permissions.authorizeCommand({ command: 'node -v', cwd: sandbox, context });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.code, 'session_command_grant');

  const requestPromise = new Promise(resolve => permissions.once('request', resolve));
  const pending = permissions.authorizeCommand({
    command: 'Remove-Item -Recurse -Force build',
    cwd: sandbox,
    context
  });
  const request = await requestPromise;
  assert.equal(request.kind, 'command');
  assert.equal(request.allowSession, false);
  assert.equal(request.risk, 'high');
  permissions.resolveRequest(request.id, { approved: true, remember: 'session' });
  const decision = await pending;
  assert.equal(decision.code, 'user_confirmed');
});

test('run grant allows multiple ordinary commands but not high-risk commands', async () => {
  const { permissions, sandbox } = setupPermissions();
  const context = { runId: 'trun-command-run', taskId: 'trun-command-run', agentId: 'engineer' };

  const requestPromise = new Promise(resolve => permissions.once('request', resolve));
  const first = permissions.authorizeCommand({ command: 'node -v', cwd: sandbox, context });
  const request = await requestPromise;
  assert.equal(request.allowRun, true);
  assert.equal(request.runScope, 'command-normal');
  permissions.resolveRequest(request.id, { approved: true, remember: 'run' });
  assert.equal((await first).code, 'run_grant');

  const second = await permissions.authorizeCommand({
    command: 'npm test',
    cwd: sandbox,
    context: { ...context, agentId: 'reviewer' }
  });
  assert.equal(second.code, 'run_command_grant');

  const highRiskPromise = new Promise(resolve => permissions.once('request', resolve));
  const highRisk = permissions.authorizeCommand({
    command: 'Remove-Item -Recurse -Force build',
    cwd: sandbox,
    context
  });
  const highRiskRequest = await highRiskPromise;
  assert.equal(highRiskRequest.allowRun, false);
  permissions.resolveRequest(highRiskRequest.id, { approved: true, remember: 'run' });
  const decision = await highRisk;
  assert.equal(decision.code, 'user_confirmed');
});

test('run grant allows non-destructive MCP tools but not destructive calls', async () => {
  const { permissions } = setupPermissions();
  const context = { runId: 'trun-mcp-run', agentId: 'engineer' };

  const requestPromise = new Promise(resolve => permissions.once('request', resolve));
  const first = permissions.authorizeMcpTool({
    serverId: 'browser',
    serverName: 'Browser',
    toolName: 'read_page',
    readOnlyHint: true,
    destructive: false,
    context
  });
  const request = await requestPromise;
  assert.equal(request.allowRun, true);
  permissions.resolveRequest(request.id, { approved: true, remember: 'run' });
  assert.equal((await first).code, 'run_grant');

  const second = await permissions.authorizeMcpTool({
    serverId: 'browser',
    serverName: 'Browser',
    toolName: 'list_tabs',
    readOnlyHint: false,
    destructive: false,
    context
  });
  assert.equal(second.code, 'run_mcp_grant');

  const destructivePromise = new Promise(resolve => permissions.once('request', resolve));
  const destructive = permissions.authorizeMcpTool({
    serverId: 'browser',
    serverName: 'Browser',
    toolName: 'click',
    destructive: true,
    context
  });
  const destructiveRequest = await destructivePromise;
  assert.equal(destructiveRequest.allowRun, false);
  permissions.resolveRequest(destructiveRequest.id, { approved: true, remember: 'run' });
  assert.equal((await destructive).code, 'user_confirmed');
});

test('command runner executes through permission layer and clips output', async () => {
  const { permissions, sandbox } = setupPermissions();
  const context = { taskId: 'run-2' };
  permissions.rememberCustomGrant({
    sessionKey: permissions.sessionKey(context),
    grantType: 'command',
    grantId: commandSignature('echo ok', sandbox)
  });

  const fakeSpawn = (command, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 12345;
    assert.equal(options.cwd, sandbox);
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('ok'));
      child.emit('close', 0, null);
    });
    return child;
  };

  const commands = new CommandTools({ permissions, sandboxDir: sandbox, spawnImpl: fakeSpawn });
  const result = await commands.execute({ command: 'echo ok' }, context);
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'ok');
  assert.equal(result.code, 0);
});

test('agent runner routes shell.exec and mcp.call', async () => {
  const calls = [];
  const runner = new AgentToolRunner({
    commandTools: {
      execute: async args => {
        calls.push(['shell', args.command]);
        return { ok: true, stdout: 'done' };
      }
    },
    mcpManager: {
      callTool: async (server, tool, args) => {
        calls.push(['mcp', server, tool]);
        return { ok: true, text: 'browser ready' };
      }
    }
  });

  const shell = await runner.execute({ action: 'shell.exec', args: { command: 'node -v' } }, {});
  assert.equal(shell.ok, true);
  assert.deepEqual(calls[0], ['shell', 'node -v']);

  const mcp = await runner.execute({
    action: 'mcp.call',
    args: { server: 'browser', tool: 'navigate', arguments: { url: 'https://example.com' } }
  }, {});
  assert.equal(mcp.text, 'browser ready');
  assert.deepEqual(calls[1], ['mcp', 'browser', 'navigate']);
});

test('MCP store persists stdio server and tool risk detects browser mutations', async () => {
  const file = path.join(tempDir('ma-mcp-'), 'mcp.json');
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => Buffer.from(value),
    decryptStringAsync: async bytes => ({ result: bytes.toString() })
  };
  const store = await McpStore.open(file, storage);
  const saved = await store.save({
    name: 'Playwright',
    command: 'npx',
    argsText: '-y\n@playwright/mcp@latest',
    envText: 'A=1\nB=two'
  });
  assert.deepEqual(saved.args, ['-y', '@playwright/mcp@latest']);
  assert.equal(saved.envConfigured, true);
  assert.equal(saved.env, undefined);

  const reopened = await McpStore.open(file, storage);
  assert.equal((await reopened.environment(saved.id)).B, 'two');
  assert.equal(reopened.list()[0].name, 'Playwright');

  assert.equal(toolRisk({ name: 'browser_navigate' }).destructive, true);
  assert.equal(toolRisk({ name: 'read_page', annotations: { readOnlyHint: true } }).readOnlyHint, true);
});

test('MCP manager completes stdio initialize, tools/list and read-only tools/call', async () => {
  const { root, permissions, store: permissionStore } = setupPermissions();
  permissionStore.setToolPolicies({ mcpAccess: 'allow_readonly' });

  const serverScript = path.join(root, 'fake-mcp-server.js');
  fs.writeFileSync(serverScript, `
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === 'initialize') {
      reply(message.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' } });
    } else if (message.method === 'tools/list') {
      reply(message.id, { tools: [{ name: 'read_page', description: 'read', annotations: { readOnlyHint: true } }] });
    } else if (message.method === 'tools/call') {
      reply(message.id, { content: [{ type: 'text', text: 'PAGE_OK' }], isError: false });
    }
  }
});
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}
`);

  const mcpFile = path.join(root, 'mcp-servers.json');
  const mcpStore = await McpStore.open(mcpFile);
  const server = await mcpStore.save({
    name: 'Fake Browser',
    command: process.execPath,
    args: [serverScript],
    enabled: true
  });
  const manager = new McpManager({ store: mcpStore, permissions });

  try {
    const status = await manager.start(server.id);
    assert.equal(status.status, 'ready');
    assert.equal(manager.tools()[0].name, 'read_page');

    const result = await manager.callTool(server.id, 'read_page', { url: 'https://example.com' }, {
      taskId: 'mcp-task',
      agentId: 'engineer'
    });
    assert.equal(result.ok, true);
    assert.match(result.text, /PAGE_OK/);
  } finally {
    await manager.stopAll();
  }
});

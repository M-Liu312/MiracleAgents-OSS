'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { FileTools } = require('../src/main/permissions/file-tools');
const {
  AgentToolRunner,
  READ_ONLY_ACTIONS,
  describeToolContext,
  extractToolAction,
  formatToolObservation
} = require('../src/main/permissions/agent-tool-runner');
const { TeamStore } = require('../src/main/team/team-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');

test('工具前缀与目录和 MCP 返回顺序无关，授权变化必须反映在新请求里', () => {
  const roots = [{ name: 'B', path: '/b', access: 'write' }, { name: 'A', path: '/a', access: 'read' }];
  const tools = Array.from({ length: 85 }, (_, i) => ({ serverName: 'fixture', name: 'tool-' + i }));
  const options = {
    fileTools: { permissions: { roots: () => roots } },
    mcpManager: { tools: () => tools }
  };
  const first = describeToolContext(options);
  assert.equal(roots[0].name, 'B');
  assert.equal(tools[2].name, 'tool-2');
  assert.equal(first.match(/fixture \/ tool-/g).length, 80);
  roots.reverse();
  tools.reverse();
  assert.equal(describeToolContext(options), first);
  roots[1].access = 'read';
  assert.notEqual(describeToolContext(options), first);
  assert.match(describeToolContext(options), /B \[只读\]/);
});

test('切换项目时工具协议和权限规则保持前缀，路径和 MCP 清单仍按当前环境生成', t => {
  const options = {
    fileTools: { permissions: { askUser() {} }, search() {} },
    commandTools: {},
    mcpManager: { tools: () => [{ serverName: 'fixture', name: 'lookup' }] }
  };
  const describe = (path, access = 'write') => describeToolContext({ ...options, workspace: { path, access } });
  const first = describe('/alpha');
  const second = describe('/beta');
  let common = 0;
  while (common < first.length && first[common] === second[common]) common++;
  t.diagnostic('切换工作目录的公共前缀字符数 ' + common);
  const prefix = first.slice(0, common);
  for (const text of ['user.ask', '回答不能代替权限审批', 'fs.search', 'fs.write', 'shell.exec：',
    '高风险命令必须由用户逐次确认', '未获工具结果不得声称已完成', '读取密钥目录']) {
    assert.ok(prefix.includes(text), text);
  }
  assert.match(second, /默认工作目录：\/beta/);
  assert.match(second, /可访问根目录：\/beta（可读写）/);
  assert.doesNotMatch(second, /\/alpha/);
  assert.match(second, /fixture \/ lookup/);
  options.mcpManager = null;
  const readOnly = describe('/beta', 'read');
  assert.match(readOnly, /可访问根目录：\/beta（只读）/);
  assert.doesNotMatch(readOnly, /fs\.write|shell\.exec|fixture|lookup/);
});

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFileTools(level = 'scoped') {
  const root = tempDir('ma-agent-tool-');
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
  return {
    root,
    sandbox,
    home,
    permissions,
    fileTools: new FileTools({ permissions })
  };
}

test('extracts marked tool calls and ignores ordinary JSON examples', () => {
  const action = extractToolAction(`
<<<MA_TOOL_CALL
{"action":"fs.write","args":{"path":"C:/tmp/a.txt","content":"hello"}}
MA_TOOL_CALL_END>>>`);
  assert.equal(action.action, 'fs.write');
  assert.equal(action.args.path, 'C:/tmp/a.txt');
  assert.equal(action.args.content, 'hello');

  assert.equal(extractToolAction('示例：{"summary":"普通规划 JSON"}'), null);
  assert.equal(extractToolAction('{"action":"fs.delete","args":{}}'), null);
});

test('tool context lists sandbox and observation serializes file result', () => {
  const tools = createFileTools();
  const context = describeToolContext(tools.fileTools);
  assert.match(context, /fs\.write/);
  assert.match(context, /应用沙箱/);

  const observation = formatToolObservation('fs.read', {
    ok: true,
    path: path.join(tools.sandbox, 'a.txt'),
    content: 'abc'
  });
  assert.match(observation, /"ok": true/);
  assert.match(observation, /abc/);
});

test('tool context exposes real home and default shell directory', () => {
  const tools = createFileTools('scoped');
  const context = describeToolContext({
    fileTools: tools.fileTools,
    environment: {
      platform: 'win32',
      homeDir: 'C:\\Users\\real-user',
      defaultCwd: 'C:\\Users\\real-user\\AppData\\Roaming\\MiracleAgents NG\\workspace'
    }
  });

  assert.match(context, /C:\\Users\\real-user/);
  assert.match(context, /MiracleAgents NG\\workspace/);
  assert.match(context, /优先使用短路径/);
  assert.match(context, /先列出已知父目录，不要猜测用户名/);
});

test('missing file paths return an actionable ENOENT observation', async () => {
  const tools = createFileTools('scoped');
  const runner = new AgentToolRunner({ fileTools: tools.fileTools });
  const missing = path.join(tools.sandbox, 'does-not-exist.txt');

  const result = await runner.execute({
    action: 'fs.read',
    args: { path: missing }
  }, { taskId: 'task-1', agentId: 'engineer' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'ENOENT');
  assert.equal(result.path, missing);
  assert.match(result.error, /路径不存在或无法访问/);
  assert.match(result.error, /不要猜测用户名/);
});

test('agent runner writes sandbox file and converts denial to observation', async () => {
  const tools = createFileTools('sandbox');
  const runner = new AgentToolRunner({ fileTools: tools.fileTools });
  const target = path.join(tools.sandbox, 'agent.txt');

  const written = await runner.execute({
    action: 'fs.write',
    args: { path: target, content: 'from agent' }
  }, { taskId: 'task-1', agentId: 'engineer' });
  assert.equal(written.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'from agent');

  const denied = await runner.execute({
    action: 'fs.write',
    args: { path: path.join(tools.home, 'secret.txt'), content: 'x' }
  }, { taskId: 'task-1', agentId: 'engineer' });
  assert.equal(denied.ok, false);
  assert.equal(denied.terminal, true);
  assert.equal(denied.code, 'outside_sandbox');
});

test('read-only runner exposes and permits reads but blocks writes', async () => {
  const tools = createFileTools('sandbox');
  const target = path.join(tools.sandbox, 'readable.txt');
  fs.writeFileSync(target, 'read me', 'utf8');
  const runner = new AgentToolRunner({
    fileTools: tools.fileTools,
    allowedActions: READ_ONLY_ACTIONS
  });

  const context = describeToolContext(runner);
  assert.match(context, /fs\.read/);
  assert.doesNotMatch(context, /fs\.write/);

  const read = await runner.execute({ action: 'fs.read', args: { path: target } }, {});
  assert.equal(read.ok, true);
  assert.equal(read.content, 'read me');

  const write = await runner.execute({
    action: 'fs.write',
    args: { path: path.join(tools.sandbox, 'blocked.txt'), content: 'x' }
  }, {});
  assert.equal(write.ok, false);
  assert.equal(write.code, 'operation_not_enabled');
  assert.equal(fs.existsSync(path.join(tools.sandbox, 'blocked.txt')), false);
});

test('orchestrator executes a requested file tool before final answer', async () => {
  const tools = createFileTools('scoped');
  const teamFile = path.join(tempDir('ma-agent-team-'), 'team.json');
  const store = new TeamStore(teamFile);
  const target = path.join(tools.sandbox, 'generated.md');
  const events = [];
  let modelCalls = 0;

  const orchestrator = new TeamOrchestrator({
    store,
    fileTools: tools.fileTools,
    getConfig: () => ({ apiKey: 'test-key', model: 'test-model' }),
    streamChatImpl: async (_config, request, handlers) => {
      modelCalls += 1;
      const messages = request.messages;
      const hasObservation = messages.some(message => String(message.content).includes('工具执行结果'));

      let content;
      if (!hasObservation) {
        content = `<<<MA_TOOL_CALL
{"action":"fs.write","args":{"path":${JSON.stringify(target)},"content":"# 生成结果\\nOK"}}
MA_TOOL_CALL_END>>>`;
      } else if (messages[0].content.includes('综合各成员结果')) {
        content = '最终汇总：文件已生成。';
      } else {
        content = '文件已写入并校验完成。';
      }

      handlers?.onDelta?.(content, content);
      return { content };
    }
  });

  const result = await orchestrator.start(
    { groupId: 'group-default', text: '在沙箱生成一个 Markdown 文件' },
    (type, payload) => events.push({ type, payload }),
    { targetAgentId: 'agent-engineer' }
  );

  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), '# 生成结果\nOK');

  const run = store.snapshot().runs[0];
  assert.equal(run.status, 'completed');
  assert.equal(run.steps[0].toolCalls.length, 1);
  assert.equal(run.steps[0].toolCalls[0].action, 'fs.write');
  assert.equal(run.steps[0].toolCalls[0].status, 'completed');
  assert.ok(events.some(event => event.type === 'tool-started'));
  assert.ok(events.some(event => event.type === 'tool-completed'));

  const assistantMessage = store.listMessages('group-default').find(message => message.kind === 'agent-result');
  assert.match(assistantMessage.content, /文件已写入/);
  assert.doesNotMatch(assistantMessage.content, /MA_TOOL_CALL/);
  assert.ok(modelCalls >= 3);
});

test('同一步骤只接受一条在途追问，不同步骤可并发且沿用各自的请求前缀', async () => {
  const store = new TeamStore(path.join(tempDir('ma-thread-isolation-'), 'team.json'));
  const groupId = 'group-default';
  const agentId = 'agent-engineer';
  const runId = 'review';
  store.data.runs.push({ id: runId, groupId, steps: [
    { index: 1, agentId, task: '核对用例' }, { index: 0, agentId, task: '整理报告' }
  ] });
  const requests = [];
  const firstReply = Promise.withResolvers();
  const orchestrator = new TeamOrchestrator({
    store,
    getConfig: () => ({ apiKey: 'offline', model: 'test-model' }),
    streamChatImpl: async (_config, request) => {
      requests.push(request.messages);
      if (requests.length === 1) await firstReply.promise;
      return { content: '已核实' };
    }
  });
  const ask = (stepIndex, text, threadKey) => orchestrator.chatWithAgent({ groupId, agentId, runId, stepIndex, threadKey, text });
  const pending = ask(0, '说明报告结构');
  assert.equal(orchestrator.isThreadActive('review:0'), true);
  assert.match((await ask(0, '重复发送')).error, /正在回复/);
  assert.match((await ask(1, '错误线程', 'review:0')).error, /不匹配/);
  assert.equal((await ask(1, '用例清单')).ok, true);
  firstReply.resolve();
  assert.equal((await pending).ok, true);
  assert.equal(orchestrator.isThreadActive('review:0'), false);
  assert.equal((await ask(0, '继续补充报告')).ok, true);
  assert.equal(requests.length, 3);
  assert.match(requests[0][1].content, /整理报告/);
  assert.match(requests[1][1].content, /核对用例/);
  assert.deepEqual(requests[2].slice(0, requests[0].length), requests[0]);
  assert.doesNotMatch(JSON.stringify(requests[2]), /用例清单|核对用例/);
  assert.equal(store.listMessages(groupId).length, 6);
});

test('成员追问在请求准备阶段异常后释放线程，可再次请求', async () => {
  const store = new TeamStore(path.join(tempDir('ma-thread-release-'), 'team.json'));
  const orchestrator = new TeamOrchestrator({
    store,
    getConfig: () => ({ apiKey: 'offline', model: 'test-model' }),
    streamChatImpl: async () => ({ content: '完成' })
  });
  const input = { groupId: 'group-default', agentId: 'agent-engineer', threadKey: 'resume', text: '检查进度' };
  await assert.rejects(orchestrator.chatWithAgent(input, () => { throw new Error('窗口已关闭'); }), /窗口已关闭/);
  assert.equal(orchestrator.isThreadActive('resume'), false);
  assert.equal((await orchestrator.chatWithAgent(input)).ok, true);
});

test('agent follow-up chat also executes file tools before saving final reply', async () => {
  const tools = createFileTools('scoped');
  const teamFile = path.join(tempDir('ma-agent-followup-'), 'team.json');
  const store = new TeamStore(teamFile);
  const target = path.join(tools.sandbox, 'followup.txt');
  const deltas = [];
  const activities = [];
  let modelCalls = 0;

  const orchestrator = new TeamOrchestrator({
    store,
    fileTools: tools.fileTools,
    getConfig: () => ({ apiKey: 'test-key', model: 'test-model' }),
    streamChatImpl: async (_config, request, handlers) => {
      modelCalls += 1;
      const hasObservation = request.messages.some(message =>
        String(message.content).includes('工具执行结果')
      );
      const content = hasObservation
        ? '追问中的文件已写入。'
        : `<<<MA_TOOL_CALL
{"action":"fs.write","args":{"path":${JSON.stringify(target)},"content":"follow-up ok"}}
MA_TOOL_CALL_END>>>`;
      handlers?.onDelta?.(content, content);
      return { content };
    }
  });

  const result = await orchestrator.chatWithAgent({
    groupId: 'group-default',
    agentId: 'agent-engineer',
    text: '请直接写一个文件',
    threadKey: 'test-followup-thread'
  }, (_type, payload) => {
    if (_type === 'agent-message-delta') deltas.push(payload.content);
    if (_type === 'agent-message-activity') activities.push(payload);
  });

  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'follow-up ok');
  assert.match(result.content, /文件已写入/);
  assert.doesNotMatch(result.content, /MA_TOOL_CALL/);
  assert.ok(modelCalls >= 2);
  assert.ok(deltas.some(text => String(text).includes('已完成工具操作')));
  assert.ok(activities.some(event => event.threadKey === 'test-followup-thread' && event.phase === 'tool-started'));
  assert.ok(activities.some(event => event.phase === 'tool-completed' && String(event.label).includes('写入文件')));
  assert.ok(activities.some(event => event.phase === 'model-synthesis'));

  const saved = store.listMessages('group-default')
    .filter(message => message.threadKey === 'test-followup-thread')
    .at(-1);
  assert.equal(saved.kind, 'agent-direct-result');
});

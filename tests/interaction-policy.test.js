'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { AgentToolRunner, READ_ONLY_ACTIONS, extractToolAction } = require('../src/main/permissions/agent-tool-runner');
const { FileTools } = require('../src/main/permissions/file-tools');
const { CommandTools } = require('../src/main/permissions/command-tools');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { identifyDirectory, verifyWorkspace } = require('../src/main/services/project-workspace');
const { actionKey, recoveryMode } = require('../src/main/services/craft-checkpoint');
const { summarizeCompletedRound } = require('../src/main/services/tool-context');
const { builtinQuery } = require('../src/main/permissions/command-policy');

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-auto-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = new PermissionStore(path.join(root, 'policy.json'));
  const permissions = new PermissionService({
    store, sandboxDir: path.join(root, 'sandbox'), homeDir: root, requestTimeoutMs: 2000
  });
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir);
  const workspace = await identifyDirectory(dir);
  const fileTools = new FileTools({ permissions });
  const commandTools = new CommandTools({ permissions, spawnImpl: () => assert.fail('不应启动子进程') });
  const runner = new AgentToolRunner({ fileTools, commandTools, workspace });
  return { store, permissions, workspace, dir, runner, fileTools };
}

test('自动档仅在绑定项目内放开普通读写，子目录只读和越界限制优先', async t => {
  const { store, permissions, workspace, dir, runner } = await setup(t);
  await assert.rejects(verifyWorkspace(workspace, permissions), { code: 'workspace_unauthorized' });
  store.setLevel('auto');
  assert.equal(new PermissionStore(store.filePath).get().level, 'auto');
  assert.equal(await verifyWorkspace(workspace, permissions), 'write');
  assert.equal(permissions.check({ targetPath: dir }).allowed, false);
  const write = (name, content) => runner.execute({ action: 'fs.write', args: { path: name, content } });
  assert.equal((await write('src/a.md', '一段内容')).ok, true);
  assert.equal((await write('src/a.md', '已有内容')).ok, true);
  assert.equal((await write('../outside', '内容')).code, 'workspace_outside');
  store.addFolder({ path: path.join(dir, 'src'), access: 'read' });
  assert.equal((await write('src/a.md', '只读不可覆盖')).code, 'workspace_readonly');
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.md'), 'utf8'), '已有内容');
});

test('自动模式清空文件或访问敏感内容均须单次确认，拒绝后不写盘', async t => {
  const { store, permissions, dir, runner } = await setup(t);
  store.setLevel('auto');
  fs.writeFileSync(path.join(dir, 'report'), '保留我的内容');
  const requests = [];
  permissions.on('request', request => {
    requests.push(request);
    permissions.resolveHead(request.id, { approved: false });
  });
  for (const [name, content] of [['report', ' '], ['.env.local', 'example'], ['.git/hooks/pre-commit', 'x']]) {
    const result = await runner.execute({ action: 'fs.write', args: { path: name, content } });
    assert.equal(result.code, 'user_denied');
  }
  assert.equal(requests.length, 3);
  assert.ok(requests.every(r => r.risk === 'high' && !r.allowRun && !r.allowSession));
  assert.equal(fs.readFileSync(path.join(dir, 'report'), 'utf8'), '保留我的内容');
  assert.ok(!fs.existsSync(path.join(dir, '.env.local')));
});

test('自动模式基础查询不启动 shell，复合命令、网络及未知脚本逐次确认，禁止执行优先', async t => {
  const { store, permissions, runner, workspace } = await setup(t);
  store.setLevel('auto');
  const execute = command => runner.execute({ action: 'shell.exec', args: { command } }, { runId: 'r' });
  assert.equal((await execute('pwd')).stdout, workspace.path);
  assert.equal((await execute('dir')).permissionCode, 'auto_query');
  permissions.rememberRunGrant({ runId: 'r', scope: 'command-normal' });
  const requests = [];
  permissions.on('request', r => {
    requests.push(r);
    permissions.resolveHead(r.id, { approved: false });
  });
  for (const command of ['dir && del a', 'pwd\nwhoami', 'npm install', 'npm test', 'git push', 'Remove-Item note']) {
    assert.equal((await execute(command)).code, 'user_denied');
  }
  assert.equal(requests.length, 6);
  assert.equal(requests.at(-1).risk, 'high');
  assert.ok(requests.every(r => !r.allowSession && !r.allowRun));
  store.setToolPolicies({ commandAccess: 'deny' });
  assert.equal((await execute('pwd')).code, 'commands_disabled');
});

test('常用文件命令及脚本清单通过内置读取完成，不创建外部进程', async t => {
  const { store, permissions, dir, runner } = await setup(t);
  store.setLevel('auto');
  const subdir = path.join(dir, '工具 文件');
  fs.mkdirSync(subdir);
  fs.writeFileSync(path.join(subdir, 'note.md'), '第一行\r\n第二行\r\n末尾\r\n');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }));
  const inputs = [
    ['ls "工具 文件"', 'note.md'],
    ['Get-ChildItem "工具 文件"', 'note.md'],
    ['Get-Content "工具 文件/note.md" -TotalCount 1', '第一行'],
    ['Get-Content "工具 文件/note.md" -Tail 1', '末尾'],
    ['head -n 2 "工具 文件/note.md"', '第一行\n第二行'],
    ['tail -n 2 "工具 文件/note.md"', '第二行\n末尾'],
    ['cat "工具 文件/note.md"', '第一行\r\n第二行\r\n末尾\r\n'],
    ['npm pkg get scripts', '{\n  "test": "node --test"\n}']
  ];
  permissions.on('request', () => assert.fail('普通查询不应触发确认'));
  for (const [command, output] of inputs) {
    const result = await runner.execute({ action: 'shell.exec', args: { command } });
    assert.equal(result.permissionCode, 'auto_query', command);
    assert.equal(result.stdout, output);
    const summary = summarizeCompletedRound({ record: { action: 'shell.exec', status: 'completed', observation: result } }, 0);
    assert.equal(summary.mayHaveSideEffects, undefined);
    assert.equal(summary.validation, undefined);
  }
});

test('内置查询不解释拼接、重定向、通配符、选项或越界路径，脚本需逐次确认', async t => {
  const { store, permissions, runner } = await setup(t);
  store.setLevel('auto');
  const requests = [];
  permissions.on('request', r => {
    requests.push(r);
    permissions.resolveHead(r.id, { approved: false });
  });
  const cases = ['cat ../outside', 'cat C:\\example.txt', 'ls src > out.txt', 'head -n 0 a.js',
    'cat .env | type', 'Get-Content *.txt', 'rg -n -F "test" --pre', 'npm pkg get scripts && npm test',
    'npm pkg set name=demo', 'npm test', 'npm run build', 'rg --files --hidden', 'dir\nwhoami'];
  for (const command of cases) {
    assert.equal(builtinQuery(command), null, command);
    assert.equal((await runner.execute({ action: 'shell.exec', args: { command } })).code, 'user_denied');
  }
  assert.equal(requests.length, cases.length);
  assert.ok(requests.every(r => r.kind === 'command' && !r.allowRun && !r.allowSession));
});

test('内置文本查询继承敏感文件审批，拒绝后不改用外部命令', async t => {
  const { store, permissions, dir, runner } = await setup(t);
  store.setLevel('auto');
  const requests = [];
  permissions.on('request', r => {
    requests.push(r);
    permissions.resolveHead(r.id, { approved: false });
  });
  for (const name of ['.env.local', 'credentials.json', 'id_ecdsa', 'private.p12']) {
    fs.writeFileSync(path.join(dir, name), '只用于隔离验收');
    const result = await runner.execute({ action: 'shell.exec', args: { command: 'cat ' + name } });
    assert.equal(result.code, 'user_denied');
    assert.equal(result.stdout, undefined);
  }
  assert.equal(requests.length, 4);
  assert.ok(requests.every(r => r.kind === 'file' && r.risk === 'high' && !r.allowRun && !r.allowSession));
});

test('只读搜索精确匹配正文及行号，跳过凭据、依赖、构建和二进制文件', async t => {
  const { store, permissions, dir, runner, fileTools, workspace } = await setup(t);
  store.setLevel('auto');
  const marker = '查找[1]';
  for (const name of ['src', 'node_modules', 'dist', '.private']) {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, 'index.ts'), '查找1\nconst value = "查找[1]";');
  }
  fs.writeFileSync(path.join(dir, 'credentials.json'), marker);
  fs.writeFileSync(path.join(dir, 'image.txt'), '\0' + marker);
  fs.writeFileSync(path.join(dir, '.env'), marker);
  const requests = [];
  permissions.on('request', request => requests.push(request));
  const reader = new AgentToolRunner({ fileTools, workspace: { ...workspace, access: 'read' }, allowedActions: READ_ONLY_ACTIONS });
  const search = { action: 'fs.search', args: { path: '.', query: marker } };
  assert.match(reader.describeContext(), /fs\.search/);
  const result = await reader.execute(search);
  assert.equal(result.content, path.join('src', 'index.ts') + ':2:const value = "查找[1]";');
  assert.equal(result.limited, false);
  assert.equal((await reader.execute({ action: 'fs.search', args: { path: 'src' } })).content, 'index.ts');
  const command = await runner.execute({ action: 'shell.exec', args: { command: 'rg -n -F const src' } });
  assert.equal(command.stdout, 'index.ts:2:const value = "查找[1]";');
  assert.equal(command.permissionCode, 'auto_query');
  assert.equal((await runner.execute({ action: 'shell.exec', args: { command: 'rg --files src' } })).stdout, 'index.ts');
  assert.equal(requests.length, 0);
  assert.notEqual(actionKey(search, dir), actionKey({ action: search.action, args: { path: '.', query: '另一个词' } }, dir));
  assert.equal(recoveryMode({ pending: { action: search.action } }), 'resume');
});

test('项目搜索拒绝目录联接、硬链接、目录越界，扫描范围和返回结果有界', async t => {
  const { store, dir, runner } = await setup(t);
  store.setLevel('auto');
  const outside = path.join(dir, '..', 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'private.md'), '绝不能返回');
  fs.linkSync(path.join(outside, 'private.md'), path.join(dir, 'linked.md'));
  fs.symlinkSync(outside, path.join(dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const search = (name, query) => runner.execute({ action: 'fs.search', args: { path: name, query } });
  assert.equal((await search('.', '返回')).content, '');
  assert.equal((await search('alias', '返回')).code, 'workspace_outside');
  assert.equal((await search('../outside', '返回')).code, 'workspace_outside');
  assert.equal((await runner.execute({ action: 'shell.exec', args: { command: 'cat linked.md' } })).code, 'protected_link');
  assert.equal((await runner.execute({ action: 'shell.exec', args: { command: 'cat alias/private.md' } })).code, 'workspace_outside');
  fs.writeFileSync(path.join(dir, 'matches.md'), '命中\n'.repeat(500));
  const result = await search('.', '命中');
  assert.equal(result.limited, true);
  assert.equal(result.content.split('\n').length, 100);
});

test('项目搜索在扫描过程中响应取消，不退回外部命令或返回部分内容', async t => {
  const { store, dir, permissions, runner } = await setup(t);
  store.setLevel('auto');
  fs.writeFileSync(path.join(dir, 'readme.md'), '取消后不应返回');
  const controller = new AbortController();
  const authorize = permissions.authorize.bind(permissions);
  permissions.authorize = async input => {
    const decision = await authorize(input);
    if (input.operation === 'read') controller.abort();
    return decision;
  };
  const toolRunner = runner;
  await assert.rejects(runToolChat({
    messages: [{ role: 'user', content: '查找说明' }], signal: controller.signal, toolRunner,
    callModel: async () => ({ content: '<<<MA_TOOL_CALL\n{"action":"fs.search","args":{"path":".","query":"取消"}}\nMA_TOOL_CALL_END>>>' })
  }), { code: 'CHAT_ABORTED' });
  assert.deepEqual(permissions.pendingSnapshot().requests, []);
});

test('等待单次命令授权时关闭命令权限，不得启动已批准的子进程', async t => {
  const { store, permissions, runner } = await setup(t);
  store.setLevel('auto');
  permissions.once('request', request => {
    store.setToolPolicies({ commandAccess: 'deny' });
    permissions.resolveHead(request.id, { approved: true });
  });
  const result = await runner.execute({ action: 'shell.exec', args: { command: 'npm test' } });
  assert.equal(result.code, 'commands_disabled');
});

test('自动模式 MCP 仅放行声明只读且无变更及外部访问标记的调用', async t => {
  const { store, permissions } = await setup(t);
  store.setLevel('auto');
  const call = flags => permissions.authorizeMcpTool({ serverId: 's', toolName: 'query', readOnlyHint: true, ...flags });
  assert.equal((await call()).code, 'mcp_readonly_policy');
  permissions.on('request', r => {
    assert.equal(r.allowSession, false);
    permissions.resolveHead(r.id, { approved: false });
  });
  for (const flags of [{ destructive: true }, { openWorld: true }, { readOnlyHint: false }]) {
    await assert.rejects(call(flags), { code: 'user_denied' });
  }
});

const args = { question: '交付格式？', options: ['文档', '表格'] };
const requestText = args => '<<<MA_TOOL_CALL\n' + JSON.stringify({ action: 'user.ask', args }) + '\nMA_TOOL_CALL_END>>>';

function askTeam(permissions, subject, runId = 'run', signal) {
  return permissions.askUser({ ...args, subject }, { teamQuestion: '编辑', runId, conversationId: '组' }, signal);
}

test('团队合并提问整组校验通过才分发，混合选择与自定义回答只刷新一次', async t => {
  const { permissions } = await setup(t);
  const replies = Promise.all([askTeam(permissions, '正文'), askTeam(permissions, '附录')]);
  const before = permissions.pendingSnapshot();
  const [a, b] = before.requests;
  assert.equal(before.questionCount, 2);
  const first = { id: a.id, choice: 1 };
  const second = { id: b.id, answer: '  按宽度排版  ' };
  const send = items => permissions.resolveHead(a.id, { approved: true, replies: items });
  for (const items of [null, [], [first], [second, first], [first, first], [first, null],
    [first, { ...second, answer: ' ' }], [first, { ...second, choice: 0 }], [first, { id: b.id, choice: 7 }]]) {
    assert.equal(send(items).ok, false);
    assert.deepEqual(permissions.pendingSnapshot(), before);
  }
  assert.equal(send([first, second]).ok, true);
  assert.deepEqual(await replies, [
    { ok: true, subject: '正文', question: args.question, answer: '表格' },
    { ok: true, subject: '附录', question: args.question, answer: '按宽度排版' }
  ]);
  assert.equal(send([first, second]).ok, false);
  assert.equal(permissions.pendingSnapshot().revision, before.revision + 1);
  assert.equal(permissions.pendingSnapshot().requests.length, 0);
  assert.equal(permissions.runGrants.size + permissions.sessionGrants.size, 0);
});

test('团队合并提问遵守队首顺序，遇到操作授权、普通问题或不同任务立即分隔', async t => {
  const { permissions } = await setup(t);
  const context = { runId: 'run', conversationId: '组' };
  const pending = Promise.allSettled([
    askTeam(permissions, '正文'),
    permissions.requestConfirmation({ operation: 'write', targetPath: 'test', reason: '独立授权' }, context),
    askTeam(permissions, '附录'),
    permissions.askUser(args, context),
    askTeam(permissions, '结论'),
    askTeam(permissions, '封面', 'other'),
    askTeam(permissions, '目录', 'other')
  ]);
  const { requests } = permissions.pendingSnapshot();
  for (const [i, item] of requests.slice(0, 5).entries()) {
    assert.equal(permissions.pendingSnapshot().questionCount, undefined);
    const replies = requests.slice(i, i + 2).map(({ id }) => ({ id, choice: 0 }));
    assert.equal(permissions.resolveHead(item.id, { approved: true, replies }).ok, false);
    assert.equal(permissions.resolveHead(item.id, { approved: false }).ok, true);
  }
  const last = permissions.pendingSnapshot();
  assert.equal(last.questionCount, 2);
  const replies = last.requests.map(({ id }) => ({ id }));
  assert.equal(permissions.resolveHead(replies[0].id, { approved: false, replies }).ok, true);
  assert.ok((await pending).every(r => r.status === 'rejected' && r.reason.code === 'user_denied'));
  assert.equal(permissions.runGrants.size + permissions.sessionGrants.size, 0);
});

test('团队合并提问新增或撤销问题时拒收旧回执，剩余问题不串答', async t => {
  const { permissions } = await setup(t);
  const controller = new AbortController();
  const first = askTeam(permissions, '正文');
  const second = askTeam(permissions, '附录', 'run', controller.signal);
  const replies = permissions.pendingSnapshot().requests.map(({ id }) => ({ id, choice: 0 }));
  const third = askTeam(permissions, '结论');
  const send = () => permissions.resolveHead(replies[0].id, { approved: true, replies });
  assert.equal(send().ok, false);
  controller.abort();
  await assert.rejects(second, { code: 'canceled' });
  assert.equal(send().ok, false);
  const current = permissions.pendingSnapshot();
  assert.deepEqual(current.requests.map(r => r.subject), ['正文', '结论']);
  assert.equal(permissions.resolveHead(replies[0].id, {
    approved: true, replies: current.requests.map(({ id }, choice) => ({ id, choice }))
  }).ok, true);
  assert.equal((await first).answer, '文档');
  assert.equal((await third).answer, '表格');
});

test('团队合并提问有一项过期时保留其余待回答项', async t => {
  const { permissions } = await setup(t);
  const a = askTeam(permissions, '正文');
  const b = askTeam(permissions, '附录');
  const replies = permissions.pendingSnapshot().requests.map(({ id }) => ({ id, choice: 1 }));
  permissions.pendingRequests.get(replies[1].id).request.expiresAt = new Date(0).toISOString();
  assert.equal(permissions.resolveHead(replies[0].id, { approved: true, replies }).ok, false);
  await assert.rejects(b, { code: 'confirmation_timeout' });
  assert.deepEqual(permissions.pendingSnapshot().requests.map(r => r.id), [replies[0].id]);
  assert.ok(permissions.resolveHead(replies[0].id, { approved: true, choice: 0 }).ok);
  assert.equal((await a).answer, '文档');
});

test('主循环通过弹窗收集回答，下一轮及恢复摘要携带决定，选择不授予权限', async t => {
  const { permissions, fileTools } = await setup(t);
  const runner = new AgentToolRunner({ fileTools, allowedActions: READ_ONLY_ACTIONS });
  assert.match(runner.describeContext(), /user\.ask/);
  permissions.once('request', request => {
    assert.equal(request.kind, 'question');
    assert.deepEqual(request.options, args.options);
    for (const invalid of [{ choice: -1 }, { answer: ' ' }, { choice: 0, answer: 'x' }, { approved: true }]) {
      assert.equal(permissions.resolveHead(request.id, { approved: true, ...invalid }).ok, false);
    }
    assert.ok(permissions.resolveHead(request.id, { approved: true, choice: 1, remember: 'run' }).ok);
  });
  let finished;
  const result = await runToolChat({
    messages: [{ role: 'user', content: '整理分析报告' }], toolRunner: runner, executeContext: { runId: 'r' },
    onCheckpoint(event) { if (event.finished) finished = event.finished; },
    async callModel({ modelRound, messages }) {
      if (modelRound) assert.match(messages.at(-1).content, /"answer": "表格"/);
      return { content: modelRound ? '交付表格' : requestText(args), status: 'completed', complete: true };
    }
  });
  assert.equal(result.content, '交付表格');
  assert.deepEqual(finished.summary.decision, { question: args.question, answer: '表格' });
  assert.equal(finished.summary.mayHaveSideEffects, undefined);
  assert.equal(permissions.runGrants.size + permissions.sessionGrants.size, 0);
  assert.deepEqual(permissions.pendingSnapshot().requests, []);
});

test('用户提问拒绝非法选项，支持自定义回答，取消后旧弹窗不可提交', async t => {
  const { permissions, runner } = await setup(t);
  for (const options of [['甲'], ['甲', ' 甲'], ['乙', 1], ['甲', '乙', '丙', '丁', '戊', '己']]) {
    assert.ok(extractToolAction(requestText({ ...args, options })).invalid);
  }
  const ask = signal => runner.execute({ action: 'user.ask', args }, {}, signal);
  const first = ask();
  const [request] = permissions.pendingSnapshot().requests;
  permissions.resolveHead(request.id, { approved: true, answer: ' 演示稿 ', remember: 'session' });
  assert.equal((await first).answer, '演示稿');
  assert.equal(permissions.sessionGrants.size, 0);
  const controller = new AbortController();
  const next = ask(controller.signal);
  const [removed] = permissions.pendingSnapshot().requests;
  controller.abort();
  assert.equal((await next).code, 'canceled');
  assert.equal(permissions.resolveHead(removed.id, { approved: true, choice: 0 }).ok, false);
  const fileApproval = permissions.requestDecision({ operation: 'write', targetPath: 'report.txt' });
  const [file] = permissions.pendingSnapshot().requests;
  assert.equal(permissions.resolveHead(file.id, { approved: true, answer: '继续' }).ok, false);
  permissions.resolveHead(file.id, { approved: false });
  await assert.rejects(fileApproval, { code: 'user_denied' });
});

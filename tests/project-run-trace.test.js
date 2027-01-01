const test = require('node:test');
const assert = require('node:assert/strict');
const {
  artifactFromTool,
  readTrace,
  tracePatch,
  createContextSnapshot,
  createProjectRun,
  startModelStep,
  startToolStep,
  completeToolStep,
  finishProjectRun
} = require('../src/main/services/project-run-trace');

test('产物 ID 区分长目录中不同文件和子目录，重复写入保持稳定', () => {
  const root = 'workspace/项目/稳定性/测试数据/';
  const id = (action, name) => artifactFromTool(action, { path: root + name }).id;
  assert.notEqual(id('fs.write', 'a.ts'), id('fs.write', 'b.ts'));
  assert.notEqual(id('fs.mkdir', 'src'), id('fs.mkdir', 'tests'));
  assert.equal(id('fs.write', 'a.ts'), id('fs.write', 'a.ts'));
});

test('轨迹摘要不携带命令、错误正文或工具返回，展开 MCP 步骤也不发送参数预览', () => {
  const run = createProjectRun({ requestId: 'trace', context: {} });
  const command = { action: 'shell.exec', args: { command: 'private-command' } };
  startToolStep(run, command, { label: '执行命令：private-command' });
  completeToolStep(run, command, { ok: false, error: 'private-error', stderr: 'private-stderr' });
  const call = { action: 'mcp.call', args: { server: 'local', tool: 'check', arguments: { value: 'private-input' } } };
  startToolStep(run, call);
  completeToolStep(run, call, { ok: true, text: 'private-output' });
  const summaries = readTrace(run);
  assert.deepEqual(summaries.map(step => step.status), ['failed', 'completed']);
  assert.doesNotMatch(JSON.stringify([summaries, tracePatch(run, 'run-updated')]), /private-/);
  assert.equal(readTrace(run, summaries[0].id).error, 'private-error');
  const detail = readTrace(run, summaries[1].id);
  assert.deepEqual(detail.args, { server: 'local', tool: 'check' });
  assert.equal(detail.observation.text, 'private-output');
  assert.doesNotMatch(JSON.stringify(run.steps[1]), /private-input/);
});

test('新工具轨迹在保存前隐藏命令凭据、请求头、错误与输出，不修改执行输入', () => {
  const run = createProjectRun();
  const command = 'curl -H "Authorization: Bearer demo-header" https://user:demo-url@host/path?token=demo-query&n=2'
    + ' --api-key "demo-flag with space" --password=demo-password --verbose';
  const action = { action: 'shell.exec', args: { command, cwd: '/work' } };
  const observation = { ok: false, command, exitCode: 1, code: 'EFAIL',
    error: 'HTTP 403\nCookie: sid=demo-cookie; session=demo-more\n请求失败',
    stderr: 'OPENAI_API_KEY=demo-env\n{"clientSecret":"demo-json","nested":{"password":"demo-nested"}}\n重试结束' };
  const original = structuredClone({ action, observation });
  const step = startToolStep(run, action, { label: command, outputPreview: 'Authorization: Basic demo-basic' });
  completeToolStep(run, action, observation);
  const detail = readTrace(run, step.id);
  assert.doesNotMatch(JSON.stringify([run, detail]), /demo-|with space/);
  assert.match(detail.args.command, /host\/path\?token=.*&n=2.*--verbose/);
  assert.match(detail.error, /HTTP 403.*请求失败/s);
  assert.match(detail.observation.stderr, /重试结束/);
  assert.equal(detail.observation.exitCode, 1);
  assert.deepEqual({ action, observation }, original);
});

test('历史详情只取允许的字段，屏蔽凭据文件和截断的私钥，不改动原记录', () => {
  const run = { steps: [
    { id: 'legacy', type: 'tool', action: 'fs.read', args: { path: 'C:\\repo\\.env.local', raw: 'demo-extra' },
      observation: { content: 'opaque demo-content', debug: 'demo-debug', code: { value: 'demo-object' } } },
    { id: 'key', type: 'tool', action: 'fs.read', args: { path: 'log.txt' },
      observation: { content: 'before\n-----BEGIN OPENSSH PRIVATE KEY-----\ndemo-key' } },
    { id: 'cmd', type: 'tool', action: 'shell.exec', args: { command: 'npm test --token demo-legacy', env: { key: 'demo-extra' } },
      outputPreview: 'sk-proj-demo-secret123', error: 'proxy: https://user:demo-pass@example.org/',
      observation: { stdout: 'x-api-key: demo-value\nTests passed', cookies: 'demo-raw' } },
    { id: 'mcp', type: 'tool', action: 'mcp.call', args: { server: 'local', tool: 'check', argumentsPreview: 'demo-input' },
      observation: { text: '{"access_token": "demo-result"}' } }
  ] };
  const original = structuredClone(run);
  const details = run.steps.map(step => readTrace(run, step.id));
  assert.doesNotMatch(JSON.stringify(details), /demo-|opaque/);
  assert.match(details[0].args.path, /\.env.local/);
  assert.match(details[1].observation.content, /before/);
  assert.match(details[2].observation.stdout, /Tests passed/);
  assert.deepEqual(run, original);
});

test('工具预览隐藏转义和嵌套的凭据值，重复读取不会重新暴露', () => {
  const samples = [
    JSON.stringify({ nested: { token: { value: 'demo-object' } } }),
    JSON.stringify({ event: JSON.stringify({ password: 'demo-escaped value' }) }),
    'https://example.test?key=demo-query&mode=test',
    'Authorization: "Bearer demo-quoted"',
    'curl -u name:demo-user https://example.test/',
    'token: "demo-long ' + 'x'.repeat(2200),
    'AWS_SECRET_ACCESS_KEY=demo-access\n保存成功'
  ];
  for (const text of samples) {
    const run = createProjectRun();
    const action = { action: 'mcp.call', args: { server: 'local', tool: 'inspect' } };
    const step = startToolStep(run, action);
    completeToolStep(run, action, { text });
    assert.doesNotMatch(JSON.stringify(run), /demo-/);
    assert.match(step.observation.text, /已隐藏/);
    assert.equal(readTrace(run, step.id).observation.text, step.observation.text);
  }
});

test('预览先隐藏后裁剪，普通命令、计数、文件名和错误定位信息保留', () => {
  const run = createProjectRun();
  const action = { action: 'shell.exec', args: { command: 'node --test tests/token.test.js', timeoutMs: 5000 } };
  const step = startToolStep(run, action);
  completeToolStep(run, action, { stdout: 'x'.repeat(1560) + '\n--client-secret "demo-partial' + 'x'.repeat(800) });
  assert.doesNotMatch(step.observation.stdout, /demo-partial/);
  assert.equal(readTrace(run, step.id).args.command, action.args.command);
  const list = { action: 'fs.list', args: { path: 'src' } };
  const dir = startToolStep(run, list);
  completeToolStep(run, list, { items: Array.from({ length: 24 }, () => ({ name: 'secret.ts', size: 12 })) });
  const detail = readTrace(run, dir.id);
  assert.equal(detail.observation.itemCount, 24);
  assert.equal(detail.observation.items.length, 20);
  assert.equal(detail.observation.items[0].name, 'secret.ts');
});

test('records context, tool execution and file artifacts', () => {
  const context = createContextSnapshot({
    mode: 'craft',
    history: [{ role: 'user', content: '请修改文件' }],
    attachments: [{ id: 'a1', name: '需求.txt', kind: 'text', size: 12 }],
    memories: [{ id: 'm1', content: '偏好正式交付' }],
    toolsEnabled: true,
    toolActions: ['fs.read', 'fs.write'],
    systemPrompt: '系统提示词'
  });

  assert.equal(context.historyCount, 1);
  assert.equal(context.attachmentCount, 1);
  assert.equal(context.memoryCount, 1);
  assert.deepEqual(context.toolActions, ['fs.read', 'fs.write']);

  const run = createProjectRun({
    requestId: 'run-1',
    conversationId: 'conv-1',
    assistantMessageId: 'msg-1',
    model: 'gpt-test',
    context
  });

  startModelStep(run);
  assert.equal(run.modelRounds, 1);
  assert.equal(run.steps[0].status, 'running');

  const action = { action: 'fs.write', args: { path: 'C:\\tmp\\demo.txt', content: 'hello' } };
  startToolStep(run, action, { id: 'tool-1' });
  assert.equal(run.toolRounds, 1);
  assert.equal(run.steps[1].args.bytes, 5);

  completeToolStep(run, action, {
    ok: true,
    path: 'C:\\tmp\\demo.txt',
    size: 5,
    updatedAt: '2026-12-29T00:00:00.000Z'
  }, { id: 'tool-1' });

  assert.equal(run.steps[1].status, 'completed');
  assert.equal(run.artifacts.length, 1);
  assert.equal(run.artifacts[0].type, 'file');
  assert.equal(run.artifacts[0].name, 'demo.txt');

  finishProjectRun(run, { status: 'completed', usage: { total_tokens: 99 } });
  assert.equal(run.status, 'completed');
  assert.equal(run.usage.total_tokens, 99);
  assert.ok(run.durationMs >= 0);
  assert.equal(run.steps.every(step => step.status !== 'running'), true);
});

test('records failed tool errors without creating artifacts', () => {
  const run = createProjectRun({ requestId: 'run-2', conversationId: 'conv-2', assistantMessageId: 'msg-2' });
  const action = { action: 'shell.exec', args: { command: 'bad-command' } };

  startToolStep(run, action, { id: 'tool-fail' });
  completeToolStep(run, action, {
    ok: false,
    code: 'ENOENT',
    error: '命令不存在'
  }, { id: 'tool-fail' });

  assert.equal(run.steps[0].status, 'failed');
  assert.equal(run.steps[0].code, 'ENOENT');
  assert.equal(run.artifacts.length, 0);

  finishProjectRun(run, { status: 'failed', error: '命令不存在' });
  assert.equal(run.status, 'failed');
  assert.equal(run.error, '命令不存在');
});

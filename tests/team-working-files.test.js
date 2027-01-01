'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { workingFiles } = require('../src/main/team/working-files');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { createAcceptance } = require('../src/main/team/acceptance');

const root = path.resolve(os.tmpdir(), 'ma-users', '当前成员', '财务项目');
const names = ['需求文档.md', '开发文档.md'];
const files = names.map(name => path.join(root, name));
const secret = '不可回显的业务原文';
const request = (action, file) => ({
  action, args: { path: file, ...(action === 'fs.write' && { content: secret }) }
});

test('团队工具将两份已声明文档的完整相对路径映射到项目，保留写入正文', () => {
  const scope = workingFiles(root, files);
  assert.equal(typeof scope.instructions, 'string');
  for (const [index, name] of names.entries()) {
    assert.ok(scope.instructions.includes(name));
    for (const action of ['fs.read', 'fs.write']) {
      for (const alias of [name, './' + name]) {
        const resolved = scope.resolve(request(action, alias));
        assert.ok(!resolved.invalid);
        assert.equal(resolved.action, action);
        assert.deepEqual(resolved.args, request(action, files[index]).args);
      }
    }
  }
});

test('拒绝错误用户目录中的同名文件、越级路径及非声明别名，错误不回显路径和正文', () => {
  const scope = workingFiles(root, files);
  const name = names[0];
  const outside = path.resolve(root, '..', '..', '另一位用户', '财务项目', name);
  const invalid = [
    outside, '../' + name, '临时目录/../' + name, '临时目录/' + name,
    root + '/临时目录/../' + name,
    '未登记文档.md', '伪' + name, name + '.bak', name + '/附录'
  ];
  for (const action of ['fs.read', 'fs.write']) {
    for (const target of invalid) {
      const result = scope.resolve(request(action, target));
      assert.ok(result?.invalid, action + ' ' + target);
      assert.doesNotMatch(JSON.stringify(result), /另一位用户|不可回显的业务原文/);
    }
  }
});

test('原样保留已声明绝对路径、无关绝对路径与命令，后续继续走权限检查', () => {
  const scope = workingFiles(root, files);
  const other = path.resolve(root, '..', '参考资料', '行业背景.md');
  const actions = [
    request('fs.read', files[0]), request('fs.write', files[1]),
    request('fs.read', other), request('fs.write', other),
    { action: 'shell.exec', args: { command: 'node --version', cwd: root } }
  ];
  for (const action of actions) assert.deepEqual(scope.resolve(structuredClone(action)), action);
});

test('缺少项目根目录或没有有效的项目内文件时不启用别名映射', () => {
  assert.equal(workingFiles(undefined, files), null);
  assert.equal(workingFiles('', files), null);
  assert.equal(workingFiles(root), null);
  assert.equal(workingFiles(root, null), null);
  assert.equal(workingFiles(root, []), null);
  assert.equal(workingFiles(root, [path.resolve(root + '-副本', names[0])]), null);
  assert.equal(workingFiles(root, [names[0]]), null);
});

if (process.platform === 'win32') {
  test('Windows 声明文件的绝对路径允许盘符大小写和分隔符变化，不重写原值', () => {
    const scope = workingFiles(root, files);
    const target = files[0].replaceAll('\\', '/');
    for (const drive of [target[0].toLowerCase(), target[0].toUpperCase()]) {
      const absolute = drive + target.slice(1);
      for (const action of ['fs.read', 'fs.write']) {
        assert.deepEqual(scope.resolve(request(action, absolute)), request(action, absolute));
      }
    }
  });
}

test('正式工具循环拦截用户目录错误的需求文件，修正后仅读写声明的绝对路径', async () => {
  const scope = workingFiles(root, files);
  const outside = path.resolve(root, '..', '..', '另一位用户', '财务项目', names[0]);
  const actions = [
    request('fs.read', outside),
    request('fs.read', './' + names[0]),
    request('fs.write', names[1])
  ];
  const executed = [];
  const rejected = [];
  const result = await runToolChat({
    messages: [{ role: 'system', content: scope.instructions }, { role: 'user', content: '阅读需求后编写开发文档' }],
    maxToolRounds: 3,
    resolveToolAction: scope.resolve,
    onModelActivity({ phase, reason }) {
      if (phase === 'invalid-tool') rejected.push(reason);
    },
    async callModel({ messages, modelRound }) {
      if (modelRound === 1) {
        assert.ok(messages.at(-1).content.includes('./' + names[0]));
        assert.doesNotMatch(messages.at(-1).content, /另一位用户/);
      }
      const action = actions[modelRound];
      return { content: action ? '<<<MA_TOOL_CALL\n' + JSON.stringify(action) + '\nMA_TOOL_CALL_END>>>' : '完成' };
    },
    toolRunner: {
      async execute({ action, args }) {
        executed.push({ action, args });
        return { ok: true, path: args.path, content: '需求依据' };
      }
    }
  });
  assert.equal(result.content, '完成');
  assert.equal(result.toolRounds, 3);
  assert.equal(result.toolCalls.length, 2);
  assert.equal(rejected.length, 1);
  assert.doesNotMatch(rejected[0], /另一位用户/);
  assert.deepEqual(executed, [request('fs.read', files[0]), request('fs.write', files[1])]);
});

const command = { action: 'shell.exec', args: { command: 'node --version', cwd: root, timeoutMs: 10000 } };

function commandScenario({ rework, retry = false }) {
  const scope = workingFiles(root, files, [files[1]], rework);
  const evidence = createAcceptance({ files: [files[1]], checks: [] });
  const operations = [];
  const reminders = [];
  const runner = {
    async execute({ action, args }) {
      operations.push({ action, args });
      return { ok: true, path: args.path, content: '已核对' };
    }
  };
  const turns = [command];
  if (rework) turns.push(retry ? command : request('fs.read', './' + names[1]));
  const run = () => runToolChat({
    messages: [{ role: 'system', content: scope.instructions }, { role: 'user', content: '核对开发文档。' }],
    maxToolRounds: 2,
    toolRunner: rework ? evidence.restrictRework(runner, false) : runner,
    resolveToolAction: scope.resolve,
    onModelActivity({ phase, reason }) {
      if (phase === 'invalid-tool') reminders.push(reason);
    },
    async callModel({ modelRound, messages }) {
      if (rework && modelRound === 1) assert.match(messages.at(-1).content, /未执行.*阅读文件/);
      const action = turns[modelRound];
      return { content: action ? '<<<MA_TOOL_CALL\n' + JSON.stringify(action) + '\nMA_TOOL_CALL_END>>>' : '核实完成' };
    }
  });
  return { run, operations, reminders };
}

test('文档返工首次请求未授权命令时只提醒，改读文档即可交付，未执行命令', async () => {
  const { run, operations, reminders } = commandScenario({ rework: true });
  const result = await run();
  assert.equal(result.content, '核实完成');
  assert.equal(result.toolRounds, 2);
  assert.equal(reminders.length, 1);
  assert.doesNotMatch(reminders[0], /node --version/);
  assert.deepEqual(result.toolCalls.map(call => call.action), ['fs.read']);
  assert.deepEqual(operations, [request('fs.read', files[1])]);
});

test('文档返工再次请求未授权命令时由原有返工限制强制拒绝，两次均未到执行层', async () => {
  const { run, operations, reminders } = commandScenario({ rework: true, retry: true });
  await assert.rejects(run(), { code: 'rework_blocked' });
  assert.equal(reminders.length, 1);
  assert.deepEqual(operations, []);
});

test('普通命令仍进入执行层，混合文件返工保留原有命令校验', async () => {
  const { run, operations, reminders } = commandScenario({ rework: false });
  const result = await run();
  assert.equal(result.toolRounds, 1);
  assert.equal(reminders.length, 0);
  assert.deepEqual(operations, [command]);
  const mixed = [...files, path.join(root, 'app.js')];
  const scope = workingFiles(root, mixed, mixed, true);
  assert.deepEqual(scope.resolve(structuredClone(command)), command);
});

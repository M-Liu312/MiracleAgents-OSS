'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { workingFiles } = require('../src/main/team/working-files');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { AgentToolRunner } = require('../src/main/permissions/agent-tool-runner');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { FileTools } = require('../src/main/permissions/file-tools');

const root = path.join(os.tmpdir(), 'ma-document-write', '财务项目');
const target = path.join(root, 'a.md');
const upstream = path.join(root, '需求文档.md');
const other = path.join(root, '备注.txt');
const files = [target, upstream, other];
const scope = workingFiles(root, files, [target, other]);
const header = { action: 'fs.write', args: { path: './a.md' } };
const draft = '未公开的业务正文';
const document = (body = draft, request = header, eol = '\n') => [
  '<<<MA_TOOL_CALL', JSON.stringify(request), '<<<MA_DOCUMENT', body, 'MA_DOCUMENT_END>>>', 'MA_TOOL_CALL_END>>>'
].join(eol);

function rejected(text, current = scope) {
  const result = current.parseDocument(text);
  assert.ok(result?.invalid, '未明确拦截错误文档协议');
  assert.ok(!JSON.stringify(result).includes(draft), '错误信息不得附带原文');
}

test('长 Markdown 直接保留未转义的双引号、反斜杠、Unicode、缩进和换行', () => {
  assert.match(scope.instructions, /<<<MA_DOCUMENT/);
  for (const eol of ['\n', '\r\n']) {
    const body = [
      '# 站点租赁 📡', '', '合同标记 "海外 A 组"  ', '    C:\\stations\\new\\2027',
      '```json', '{"amountMinor":37650,"currency":"EUR"}', '```', '原文中的 \\n 保留。'.repeat(600), ''
    ].join(eol);
    assert.deepEqual(scope.parseDocument(document(body, header, eol)), {
      action: 'fs.write', args: { path: target, content: body }, invalid: null
    });
  }
});

test('普通回答、说明中的示例和旧 JSON 调用不交给文档协议执行', () => {
  const legacy = JSON.stringify({ action: 'fs.write', args: { path: './a.md', content: draft } });
  for (const text of [
    draft, '请先读需求文档。', '示例：\n' + document(), '```text\n' + document() + '\n```',
    '<<<MA_TOOL_CALL\n' + legacy + '\nMA_TOOL_CALL_END>>>'
  ]) assert.equal(scope.parseDocument(text), null);
});

test('文档协议拒绝缺尾标记、嵌套、多块和调用之后的额外正文', () => {
  const valid = document();
  for (const text of [
    valid.slice(0, -1), valid.split('\nMA_DOCUMENT_END>>>')[0],
    valid.replace('MA_DOCUMENT_END>>>\n', ''), valid.replace('MA_TOOL_CALL_END>>>', ''),
    document(document()), document('<<<MA_DOCUMENT\n' + draft + '\nMA_DOCUMENT_END>>>'),
    valid + '\n' + valid, valid + '\n另外一段文字'
  ]) rejected(text);
});

test('文档头只允许 fs.write 和单一 path 参数，正文不允许为空', () => {
  for (const request of [
    { ...header, extra: true }, { ...header, action: 'fs.read' }, { ...header, action: 'shell.exec' },
    { action: 'fs.write', args: { ...header.args, content: '替换正文' } },
    { action: 'fs.write', args: { ...header.args, overwrite: true } },
    { action: 'fs.write', args: {} }
  ]) rejected(document(draft, request));
  rejected(document().replace('"path":', '"path":"./需求文档.md","path":'));
  for (const body of ['', '  \r\n\t']) rejected(document(body));
});

test('文档协议只允许本步骤明确可写的 Markdown 文件，拒绝上游、非文档和跨目录同名文件', () => {
  for (const file of [
    './需求文档.md', './备注.txt', './未声明.md', '../a.md', '子目录/../a.md',
    path.resolve(root, '..', '其他用户', 'a.md')
  ]) rejected(document(draft, { action: 'fs.write', args: { path: file } }));
  for (const current of [workingFiles(root, files), workingFiles(root, files, [other])]) {
    assert.doesNotMatch(current.instructions, /<<<MA_DOCUMENT/);
    rejected(document(), current);
  }
});

test('正式工具循环拒绝上游覆盖，修正后通过权限服务新建长文档并用旧协议逐字回读', async t => {
  const temp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ma-doc-test-')));
  const store = new PermissionStore(path.join(temp, 'permissions.json'));
  t.after(() => {
    store.finalize();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  store.setLevel('sandbox');
  const folder = path.join(temp, 'workspace');
  fs.mkdirSync(folder);
  const source = path.join(folder, '需求文档.md');
  const output = path.join(folder, 'a.md');
  fs.writeFileSync(source, '已验收需求');
  const permissions = new PermissionService({ store, sandboxDir: folder });
  const toolRunner = new AgentToolRunner({ fileTools: new FileTools({ permissions }) });
  const allowed = workingFiles(folder, [source, output], [output]);
  const body = '# 账单生成\r\n' + '字段 "currency" 保留原币。目录 D:\\测试\\项目\r\n'.repeat(200);
  const turns = [
    document(draft, { action: 'fs.write', args: { path: './需求文档.md' } }),
    document(body, header, '\r\n'),
    '<<<MA_TOOL_CALL\n{"action":"fs.read","args":{"path":"./a.md"}}\nMA_TOOL_CALL_END>>>',
    '开发文档已完成'
  ];
  const result = await runToolChat({
    messages: [{ role: 'system', content: allowed.instructions }, { role: 'user', content: '写入开发文档并回读。' }],
    toolRunner, executeContext: { fileVersions: new Map() }, maxToolRounds: 3,
    parseDocument: allowed.parseDocument, resolveToolAction: allowed.resolve,
    async callModel({ modelRound }) { return { content: turns[modelRound] }; }
  });
  assert.equal(result.content, '开发文档已完成');
  assert.equal(result.toolRounds, 3);
  assert.deepEqual(result.toolCalls.map(call => [call.action, call.path, call.status]), [
    ['fs.write', output, 'completed'], ['fs.read', output, 'completed']
  ]);
  assert.equal(result.toolCalls[0].observation.created, true);
  assert.equal(result.toolCalls[1].observation.content, body);
  assert.equal(fs.readFileSync(output, 'utf8'), body);
  assert.equal(fs.readFileSync(source, 'utf8'), '已验收需求');
});

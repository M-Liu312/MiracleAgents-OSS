'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const { createAcceptance } = require('../src/main/team/acceptance');

const file = path.join(os.tmpdir(), '客户内部资料.md');
const criteria = '审计日志与数据安全、财务报表';
const source = [
  '# 器材租赁内部方案',
  '## FR-01 审计日志',
  '### NFR-02 数据安全',
  '### FR-01 仅供内部的独有标题',
  'FR-03 财务报表。正文引用 ## FR-04 财务报表',
  '```markdown',
  '## FR-05 财务报表',
  '```',
  '~~~',
  '# NFR-06 财务报表',
  '~~~',
  '未公开的客户合同明细'.repeat(600)
].join('\r\n');

function record(files = [file]) {
  const evidence = createAcceptance({ files, checks: [] });
  const target = files[0];
  return {
    write(content = source, created = true) {
      evidence.observe({ action: 'fs.write', args: { path: target, content } }, { ok: true, path: target, created });
    },
    read(content = source, ok = true) {
      evidence.observe({ action: 'fs.read', args: { path: target } }, { ok, path: target, content });
    },
    outline: (text = criteria) => evidence.reviewOutline(text)
  };
}

test('独立加粗的需求条目计入编号，表格引用、正文和代码中的同号条目不重复', () => {
  const doc = record();
  const body = ['# 需求', '**FR-01 账套、科目与基础参数**', '__NFR-02 审计日志__',
    '### **FR-03** 数据安全', '正文引用 **FR-01 账套**', '| FR-01 | 引用 |',
    '~~~', '**FR-01 标题示例**', '~~~'].join('\n');
  doc.write(body);
  doc.read(body);
  assert.deepEqual(doc.outline(), { headings: 4, numbered: 3, unique: 3, matches: ['审计日志', '数据安全'] });
});

test('长文档标题仅汇报统计及验收词，重复编号、正文和代码示例均不虚增唯一数', () => {
  const doc = record();
  doc.write();
  doc.read();
  const outline = doc.outline();
  assert.deepEqual({ ...outline, matches: [...outline.matches].sort() }, {
    headings: 4, numbered: 3, unique: 2, matches: ['审计日志', '数据安全'].sort()
  });
  assert.doesNotMatch(JSON.stringify(outline), /客户|内部|明细|方案|FR-|财务报表/);
  assert.deepEqual(doc.outline('只核对：数据安全').matches, ['数据安全']);
  assert.deepEqual(doc.outline('财务报表').matches, []);
});

test('不同编号即使数字相同也独立统计，按验收条件重新匹配且不转发原文', () => {
  const doc = record();
  const content = '## FR-01 审计日志\n## NFR-01 数据安全';
  doc.write(content);
  doc.read(content);
  assert.deepEqual(doc.outline('审计日志'), { headings: 2, numbered: 2, unique: 2, matches: ['审计日志'] });
  assert.deepEqual(doc.outline('数据安全'), { headings: 2, numbered: 2, unique: 2, matches: ['数据安全'] });
});

test('写后未回读、失败、回读不一致及再次覆盖均不能复用已验证的标题统计', () => {
  const doc = record();
  doc.read();
  assert.equal(doc.outline(), undefined);
  doc.write();
  assert.equal(doc.outline(), undefined);
  doc.read();
  assert.ok(doc.outline());
  doc.read(source, false);
  assert.equal(doc.outline(), undefined);
  doc.read(source.slice(0, -1));
  assert.equal(doc.outline(), undefined);
  doc.read();
  assert.ok(doc.outline());
  doc.write(source, false);
  doc.read();
  assert.equal(doc.outline(), undefined);
});

test('同一步多文件、非 Markdown 文件不出具文档标题统计', () => {
  for (const files of [[file, file + '.md'], [file + '.txt']]) {
    const doc = record(files);
    doc.write();
    doc.read();
    assert.equal(doc.outline(), undefined);
  }
});

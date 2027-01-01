'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createAcceptance } = require('../src/main/team/acceptance');

const primary = { accountScope: 'local', providerId: 'offline', model: 'alpha' };
const configs = new Map([
  ['author', primary], ['same', primary],
  ['peer', { accountScope: 'other', providerId: 'external', model: 'beta' }]
]);

function recorded(content, { name = 'a.md', created = true, multiple = false, read = content } = {}) {
  const target = path.resolve(name);
  const files = multiple ? [target, path.resolve('b.md')] : [target];
  const record = createAcceptance({ files, checks: [] });
  record.observe({ action: 'fs.write', args: { content } }, { ok: true, created, path: target });
  record.observe({ action: 'fs.read' }, { ok: true, path: target, content: read });
  assert.ok(!JSON.stringify(record.snapshot()).includes(content));
  return (share, reviewers = ['peer']) => record.reviewDocument(configs, 'author', reviewers, share);
}

test('文档原文默认限定同账号同模型 4096 字符，明确布尔授权后可跨供应商至 32768 字符', () => {
  for (const length of [4096, 4097, 32768, 32769]) {
    const body = '文'.repeat(length);
    const send = recorded(body);
    assert.equal(send(undefined, ['same']), length <= 4096 ? body : undefined);
    for (const flag of [undefined, null, false, 1, 'true', {}]) assert.equal(send(flag), undefined);
    assert.equal(send(true, ['same', 'peer']), length <= 32768 ? body : undefined);
    assert.equal(send(false), undefined);
  }
});

test('文档原文授权无法扩大到覆盖、非 Markdown、多文件、不匹配、敏感路径或内容', () => {
  for (const options of [
    { created: false }, { name: 'a.md.txt' }, { multiple: true }, { read: '篡改' }, { name: '.ssh/a.md' }
  ]) assert.equal(recorded('已交付正文', options)(true), undefined);
  const sensitive = '文'.repeat(5000) + '\npassword=offline-test-secret';
  assert.equal(recorded(sensitive)(true), undefined);
});

test('文档原文授权不适用于缺失、未知或作者本人担任的复核人', () => {
  const send = recorded('已交付正文');
  for (const reviewers of [[], ['author'], ['unknown'], ['peer', 'author'], ['peer', 'unknown']]) {
    assert.equal(send(true, reviewers), undefined);
  }
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  AttachmentStore, MAX_FILE_BYTES, MAX_TEXT_BYTES, PART_BYTES
} = require('../src/main/services/attachment-store');
const { registerAttachmentImports } = require('../src/main/ipc/attachment-imports');
const { estimateMessageTokens } = require('../src/main/services/context-budget');
const { prepareProjectHistory } = require('../src/main/services/project-history');

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ma-attach-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  const store = new AttachmentStore(dir);
  async function source(name, data) {
    const file = path.join(dir, name);
    await fs.writeFile(file, data);
    return file;
  }
  return { dir, store, source };
}

test('附件导入按顺序返回，重复路径只复制一次，单文件失败不影响其他文件', async t => {
  const { dir, store, source } = await workspace(t);
  const first = await source('目录 A.txt', '材料一');
  const second = await source('报表.pdf', 'fixture');
  const events = [];
  const [a, error, b] = await store.importPaths([first, first, path.join(dir, 'missing.txt'), second], {
    onProgress: value => events.push(value)
  });
  assert.equal(a.kind, 'text');
  assert.equal(error.kind, 'error');
  assert.equal(b.kind, 'file');
  assert.equal(await store.readText(a), '材料一');
  assert.equal(events[0].total, 3);
  assert.equal(events.at(-1).index, 2);
  assert.equal(JSON.stringify(events).includes(dir), false);
  assert.equal((await fs.readdir(store.resolve('pending'))).length, 2);
  assert.deepEqual(await fs.readdir(store.resolve('.staging')), []);
});

test('取消第二份导入清理整批副本和临时文件，不影响已保存的附件和源文件', async t => {
  const { store, source } = await workspace(t);
  const first = await source('a.txt', '先前附件');
  const second = await source('big.txt', Buffer.alloc(1024 * 1024, 65));
  const saved = await store.importFile(first);
  const controller = new AbortController();
  await assert.rejects(store.importPaths([first, second], {
    signal: controller.signal,
    onProgress: ({ index }) => { if (index === 1) controller.abort(); }
  }), { code: 'CHAT_ABORTED' });
  assert.deepEqual(await fs.readdir(store.resolve('.staging')), []);
  assert.deepEqual(await fs.readdir(store.resolve('pending')), [path.basename(saved.relativePath)]);
  assert.equal((await fs.stat(second)).size, 1024 * 1024);
  assert.equal(await store.readText(saved), '先前附件');
});

test('UTF-8 跨段中文及四字节字符可逐段无损合并，发送只包含指定段和段号', async t => {
  const { store, source } = await workspace(t);
  const left = 'a'.repeat(PART_BYTES - 1) + '中';
  const middle = 'b'.repeat(PART_BYTES - 4) + '🌏';
  const right = '第三段结尾';
  const text = left + middle + right;
  const item = await store.importFile(await source('跨界.md', text));
  assert.equal(item.partCount, 3);
  assert.equal(await store.readText(item), text);
  const selection = part => store.sanitizeAttachment({ ...item, part });
  const parts = await Promise.all([1, 2, 3].map(part => store.readText(selection(part))));
  assert.deepEqual(parts, [left, middle, right]);
  const [block] = await store.buildUserContent({ attachments: [selection(3)] });
  assert.equal(block.text, '<attachment name="跨界.md" type="text" part="3/3">\n第三段结尾\n</attachment>');
  for (const part of [0, 1.5, 4, '2']) assert.throws(() => selection(part), /分段/);
});

test('并发读取同一大附件同段只读盘一次，先发会话可独立停止，后发会话仍完整收到正文', { timeout: 5000 }, async t => {
  const { store, source } = await workspace(t);
  const item = await store.importFile(await source('shared.txt', 'a'.repeat(PART_BYTES) + '选择的尾段'));
  const firstRead = Promise.withResolvers();
  const secondRead = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readPart = store.readPart.bind(store);
  const read = t.mock.method(store, 'readPart', async (...args) => {
    firstRead.resolve();
    await release.promise;
    return readPart(...args);
  });
  const cachedPart = store.cachedPart.bind(store);
  let callers = 0;
  t.mock.method(store, 'cachedPart', (...args) => {
    const result = cachedPart(...args);
    if (++callers === 2) secondRead.resolve();
    return result;
  });
  const send = (id, signal) => {
    const currentMessage = { role: 'user', id, content: id, attachments: [{ ...item, part: 2 }] };
    return prepareProjectHistory({ messages: [currentMessage], currentMessage, attachmentStore: store, signal });
  };
  const controller = new AbortController();
  const first = send('首个任务', controller.signal);
  await firstRead.promise;
  const second = send('后发任务');
  await secondRead.promise;
  controller.abort();
  try {
    assert.equal(read.mock.callCount(), 1);
    await assert.rejects(first, { code: 'CHAT_ABORTED' });
  } finally {
    release.resolve();
  }
  const result = JSON.stringify((await second).history);
  assert.match(result, /后发任务.*选择的尾段/);
  assert.doesNotMatch(result, /首个任务|aaaaa/);
  assert.equal(await store.readText({ ...item, part: 2 }), '选择的尾段');
  assert.equal(read.mock.callCount(), 1);
});

test('并发读取同一段分别检查预算，读盘错误后可重试', async t => {
  const { store, source } = await workspace(t);
  const item = await store.importFile(await source('budget.txt', '甲'.repeat(200)));
  const readPart = store.readPart.bind(store);
  const read = t.mock.method(store, 'readPart', readPart);
  read.mock.mockImplementationOnce(async () => { throw new Error('磁盘暂不可用'); });
  await assert.rejects(store.readText(item), /磁盘暂不可用/);
  const [small, large] = await Promise.allSettled([store.readText(item, null, 10), store.readText(item, null, 500)]);
  assert.equal(small.reason.code, 'CONTEXT_BUDGET_EXCEEDED');
  assert.equal(large.value, '甲'.repeat(200));
  assert.equal(read.mock.callCount(), 2);
});

test('读取期间同路径换成等长副本时拒绝迟到的旧正文，新请求读取新版本', async t => {
  const { store, source } = await workspace(t);
  const item = await store.importFile(await source('data.txt', '第一版'));
  const replacement = await source('replacement.txt', '第二版');
  const read = store.readPart.bind(store);
  t.mock.method(store, 'readPart').mock.mockImplementationOnce(async (...args) => {
    const data = await read(...args);
    const saved = store.resolve(item.relativePath);
    await fs.rename(saved, saved + '.previous');
    await fs.rename(replacement, saved);
    return data;
  });
  await assert.rejects(store.buildUserContent({ attachments: [item] }), { code: 'ATTACHMENT_CHANGED' });
  assert.equal(await store.readText(item), '第二版');
});

test('图片在读盘期间被替换时不发送旧图或仅含错误提示的消息', async t => {
  const { store, source } = await workspace(t);
  const item = await store.importFile(await source('example.png', 'image-1'));
  const original = fs.readFile;
  t.mock.method(fs, 'readFile').mock.mockImplementationOnce(async (target, options) => {
    const data = await original(target, options);
    await fs.writeFile(target, 'image-2');
    await fs.utimes(target, new Date(), new Date(Date.now() + 5000));
    return data;
  });
  await assert.rejects(store.buildUserContent({ attachments: [item] }), { code: 'ATTACHMENT_CHANGED' });
});

test('大附件触及输入预算立即停止，重复发送复用缓存，不擅自截短正文', async t => {
  const { store, source } = await workspace(t);
  const item = await store.importFile(await source('log.txt', Buffer.alloc(8 * 1024 * 1024, 97)));
  const read = t.mock.method(store, 'readPart');
  const send = () => store.buildUserContent({ content: '检查', attachments: [item] }, { maxMessageTokens: 26050 });
  await assert.rejects(send(), { code: 'CONTEXT_BUDGET_EXCEEDED' });
  assert.equal(read.mock.callCount(), 3);
  await assert.rejects(send(), { code: 'CONTEXT_BUDGET_EXCEEDED' });
  assert.equal(read.mock.callCount(), 3);
  await assert.rejects(store.readText(item, AbortSignal.abort()), { code: 'CHAT_ABORTED' });
});

test('真实多段文本恰好容纳时完整发送，少一 Token 阻止发送', async t => {
  const { store, source } = await workspace(t);
  const text = 'a'.repeat(PART_BYTES + 3) + '最后一行';
  const item = await store.importFile(await source('test.txt', text));
  const message = { content: '阅读', attachments: [item] };
  const expected = [{ type: 'text', text: `阅读\n\n<attachment name="test.txt" type="text">\n${text}\n</attachment>` }];
  const limit = estimateMessageTokens({ role: 'user', content: expected });
  assert.deepEqual(await store.buildUserContent(message, { maxMessageTokens: limit }), expected);
  await assert.rejects(store.buildUserContent(message, { maxMessageTokens: limit - 1 }), { code: 'CONTEXT_BUDGET_EXCEEDED' });
});

test('文本分段缓存受容量、过期时间、文件版本和文件可访问性约束', async t => {
  const { store, source } = await workspace(t);
  const item = await store.importFile(await source('large.csv', Buffer.alloc(PART_BYTES * 65, 65)));
  const read = t.mock.method(store, 'readPart');
  await store.readText(item);
  assert.equal(store.parts.size, 64);
  await store.readText({ ...item, part: 1 });
  assert.equal(read.mock.callCount(), 66);
  const original = Date.now();
  const clock = t.mock.method(Date, 'now', () => original + 301000);
  await store.readText({ ...item, part: 1 });
  assert.equal(read.mock.callCount(), 67);
  clock.mock.restore();
  const copy = store.resolve(item.relativePath);
  await fs.writeFile(copy, Buffer.alloc(item.size, 66));
  await fs.utimes(copy, new Date(), new Date(original + 5000));
  assert.equal(await store.readText({ ...item, part: 1 }), 'B'.repeat(PART_BYTES));
  await fs.unlink(copy);
  await assert.rejects(store.readText({ ...item, part: 1 }), { code: 'ENOENT' });
  const [block] = await store.buildUserContent({ attachments: [item] });
  assert.match(block.text, /文件已移动或不存在/);
  assert.equal(block.text.includes(copy), false);
  assert.equal(block.text.includes(item.id), false);
});

test('大于 12 MiB 的文本必须选段，只读末段。二进制和超出文本上限的文件在复制前拒绝', async t => {
  const { store, source } = await workspace(t);
  const big = await source('big.txt', '');
  await fs.truncate(big, MAX_FILE_BYTES);
  await fs.appendFile(big, '尾部');
  const item = await store.importFile(big);
  assert.ok(item.requiresPart);
  assert.throws(() => store.sanitizeAttachment(item), /分段/);
  const read = t.mock.method(store, 'readPart');
  assert.equal(await store.readText(store.sanitizeAttachment({ ...item, part: item.partCount })), '尾部');
  assert.equal(read.mock.callCount(), 1);
  await fs.truncate(big, MAX_TEXT_BYTES + 1);
  await assert.rejects(store.importFile(big), /64 MiB/);
  const pdf = await source('big.pdf', '');
  await fs.truncate(pdf, MAX_FILE_BYTES + 1);
  await assert.rejects(store.importFile(pdf), /12 MiB/);
});

test('IPC 导入仅接受原窗口取消，删除任务或销毁窗口中止，监听器及时释放', async t => {
  const { store, source } = await workspace(t);
  const file = await source('draft.txt', 'draft');
  const handlers = new Map();
  const cancelImports = registerAttachmentImports({ handle: (key, fn) => handlers.set(key, fn) },
    store, async () => ({ filePaths: [file] }));
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const pick = options => handlers.get('attachments:pick')({ sender }, { requestId: 'r', conversationId: 'c', ...options });
  const cancel = handlers.get('attachments:cancel');
  sender.send = (channel, progress) => {
    assert.equal(channel, 'attachments:progress');
    assert.equal(progress.requestId, 'r');
    assert.equal(cancel({ sender: {} }, 'r'), false);
    cancelImports('other');
    assert.equal(cancel({ sender }, 'r'), true);
  };
  assert.deepEqual(await pick(), []);
  const pending = pick();
  cancelImports('c');
  assert.deepEqual(await pending, []);
  const closing = pick();
  sender.emit('destroyed');
  assert.deepEqual(await closing, []);
  assert.equal(sender.listenerCount('destroyed'), 0);
  assert.equal(sender.listenerCount('render-process-gone'), 0);
  assert.equal(cancel({ sender }, 'r'), false);
  await assert.rejects(pick({ remaining: 0 }), /12 份/);
});

test('重启后只清理过期的导入临时文件，拒绝读取尚未提交的分段', async t => {
  const { dir, store, source } = await workspace(t);
  const item = await store.importFile(await source('keep.txt', '已保存'));
  const staging = store.resolve('.staging');
  const stale = path.join(staging, item.id + '.part');
  const fresh = path.join(staging, item.id + '.png');
  const other = path.join(staging, 'other.part');
  await Promise.all([stale, fresh, other].map(file => fs.writeFile(file, 'temp')));
  await Promise.all([stale, other].map(file => fs.utimes(file, 1, 1)));
  const restarted = new AttachmentStore(dir);
  await restarted.prepareDirectories();
  assert.deepEqual((await fs.readdir(staging)).sort(), [path.basename(fresh), 'other.part']);
  await assert.rejects(restarted.readText({ relativePath: '.staging/other.part' }), /已导入/);
  assert.equal(await restarted.readText(item), '已保存');
});

test('保存失败不留下半成品，磁盘已满和权限不足给出不同提示', async t => {
  const { store, source } = await workspace(t);
  const file = await source('失败.txt', '测试');
  for (const [code, reason] of [['ENOSPC', /磁盘空间/], ['EACCES', /权限/]]) {
    const rename = t.mock.method(fs, 'rename', async () => { throw Object.assign(new Error(), { code }); });
    const [result] = await store.importPaths([file]);
    rename.mock.restore();
    assert.match(result.error, reason);
    assert.equal(result.relativePath, undefined);
    assert.deepEqual(await fs.readdir(store.resolve('pending')), []);
    assert.deepEqual(await fs.readdir(store.resolve('.staging')), []);
  }
});

test('图片解码失败不阻断导入，生成缩略图时取消不会提交副本', async t => {
  const { dir, source } = await workspace(t);
  const file = await source('broken.png', 'invalid');
  const service = { createThumbnailFromPath: async () => { throw new Error('decoder unavailable'); } };
  const store = new AttachmentStore(dir, service);
  const saved = await store.importFile(file);
  assert.equal(saved.thumbnailDataUrl, undefined);
  assert.equal(await fs.readFile(store.resolve(saved.relativePath), 'utf8'), 'invalid');
  const controller = new AbortController();
  service.createThumbnailFromPath = async () => {
    controller.abort();
    return { isEmpty: () => true };
  };
  await assert.rejects(store.importPaths([file], { signal: controller.signal }), { code: 'CHAT_ABORTED' });
  assert.deepEqual(await fs.readdir(store.resolve('.staging')), []);
  assert.deepEqual(await fs.readdir(store.resolve('pending')), [path.basename(saved.relativePath)]);
});

test('缩略图迟迟不返回时取消立即清理当前批次，迟到的回调不提交图片', { timeout: 5000 }, async t => {
  const { dir, source } = await workspace(t);
  const started = Promise.withResolvers();
  const preview = Promise.withResolvers();
  const store = new AttachmentStore(dir, {
    createThumbnailFromPath() {
      started.resolve();
      return preview.promise;
    }
  });
  const files = [await source('a.txt', '第一份'), await source('image.png', '图片'), await source('b.txt', '第三份')];
  const controller = new AbortController();
  const batch = store.importPaths(files, { signal: controller.signal });
  await started.promise;
  controller.abort();
  try {
    await assert.rejects(batch, { code: 'CHAT_ABORTED' });
    assert.deepEqual(await fs.readdir(store.resolve('.staging')), []);
    assert.deepEqual(await fs.readdir(store.resolve('pending')), []);
  } finally {
    preview.reject(new Error('迟到的解码失败'));
  }
  assert.equal(await fs.readFile(files[1], 'utf8'), '图片');
});

test('取消时缩略图仍占用文件，解码结束后只重试清理该暂存文件', { timeout: 5000 }, async t => {
  const { dir, source } = await workspace(t);
  const started = Promise.withResolvers();
  const preview = Promise.withResolvers();
  const cleaned = Promise.withResolvers();
  const store = new AttachmentStore(dir, {
    createThumbnailFromPath(file) {
      started.resolve(file);
      return preview.promise;
    }
  });
  const original = await source('preview.png', '原件');
  const controller = new AbortController();
  const batch = store.importPaths([original], { signal: controller.signal });
  const staging = await started.promise;
  const remove = fs.rm;
  let attempts = 0;
  const mock = t.mock.method(fs, 'rm', async (file, options) => {
    if (file !== staging) return remove(file, options);
    if (++attempts === 1) throw Object.assign(new Error('in use'), { code: 'EBUSY' });
    await remove(file, options);
    cleaned.resolve();
  });
  controller.abort();
  await assert.rejects(batch, { code: 'CHAT_ABORTED' });
  assert.equal(attempts, 1);
  const encode = t.mock.fn();
  preview.resolve({ isEmpty: () => false, toJPEG: encode });
  await cleaned.promise;
  mock.mock.restore();
  assert.equal(attempts, 2);
  assert.equal(encode.mock.callCount(), 0);
  assert.deepEqual(await fs.readdir(store.resolve('.staging')), []);
  assert.deepEqual(await fs.readdir(store.resolve('pending')), []);
  assert.equal(await fs.readFile(original, 'utf8'), '原件');
});

test('导入期间修改原件会停止提交，空文件正常结束且进度只报一次', async t => {
  const { store, source } = await workspace(t);
  const empty = await source('空.txt', '');
  const events = [];
  const item = await store.importFile(empty, { onProgress: event => events.push(event.loaded) });
  assert.deepEqual(events, [0]);
  assert.equal(await store.readText(item), '');
  const file = await source('change.txt', Buffer.alloc(512 * 1024));
  await assert.rejects(store.importFile(file, {
    onProgress: () => require('node:fs').appendFileSync(file, 'change')
  }), /发生变化/);
  assert.deepEqual(await fs.readdir(store.resolve('.staging')), []);
  assert.deepEqual(await fs.readdir(store.resolve('pending')), [path.basename(item.relativePath)]);
});

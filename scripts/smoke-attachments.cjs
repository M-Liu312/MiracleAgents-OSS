'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { ipcMain, nativeImage } = require('electron');
const { AttachmentStore, MAX_TEXT_BYTES } = require('../src/main/services/attachment-store');
const { registerAttachmentImports } = require('../src/main/ipc/attachment-imports');

// 选文件使用临时样本，第一次原生缩略图返回后暂停以复现跨会话取消。
module.exports = async function checkAttachments({ root, js, click, fill, waitFor, inspect }) {
  const log = path.join(root, '分段日志.txt');
  const image = path.join(root, '界面预览.png');
  const note = path.join(root, '项目说明.md');
  await fs.writeFile(log, '日志');
  await fs.truncate(log, MAX_TEXT_BYTES);
  await fs.writeFile(note, '摘要');
  const pixels = Buffer.alloc(80 * 60 * 4, Buffer.from([216, 124, 32, 255]));
  await fs.writeFile(image, nativeImage.createFromBitmap(pixels, { width: 80, height: 60 }).toPNG());
  const hold = Promise.withResolvers();
  let thumbnails = 0;
  const store = new AttachmentStore(root, {
    async createThumbnailFromPath(...args) {
      const first = thumbnails++ === 0;
      const icon = await nativeImage.createThumbnailFromPath(...args);
      if (first) await hold.promise;
      return icon;
    }
  });
  const batches = [[log, image, note], [note, image, note, path.join(root, '已移动.txt')], [log], [note], [image]];
  registerAttachmentImports(ipcMain, store, async () => ({ filePaths: batches.shift() }));
  const editor = '.task-composer textarea';
  const switchTask = () => click('.task-row:not(.selected) .task-link');
  const pick = async () => {
    await click('.add-menu-trigger');
    await click('.add-menu-popover button');
  };
  await pick();
  const sample = await js(`(async () => {
    const input = document.querySelector('.task-composer textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    const times = [];
    input.focus();
    for (const letter of '请核对每一份附件') {
      const start = performance.now();
      setter.call(input, input.value + letter);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await Promise.resolve();
      times.push(performance.now() - start);
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    times.sort((a, b) => a - b);
    const middle = times.length / 2;
    return { text: input.value, medianMs: (times[middle - 1] + times[middle]) / 2,
      disabled: document.querySelector('.send-button').disabled };
  })()`);
  assert.equal(sample.text, '请核对每一份附件');
  assert.equal(sample.disabled, true);
  console.log('Multi-file input median ms', sample.medianMs.toFixed(2));
  await waitFor('document.querySelector(".attachment-progress")?.innerText.includes("2/3")');
  assert.equal(await js('document.querySelector(".attachment-progress progress").position'), 2 / 3);
  await inspect('attachment-import');
  await switchTask();
  assert.equal(await js('!!document.querySelector(".attachment-progress")'), false);
  await fill(editor, '另一份草稿');
  await pick();
  await waitFor('document.querySelectorAll(".attachment-chip").length === 3');
  await waitFor('document.querySelector(".attachment-chip img")?.naturalWidth > 0');
  assert.deepEqual(await js('[...document.querySelectorAll(".attachment-chip b")].map(node => node.innerText)'),
    ['项目说明.md', '界面预览.png', '已移动.txt']);
  assert.ok(await js('document.querySelector(".attachment-chip.error").innerText.includes("文件已移动")'));
  await inspect('attachment-mixed');
  await switchTask();
  assert.equal(await js('document.querySelector(".task-composer textarea").value'), sample.text);
  assert.equal(await js('document.querySelector(".attachment-progress progress").position'), 2 / 3);
  assert.equal(await js('document.querySelectorAll(".attachment-chip").length'), 0);
  await click('.attachment-progress button');
  await waitFor('!document.querySelector(".attachment-progress")');
  hold.resolve();
  assert.equal(await js('document.querySelectorAll(".attachment-chip").length'), 0);
  assert.equal(await js('document.querySelector(".send-button").disabled'), false);
  assert.equal((await fs.stat(log)).size, MAX_TEXT_BYTES);
  assert.deepEqual(await fs.readdir(store.resolve('.staging')), []);
  const kept = await fs.readdir(store.resolve('pending'));
  assert.equal(kept.length, 2);
  assert.ok(kept.some(name => name.endsWith('项目说明.md')));
  assert.ok(kept.some(name => name.endsWith('界面预览.png')));
  await fill(editor, '');
  await switchTask();
  assert.equal(await js('document.querySelector(".task-composer textarea").value'), '另一份草稿');
  assert.equal(await js('document.querySelectorAll(".attachment-chip").length'), 3);
  await fill(editor, '');
  for (let i = 0; i < 3; i++) await click('.attachment-chip button');
  await switchTask();
  await pick();
  await waitFor('!!document.querySelector(".attachment-part input")');
  assert.equal(await js('document.querySelector(".send-button").disabled'), true);
  await fill('.attachment-part input', '2049');
  assert.equal(await js('document.querySelector(".send-button").disabled'), true);
  await fill('.attachment-part input', '2048');
  assert.equal(await js('document.querySelector(".send-button").disabled'), false);
  await inspect('attachment-parts');
  await fill(editor, '只核对末段');
  await click('.send-button');
  await waitFor('document.querySelector(".attachment-part input")?.value === "2048" && !document.querySelector(".send-button").disabled');
  assert.equal(await js('document.querySelector(".task-composer textarea").value'), '只核对末段');
  await fill(editor, '');
  await click('.attachment-chip button');
  assert.equal(await js('!!document.querySelector(".attachment-chip")'), false);
  console.log('Multi-file IPC, native thumbnail, draft isolation, cancellation, part selection and timeout recovery OK');
};

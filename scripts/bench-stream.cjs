'use strict';

const assert = require('node:assert/strict');

// 只给临时基准构建加计数器，正式渲染层不收集性能数据。
exports.counter = {
  name: 'count-inline-renders',
  enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('/MarkdownText.tsx')) return;
    return code
      .replace('const lines = content.split', 'window.inlineRenders++; const lines = content.split')
      .replace('const classes =', 'window.lastMarkdown = content; const classes =');
  }
};

function section(index) {
  return [
    '### 第 ' + index + ' 项检查',
    '核对 **任务进度** 与 `workspace` 的授权。'.repeat(6),
    '- 读取任务记录\n- 检查执行结果\n- 重新连接后验证',
    '| 文件 | 状态 |\n| --- | --- |\n| src/任务.ts | 已确认 |\n| tests/任务.js | 通过 |',
    '```ts\nconst round = ' + index + ';\n\nconsole.log(round);\n```',
    '完成段落 ' + index + '。'
  ].join('\n\n') + '\n\n';
}

exports.measure = async ({ win, js, settle, waitFor, fill, click, complete, send }) => {
  const composer = '.task-composer textarea';
  const live = 'document.querySelector(".streaming .markdown-body")';
  const scroll = 'document.querySelector(".message-scroll")';
  await fill(composer, '按章节整理任务记录');
  await js(`document.querySelector('${composer}').dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', bubbles: true, cancelable: true
  }))`);
  await waitFor('!!document.querySelector(".streaming")');
  send('替换旧稿', true);
  await waitFor(live + '?.textContent === "替换旧稿"');
  await js(`window.inlineRenders = 0; document.querySelector('${composer}').focus()`);
  const inspector = win.webContents.debugger;
  inspector.attach();
  await inspector.sendCommand('Performance.enable');
  const sample = async () => Object.fromEntries((await inspector.sendCommand('Performance.getMetrics'))
    .metrics.map(item => [item.name, item.value]));
  const start = await sample();
  let peak = start.JSHeapUsedSize;
  const latencies = [];
  let content = '';
  let deltas = 0;
  for (let index = 1; index <= 80; index++) {
    const text = section(index);
    content += text;
    for (let offset = 0; offset < text.length; offset += 12) {
      send(text.slice(offset, offset + 12), deltas++ === 0);
    }
    if (index % 4 === 0) {
      const before = performance.now();
      await inspector.sendCommand('Input.insertText', { text: '字' });
      await js('new Promise(r => requestAnimationFrame(() => r(true)))');
      latencies.push(performance.now() - before);
    }
    await settle();
    peak = Math.max(peak, (await sample()).JSHeapUsedSize);
    if (index === 30) {
      await js(`${scroll}.dispatchEvent(new WheelEvent("wheel", {deltaY: -100})); ${scroll}.scrollTop = 240`);
      await settle();
    }
  }
  await waitFor(live + '?.textContent.endsWith("完成段落 80。")');
  const end = await sample();
  inspector.detach();
  const renderer = require('electron').app.getAppMetrics().find(item => item.pid === win.webContents.getOSProcessId());
  const peakWorkingSet = renderer?.memory.peakWorkingSetSize;
  assert.equal(await js('window.lastMarkdown'), content);
  const renders = await js('window.inlineRenders');
  // 每节 12 个行内组件，允许一次推送跨帧，禁止每帧重绘全文。
  assert.ok(renders >= 80 * 12 && renders <= 80 * 12 * 2, '请核对行内渲染计数与已完成段落复用');
  latencies.sort((a, b) => a - b);
  console.log('Stream benchmark', JSON.stringify({ chars: content.length, deltas, renders,
    peakHeapMiB: +(peak / 1048576).toFixed(2),
    rendererPeakMiB: peakWorkingSet ? +(peakWorkingSet / 1024).toFixed(2) : null,
    scriptMs: Math.round((end.ScriptDuration - start.ScriptDuration) * 1000),
    inputP95Ms: +latencies[Math.ceil(latencies.length * 0.95) - 1].toFixed(2) }));
  assert.equal(await js(`document.querySelector('${composer}').value`), '字'.repeat(20));
  assert.ok(Math.abs(await js(scroll + '.scrollTop') - 240) < 3, '手动上滚后应保持阅读位置');
  const html = await js(live + '.innerHTML');
  assert.equal(await js(live + '.querySelectorAll("table").length'), 80);
  await click('.task-row:not(.selected) .task-link');
  send('最终核对完成');
  await click('.composer-bar > button');
  await waitFor(live + '?.textContent.endsWith("最终核对完成")');
  assert.equal(await js('window.lastMarkdown'), content + '最终核对完成');
  const returned = await js(live + '.innerHTML');
  assert.equal(returned, html + '<p>最终核对完成</p>');
  // 跨帧改写同一位置，覆盖未闭合围栏、表格识别和整段回撤。
  send('## 修订\r\n\r\n```js\r\n第一行\r\n\r\n第二行\r\n``', true);
  await waitFor(live + '?.querySelector("pre code")?.textContent.endsWith("``")');
  send('`\n\n| 名称 | 结果 |');
  await waitFor(live + '?.lastElementChild.tagName === "P"');
  assert.equal(await js(live + '.querySelector("pre code").textContent'), '第一行\n\n第二行');
  send('\n| --- | --- |\n| 目录 | 通过 |');
  await waitFor(live + '?.querySelector("td")?.textContent === "目录"');
  send('> 修订\n\n**完成**', true);
  await waitFor(live + '?.querySelector("strong")?.textContent === "完成"');
  assert.equal(await js(live + '.innerHTML'), '<blockquote>修订</blockquote><p><strong>完成</strong></p>');
  send(content + '最终核对完成', true);
  await waitFor(live + '?.textContent.endsWith("最终核对完成")');
  assert.equal(await js(live + '.innerHTML'), returned);
  complete(content + '最终核对完成');
  const saved = 'document.querySelector(".message.assistant:not(.streaming) .markdown-body")';
  await waitFor(saved + '?.textContent.endsWith("最终核对完成")');
  assert.equal(await js('window.lastMarkdown'), content + '最终核对完成');
  assert.equal(await js(saved + '.innerHTML'), returned);
  if (process.env.MA_UI_PREVIEWS) {
    await settle();
    const screenshot = (await win.webContents.capturePage()).resize({ width: 960 });
    require('node:fs').writeFileSync(require('node:path').join(process.env.MA_UI_PREVIEWS, 'stream-final.png'), screenshot.toPNG());
  }
  console.log('Stream input, scroll, switch, corrections and final Markdown OK');
};

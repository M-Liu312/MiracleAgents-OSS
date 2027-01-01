'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { listExtensions } = require('../src/main/services/extension-catalog');
const { applyDesktopSettings, notifyCompletion } = require('../src/main/services/desktop-settings');

test('目录只接受固定来源，忽略远程提供的跳转地址和非目录条目', async () => {
  let calls = 0;
  const fetch = async (url, init) => {
    calls++;
    assert.equal(new URL(url).hostname, 'api.github.com');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    return Response.json([
      { name: 'audit', type: 'dir', html_url: 'https://invalid.example' },
      { name: '../outside', type: 'dir' }, { name: 'README', type: 'file' }
    ]);
  };
  for (const kind of ['__proto__', 'constructor', 'https://example.org', ['skills']]) {
    await assert.rejects(listExtensions(kind, fetch), /未知/);
  }
  assert.equal(calls, 0);
  const skills = await listExtensions('skills', fetch);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].url, 'https://github.com/openai/skills/tree/main/skills/.curated/audit');
  const plugins = await listExtensions('plugins', fetch);
  assert.equal(plugins[0].url, 'https://github.com/anthropics/claude-plugins-official/tree/main/plugins/audit');
});

test('MCP 目录只显示声明 stdio 的包，CLI 目录只生成 GitHub 仓库链接', async () => {
  const mcp = await listExtensions('mcp', async () => Response.json({ servers: [
    { server: { name: 'remote', remotes: [{ type: 'streamable-http' }] } },
    { server: { name: 'mixed', packages: [{ transport: { type: 'sse' } }] } },
    { server: { name: 'org.test/local', packages: [{ transport: { type: 'stdio' } }] } }
  ] }));
  assert.equal(mcp.length, 1);
  assert.equal(mcp[0].url, 'https://registry.modelcontextprotocol.io/v0.1/servers/org.test%2Flocal/versions/latest');
  const cli = await listExtensions('cli', async () => Response.json({ items: [
    { full_name: 'owner/tool', description: 'x'.repeat(400) }, { full_name: 'a/b/../../' }
  ] }));
  assert.equal(cli.length, 1);
  assert.equal(cli[0].url, 'https://github.com/owner/tool');
  assert.equal(cli[0].description.length, 240);
});

test('目录响应异常、限流和超出大小限制时不返回部分结果', async () => {
  await assert.rejects(listExtensions('plugins', async () => Response.json({})), /格式/);
  await assert.rejects(listExtensions('cli', async () => new Response(null, { status: 429 })), /429/);
  await assert.rejects(listExtensions('skills', async () => new Response('x'.repeat(2 * 1024 * 1024 + 1))), /过大/);
});

test('桌面缩放使用选项范围，兼容未写入界面设置的旧版本', () => {
  const calls = [];
  const contents = { setZoomFactor: value => calls.push(value), session: { setSpellCheckerEnabled: value => calls.push(value) } };
  applyDesktopSettings(contents, {});
  applyDesktopSettings(contents, { zoom: 125, spellcheck: false });
  applyDesktopSettings(contents, { zoom: -1 });
  assert.deepEqual(calls, [1, true, 1.25, false, 1, true]);
});

test('后台完成通知不带任务原文，前台、未完成和已销毁窗口不会通知', () => {
  const events = [];
  class Notice {
    static isSupported() { return true; }
    constructor(options) { events.push(options); }
    on(_, callback) { this.activate = callback; }
    show() { this.activate(); }
  }
  const window = {
    isDestroyed: () => false, isFocused: () => false, isMinimized: () => true,
    restore: () => events.push('restore'), show: () => events.push('show'), focus: () => events.push('focus')
  };
  notifyCompletion({ ...window, isFocused: () => true }, 'done', Notice);
  notifyCompletion({ ...window, isDestroyed: () => true }, 'run-completed', Notice);
  notifyCompletion(window, 'run-failed', Notice);
  notifyCompletion(window, 'run-completed', Notice);
  assert.deepEqual(events, [{ title: 'MiracleAgents', body: '团队任务已完成', silent: true }, 'restore', 'show', 'focus']);
});

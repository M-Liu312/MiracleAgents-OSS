'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { TeamStore } = require('../src/main/team/team-store');

function fixture(t, stream) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-tool-stream-'));
  const store = new TeamStore(path.join(root, 'team.json'));
  t.after(() => {
    store.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const events = [];
  const orchestrator = new TeamOrchestrator({
    store,
    getConfig: () => ({ apiKey: 'test-key', model: 'fixture' }),
    directChatImpl: async () => ({ content: JSON.stringify({
      assignments: [{ agentId: 'agent-writer', task: '整理文档' }]
    }) }),
    streamChatImpl: async (_, request, handlers) => {
      if (request.messages[0].content.includes('综合各成员结果')) return { content: '完成' };
      return stream(handlers.onDelta, () => orchestrator.cancel(store.data.runs[0].id));
    }
  });
  return {
    store, events,
    run: () => orchestrator.start({ groupId: 'group-default', text: '整理文档' },
      (type, data) => events.push({ type, data }))
  };
}

const opening = '  <<<MA_TOOL_CALL\n';
const progress = events => events.filter(e => e.type === 'step-activity' && e.data.label.startsWith('正在生成工具参数'));

test('独立工具参数按轮次节流，仅显示字符数，正文和行内协议示例照常输出', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const request = JSON.stringify({ action: 'team.ask', args: { agentId: 'agent-engineer', question: '私有问题'.repeat(70) } });
  const reply = '答复中举例 <<<MA_TOOL_CALL';
  let stale;
  const f = fixture(t, delta => {
    if (!stale) {
      stale = delta;
      delta('', '');
      delta('  ', '  ');
      delta('<<<MA', '  <<<MA');
      delta('', opening);
      for (let i = 1; i < request.length; i++) delta(request[i - 1], opening + request.slice(0, i));
      now += 1500;
      delta('', opening + request);
      now += 1500;
      delta('', opening + request);
      const content = opening + request + '\nMA_TOOL_CALL_END>>>';
      delta('', content);
      return { content };
    }
    stale('', opening + '{' + '过期响应'.repeat(500));
    delta('答复', '答复');
    delta(reply.slice(2), reply);
    return { content: reply };
  });
  const result = await f.run();
  assert.ok(result.ok, result.error);
  const updates = progress(f.events);
  assert.equal(updates.length, 2);
  assert.match(updates[1].data.label, new RegExp(request.length + ' 字符'));
  const started = f.events.find(e => e.type === 'step-started').data;
  for (const { data } of updates) assert.equal(data.attemptId, started.attemptId);
  const body = f.events.filter(e => e.type === 'agent-delta');
  assert.deepEqual(body.map(e => e.data.content), ['答复', reply]);
  assert.doesNotMatch(JSON.stringify([...updates, ...body]), /私有问题|过期响应/);
  assert.doesNotMatch(JSON.stringify(f.store.data), /正在生成工具参数/);
});

test('取消后和回合结束后的参数及正文均不产生事件', async t => {
  let stale;
  const f = fixture(t, (delta, cancel) => {
    stale = delta;
    cancel();
    delta('', opening + '{"action":');
    delta('', '取消后响应');
    return { content: '取消后响应' };
  });
  const result = await f.run();
  assert.ok(result.canceled);
  stale('', opening + '{"action":"迟到"}');
  assert.equal(progress(f.events).length, 0);
  assert.ok(!f.events.some(e => e.type === 'agent-delta'));
});

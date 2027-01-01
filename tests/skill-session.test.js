'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { SkillStore } = require('../src/main/skills/skill-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { extractToolAction } = require('../src/main/permissions/agent-tool-runner');
const { estimateTextTokens } = require('../src/main/services/context-budget');
const { summarizeCompletedRound } = require('../src/main/services/tool-context');

function fixture(t, count = 1) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-skill-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const store = new SkillStore(path.join(root, 'installed'));
  const ids = Array.from({ length: count }, (_, i) => store.create({ name: '格式规范' + (i + 1) }).id);
  const agent = { id: 'author', enabled: true, skillIds: ids };
  const team = new TeamOrchestrator({ store: { getAgent: () => agent }, skillStore: store });
  const session = (query = '核对', config = {}) => team.memberSession(agent, query, config, null);
  const dir = store.skillDir(ids[0]);
  const ref = path.join(dir, 'references');
  fs.mkdirSync(ref);
  return { root, store, ids, agent, session, dir, ref };
}

const read = (runner, args, signal) => runner.execute({ action: 'skill.read', args: { skill: 1, ...args } }, {}, signal);
const list = (runner, relative) => runner.execute({ action: 'skill.list', args: { skill: 1, path: relative } });

test('20 个绑定均可发现，文件时间和任务文本不改变技能前缀，短正文复用，长正文延后', async t => {
  const { session, store, ids } = fixture(t, 20);
  store.saveMarkdown(ids[0], '---\nname: 短指令\n---\n先核对事实');
  store.saveMarkdown(ids[19], '---\nname: 长指令\ndescription: 准备交付\n---\n' + '内部规范'.repeat(4000));
  const first = session();
  assert.match(first.context, /先核对事实/);
  assert.match(first.context, /\[20\].*长指令.*按需/);
  assert.doesNotMatch(first.context, /内部规范/);
  assert.ok(estimateTextTokens(first.context) < 3050);
  assert.equal((await read(first.runner, { skill: 20 })).ok, true);
  fs.utimesSync(store.readSkill(ids[5]).path, new Date(0), new Date(0));
  assert.equal(session('另一项任务').context, first.context);
  const tiny = session('小窗口', { contextWindow: 8192 });
  assert.match(tiny.context, /\[20\].*长指令/);
  assert.ok(estimateTextTokens(tiny.context) < tiny.budget.inputTokens / 4);
});

test('动态分段保留 Unicode、换行和最后一页，压缩摘要保留续读位置', async t => {
  const { session, store, ids } = fixture(t);
  const text = 'a'.repeat(11999) + '🔎核对“项目”\r\n'.repeat(2000) + '末尾要求';
  store.saveMarkdown(ids[0], '---\nname: 校对\ndescription: 检查文本\n---\n' + text);
  const { runner, context } = session();
  assert.doesNotMatch(context, /末尾要求/);
  const pages = [];
  let offset = 0;
  do {
    const page = await read(runner, { offset });
    assert.equal(page.ok, true);
    assert.ok(page.content.length && page.content.isWellFormed());
    assert.equal(page.offset, offset);
    const entry = summarizeCompletedRound({ record: { action: 'skill.read', status: 'completed', observation: page } }, 0);
    assert.equal(entry.skill.nextOffset, page.nextOffset);
    assert.equal(entry.mayHaveSideEffects, undefined);
    pages.push(page.content);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(pages.join(''), text);
  assert.equal((await read(runner, { offset: 12000 })).ok, false);
  assert.equal((await read(runner, { offset: text.length + 1 })).ok, false);
});

test('单次会话复用参考资料，拒绝拼接更新前后的页面，下一次会话获取新版', async t => {
  const { session, ref } = fixture(t);
  const file = path.join(ref, 'typography.md');
  const relative = 'references/typography.md';
  fs.writeFileSync(file, '正文'.repeat(9000));
  const { runner } = session();
  assert.match((await list(runner)).content, /references\//);
  assert.match((await list(runner, 'references')).content, /typography\.md/);
  const first = await read(runner, { path: relative });
  assert.ok(first.nextOffset);
  const next = await read(runner, { path: relative, offset: first.nextOffset });
  assert.ok(next.ok);
  fs.writeFileSync(file, '另一份说明'.repeat(4000));
  assert.equal((await read(runner, { path: relative, offset: first.nextOffset })).code, 'skill_changed');
  assert.ok((await read(session().runner, { path: relative })).content.startsWith('另一份说明'));
});

test('停用、解绑、入口更新及取消均能阻止旧会话续读', async t => {
  const { session, ids, store, agent } = fixture(t);
  const { runner } = session();
  assert.equal((await read(runner, { skill: 2 })).ok, false);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(read(runner, {}, controller.signal), { name: 'AbortError' });
  agent.skillIds = [];
  assert.equal((await read(runner)).code, 'skill_changed');
  agent.skillIds = ids;
  store.saveMarkdown(ids[0], '新内容');
  assert.equal((await read(runner)).code, 'skill_changed');
  const fresh = session();
  assert.match(fresh.context, /新内容/);
  store.setEnabled(ids[0], false);
  assert.equal((await read(fresh.runner)).code, 'skill_changed');
  assert.equal(session().runner, null);
  assert.equal(session().context, '');
});

test('技能工具仅供绑定会话调用，拒绝非数字编号、负位置及文件写入参数', t => {
  const { session } = fixture(t);
  const { runner } = session();
  const block = args => '<<<MA_TOOL_CALL\n' + JSON.stringify({ action: 'skill.read', args }) + '\nMA_TOOL_CALL_END>>>';
  assert.ok(extractToolAction(block({ skill: 1 })).invalid);
  assert.equal(extractToolAction(block({ skill: 1 }), runner).action, 'skill.read');
  for (const args of [{ skill: '1' }, { skill: 0 }, { skill: 1, offset: -1 }, { skill: 1, content: 'x' }]) {
    assert.ok(extractToolAction(block(args), runner).invalid);
  }
});

test('仅可读取包内普通 UTF-8 文档，拒绝链接、隐藏目录、越界、脚本、二进制和超大文件', async t => {
  const { root, dir, session } = fixture(t);
  const { runner } = session();
  fs.writeFileSync(path.join(root, 'outside.md'), '外部资料');
  const outside = path.join(root, 'outside.md');
  fs.linkSync(outside, path.join(dir, 'hard.md'));
  fs.symlinkSync(root, path.join(dir, 'jump'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(dir, 'script.js'), '不允许');
  fs.writeFileSync(path.join(dir, 'bad.txt'), Buffer.from([0xff, 0x00]));
  fs.writeFileSync(path.join(dir, 'large.md'), Buffer.alloc(2 * 1024 * 1024 + 1, 'a'));
  fs.writeFileSync(path.join(dir, '.private.md'), '隐藏');
  for (const target of [outside, '../../outside.md', 'jump/outside.md', 'hard.md', 'script.js', 'bad.txt',
    'large.md', '.private.md', 'C:\\outside.md', 'a/../SKILL.md', 'SKILL.md:secret.txt']) {
    const result = await read(runner, { path: target });
    assert.equal(result.code, 'skill_unavailable');
    assert.ok(!JSON.stringify(result).includes(root));
  }
  assert.equal((await list(runner, 'jump')).ok, false);
});

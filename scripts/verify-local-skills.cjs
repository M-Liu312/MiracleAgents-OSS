'use strict';

// 可选的本机兼容性验收。只运行离线工具循环，不执行包内脚本或输出技能正文。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SkillStore, parseFrontmatter } = require('../src/main/skills/skill-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { runToolChat } = require('../src/main/permissions/tool-chat-loop');
const { estimateTextTokens } = require('../src/main/services/context-budget');

const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'skills');

function directories(base) {
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true })
    .filter(item => item.isDirectory() && fs.existsSync(path.join(base, item.name, 'SKILL.md')))
    .map(item => path.join(base, item.name));
}

async function compare(session, skill, relative, expected) {
  let offset = 0;
  let actual = '';
  const result = await runToolChat({
    messages: [{ role: 'system', content: session.context }, { role: 'user', content: '核对技能完整性' }],
    contextBudget: session.budget,
    toolRunner: session.runner,
    async callModel({ messages }) {
      assert.ok(messages[0].content === session.context, '技能前缀发生变化');
      if (offset === null) return { content: '完成' };
      const action = { action: 'skill.read', args: { skill, path: relative, offset } };
      return { content: '<<<MA_TOOL_CALL\n' + JSON.stringify(action) + '\nMA_TOOL_CALL_END>>>' };
    },
    onToolComplete(_, page) {
      assert.ok(page.ok, page.error);
      actual += page.content;
      offset = page.nextOffset;
    }
  });
  assert.ok(actual === expected, '分页拼合后的内容与源文件不一致');
  return result.toolRounds;
}

async function verify(dir) {
  const sources = [...directories(root), ...directories(path.join(root, '.system'))];
  assert.ok(sources.length, '本机没有找到 Codex 技能');
  const skills = new SkillStore(dir);
  const agent = { id: 'local', skillIds: [] };
  const team = new TeamOrchestrator({ skillStore: skills, store: { getAgent: () => agent } });
  let pages = 0;
  let chars = 0;
  let references = 0;
  for (const source of sources) {
    if (agent.skillIds.length === 20) agent.skillIds = [];
    const installed = await skills.importDirectory(source);
    const number = agent.skillIds.push(installed.id);
    const body = parseFrontmatter(fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8')).body.trim();
    const session = team.memberSession(agent, '验收', {}, null);
    const count = await compare(session, number, 'SKILL.md', body);
    pages += count;
    chars += body.length;
    const refs = path.join(source, 'references');
    if (fs.existsSync(refs)) {
      const file = fs.readdirSync(refs, { withFileTypes: true }).find(item => item.isFile() && item.name.endsWith('.md'));
      if (file) {
        const original = fs.readFileSync(path.join(refs, file.name), 'utf8').replace(/^\uFEFF/, '');
        await compare(session, number, 'references/' + file.name, original);
        references++;
      }
    }
    console.log(path.relative(root, source), body.length, count, 'OK');
  }
  const prefix = team.memberSession(agent, '复查', {}, null).context;
  assert.ok(prefix === team.memberSession(agent, '另一任务', {}, null).context, '重复请求前缀不一致');
  console.log({ skills: sources.length, pages, chars, references, stablePrefix: true,
    lastGroupSkills: agent.skillIds.length, estimatedPrefixTokens: estimateTextTokens(prefix) });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-skill-verify-'));
verify(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { FileTools, TEAM_WRITE } = require('../src/main/permissions/file-tools');
const { AgentToolRunner, formatToolObservation } = require('../src/main/permissions/agent-tool-runner');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { createAcceptance } = require('../src/main/team/acceptance');
const { TeamStore } = require('../src/main/team/team-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { fingerprint } = require('../src/main/services/craft-checkpoint');

const route = { accountScope: 'local', providerId: 'offline', model: 'author' };
const configs = new Map([['writer', route], ['same', route], ['reviewer', { providerId: 'other', model: 'peer' }]]);

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-review-write-'));
  const store = new PermissionStore(path.join(root, 'policy.json'));
  t.after(() => {
    store.finalize();
    fs.rmSync(root, { recursive: true, force: true });
  });
  store.setLevel('sandbox');
  const permissions = new PermissionService({ store, sandboxDir: root });
  const fileTools = new FileTools({ permissions });
  const runner = new AgentToolRunner({ fileTools });
  const file = path.join(root, '需求文档.md');
  const context = { runId: 'run', groupId: 'group', agentId: 'writer', stepIndex: 0, fileVersions: new Map(), [TEAM_WRITE]: true };
  const acceptance = createAcceptance({ files: [file], checks: [] });
  async function tool(content, rework = false, overrides) {
    const action = { action: content ? 'fs.write' : 'fs.read', args: { path: file, content } };
    const result = await runner.execute(action, { ...context, ...overrides });
    assert.ok(result.ok, result.error);
    acceptance.observe(action, result, rework);
    return result;
  }
  const review = (allow = true, reviewer = 'reviewer') => acceptance.reviewDocument(configs, 'writer', [reviewer], allow);
  return { file, tool, acceptance, review, fileTools, context };
}

test('仅显式授权的同一步同一作者可复核排他新建文档的返工版本，旧稿和内部凭据不外发', async t => {
  const { tool, review, acceptance } = fixture(t);
  await tool('初稿');
  await tool();
  assert.equal(review(), '初稿');
  const receipt = await tool('修订稿', true);
  assert.equal(receipt.created, false);
  assert.equal(review(), undefined);
  await tool();
  assert.equal(review(), '修订稿');
  assert.equal(review(false, 'same'), undefined);
  assert.equal(review(false), undefined);
  assert.ok(!formatToolObservation('fs.write', receipt).includes(receipt[TEAM_WRITE].before));
  assert.doesNotMatch(JSON.stringify(acceptance.snapshot()), /初稿|修订稿/);
});

test('更换步骤、成员、运行或授权状态以及普通覆盖均不给复核人扩大发送范围', async t => {
  for (const overrides of [{ stepIndex: 1 }, { agentId: 'engineer' }, { runId: 'other' }, { [TEAM_WRITE]: false }, null]) {
    const { tool, review } = fixture(t);
    await tool('初稿');
    await tool();
    await tool('其他稿件', Boolean(overrides), overrides);
    await tool();
    assert.equal(review(), undefined);
  }
});

test('落盘前核实的旧内容必须还是原作者的初稿，拒绝外部内容和敏感返工稿', async t => {
  for (const mode of ['external', 'hidden', 'secret', 'missing']) {
    const { file, tool, review, fileTools, context } = fixture(t);
    await tool('初稿');
    if (mode !== 'missing') await tool();
    if (mode === 'external' || mode === 'hidden') {
      fs.writeFileSync(file, '外部修改');
      if (mode === 'external') await tool();
      else await fileTools.readText(file, context);
    }
    await tool(mode === 'secret' ? 'password=offline-test-secret' : '改后稿', true);
    await tool();
    assert.equal(review(), undefined);
  }
});

test('团队双文档实际返工只发送新稿给指定复核人，验收指纹对应最终文件', async t => {
  const { file, fileTools } = fixture(t);
  const store = new TeamStore(path.join(path.dirname(file), 'team.json'));
  t.after(() => store.finalize());
  const targets = [file, path.join(path.dirname(file), '开发文档.md')];
  const assignments = targets.map((target, i) => ({
    agentId: 'agent-writer', task: path.basename(target), goalIds: [i + 1],
    reviewerId: 'agent-coordinator', dependsOn: i ? [0] : [], acceptance: { files: [target] }
  }));
  const reviews = [];
  const tool = (action, i, content) => '<<<MA_TOOL_CALL\n'
    + JSON.stringify({ action, args: { path: targets[i], content } }) + '\nMA_TOOL_CALL_END>>>';
  const work = [
    tool('fs.write', 0, '初稿保密'), tool('fs.read', 0), '需求已写入',
    tool('fs.read', 0), tool('fs.write', 0, '修订稿保密'), tool('fs.read', 0), '需求已修订',
    tool('fs.write', 1, '工程稿保密'), tool('fs.read', 1), '开发文档已写入'
  ];
  const request = async (_, input) => {
    const system = input.messages[0].content;
    if (system.includes('并行任务规划器')) return { content: JSON.stringify({ assignments }) };
    if (system.includes('团队验收员')) {
      const { goalIds: [id], evidence } = JSON.parse(input.messages.at(-1).content);
      reviews.push(evidence.document);
      const passed = reviews.length > 1;
      return { content: JSON.stringify({ goals: [{ id, passed, feedback: passed ? '已核对' : '补齐数据边界', fileRefs: [1] }] }) };
    }
    return { content: work.shift() };
  };
  const team = new TeamOrchestrator({ store, fileTools, getConfig: () => ({ model: 'fake', apiKey: 'offline' }),
    directChatImpl: request, streamChatImpl: request });
  const result = await team.start({ groupId: 'group-default', text: '给我需求文档和开发文档。', shareReviewDocuments: true });
  assert.ok(result.ok, result.error);
  assert.deepEqual(reviews, ['初稿保密', '修订稿保密', '工程稿保密']);
  const step = store.data.runs[0].steps[0];
  assert.equal(step.verification.reviewedDocument.digest, fingerprint(fs.readFileSync(file, 'utf8')));
  assert.doesNotMatch(JSON.stringify(store.data), /保密|shareReviewDocuments/);
});

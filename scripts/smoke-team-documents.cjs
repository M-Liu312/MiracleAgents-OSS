'use strict';

// 只使用新建的隔离项目，不读取既有会话。四位成员均走本机原生账号。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const codex = require('../src/main/adapters/codex-native');
const { TeamStore } = require('../src/main/team/team-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { UsageStore } = require('../src/main/services/usage-store');
const { ProjectChatStore } = require('../src/main/services/project-store');
const { PermissionStore } = require('../src/main/permissions/permission-store');
const { PermissionService } = require('../src/main/permissions/permission-service');
const { FileTools } = require('../src/main/permissions/file-tools');
const { sections } = require('../src/main/team/goal-list');

const lead = 'agent-coordinator', writer = 'agent-writer', engineer = 'agent-engineer', reviewer = 'agent-reviewer';
const owners = [writer, engineer];
const files = ['需求文档.md', '开发文档.md'];
const goal = [
  '为虚构的摄影器材租赁企业设计一款财务软件。交付中文 Markdown，按下列两项各派一步，在计划中指定权限质量审查员复核每份文件，开发文档再由总调度交叉复核。复核由平台自动触发。不要执行命令或查询外部资料。',
  '交付物',
  '1. 文字文档专家在项目根目录写入需求文档.md。梳理角色、合同、站点用量、多币种应收、回款核销、审批审计、MVP 边界和验收场景。必须包含原文“按站点和月份出账”“保留原币”和样例“3 小时 × 125.50 EUR = 376.50 EUR”。',
  '2. 代码自动化工程师负责复杂的开发文档.md。依赖第一步，先通过项目工具读取需求文档.md 再在根目录写入，覆盖数据模型、接口、权限、事务、对账、测试和部署。示例用整数分，含“POST /bills”“按站点、月份和币种幂等”“3 小时 × 12550 分”“amountMinor=37650，currency=EUR”。',
  '验收约定',
  '每个步骤只新建一次自己的文件，各约1200至1800汉字。使用原文给出的验收短语和示例，不插入标记。列入文件验收。使用虚构数据，法规税务只列待确认项。每份写完必须回读。最终回复包含文件名、覆盖各要点的摘要、指定原句、样例和核对结果，不重复整篇文档。复核请在 fileRefs 中引用该步骤的文件序号。最终按目标编号原样交付复核通过的两份摘要。'
].join('\n');
const checks = [
  ['摄影器材', '按站点和月份出账', '保留原币', '3 小时 × 125.50 EUR = 376.50 EUR', '核销', '审计'],
  ['POST /bills', '按站点、月份和币种幂等', '3 小时 × 12550 分', 'amountMinor=37650，currency=EUR', '测试', '部署']
];

async function run(root, output) {
  const model = (await codex.listModels()).models.find(m => m.isDefault);
  assert.ok(model?.effortOptions?.includes('low'), '当前账号未列出可用默认档位');
  const projectStore = new ProjectChatStore(path.join(root, 'projects.json'));
  const usageStore = new UsageStore(path.join(root, 'usage.json'));
  const store = new TeamStore(path.join(root, 'team.json'), usageStore);
  const policy = new PermissionStore(path.join(root, 'policy.json'));
  const dir = path.join(root, 'project');
  fs.mkdirSync(dir);
  const permissions = new PermissionService({ store: policy, sandboxDir: dir });
  const project = await projectStore.registerProject(dir, permissions);
  const paths = files.map(name => path.join(project.path, name));
  const memberIds = [lead, writer, engineer, reviewer];
  for (const id of memberIds) {
    store.saveAgent({ ...store.getAgent(id), providerId: codex.PROVIDER, model: model.id, codexEffort: 'low' });
  }
  const group = store.saveGroup({ name: '双文档验收', projectId: project.id, memberIds, coordinatorId: lead });
  const approvals = new Map();
  const reads = [];
  let count = 0;
  permissions.on('request', request => {
    const { groupId, agentId, attemptId } = request.context;
    const allowed = request.kind === 'file' && request.operation === 'write' && groupId === group.id
      && !!attemptId && !request.allowRun && !request.allowSession && !approvals.has(agentId)
      && request.targetPath === paths[owners.indexOf(agentId)] && !fs.existsSync(request.targetPath)
      && request.preview && !request.preview.hidden && request.preview.before === 0 && request.preview.after <= 32000;
    if (allowed) approvals.set(agentId, attemptId);
    permissions.resolveRequest(request.id, { approved: Boolean(allowed) });
  });
  const team = new TeamOrchestrator({
    store, usageStore, projectStore, fileTools: new FileTools({ permissions }),
    getConfig: () => assert.fail('不允许 API 回退'),
    codexClient: { teamCatalog: codex.teamCatalog, async streamChat(config, payload, handlers) {
      assert.ok(++count <= 14 && config.model === model.id && !config.apiKey && config.accountScope);
      console.log('call', count, config.memberName, payload.invokeTool ? 'work' : 'coordination');
      if (!payload.invokeTool) return codex.streamChat(config, payload, handlers);
      const id = memberIds.find(id => store.getAgent(id).name === config.memberName);
      const target = paths[owners.indexOf(id)];
      assert.ok(target);
      const teamActions = payload.teamActions.filter(name => name !== 'user.ask' && name !== 'fs.mkdir');
      return codex.streamChat(config, { ...payload, teamActions, async invokeTool(action, signal) {
        const file = path.resolve(project.path, action.args.path || '.');
        if (action.action === 'fs.write') {
          assert.ok(file === target && !approvals.has(id) && action.args.content.length <= 12000);
          if (id === engineer) assert.ok(reads.some(([who, name]) => who === engineer && name === files[0]), '开发前未读需求');
        } else if (action.action === 'fs.read') assert.ok(paths.includes(file));
        else if (action.action === 'team.ask') assert.ok(memberIds.includes(action.args.agentId));
        else assert.ok(['fs.list', 'fs.search'].includes(action.action) && file === project.path, '超出验收范围 ' + action.action);
        const result = await payload.invokeTool(action, signal);
        if (action.action === 'fs.read' && result.ok) reads.push([id, path.basename(file)]);
        console.log(id, action.action, path.basename(file), result.ok);
        return result;
      } }, handlers);
    } }
  });
  try {
    const result = await team.start({ groupId: group.id, text: goal });
    const [record] = store.data.runs;
    const usage = usageStore.runRecords(record.id).map(({ phase, agentId, model, reasoningEffort, inputTokens, outputTokens }) =>
      ({ phase, agentId, model, reasoningEffort, inputTokens, outputTokens }));
    const report = { status: record.status, model: model.id, usage, reads, approvals: approvals.size,
      totalTokens: usage.reduce((n, row) => n + row.inputTokens + row.outputTokens, 0),
      steps: record.steps.map(step => ({ agentId: step.agentId, dependsOn: step.dependsOn, status: step.status,
        reviewer: step.verification?.reviewerId, secondReviewer: step.verification?.secondReviewerId,
        verified: step.verification?.verifiedFiles?.map(name => path.basename(name)), tools: step.toolCalls.map(c => c.action) })) };
    fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2));
    console.log('status', report.status, 'calls', usage.length, 'tokens', report.totalTokens);
    for (const file of paths) if (fs.existsSync(file)) fs.copyFileSync(file, path.join(output, path.basename(file)), fs.constants.COPYFILE_EXCL);
    if (record.status !== 'completed') {
      for (const s of record.steps) console.log(s.agentId, s.status, s.error?.slice(0, 200), s.verification?.reason?.slice(0, 160));
    }
    assert.ok(result.ok && record.status === 'completed', result.error || record.error);
    assert.equal(approvals.size, 2);
    assert.equal(new Set(approvals.values()).size, 2);
    assert.deepEqual(fs.readdirSync(dir).sort(), [...files].sort());
    assert.ok(usage.length === count && usage.every(row => row.model === model.id && row.reasoningEffort === 'low'));
    assert.equal(new Set(usage.map(row => row.agentId)).size, 4);
    assert.deepEqual(record.steps.map(s => s.agentId), owners);
    assert.deepEqual(record.steps[1].dependsOn, [0]);
    assert.equal(record.steps[1].verification.secondReviewerId, lead);
    const summary = sections(result.finalContent, [1, 2]);
    assert.ok(!summary.gap, summary.gap);
    for (const [i, step] of record.steps.entries()) {
      const v = step.verification;
      assert.equal(step.status, 'completed');
      assert.equal(v.status, 'passed');
      assert.equal(v.reviewerId, reviewer);
      assert.deepEqual(v.verifiedFiles, [paths[i]]);
      assert.ok(v.goals.some(g => g.id === i + 1 && g.passed && g.fileRefs?.includes(1)));
      assert.equal(approvals.get(step.agentId), step.attemptId);
      assert.ok(reads.some(([id, file]) => id === step.agentId && file === files[i]));
      assert.equal(step.toolCalls.filter(call => call.action === 'fs.write' && call.created).length, 1);
      assert.ok(summary.byId.get(i + 1).includes(files[i]));
      const body = fs.readFileSync(paths[i], 'utf8');
      assert.ok(body.length >= 800 && !body.includes(root));
      for (const item of checks[i]) assert.ok(body.includes(item), files[i] + ' 缺少 ' + item);
    }
    fs.writeFileSync(path.join(output, '验收摘要.md'), result.finalContent.split(project.path).join('.'));
    console.log('PASS 2/2', output);
  } finally {
    for (const service of [store, usageStore, projectStore, policy]) service.finalize();
  }
}

async function main() {
  assert.ok(process.argv.includes('--live'), '真实测试需要 --live');
  const base = path.resolve(__dirname, '../release/0.7.2-x64');
  fs.mkdirSync(base, { recursive: true });
  const output = fs.mkdtempSync(path.join(base, 'finance-'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-docs-'));
  console.log(output);
  try { await run(root, output); }
  finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });

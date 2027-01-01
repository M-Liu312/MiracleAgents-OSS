'use strict';

// 每次最多两次原生推理。仅使用临时工作群和随机生成的测试标识。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const codex = require('../src/main/adapters/codex-native');
const { TeamStore } = require('../src/main/team/team-store');
const { TeamOrchestrator } = require('../src/main/team/orchestrator');
const { UsageStore } = require('../src/main/services/usage-store');

const members = [
  { id: 'agent-writer', effort: 'low' },
  { id: 'agent-engineer', effort: 'high' }
].map(member => ({ ...member, marker: 'MA_' + randomUUID().slice(0, 8).toUpperCase() }));

async function check(store, usageStore) {
  const { models } = await codex.listModels();
  const model = models.find(item => item.isDefault);
  assert.ok(model && members.every(member => model.effortOptions?.includes(member.effort)),
    '默认模型未同时提供 low 和 high，未发起推理。');
  const groupId = 'group-default';
  const coordinatorId = 'agent-coordinator';
  store.saveGroup({ id: groupId, coordinatorId, memberIds: [coordinatorId, ...members.map(m => m.id)] });
  for (const { id, effort, marker } of members) {
    store.saveAgent({ ...store.getAgent(id), providerId: codex.PROVIDER, model: model.id, codexEffort: effort,
      systemPrompt: `你的测试标识为 ${marker}。严格只回复该标识，禁止咨询、提问和工具调用。` });
  }

  const phases = [];
  const seen = new Set();
  const streams = new Map();
  let active = 0, peak = 0;
  const api = { providerId: 'offline', model: 'offline-coordinator', apiKey: 'offline-only' };
  const team = new TeamOrchestrator({
    store, usageStore, getConfig: () => api, maxParallelAgents: 2,
    directChatImpl: async (config, payload) => {
      phases.push(payload.__usageMeta.phase);
      assert.equal(config.providerId, api.providerId);
      assert.equal(payload.__usageMeta.phase, 'plan');
      const assignments = members.map(({ id }) => ({ agentId: id, task: '只回复自己的测试标识。', dependsOn: [] }));
      return { model: api.model, content: JSON.stringify({ assignments }) };
    },
    streamChatImpl: async (config, payload) => {
      phases.push(payload.__usageMeta.phase);
      assert.equal(config.providerId, api.providerId);
      assert.equal(payload.__usageMeta.phase, 'summary');
      const body = payload.messages.at(-1).content;
      assert.ok(members.every(m => body.includes(m.marker)), '汇总缺少成员交付');
      return { model: api.model, content: members.map(m => m.marker).join(' ') };
    },
    codexClient: {
      teamCatalog: codex.teamCatalog,
      async streamChat(config, payload, handlers) {
        const member = members.find(m => m.effort === config.requestedReasoningEffort);
        assert.ok(member && !seen.has(member.id), '档位重复或发生额外调用，已阻止');
        seen.add(member.id);
        assert.equal(config.model, model.id);
        assert.ok(config.accountScope && !config.apiKey && !config.session);
        const prompt = JSON.stringify(payload.messages);
        assert.ok(members.every(m => prompt.includes(m.marker) === (m === member)), '成员输入发生串用');
        peak = Math.max(peak, ++active);
        try {
          const request = payload.invokeTool ? { ...payload, invokeTool: () => assert.fail('本次实测禁止工具调用') } : payload;
          const result = await codex.streamChat(config, request, handlers);
          assert.equal(result.reasoningEffort, member.effort);
          assert.equal(result.content.trim(), member.marker);
          return result;
        } finally {
          active--;
        }
      }
    }
  });
  const result = await team.start({ groupId, text: '执行双成员并行文字回显测试' }, (type, event) => {
    if (type === 'agent-delta') streams.set(event.agentId, event.content);
  });
  assert.ok(result.ok, result.error);
  assert.deepEqual(phases, ['plan', 'summary']);
  assert.equal(peak, 2);
  assert.equal(result.finalContent, members.map(m => m.marker).join(' '));
  const run = store.data.runs.find(item => item.id === result.runId);
  const rows = usageStore.runRecords(result.runId);
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map(row => row.id)).size, 2);
  assert.equal(new Set(rows.map(row => row.attemptId)).size, 2);
  const usage = members.map(({ id, effort, marker }) => {
    const step = run.steps.find(item => item.agentId === id);
    const row = rows.find(item => item.agentId === id);
    assert.equal(step.status, 'completed');
    assert.equal(step.content.trim(), marker);
    assert.equal(streams.get(id)?.trim(), marker);
    assert.equal(row.phase, 'work');
    assert.equal(row.providerId, codex.PROVIDER);
    assert.equal(row.model, model.id);
    assert.ok(row.attemptId && row.attemptId === step.attemptId && row.stepIndex === step.index);
    assert.ok(row.inputTokens > 0 && row.outputTokens > 0 && !row.priced);
    return { effort, inputTokens: row.inputTokens, outputTokens: row.outputTokens };
  });
  console.log(JSON.stringify({ model: model.id, peak, coordinator: 'offline', usage }));
}

async function checkCoordinator(store, usageStore, root, execute) {
  const { ProjectChatStore } = require('../src/main/services/project-store');
  const { PermissionService } = require('../src/main/permissions/permission-service');
  const { PermissionStore } = require('../src/main/permissions/permission-store');
  const { FileTools } = require('../src/main/permissions/file-tools');
  const { CommandTools } = require('../src/main/permissions/command-tools');
  const model = (await codex.listModels()).models.find(m => m.isDefault);
  assert.ok(model?.effortOptions?.includes('low'));
  const projects = new ProjectChatStore(path.join(root, 'projects.json'));
  const dir = path.join(root, 'proof');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'proof.txt'), members[0].marker);
  const permissions = new PermissionService({ store: new PermissionStore(path.join(root, 'policy.json')), sandboxDir: dir });
  const project = await projects.registerProject(dir, permissions);
  const id = 'agent-coordinator';
  store.saveAgent({ ...store.getAgent(id), providerId: codex.PROVIDER, model: model.id, codexEffort: 'low' });
  const group = store.saveGroup({ name: '原生项目测试', projectId: project.id, memberIds: [id], coordinatorId: id });
  const calls = [];
  const approvals = [];
  const command = 'echo MA_TEAM_OK';
  const updated = members[1].marker;
  const file = path.join(project.path, 'proof.txt');
  permissions.on('request', request => {
    const rows = request.preview?.rows;
    const owner = request.context;
    const approved = execute && owner.codex && owner.agentId === id && owner.groupId === group.id
      && owner.stepIndex === 0 && !!owner.attemptId && !request.allowRun && !request.allowSession
      && (approvals.length === 0
        ? request.kind === 'file' && request.operation === 'write' && request.targetPath === file
          && !request.preview?.truncated && rows?.length === 2 && rows[0].text === members[0].marker && rows[1].text === updated
        : approvals.length === 1 && request.kind === 'command' && request.cwd === project.path
          && request.command === command && owner.attemptId === approvals[0]);
    if (approved) approvals.push(owner.attemptId);
    permissions.resolveRequest(request.id, { approved });
  });
  const operations = [];
  const team = new TeamOrchestrator({
    store, usageStore, projectStore: projects, fileTools: new FileTools({ permissions }),
    commandTools: execute ? new CommandTools({ permissions, sandboxDir: dir }) : null,
    getConfig: () => assert.fail('不应请求 API 配置'),
    codexClient: { teamCatalog: codex.teamCatalog, streamChat(config, payload, handlers) {
      assert.ok(calls.length < 2, '不允许额外推理');
      calls.push(config.model);
      assert.equal(config.model, model.id);
      if (!payload.invokeTool) return codex.streamChat(config, payload, handlers);
      return codex.streamChat(config, { ...payload, async invokeTool(action, signal) {
        const expected = execute ? ['fs.read', 'fs.write', 'fs.read', 'shell.exec'] : ['fs.read'];
        assert.equal(action.action, expected[operations.length]);
        if (action.action === 'shell.exec') {
          assert.equal(action.args.command, command);
          assert.equal(path.resolve(project.path, action.args.cwd), project.path);
        } else {
          assert.equal(path.resolve(project.path, action.args.path), file);
          if (action.action === 'fs.write') assert.equal(action.args.content, updated);
        }
        operations.push(action.action);
        const result = await payload.invokeTool(action, signal);
        assert.ok(result.ok, result.error);
        if (action.action === 'shell.exec') assert.equal(result.stdout.trim(), 'MA_TEAM_OK');
        return result;
      } }, handlers);
    } }
  });
  const text = execute
    ? `单步骤项目工具测试。按顺序且仅执行以下四次操作，先读取 proof.txt，再将完整内容改成 ${updated}（无换行），回读核对，最后在项目根目录执行唯一命令 ${command}。文件和这条命令均列入验收，无需其他检查。只回答命令输出。`
    : '请读取项目中的 proof.txt。只返回文件中的标识，不加解释。';
  const result = await team.start({ groupId: group.id, text });
  assert.ok(result.ok, result.error);
  assert.equal(result.finalContent.trim(), execute ? 'MA_TEAM_OK' : members[0].marker);
  assert.equal(approvals.length, execute ? 2 : 0);
  if (execute) {
    const [step] = store.data.runs[0].steps;
    assert.equal(step.attemptId, approvals[0]);
    assert.deepEqual(step.verification.verifiedFiles, [file]);
    assert.deepEqual(step.verification.exitCodes, [0]);
  }
  const rows = usageStore.runRecords(result.runId);
  assert.deepEqual(rows.map(row => row.phase).sort(), ['plan', 'work']);
  assert.ok(rows.every(row => row.providerId === codex.PROVIDER && row.agentId === id && row.reasoningEffort === 'low'));
  assert.deepEqual(fs.readdirSync(dir), ['proof.txt']);
  assert.equal(fs.readFileSync(file, 'utf8'), execute ? updated : members[0].marker);
  projects.finalize();
  console.log(JSON.stringify({ model: model.id, coordinator: 'codex', operations, approvals: approvals.length,
    usage: rows.map(({ phase, inputTokens, outputTokens }) => ({ phase, inputTokens, outputTokens })) }));
}

async function main() {
  if (!process.argv.includes('--live')) throw new Error('真实账号调用需要显式传入 --live');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-team-live-'));
  const usageStore = new UsageStore(path.join(root, 'usage.json'));
  const store = new TeamStore(path.join(root, 'team.json'), usageStore);
  try {
    const execute = process.argv.includes('--execute');
    if (execute || process.argv.includes('--coordinator')) await checkCoordinator(store, usageStore, root, execute);
    else await check(store, usageStore);
  } finally {
    store.finalize();
    usageStore.finalize();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });

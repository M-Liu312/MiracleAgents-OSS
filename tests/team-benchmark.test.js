'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { benchmark, historyBenchmark, profileBenchmark, runCase, compare } = require('../scripts/bench-team.cjs');
const { respond, tool } = require('../scripts/team-cases.cjs');
const { acceptance, financeReply, evaluate } = require('../scripts/bench-acceptance.cjs');
const { applicationAcceptance, applicationReply } = require('../scripts/bench-application.cjs');
const { projectAcceptance, projectReply } = require('../scripts/bench-project.cjs');
const { buildPlannerMessages } = require('../src/main/team/plan-utils');
const { measureWrites } = require('../scripts/bench-team-store.cjs');

test('同一组任务分别执行两套指定模型配置，费用按真实编排器请求归集', async () => {
  const report = await benchmark();
  assert.equal(report.mode, 'offline');
  assert.equal(report.eligible, true);
  const [release, inventory, revision] = report.pairs;
  const sample = report.pairs.find(pair => pair.id === 'export');
  assert.equal(sample.mixed.usage.calls, 17);
  assert.deepEqual(sample.mixed.collaboration, {
    delegated: 2, dependencies: 1, consultations: 1, questions: 1, reused: 1, writes: 1
  });
  for (const pair of report.pairs) {
    assert.ok(pair.advanced.usage.byMember.every(row => row.models.join() === 'advanced'));
    assert.ok(pair.mixed.usage.byMember.some(row => row.models.includes('routine')));
    assert.equal(pair.mixed.usage.cacheHitRatio, null);
    assert.equal(pair.mixed.usage.cacheReportedCalls, 0);
    assert.equal(pair.mixed.usage.calls, pair.advanced.usage.calls);
    assert.equal(pair.saved, Number((pair.advanced.usage.cost - pair.mixed.usage.cost).toFixed(8)));
    assert.ok(pair.mixed.elapsedMs >= 0);
  }
  const roles = Object.fromEntries(release.mixed.usage.byMember.map(row => [row.agentId, row.models]));
  assert.deepEqual(roles['agent-reviewer'], ['advanced']);
  assert.deepEqual(roles['agent-engineer'], ['standard']);
  assert.equal(inventory.mixed.usage.breakdown.find(row => row.phase === 'consult').calls, 1);
  assert.ok(inventory.mixed.prefixTokens > 0 && inventory.mixed.prefixTokens < inventory.mixed.usage.inputTokens);
  assert.equal(revision.mixed.reworks, 1);
  const rework = revision.mixed.usage.breakdown.find(row => row.phase === 'rework');
  assert.equal(rework.model, 'routine');
  assert.equal(revision.mixed.reworkCost, rework.cost);
  assert.equal(report.saved, Number(report.pairs.reduce((sum, pair) => sum + pair.saved, 0).toFixed(8)));
});

test('API 财务双文档补规划一次，回读上游文件后按两份新建回执直接交付双审结果', async () => {
  const receipts = [];
  const report = await acceptance((task, messages) => {
    if (messages[0].content.includes('团队验收员')) {
      const { goalIds, evidence } = JSON.parse(messages[1].content);
      receipts.push([goalIds[0], evidence.fileReceipts[0].creates]);
    }
    return financeReply(task, messages);
  });
  assert.equal(report.passed, true);
  assert.equal(report.replans, 1);
  assert.equal(report.withinBudget, true);
  const { assessment, collaboration, usage } = report.result;
  assert.equal(assessment.approved, 2);
  assert.equal(assessment.completion, 1);
  assert.equal(assessment.dependency, true);
  assert.equal(assessment.goals[1].evidence.readSourceBeforeWrite, true);
  assert.equal(collaboration.questions, 0);
  assert.equal(collaboration.writes, 2);
  assert.deepEqual(receipts, [[1, 1], [2, 1], [2, 1]]);
  assert.equal(usage.calls, 12);
  assert.ok(!usage.breakdown.some(row => row.phase === 'summary'));
  assert.equal(usage.cacheHitRatio, null);
});

test('财务双文档虽有前置依赖且金额正确，工程成员跳过或推迟读取需求都不能验收', async () => {
  for (const late of [false, true]) {
    let wrote = false;
    let delayed = false;
    const report = await acceptance((task, messages) => {
      const reply = financeReply(task, messages);
      if (!messages.some(m => m.content.includes('分配给你的任务：\n编写开发文档'))) return reply;
      const [source, target] = task.steps.map(step => step.acceptance.files[0]);
      if (!wrote) {
        wrote = true;
        return tool('fs.write', { path: target, content: 'POST /bills 按站点、月份和币种幂等。3 小时 × 12550 分，amountMinor=37650，currency=EUR。' });
      }
      if (late && !delayed) {
        delayed = true;
        return tool('fs.read', { path: source });
      }
      if (!messages.at(-1).content.includes(JSON.stringify(target))) return tool('fs.read', { path: target });
      return reply;
    });
    const { goals, dependency, approved } = report.result.assessment;
    assert.equal(dependency, true);
    assert.ok(goals[1].evidence.content && goals[1].evidence.reviewed && goals[1].evidence.delivered);
    assert.equal(goals[1].evidence.readSourceBeforeWrite, false);
    assert.equal(approved, 1);
    assert.equal(report.passed, false);
  }
});

test('补规划仍漏项时两个预设目标都计入分母，执行前停止且没有写入', async () => {
  const report = await acceptance((task, messages) =>
    messages.at(-1).content.includes('仅补齐未分配的目标 2') ? '{}' : financeReply(task, messages));
  assert.equal(report.passed, false);
  assert.equal(report.result.assessment.total, 2);
  assert.equal(report.result.assessment.approved, 0);
  assert.equal(report.result.collaboration.writes, 0);
});

test('双审均放行但开发文档金额错误时，独立回读只给需求文档计分', async () => {
  const report = await acceptance((task, messages) => financeReply(task, messages).replace('amountMinor=37650', 'amountMinor=3765'));
  assert.equal(report.passed, false);
  const { goals, completion } = report.result.assessment;
  assert.equal(completion, 0.5);
  assert.equal(goals[0].passed, true);
  assert.equal(goals[1].evidence.reviewed, true);
  assert.equal(goals[1].evidence.content, false);
});

test('验收员只说通过但缺少需求文件引用时，固定分母仍是两项目标', async () => {
  const report = await acceptance((task, messages) => {
    const reply = financeReply(task, messages);
    if (!messages[0].content.includes('团队验收员')) return reply;
    const vote = JSON.parse(reply);
    if (vote.goals[0].id === 1) delete vote.goals[0].fileRefs;
    return JSON.stringify(vote);
  });
  assert.equal(report.passed, false);
  const { goals, total, approved } = report.result.assessment;
  assert.equal(total, 2);
  assert.equal(approved, 1);
  assert.equal(goals[0].evidence.referenced, false);
});

test('覆盖旧需求文档时须汇总，漏掉开发文档时保留文件核验结果但不能算完整交付', async () => {
  let pendingWrite;
  let summaries = 0;
  const receipts = [];
  const report = await acceptance((task, messages) => {
    if (pendingWrite) {
      const write = pendingWrite;
      pendingWrite = null;
      return write;
    }
    const reply = financeReply(task, messages);
    const source = task.steps[0].acceptance.files[0];
    if (reply.includes('"action":"fs.write"') && !fs.existsSync(source)) {
      fs.writeFileSync(source, '旧版需求', { flag: 'wx' });
      pendingWrite = reply;
      return tool('fs.read', { path: source });
    }
    if (messages[0].content.includes('团队验收员')) {
      receipts.push(JSON.parse(messages[1].content).evidence.fileReceipts[0].creates);
    }
    if (!messages[0].content.includes('综合各成员结果')) return reply;
    summaries++;
    return reply.split('\n')[0];
  });
  assert.deepEqual(receipts, [0, 1, 1]);
  assert.equal(summaries, 1);
  assert.equal(report.passed, false);
  assert.match(report.result.reason, /汇总未覆盖目标 2/);
  assert.equal(report.result.assessment.total, 2);
  assert.ok(report.result.assessment.goals.every(goal => goal.evidence.content));
  assert.equal(report.result.assessment.goals[1].evidence.delivered, false);
});

test('应用规划要求有限时的真实功能检查，普通文档任务保留原规划前缀', () => {
  const plan = goal => buildPlannerMessages({ goal, group: { name: '测试' }, agents: [] });
  const app = plan('开发一个可运行的应用');
  const docs = plan('编写财务软件开发文档');
  assert.equal(app[0].content, docs[0].content);
  assert.match(app[1].content, /启动应用、请求实际功能并退出.*测试结束关闭服务/);
  assert.doesNotMatch(docs[1].content, /启动应用/);
});

test('三组场景合计六个目标，千文件项目动态补依赖，只修改两个目标并跑全量回归', async () => {
  const report = await evaluate('--all');
  assert.equal(report.passed, true);
  assert.equal(report.approved, 6);
  assert.equal(report.total, 6);
  const { result: project, withinBudget: priced } = report.cases[2];
  assert.ok(priced);
  assert.equal(project.collaboration.dependencies, 1);
  assert.equal(project.collaboration.writes, 2);
  assert.equal(project.reworks, 1);
  assert.equal(project.assessment.files, 1028);
  assert.equal(project.assessment.changed, 2);
  assert.equal(project.assessment.unrelated, 0);
  assert.deepEqual(project.assessment.executions, [
    { check: 'charge.test.cjs', code: 1, passed: ['hourly'], failed: ['rounding'] },
    { check: 'charge.test.cjs', code: 0, passed: ['hourly', 'rounding'], failed: [] },
    { check: 'statement.test.cjs', code: 0, passed: ['hourly', 'rounding', 'currency'], failed: [] }
  ]);
  assert.doesNotMatch(JSON.stringify(report), /ma-bench-|TAP version|<<<MA_TOOL_CALL/);
});

test('用户在回读计费模块后另存修改时停止覆盖，汇总成员不重放前置步骤', async () => {
  let changed = false;
  const report = await projectAcceptance((task, messages) => {
    const reply = projectReply(task, messages);
    if (!changed && reply.startsWith('<<<') && reply.includes('"action":"fs.write"')) {
      changed = true;
      fs.appendFileSync(task.steps[0].acceptance.files[0], '\n// 用户追加的内容\n');
    }
    return reply;
  });
  assert.equal(changed, true);
  assert.equal(report.passed, false);
  assert.match(report.result.reason, /原文件已变化/);
  assert.equal(report.result.collaboration.writes, 0);
  assert.equal(report.result.assessment.executions.length, 1);
  assert.equal(report.result.assessment.changed, 1);
});

test('项目用例全绿后出现额外文件和站点数据变化，独立比对仍拒绝交付', async () => {
  const report = await projectAcceptance((task, messages) => {
    if (messages[0].content.includes('综合各成员结果')) {
      fs.writeFileSync(path.join(task.workspace, 'stations', '0.json'), '{}');
      fs.writeFileSync(path.join(task.workspace, 'extra.txt'), '');
    }
    return projectReply(task, messages);
  });
  assert.equal(report.passed, false);
  const { goals, unrelated, approved } = report.result.assessment;
  assert.equal(unrelated, 2);
  assert.equal(approved, 0);
  assert.ok(goals.every(goal => goal.evidence.tested && !goal.evidence.preserved));
});

test('服务启动后暴露金额错误，返工后重启并独立验证业务行为', async () => {
  const report = await evaluate('--application');
  const { result, withinBudget } = report;
  assert.equal(report.passed, true);
  assert.equal(withinBudget, true);
  assert.equal(result.reworks, 1);
  assert.equal(result.collaboration.writes, 2);
  assert.equal(result.assessment.repaired, true);
  assert.deepEqual(result.assessment.executions, [
    { check: 'startup.test.cjs', code: 1, passed: ['health'], failed: ['amount'] },
    { check: 'startup.test.cjs', code: 0, passed: ['health', 'amount'], failed: [] },
    { check: 'behavior.test.cjs', code: 0, passed: ['idempotency', 'isolation', 'validation'], failed: [] }
  ]);
  assert.ok(result.assessment.goals.every(goal => goal.evidence.referenced));
  assert.doesNotMatch(JSON.stringify(report), /ma-bench-|TAP version|<<<MA_TOOL_CALL/);
});

test('口头声称应用启动成功不能替代实际命令，未通过时阻断下游', async () => {
  const report = await applicationAcceptance((task, messages) => {
    const reply = applicationReply(task, messages);
    return reply.startsWith('<<<') && reply.includes('shell.exec') ? '所有测试通过' : reply;
  });
  assert.equal(report.passed, false);
  assert.match(report.result.reason, /缺少最后修改后的执行记录/);
  assert.equal(report.result.assessment.approved, 0);
  assert.deepEqual(report.result.assessment.executions, []);
});

test('离线应用测试授权拒绝替换命令或脚本，未启动任何检查', async () => {
  for (const [original, change] of [['node --test', 'node --check'], ['hours + rateMinor', 'hours - rateMinor']]) {
    const report = await applicationAcceptance((task, messages) => {
      const reply = applicationReply(task, messages);
      return reply.startsWith('<<<') ? reply.replace(original, change) : reply;
    });
    assert.equal(report.passed, false);
    assert.equal(report.result.assessment.total, 2);
    assert.deepEqual(report.result.assessment.executions, []);
    assert.match(report.result.reason, original === 'node --test' ? /拒绝/ : /未核实/);
  }
});

test('应用实际运行通过但缺少独立检查引用时只计一个目标', async () => {
  const report = await applicationAcceptance((task, messages) => {
    const reply = applicationReply(task, messages);
    if (!messages[0].content.includes('团队验收员')) return reply;
    const vote = JSON.parse(reply);
    if (vote.goals[0].id === 2) delete vote.goals[0].checkRefs;
    return JSON.stringify(vote);
  });
  assert.equal(report.passed, false);
  const { goals, completion } = report.result.assessment;
  assert.equal(goals[1].evidence.tested, true);
  assert.equal(goals[1].evidence.referenced, false);
  assert.equal(completion, 0.5);
});

test('CSV 回读成功但字段内容错误时不能通过交付评测', async () => {
  const result = await runCase('export', 'mixed', (task, messages) => {
    const response = respond(task, messages);
    return response.includes('fs.write') ? response.replace('好', '错') : response;
  });
  assert.equal(result.collaboration.writes, 1);
  assert.equal(result.passed, false);
});

test('默认工作群离线评测按供应商区分同名模型，缺价或成员停用时拒绝替换，原配置不变', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-profile-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const agents = ['coordinator', 'writer', 'engineer', 'reviewer'].map(role => ({
    id: 'agent-' + role, providerId: role === 'writer' ? 'second' : 'first', model: 'shared'
  }));
  const team = { agents, groups: [{ id: 'group-default', memberIds: agents.map(item => item.id) }] };
  const provider = id => ({ id, models: [{ id: 'shared' }] });
  const settings = { providers: { first: provider('first'), second: provider('second') }, secrets: { key: 'private-value' } };
  const write = (file, contents) => fs.writeFileSync(path.join(dir, file), JSON.stringify(contents));
  settings.providers.first.models[0].manualPricing = { input: 1, output: 2 };
  write('team.json', team);
  write('ma-ng-settings.json', settings);
  const missing = await profileBenchmark(dir);
  assert.equal(missing.eligible, false);
  assert.equal(missing.result, undefined);
  assert.deepEqual(missing.bindings.filter(b => b.issue).map(b => b.agentId), ['agent-writer']);
  settings.providers.second.models[0].manualPricing = { input: 4, output: 8 };
  write('ma-ng-settings.json', settings);
  const report = await profileBenchmark(dir);
  assert.equal(report.eligible, true);
  assert.doesNotMatch(JSON.stringify(report), /private-value/);
  const { usage } = report.result;
  assert.equal(usage.cacheHitRatio, null);
  assert.equal(usage.calls, 17);
  assert.ok(usage.breakdown.every(b => b.model === 'shared' && b.providerId === (b.agentId === 'agent-writer' ? 'second' : 'first')));
  assert.equal(fs.readFileSync(path.join(dir, 'ma-ng-settings.json'), 'utf8'), JSON.stringify(settings));
  assert.equal(fs.readFileSync(path.join(dir, 'team.json'), 'utf8'), JSON.stringify(team));
  agents[2].enabled = false;
  write('team.json', team);
  assert.equal((await profileBenchmark(dir)).eligible, false);
  fs.writeFileSync(path.join(dir, 'ma-ng-settings.json'), 'private-value');
  await assert.rejects(profileBenchmark(dir), error => !error.message.includes('private-value') && /文件格式/.test(error.message));
});

for (const scenario of ['rework', 'stable', 'recovered']) {
  test(`固定成员模型连续执行四次，历史表现不改变模型 · ${scenario}`, async () => {
    const { eligible, result, fixed } = await historyBenchmark(scenario);
    assert.equal(eligible, true);
    assert.equal(fixed, true);
    assert.deepEqual(result.priorModels, ['routine', 'routine', 'routine']);
    assert.equal(result.initialModel, 'routine');
    assert.equal(result.reworks, scenario === 'rework' ? 1 : 0);
    assert.equal(result.usage.calls, scenario === 'rework' ? 5 : 3);
    assert.equal(result.usage.cacheHitRatio, null);
  });
}

test('模型正常返回但最终建议错误，验收拒绝将低价错误答案计入节省', async () => {
  const baseline = await runCase('release', 'advanced');
  const wrong = await runCase('release', 'mixed', (task, messages) =>
    messages[0].content.includes('综合各成员结果') ? '允许发布' : respond(task, messages));
  assert.equal(baseline.passed, true);
  assert.equal(wrong.passed, false);
  assert.equal(wrong.usage.calls, baseline.usage.calls);
  assert.equal(compare(baseline, wrong).saved, null);
});

test('缺失单价、未结算、未知用量或错配样本不可比较，高成本返工保留负差额', () => {
  const usage = { calls: 2, pricedCalls: 2, cost: 0.1, unknownCalls: 0, reservedCost: 0 };
  const baseline = { id: 'a', policy: 'advanced', passed: true, usage };
  const mixed = { ...baseline, policy: 'mixed', usage: { ...usage, cost: 0.2 } };
  assert.equal(compare(baseline, mixed).saved, -0.1);
  for (const patch of [{ pricedCalls: 1 }, { unknownCalls: 1 }, { reservedCost: 0.01 }, { cost: NaN }]) {
    assert.equal(compare(baseline, { ...mixed, usage: { ...usage, ...patch } }).saved, null);
  }
  assert.throws(() => compare(baseline, { ...mixed, id: 'b' }), /相同任务/);
});

test('检查点写盘采样后重启可读，保留历史和最后一次变更', () => {
  const result = measureWrites(3, 4);
  assert.equal(result.messages, 30);
  assert.equal(result.samples, 4);
  assert.ok(result.bytes > 0 && result.p95Ms >= result.medianMs);
});

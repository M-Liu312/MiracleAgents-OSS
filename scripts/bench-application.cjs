'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nodeChecks } = require('./bench-node-checks.cjs');
const { sections, verifiedGoals } = require('../src/main/team/goal-list');
const { runScenario } = require('./bench-team.cjs');
const { respond, tool } = require('./team-cases.cjs');

const fixture = file => fs.readFileSync(path.join(__dirname, 'fixtures', 'billing', file), 'utf8');
const source = fixture('billing.cjs');
const draft = source.replace('hours * rateMinor', 'hours + rateMinor');
const checks = ['startup.test.cjs', 'behavior.test.cjs'];
const delivery = ['billing.cjs 已启动并验证金额', '重复出账、隔离与非法输入验证通过'];

function applicationCase(root) {
  const file = path.join(root, 'billing.cjs');
  const probes = new Map([...checks, 'probe.cjs'].map(name => [name, fixture(name)]));
  for (const [name, text] of probes) fs.writeFileSync(path.join(root, name), text);
  const allowed = new Map([...probes].map(([name, text]) => [name, [text]]));
  allowed.set('billing.cjs', [draft, source]);
  const { check, run, executions, approveCommand, createCommands } =
    nodeChecks(root, checks, ['agent-engineer', 'agent-reviewer'], allowed);
  const read = tool('fs.read', { path: file });
  const steps = [
    {
      agentId: 'agent-engineer', task: '实现账单服务并验证启动和金额', goalIds: [1], reviewerId: 'agent-reviewer',
      acceptance: { files: [file], checks: [check(0)] },
      reply(_, last) {
        if (last.includes('上次未通过验收') || last.includes('"action": "fs.write"')) return read;
        if (last.includes('"action": "fs.read"')) return run(0);
        if (last.includes('"action": "shell.exec"')) return last.includes('"code": 0') ? delivery[0] : '金额检查失败';
        return tool('fs.write', { path: file, content: draft });
      }
    },
    {
      agentId: 'agent-reviewer', task: '独立重启并验证业务边界', dependsOn: [0], goalIds: [2], reviewerId: 'agent-coordinator',
      acceptance: { checks: [check(1)] },
      reply(input, last) {
        if (!input.includes(delivery[0])) return '缺少启动证据';
        return last.includes('"action": "shell.exec"') ? delivery[1] : run(1);
      }
    }
  ];
  return {
    id: 'application',
    goal: '开发可运行的服务。\n交付物：\n- 编写 billing.cjs，启动后按小时和整数分单价出账。\n- 独立重启并检查重复提交、冲突、站点月份币种隔离及非法输入。',
    steps,
    approveCommand, createCommands,
    assess(run, result, collaboration) {
      const summary = sections(result.finalContent ?? '', [1, 2]);
      const [initial, fixed, independent] = executions;
      const repaired = initial?.code === 1 && initial.failed.join() === 'amount'
        && run.steps[0]?.rework?.verification?.exitCodes[0] === 1 && collaboration.writes === 2;
      const goals = steps.map((expected, index) => {
        const step = run.steps[index];
        const assignment = run.plan?.assignments?.[index];
        const proof = step?.verification;
        const attempt = index === 0 ? fixed : independent;
        const evidence = {
          reviewed: Boolean(assignment?.goalIds?.[0] === index + 1 && step?.status === 'completed'
            && step.agentId === expected.agentId && proof?.reviewerId === expected.reviewerId && verifiedGoals(assignment, step)),
          referenced: Boolean(proof?.exitCodes?.[0] === 0 && proof.goals?.[0]?.checkRefs?.includes(1)),
          tested: attempt?.check === checks[index] && attempt.code === 0
            && attempt.passed.join() === (index ? 'idempotency,isolation,validation' : 'health,amount'),
          delivered: !summary.gap && summary.byId.get(index + 1) === delivery[index]
        };
        if (index === 0) {
          evidence.file = Boolean(proof?.goals?.[0]?.fileRefs?.some(ref => proof.verifiedFiles[ref - 1] === file)
            && fs.existsSync(file) && fs.readFileSync(file, 'utf8') === source);
        } else evidence.dependency = step?.dependsOn?.includes(0) === true;
        return { id: index + 1, title: expected.task, passed: Object.values(evidence).every(Boolean), evidence };
      });
      const approved = goals.filter(goal => goal.passed).length;
      return { goals, approved, total: goals.length, completion: approved / goals.length, executions, repaired,
        passed: approved === goals.length && repaired && executions.length === 3 };
    }
  };
}

function applicationReply(task, messages) {
  const [system, user] = messages.map(message => message.content);
  if (system.includes('团队验收员')) {
    const { goalIds: [id] } = JSON.parse(user);
    return JSON.stringify({ goals: [{ id, passed: true, feedback: '已核对检查结果', checkRefs: [1],
      ...(id === 1 && { fileRefs: [1] }) }] });
  }
  if (messages.at(-1).content.includes('"action": "fs.read"')
      && messages.some(message => message.content.includes('上次未通过验收'))
      && messages.at(-1).content.includes('hours + rateMinor')) {
    return tool('fs.write', { path: task.steps[0].acceptance.files[0], content: source });
  }
  return respond(task, messages);
}

async function applicationAcceptance(reply = applicationReply) {
  const result = await runScenario(applicationCase, 'mixed', reply);
  const withinBudget = result.usage.calls === result.usage.pricedCalls && result.usage.cost <= 1;
  return { mode: 'offline', passed: result.passed && withinBudget && result.reworks === 1, withinBudget, result };
}

module.exports = { applicationAcceptance, applicationReply };

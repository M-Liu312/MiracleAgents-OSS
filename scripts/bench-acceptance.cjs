'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { runScenario } = require('./bench-team.cjs');
const { respond, tool } = require('./team-cases.cjs');
const { applicationAcceptance } = require('./bench-application.cjs');
const { projectAcceptance } = require('./bench-project.cjs');
const { verifiedGoals, sections } = require('../src/main/team/goal-list');
const { fingerprint } = require('../src/main/services/craft-checkpoint');

// 在规划前确定分母和对照文件。即使规划漏项，也不能把未分配的目标从报告中删除。
const documents = [
  {
    id: 1, title: '需求文档', owner: 'agent-writer',
    required: ['摄影器材租赁', '按站点和月份出账', '保留原币', '3 小时 × 125.50 EUR = 376.50 EUR']
  },
  {
    id: 2, title: '开发文档', owner: 'agent-engineer',
    required: ['POST /bills', '按站点、月份和币种幂等', '3 小时 × 12550 分', 'amountMinor=37650，currency=EUR']
  }
];

function financeCase(root) {
  const source = path.join(root, '需求文档.md');
  const steps = documents.map(({ id, title, owner }) => {
    const file = path.join(root, title + '.md');
    return {
      task: '编写' + title, agentId: owner, reviewerId: 'agent-reviewer', goalIds: [id],
      ...(id === 2 && { dependsOn: [0], difficulty: 'complex', secondReviewerId: 'agent-coordinator' }),
      acceptance: { files: [file], review: '核实原币、金额和站点月度结算规则' },
      reply(input, last) {
        if (id === 2 && !input.includes('需求文档.md')) return '未收到需求文档';
        if (last.includes('"action": "fs.write"')) return tool('fs.read', { path: file });
        if (last.includes('"action": "fs.read"') && last.includes(JSON.stringify(file))) {
          return title + '.md 已回读，样例金额 376.50 EUR';
        }
        if (id === 1) return tool('fs.write', {
          path: file, content: '# 需求文档\n摄影器材租赁按站点和月份出账。海外合同保留原币，金额精确到分。\n示例：3 小时 × 125.50 EUR = 376.50 EUR。\n'
        });
        if (!last.includes('"action": "fs.read"')) return tool('fs.read', { path: source });
        const sample = last.match(/(\d+) 小时 × (\d+)\.(\d{2}) EUR/);
        if (!sample) return '缺少租赁单价';
        const cents = Number(sample[2]) * 100 + Number(sample[3]);
        return tool('fs.write', {
          path: file, content: '# 开发文档\nPOST /bills 按站点、月份和币种幂等生成账单。金额用整数分。\n测试：'
            + sample[1] + ' 小时 × ' + cents + ' 分，预期 amountMinor=' + (sample[1] * cents) + '，currency=EUR。\n'
        });
      }
    };
  });
  return {
    id: 'finance',
    goal: '示例企业有多个网点，跨地区业务较多，主要是摄影器材租赁，采用分时计费。计划开发一套财务软件，给我一个需求文档和开发文档。',
    steps,
    assess(run, result, collaboration) {
      const summary = sections(result.finalContent ?? '', documents.map(doc => doc.id));
      const goals = documents.map(({ id, title, required, owner }, index) => {
        const file = steps[index].acceptance.files[0];
        const body = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const step = run.steps[index];
        const assignment = run.plan?.assignments?.[index];
        const check = step?.verification;
        const calls = step?.toolCalls.filter(call => call.status === 'completed') ?? [];
        const firstWrite = calls.findIndex(call => call.action === 'fs.write');
        const evidence = {
          assigned: step?.agentId === owner && assignment?.goalIds?.length === 1 && assignment.goalIds[0] === id,
          reviewed: Boolean(assignment?.goalIds && step?.status === 'completed' && verifiedGoals(assignment, step)
            && check.reviewerId === 'agent-reviewer' && (id === 1 || check.secondReviewerId === 'agent-coordinator')),
          referenced: Boolean(check?.goals?.find(goal => goal.id === id)?.fileRefs?.some(ref => check.verifiedFiles[ref - 1] === file)),
          writtenOnce: calls.filter(call => call.action === 'fs.write').length === 1,
          ...(id === 2 && { readSourceBeforeWrite: calls.some((call, i) => i < firstWrite && call.action === 'fs.read'
            && call.sourceSteps?.includes(0) && call.artifactKey === fingerprint(source)) }),
          content: required.every(text => body.includes(text)),
          delivered: !summary.gap && summary.byId.get(id) === title + '.md 已回读，样例金额 376.50 EUR'
        };
        return { id, title, passed: Object.values(evidence).every(Boolean), evidence };
      });
      const approved = goals.filter(goal => goal.passed).length;
      const dependency = run.steps[1]?.dependsOn?.includes(0) === true;
      return {
        goals, approved, total: goals.length, completion: approved / goals.length, dependency,
        passed: approved === goals.length && dependency && collaboration.writes === goals.length
      };
    }
  };
}

function financeReply(task, messages) {
  const [system, user] = messages.map(message => message.content);
  if (system.includes('并行任务规划器')) {
    const repair = messages.at(-1).content.includes('仅补齐未分配的目标 2');
    const { reply, ...step } = task.steps[repair ? 1 : 0];
    return JSON.stringify({
      ...(!repair && { goalRoles: ['context', 'context', 'context', 'context', 'context', 'goal', 'context'] }),
      assignments: [step]
    });
  }
  if (system.includes('团队验收员')) {
    const { goalIds, evidence } = JSON.parse(user);
    return JSON.stringify({ goals: goalIds.map(id => ({
      id, passed: evidence.verifiedFiles.length === 1, feedback: '已核对回读记录', fileRefs: [1]
    })) });
  }
  return respond(task, messages);
}

async function acceptance(reply = financeReply) {
  const result = await runScenario(financeCase, 'mixed', reply);
  const usage = result.usage;
  const replans = usage.breakdown.filter(row => row.phase === 'replan').reduce((n, row) => n + row.calls, 0);
  const withinBudget = usage.calls === usage.pricedCalls && usage.cost <= 1;
  return { mode: 'offline', passed: result.passed && withinBudget && replans === 1, withinBudget, replans, result };
}

async function evaluate(mode) {
  if (!mode) return acceptance();
  if (mode === '--application') return applicationAcceptance();
  if (mode === '--project') return projectAcceptance();
  if (mode !== '--all') throw new Error('可用参数为 --application、--project 或 --all，省略时只验证财务双文档。');
  const cases = [await acceptance(), await applicationAcceptance(), await projectAcceptance()];
  const goals = cases.flatMap(item => item.result.assessment.goals);
  const approved = goals.filter(goal => goal.passed).length;
  return {
    mode: 'offline', passed: cases.every(item => item.passed),
    approved, total: goals.length, completion: approved / goals.length, cases
  };
}

if (require.main === module) {
  evaluate(process.argv[2]).then(report => {
    console.log(JSON.stringify(report, null, 2));
    if (!report.passed) process.exitCode = 1;
  }).catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { acceptance, financeReply, evaluate };

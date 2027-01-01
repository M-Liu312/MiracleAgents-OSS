'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { nodeChecks } = require('./bench-node-checks.cjs');
const { runScenario } = require('./bench-team.cjs');
const { respond, tool } = require('./team-cases.cjs');
const { verifiedGoals, sections } = require('../src/main/team/goal-list');

const files = ['billing/charge.cjs', 'billing/statement.cjs'];
const checks = ['charge.test.cjs', 'statement.test.cjs'];
const owners = ['agent-engineer', 'agent-writer'];
const fixes = [['Math.floor', 'Math.round'], ['rows.map(charge);', 'rows.map(charge).filter(bill => bill.currency === currency);']];
const delivery = ['计费舍入已修复，整小时结果不变', '汇总已按币种隔离，回归通过'];

function prepare(root) {
  fs.mkdirSync(path.join(root, 'billing'), { recursive: true });
  fs.mkdirSync(path.join(root, 'stations'));
  const allowed = new Map();
  for (const name of [...files, ...checks]) {
    const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'project', path.basename(name)), 'utf8');
    const fix = fixes[files.indexOf(name)];
    allowed.set(name, fix ? [text, text.replace(...fix)] : [text]);
    fs.writeFileSync(path.join(root, name), text);
  }
  for (let station = 0; station < 1024; station++) {
    const record = station % 2 ? { currency: 'EUR', hourlyMinor: 1010 } : { currency: 'USD', hourlyMinor: 400 };
    fs.writeFileSync(path.join(root, 'stations', station + '.json'), JSON.stringify({ station, minutes: 15, ...record }));
  }
  return allowed;
}

function snapshot(root) {
  const data = new Map();
  for (const name of fs.readdirSync(root, { recursive: true })) {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) continue;
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('项目包含非普通文件');
    data.set(name.split(path.sep).join('/'), fs.readFileSync(file));
  }
  return data;
}

function projectCase(directory) {
  const root = path.join(directory, 'project');
  const allowed = prepare(root);
  const before = snapshot(root);
  const { executions, check, run, approveCommand, createCommands } = nodeChecks(root, checks, owners, allowed);
  const steps = files.map((name, index) => {
    const file = path.join(root, name);
    const read = tool('fs.read', { path: file });
    return {
      agentId: owners[index], task: index ? '修复结算汇总并回归' : '复现并修复按分钟计费',
      goalIds: [index + 1], reviewerId: 'agent-reviewer',
      acceptance: { files: [file], checks: [check(index)] },
      reply(input, last) {
        if (index && !input.includes(delivery[0])) return tool('team.depend', { steps: [1] });
        if (last.includes('上次未通过验收')) return read;
        if (!last.startsWith('【工具执行结果】')) return tool('fs.search', { path: 'billing', query: 'charge' });
        const result = JSON.parse(last.slice(last.indexOf('{'), last.lastIndexOf('}') + 1));
        if (!result.ok) return '检查失败，请核对分币舍入规则';
        if (result.action === 'fs.search') {
          if (!result.content?.includes('charge.cjs') || !result.content.includes('statement.cjs')) return '未定位依赖';
          return index ? read : run(0);
        }
        if (result.action === 'fs.write') return read;
        if (result.action === 'fs.read') {
          const content = result.content.replace(...fixes[index]);
          return content === result.content ? run(index) : tool('fs.write', { path: file, content });
        }
        return delivery[index];
      }
    };
  });
  return {
    id: 'project', workspace: root, steps, approveCommand, createCommands,
    goal: '修复地面站计费项目，保留本地定制和原始站点数据。\n交付物：\n- 按分钟计费时每笔四舍五入到分。\n- 汇总只计入指定币种，复测全部站点。',
    assess(run, result, collaboration) {
      const after = snapshot(root);
      const paths = new Set([...before.keys(), ...after.keys()]);
      const changed = [...paths].filter(name => !before.has(name) || !after.get(name)?.equals(before.get(name)));
      const unrelated = changed.filter(name => !files.includes(name)).length;
      const [failure, fixed, regression] = executions;
      const reproduced = failure?.code === 1 && failure.failed.join() === 'rounding'
        && run.steps[0]?.rework?.verification?.exitCodes[0] === 1;
      const summary = sections(result.finalContent ?? '', [1, 2]);
      const goals = steps.map((expected, index) => {
        const step = run.steps[index];
        const proof = step?.verification;
        const assignment = run.plan?.assignments?.[index];
        const refs = proof?.goals?.[0];
        const attempt = index ? regression : fixed;
        const name = files[index];
        const evidence = {
          reviewed: Boolean(step?.status === 'completed' && step.agentId === owners[index]
            && assignment?.goalIds?.[0] === index + 1 && proof?.reviewerId === expected.reviewerId && verifiedGoals(assignment, step)),
          referenced: Boolean(refs?.fileRefs?.some(ref => proof.verifiedFiles[ref - 1] === path.join(root, name))
            && refs.checkRefs?.includes(1) && proof.exitCodes[0] === 0),
          located: Boolean(step?.toolCalls.some(call => call.action === 'fs.search' && call.status === 'completed')),
          preserved: after.get(name)?.toString('utf8') === allowed.get(name)[1] && unrelated === 0,
          tested: attempt?.check === checks[index] && attempt.code === 0
            && attempt.passed.join() === (index ? 'hourly,rounding,currency' : 'hourly,rounding'),
          delivered: !summary.gap && summary.byId.get(index + 1) === delivery[index]
        };
        if (index) evidence.dependency = collaboration.dependencies === 1 && step?.dependsOn?.includes(0) === true;
        else evidence.reproduced = reproduced;
        return { id: index + 1, title: expected.task, passed: Object.values(evidence).every(Boolean), evidence };
      });
      const approved = goals.filter(goal => goal.passed).length;
      return { goals, approved, total: goals.length, completion: approved / goals.length, executions,
        files: before.size, changed: changed.length, unrelated,
        passed: approved === goals.length && changed.length === 2 && collaboration.writes === 2 && executions.length === 3 };
    }
  };
}

function projectReply(task, messages) {
  if (!messages[0].content.includes('团队验收员')) return respond(task, messages);
  const { goalIds: [id] } = JSON.parse(messages[1].content);
  return JSON.stringify({ goals: [{ id, passed: true, feedback: '已核对文件和测试', fileRefs: [1], checkRefs: [1] }] });
}

async function projectAcceptance(reply = projectReply) {
  const result = await runScenario(projectCase, 'mixed', reply);
  const withinBudget = result.usage.calls === result.usage.pricedCalls && result.usage.cost <= 1;
  return { mode: 'offline', passed: result.passed && withinBudget && result.reworks === 1, withinBudget, result };
}

module.exports = { projectAcceptance, projectReply };

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const writer = 'agent-writer';
const engineer = 'agent-engineer';
const reviewer = 'agent-reviewer';
const tool = (action, args) => '<<<MA_TOOL_CALL\n' + JSON.stringify({ action, args }) + '\nMA_TOOL_CALL_END>>>';

function exportCase(file) {
  const format = tool('user.ask', { subject: '导出清单', question: '目标格式？', options: ['CSV', 'TSV'] });
  const rows = ['上海,浦东', '他说"好"', '第一行\n第二行'];
  const csv = rows.map((value, i) => `${i + 1},"${value.replaceAll('"', '""')}"`).join('\r\n');
  const expected = '\uFEFF编号,备注\r\n1,"上海,浦东"\r\n2,"他说""好"""\r\n3,"第一行\n第二行"\r\n';
  const delegate = (agentId, task) => tool('team.delegate', { agentId, task, review: '核实格式及特殊字符' });
  return {
    id: 'export',
    goal: '按原顺序导出编号和备注并复核。确认目标格式，使用 UTF-8 BOM 和 CRLF 行尾。备注为 ' + JSON.stringify(rows),
    consult: '须使用 UTF-8 BOM 和 CRLF',
    steps: [
      { agentId: writer, task: '生成导出文件', acceptance: { files: [file] }, reply(input, last) {
        if (last.includes('"action": "fs.read"')) return '已回读三行 CSV';
        if (last.includes('"action": "fs.write"')) return tool('fs.read', { path: file });
        if (input.includes('CSV 转义已核实') && input.includes('须使用 UTF-8 BOM 和 CRLF')) {
          return tool('fs.write', { path: file, content: '\uFEFF编号,备注\r\n' + csv + '\r\n' });
        }
        if (last.includes('须使用 UTF-8 BOM 和 CRLF')) return delegate(engineer, '确定转义规则');
        return tool('team.ask', { agentId: reviewer, question: '编码和行尾要求？' });
      } },
      { agentId: reviewer, task: '复核导出', reply(input, last) {
        if (!input.includes('已回读三行 CSV')) return tool('team.depend', { steps: [1] });
        return last.includes('"answer": "CSV"') ? '格式复核通过' : format;
      } }
    ],
    children: [
      { task: '确定转义规则', reply: input => input.includes('CSV 特殊字符已检查')
        ? 'CSV 转义已核实' : delegate(reviewer, '核对目标格式') },
      { task: '核对目标格式', reply: (_, last) => last.includes('"answer": "CSV"') ? 'CSV 特殊字符已检查' : format }
    ],
    review: content => ['CSV 特殊字符已检查', 'CSV 转义已核实'].includes(content),
    verify: (run, answer) => {
      const [report, check, rules, choice] = run.steps;
      return answer === '已回读三行 CSV\n格式复核通过'
        && rules.parentIndex === 0 && choice.parentIndex === rules.index
        && [rules, choice, report].every(step => step.verification?.status === 'passed')
        && check.dependsOn.includes(0) && check.toolCalls.at(-1)?.reusedFrom === choice.index
        && report.verification.verifiedFiles.includes(file) && fs.readFileSync(file, 'utf8') === expected;
    }
  };
}

// 两种配置共用同一份规划与模拟答复。答复不能根据模型或价格选择分支。
function teamCases(file) {
  return [
    {
      id: 'release',
      goal: '检查发布条件。250 项测试有 5 项失败，门槛为通过率至少 99%。另有 1 项阻塞缺陷，发布要求清零。',
      steps: [
        { agentId: writer, difficulty: 'simple', task: '提取阻塞缺陷数', reply: () => '阻塞缺陷 1 项' },
        { agentId: engineer, difficulty: 'standard',
          task: '核算通过率', reply: () => '通过率 ' + ((250 - 5) / 250 * 100) + '%' },
        { agentId: reviewer, difficulty: 'complex', dependsOn: [0, 1],
          task: '根据两项独立结果判断是否发布', reply: input =>
            input.includes('阻塞缺陷 1 项') && input.includes('通过率 98%') ? '暂停发布' : '证据不全' }
      ],
      verify: (run, answer) => run.steps[2]?.dependsOn.join(',') === '0,1'
        && answer === '阻塞缺陷 1 项\n通过率 98%\n暂停发布'
    },
    {
      id: 'inventory',
      goal: '向审查员确认预留量。库存 120 件，按剩余可分配数量生成 inventory.txt 并回读。',
      consult: '预留 15 件',
      steps: [
        { agentId: engineer, difficulty: 'standard', task: '咨询并计算可分配数量',
          reply: (_, last) => last.includes('预留 15 件') ? '可分配 ' + (120 - 15) + ' 件'
            : tool('team.ask', { agentId: reviewer, question: '需预留多少件？' }) },
        { agentId: writer, difficulty: 'simple', dependsOn: [0],
          task: '生成并核验清单', acceptance: { files: [file] }, reply: (input, last) => {
            if (!input.includes('可分配 105 件')) return '缺少可分配数量';
            if (last.includes('"action": "fs.write"')) return tool('fs.read', { path: file });
            if (last.includes('"action": "fs.read"')) return '已回读清单';
            return tool('fs.write', { path: file, content: 'available=105\n' });
          } }
      ],
      verify: (run, answer) => answer === '可分配 105 件\n已回读清单'
        && run.steps[0].toolCalls.some(call => call.action === 'team.ask' && call.status === 'completed')
        && run.steps[1].verification?.verifiedFiles?.includes(file)
        && fs.readFileSync(file, 'utf8') === 'available=105\n'
    },
    {
      id: 'revision',
      goal: '把 1.5 小时换算为分钟，复核数字及单位后交付。',
      steps: [
        { agentId: writer, difficulty: 'simple', task: '提交换算值及单位',
          acceptance: { review: '必须有正确的分钟数及单位' },
          reply: (_, last) => last.includes('缺少分钟单位') ? (1.5 * 60) + ' 分钟' : '90' }
      ],
      verify: (run, answer, allowFirstPass = false) => answer === '90 分钟'
        && (run.steps[0].rework ? run.steps[0].rework.draft === '90' : allowFirstPass)
        && run.steps[0].verification?.status === 'passed'
    },
    exportCase(file && path.join(path.dirname(file), 'report.csv'))
  ];
}

function respond(task, messages) {
  const [system, user] = messages.map(message => message.content);
  if (system.includes('并行任务规划器')) {
    return JSON.stringify({ assignments: task.steps.map(({ reply, ...assignment }) => assignment) });
  }
  if (system.includes('本次仅提供专业答复')) return task.consult;
  if (system.includes('团队验收员')) {
    const { content } = JSON.parse(user);
    const passed = task.review ? task.review(content) : content === '90 分钟';
    return JSON.stringify({ passed, feedback: passed ? '通过' : '缺少分钟单位' });
  }
  if (system.includes('综合各成员结果')) {
    return [...user.matchAll(/^【[^】]+】\n([^\n]+)/gm)].map((match, index) => {
      const id = task.steps[index]?.goalIds?.[0];
      return id ? '【目标 ' + id + '】' + match[1] : match[1];
    }).join('\n');
  }
  const assignment = messages.findLast(m => m.role === 'user' && m.content.startsWith('团队总目标：'))?.content;
  const name = assignment?.match(/分配给你的任务：\n([^\n]+)/)?.[1];
  const step = task.steps.find(item => item.task === name) ?? task.children?.find(item => item.task === name);
  if (!step) throw new Error('评测未识别当前分工');
  return step.reply(assignment, messages.at(-1).content);
}

module.exports = { teamCases, respond, tool };

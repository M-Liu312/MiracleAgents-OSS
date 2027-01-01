'use strict';

// Exercise the installed team's real IPC and HTTP path using an isolated profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { withClient, evaluate } = require('./smoke-packaged.cjs');

const assignments = [
  { agentId: 'agent-writer', task: '撰写验收报告', acceptance: { review: '必须包含准确版本号' } },
  { agentId: 'agent-reviewer', task: '复核最终报告', dependsOn: [0] }
];
const consult = (agentId, question) => '<<<MA_TOOL_CALL\n' +
  JSON.stringify({ action: 'team.ask', args: { agentId, question } }) + '\nMA_TOOL_CALL_END>>>';
const followUp = process.argv.includes('--follow-up');
const legacyHistory = process.argv.includes('--legacy-history');
const outputLimit = process.argv.includes('--output-limit');
const partialReport = '报告已修订，' + '项目验收记录。'.repeat(1889);
const evidenceReview = process.argv.includes('--evidence-review');
const reassignGoal = process.argv.includes('--reassign-goal');
const crossReview = reassignGoal || evidenceReview || process.argv.includes('--cross-review');
const proseGoals = crossReview || process.argv.includes('--prose-goals');
const missingGoal = proseGoals || process.argv.includes('--missing-goal');
const parallel = process.argv.includes('--parallel-questions');
const replace = process.argv.includes('--replace');
const replan = replace || process.argv.includes('--replan');
const recursive = replan || process.argv.includes('--recursive');
const consultFirst = recursive && followUp;
const delegated = recursive || process.argv.includes('--delegate');
const evidenceIndex = recursive ? 3 : 2;
const fileRevision = process.argv.includes('--file-revise');
const refresh = process.argv.includes('--refresh');
const subjects = refresh || process.argv.includes('--subjects');
const revisedAnswer = subjects ? '自适应版式' : '单栏';
const revise = subjects || fileRevision || process.argv.includes('--revise');
const restart = revise || delegated || process.argv.includes('--restart');
const sharedChoice = restart || process.argv.includes('--shared-choice');
const question = subject => '<<<MA_TOOL_CALL\n' + JSON.stringify({
  action: 'user.ask', args: { subject, question: '报告版式？', options: ['单栏', '双栏'] }
}) + '\nMA_TOOL_CALL_END>>>';
function delivery(owner, input, output, answer = '双栏') {
  if (!sharedChoice) return [[owner, input, output]];
  const steps = [[owner, input, question(subjects ? '报告内文' : undefined)]];
  const evidence = '"answer": "' + answer + '"';
  if (subjects) steps.push([owner, evidence, question('数据附表')]);
  steps.push([owner, subjects ? '"answer": "单栏"' : evidence, output]);
  return steps;
}
function scenario(report) {
  if (missingGoal) {
    const verdict = (id, opinion) => JSON.stringify({ goals: [{ id, passed: true, feedback: '已核实原稿', ...opinion }] });
    const prompt = proseGoals ? '片段 2、3 须分别标为 goal' : '须覆盖目标 1 至 2';
    const initial = proseGoals ? { agentId: 'agent-writer', task: '编写需求文档' } : assignments[0];
    const first = proseGoals ? '需求文档包含租赁结算' : '版本通过验收';
    const second = proseGoals ? '开发文档包含账单接口' : '依据为签收记录';
    const rejected = verdict(2, { passed: false, feedback: '缺少账单接口' });
    const vote = JSON.stringify({ ...JSON.parse(rejected), replacement: { agentId: 'agent-multimodal' } });
    return [
      ['coordinator', prompt, JSON.stringify({ goalRoles: proseGoals ? ['context', 'goal', 'context'] : undefined,
        assignments: [{ ...initial, goalIds: [1] }] })],
      ['coordinator', '仅补齐未分配的目标 2。', JSON.stringify({ assignments: [{ ...assignments[1],
        task: proseGoals ? '编写开发文档' : '补充依据', goalIds: [2], reviewerId: 'agent-engineer',
        ...(crossReview && { difficulty: 'complex', secondReviewerId: 'agent-coordinator' }) }] })],
      ['writer', initial.task, first],
      ['coordinator', first, verdict(1)],
      ...(reassignGoal ? [
        ['reviewer', first, '未通过的开发初稿'],
        ['engineer', '未通过的开发初稿', rejected],
        ['coordinator', '未通过的开发初稿', rejected],
        ['reviewer', '缺少账单接口', '未通过的开发修订稿'],
        ['engineer', '未通过的开发修订稿', vote],
        ['coordinator', '未通过的开发修订稿', vote],
        ['multimodal', first, second]
      ] : [['reviewer', first, second]]),
      ['engineer', second, verdict(2, evidenceReview && { quote: '账单接口' })],
      ...(crossReview ? [['coordinator', second, verdict(2, evidenceReview && {
        passed: false, feedback: '账单接口依据未定位', gap: 'evidence' })]] : []),
      ...(evidenceReview ? [['coordinator', '仅求证以下目标', verdict(2, { quote: '账单接口' })]] : []),
      ['coordinator', second, `【目标 1】${first}\n【目标 2】${second}`]
    ];
  }
  const pass = JSON.stringify({ passed: true, feedback: '达到验收要求' });
  const change = (action, args) => '<<<MA_TOOL_CALL\n' + JSON.stringify({ action, args }) + '\nMA_TOOL_CALL_END>>>';
  const delegate = (agentId, task) => change('team.delegate', { agentId, task, review: '需要两条可验证依据' });
  if (refresh) return [
    ['coordinator', '并行任务规划器', JSON.stringify({ assignments })],
    ['writer', '撰写验收报告', question('报告内文')],
    ['writer', '"answer": "双栏"', '原版 0.6.0'],
    ['coordinator', '原版 0.6.0', pass],
    ['reviewer', '原版 0.6.0', consult('agent-writer', '请确认正文格式')],
    ['writer', '请确认正文格式', '旧排版依据'],
    ['reviewer', '旧排版依据', delegate('agent-engineer', '独立核实附表')],
    ['engineer', '独立核实附表', question('数据附表')],
    ['engineer', '"answer": "单栏"', '附表核实完成'],
    ['coordinator', '附表核实完成', pass],
    ['writer', revisedAnswer, '新版报告 0.6.0'],
    ['coordinator', '新版报告 0.6.0', pass],
    ['writer', '新版报告 0.6.0', '新版排版依据'],
    ['reviewer', '新版排版依据', '复核完成'],
    ['coordinator', '复核完成', '交付验收报告']
  ];
  if (delegated) {
    const worker = recursive ? 'multimodal' : 'engineer';
    if (recursive) delete assignments[1].dependsOn;
    return [
      ['coordinator', '并行任务规划器', JSON.stringify({ assignments })],
      ...(consultFirst ? [
        ['writer', 'team.delegate', consult('agent-engineer', '验收版本有哪些参考来源？')],
        ['engineer', '验收版本有哪些参考来源', consult('agent-coordinator', '版本材料归档在哪里？')],
        ['coordinator', '版本材料归档在哪里', '内部归档在签收清单'],
        ['engineer', '内部归档在签收清单', '请参考版本签收单']
      ] : []),
      ['writer', consultFirst ? '请参考版本签收单' : 'team.delegate', delegate('agent-engineer', '独立核对版本依据')],
      ...(recursive ? [
        ['reviewer', 'team.depend', change('team.depend', { steps: [1] })],
        ['engineer', '独立核对版本依据', delegate('agent-multimodal', '核实报告版式与数据来源')]
      ] : []),
      [worker, '需要两条可验证依据', question()],
      [worker, '"answer": "双栏"', '初步依据'],
      ['coordinator', '初步依据', JSON.stringify({ passed: false, feedback: '请补齐第二条依据',
        ...(replan && { consult: { agentId: 'agent-reviewer', question: '如何独立确认签收记录？' } }) })],
      ...(replan ? [['reviewer', '如何独立确认签收记录', '核实原始回执时间戳']] : []),
      ...(replace ? [
        [worker, '核实原始回执时间戳', '复评稿缺少原始数据'],
        ['coordinator', '复评稿缺少原始数据', JSON.stringify({ passed: false, feedback: '仍未核实来源',
          replacement: { agentId: 'agent-reviewer' } })],
        ['reviewer', '双栏', '两条独立依据已核对']
      ] : [[worker, replan ? '核实原始回执时间戳' : '请补齐第二条依据', '两条独立依据已核对']]),
      ['coordinator', '两条独立依据已核对', pass],
      ...(recursive ? [
        ['engineer', '两条独立依据已核对', '版本与来源一致'],
        ['coordinator', '版本与来源一致', pass]
      ] : []),
      ['writer', recursive ? '版本与来源一致' : '两条独立依据已核对', '报告定稿 0.6.0'],
      ['coordinator', '报告定稿 0.6.0', pass],
      ...delivery('reviewer', '报告定稿 0.6.0', '复核完成'),
      ['coordinator', '复核完成', '交付复核报告']
    ];
  }
  if (parallel) {
    assignments[0] = { agentId: 'agent-writer', task: '撰写验收报告' };
    assignments[1] = { agentId: 'agent-reviewer', task: '复核数据附表' };
    return [
      ['coordinator', '并行任务规划器', JSON.stringify({ assignments })],
      ['writer', '撰写验收报告', question('报告内文')],
      ['reviewer', '复核数据附表', question('数据附表')],
      ['writer', '"answer": "双栏"', '内文定稿'],
      ['reviewer', '"answer": "单栏"', '附表核实'],
      ['coordinator', '附表核实', '交付验收报告与附表']
    ];
  }
  if (fileRevision) assignments[0].acceptance.files = [report];
  const fileTool = content => '<<<MA_TOOL_CALL\n' + JSON.stringify({
    action: content ? 'fs.write' : 'fs.read', args: { path: report, content }
  }) + '\nMA_TOOL_CALL_END>>>';
  const read = fileTool();
  return [
    ['coordinator', '并行任务规划器', JSON.stringify({ assignments })],
    ['writer', '撰写验收报告', consult('agent-engineer', '应核对什么信息？')],
    ...(followUp ? [
      ['engineer', '应核对什么信息', consult('agent-reviewer', '发布依据是什么？')],
      ['reviewer', '发布依据是什么', '发布依据是签收记录'],
      ['engineer', '发布依据是签收记录', '需要核对版本清单']
    ] : [['engineer', '应核对什么信息', '需要核对版本清单']]),
    ...delivery('writer', '需要核对版本清单', fileRevision ? fileTool('排版初稿') : '待修订的报告'),
    ...(fileRevision ? [
      ['writer', 'fs.write', read],
      ['writer', '排版初稿', '待修订的报告']
    ] : []),
    ['coordinator', '待修订的报告', JSON.stringify({ passed: false, feedback: '请补充版本号' })],
    ...(outputLimit ? [
      ['writer', '请补充版本号', partialReport, 'length'],
      ['writer', partialReport.slice(-128), '版本 0.6.0']
    ] : [['writer', '请补充版本号', '报告已修订，版本 0.6.0']]),
    ['coordinator', '报告已修订', JSON.stringify({ passed: true, feedback: '符合要求' })],
    ...(revise ? [
      ['writer', revisedAnswer, fileRevision ? read : '新版报告 0.6.0'],
      ...(fileRevision ? [
        ['writer', '排版初稿', fileTool('报告定稿 0.6.0')],
        ['writer', 'fs.write', read],
        ['writer', '报告定稿 0.6.0', '新版报告 0.6.0']
      ] : []),
      ['coordinator', '新版报告 0.6.0', JSON.stringify({ passed: true, feedback: '修订符合要求' })]
    ] : []),
    ...delivery('reviewer', revise ? '新版报告 0.6.0' : '报告已修订', '复核完成', revise ? revisedAnswer : '双栏'),
    ['coordinator', '复核完成', '交付 0.6.0 验收报告']
  ];
}

async function main() {
  const source = process.argv[2] === '--source';
  const binary = fs.realpathSync(source ? require('electron') : process.argv[2]);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-installed-team-'));
  const file = path.join(profile, 'team.json');
  const goal = proseGoals ? '公司经营摄影器材租赁，给我一个需求文档和开发文档。'
    : missingGoal ? '验收要求：\n1. 报告验收结论\n2. 补充依据' : '整理版本验收报告并复核';
  const legacy = Array.from({ length: 4 }, (_, i) => ({
    id: 'legacy-' + i, role: 'assistant', kind: 'agent-result', content: '旧成员专属记录'.repeat(3000)
  }));
  const archived = { id: 'previous', groupId: 'group-default', status: 'completed',
    createdAt: '2020-01-01T00:00:00.000Z', steps: [{ index: 0, status: 'completed', content: '已归档成果' }] };
  let rejected = false;
  const report = path.join(profile, 'workspace', 'report.txt');
  const turns = scenario(report);
  const remaining = turns.slice();
  const calls = [];
  let failure;
  const server = http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { messages, model, stream, max_tokens: maxTokens } = JSON.parse(body);
      assert.equal(req.url, '/v1/chat/completions');
      assert.equal(req.headers.authorization, 'Bearer offline-team');
      if (legacyHistory) {
        assert.doesNotMatch(body, /旧成员专属记录/);
        if (!rejected) {
          assert.equal(model, 'local-coordinator');
          rejected = true;
          res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: '模拟拒绝正文' } }));
          return;
        }
        if (model === 'local-writer' && calls.length === 1) assert.equal(body.split(goal).length, 2);
      }
      const index = parallel || recursive ? remaining.findIndex(([name]) => model === 'local-' + name) : 0;
      assert.ok(index >= 0, '出现未预期的模型请求');
      const [owner, expected, content, finish = 'stop'] = remaining.splice(index, 1)[0];
      if (finish === 'length') {
        assert.ok(stream && maxTokens >= 32768, '返工输出预算未提升');
        console.log('Truncated member output at 12651 tokens, requested', maxTokens);
      }
      assert.equal(model, 'local-' + owner);
      assert.ok(messages.some(m => m.content.includes(expected)), '缺少前置证据 ' + expected);
      if (reassignGoal && expected === '未通过的开发修订稿') {
        const input = JSON.parse(messages[1].content);
        assert.deepEqual(input.failedIds, [2]);
        assert.ok(input.peers.some(peer => peer.id === 'agent-multimodal'));
        assert.ok(input.peers.every(peer => !['agent-coordinator', 'agent-engineer', 'agent-reviewer'].includes(peer.id)));
      }
      if (reassignGoal && owner === 'multimodal') {
        assert.match(JSON.stringify(messages), /仅限文字交付/);
        assert.doesNotMatch(JSON.stringify(messages), /未通过的开发|缺少账单接口/);
      }
      if (refresh && calls.length >= 10) assert.doesNotMatch(JSON.stringify(messages), /旧排版依据|原版 0\.6\.0|双栏/);
      if (owner === 'writer') assert.ok(!JSON.stringify(messages).includes('发布依据是签收记录'));
      if (replan && owner !== 'multimodal') assert.doesNotMatch(JSON.stringify(messages), /核实原始回执时间戳/);
      if (replace && owner === 'reviewer') {
        assert.doesNotMatch(JSON.stringify(messages), /复评稿缺少原始数据|初步依据/);
        if (expected === '双栏') assert.match(JSON.stringify(messages), /需要两条可验证依据/);
      }
      if (recursive && ['writer', 'reviewer'].includes(owner)) assert.doesNotMatch(JSON.stringify(messages), /两条独立依据已核对/);
      if (consultFirst) {
        if (owner === 'writer' && expected === '版本与来源一致') assert.match(JSON.stringify(messages), /请参考版本签收单/);
        if (owner !== 'writer') assert.doesNotMatch(JSON.stringify(messages), /请参考版本签收单/);
        if (owner !== 'engineer') assert.doesNotMatch(JSON.stringify(messages), /内部归档在签收清单/);
      }
      if (owner === 'reviewer' || calls.length === turns.length - 1) {
        assert.ok(!JSON.stringify(messages).includes('待修订的报告'));
        if (revise) assert.ok(!JSON.stringify(messages).includes('报告已修订'));
      }
      calls.push(owner);
      const answer = { role: 'assistant', content };
      const usage = finish === 'length'
        ? { prompt_tokens: 8041, completion_tokens: 12651, total_tokens: 20692, completion_tokens_details: { reasoning_tokens: 4681 } }
        : { prompt_tokens: 100, completion_tokens: 16, total_tokens: 116 };
      const response = JSON.stringify({ model, usage, choices: [{ [stream ? 'delta' : 'message']: answer, finish_reason: finish }] });
      if (stream) res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ' + response + '\n\ndata: [DONE]\n\n');
      else res.writeHead(200, { 'Content-Type': 'application/json' }).end(response);
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end('Unexpected test request');
    }
  });
  try {
    if (legacyHistory || refresh) {
      fs.writeFileSync(file, JSON.stringify({ messages: { 'group-default': legacy }, runs: [archived] }));
    }
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const launch = (resumeId = null) => withClient(binary, profile, socket => evaluate(socket, `(async () => {
      const { team, providers, memories } = window.ma;
      const resumeId = ${JSON.stringify(resumeId)};
      if (!document.querySelector('.app-shell')) await new Promise((resolve, reject) => {
        const ready = new MutationObserver(() => {
          if (!document.querySelector('.app-shell')) return;
          clearTimeout(timeout);
          ready.disconnect();
          resolve();
        });
        const timeout = setTimeout(() => {
          ready.disconnect();
          reject(new Error('主界面未就绪'));
        }, 10000);
        ready.observe(document, { childList: true, subtree: true });
      });
      if (!resumeId) {
        await memories.setAutoExtract(false);
        await providers.save({ id: 'offline', baseUrl: 'http://127.0.0.1:${server.address().port}/v1',
          selectedModel: 'local-coordinator', apiKey: 'offline-team', makeActive: true });
        for (const agent of (await team.snapshot()).agents) {
          await team.saveAgent({ ...agent, enabled: true, providerId: 'offline', model: agent.id.replace('agent-', 'local-') });
        }
        if (${legacyHistory}) {
          const denied = await team.send({ groupId: 'group-default', text: ${JSON.stringify(goal)} });
          const run = (await team.snapshot()).runs.find(r => r.id === denied.runId);
          if (denied.ok || !/local-coordinator.*403.*未派发/.test(denied.error) || run.steps.length !== 0)
            throw new Error('总调度鉴权失败后未按预期停止');
        }
      }
      const dialogs = new Set();
      const observer = new MutationObserver(async () => {
        const dialog = document.querySelector('.task-question[open]');
        if (!dialog || dialogs.has(dialog) || !dialog.textContent.includes('报告版式？')) return;
        if (${parallel}) {
          const fields = dialog.querySelectorAll('.question-list section');
          if (fields.length !== 2) return;
          dialogs.add(dialog);
          for (const field of fields) {
            const body = field.querySelector('bdi')?.textContent === '报告内文';
            field.querySelectorAll('input')[body ? 1 : 0].click();
          }
          setTimeout(() => dialog.querySelector('.primary').click(), 0);
          return;
        }
        dialogs.add(dialog);
        const expected = ${subjects} ? '团队内同一对象共享' : '本次团队任务内共享';
        const subject = dialog.querySelector('h2 bdi')?.textContent;
        if (resumeId || !dialog.textContent.includes(expected) ||
            (${subjects} && subject !== (dialogs.size === 1 ? '报告内文' : '数据附表'))) {
          dialog.querySelector('footer button').click();
          return;
        }
        if (${restart} && dialogs.size === ${refresh ? 2 : 1}) await team.pause((await team.snapshot()).runs[0].id);
        dialog.querySelectorAll('input')[dialogs.size === 1 ? 1 : 0].click();
        setTimeout(() => dialog.querySelector('.primary').click(), 0);
      });
      if (${sharedChoice || parallel}) observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      if (resumeId) {
        const before = JSON.stringify(await team.snapshot());
        const preview = await team.previewDecision(resumeId, 1);
        if (${subjects}) {
          const other = await team.previewDecision(resumeId, 2);
          if (preview.subject !== '报告内文' || other.subject !== '数据附表' || other.answer !== '单栏' ||
              other.version !== 1 || /报告内文|数据附表/.test(before)) throw new Error('决定对象隔离失败');
        }
        if (preview.question !== '报告版式？' || preview.answer !== '${revise ? revisedAnswer : '双栏'}' ||
            preview.version !== ${revise ? 2 : 1} ||
            preview.steps[${delegated ? evidenceIndex : 0}].kind !== 'direct' || preview.steps[1].kind !== 'downstream' ||
            preview.steps[1].from !== 0 || before.includes('双栏') ||
            JSON.stringify(await team.snapshot()) !== before) throw new Error('暂停任务的决定预览不符合预期');
      }
      const reply = resumeId ? await team.resume(resumeId)
        : await team.send({ groupId: 'group-default', text: ${JSON.stringify(goal)} });
      observer.disconnect();
      if (${revise} && !resumeId && reply.paused) {
        const preview = await team.previewDecision(reply.runId, 1);
        if (${refresh} && preview.refreshCount !== 1) throw new Error('待更新依据数量不符');
        if (${fileRevision} && (preview.blocked || preview.fileCount !== 1)) throw new Error('修订文件范围不符');
        const changed = await team.reviseDecision({ runId: reply.runId, id: 1,
          checkpointKey: preview.checkpointKey, answer: '${revisedAnswer}' });
        if (changed.version !== 2 || changed.requeued.join() !== '0') throw new Error('修订范围不符');
      }
      const run = (await team.snapshot()).runs.find(r => r.id === reply.runId);
      return { reply, dialogs: dialogs.size, status: run?.status, calls: run?.usage?.calls, steps: run?.steps.map(step => ({
        status: step.status, owner: step.agentId, reviewed: step.verification?.status,
        reworked: !!(step.rework || step.replacement?.rework), replaced: step.replacement?.rework.agentId,
        actions: step.toolCalls.map(c => c.action), via: step.toolCalls[0]?.viaModel,
        reusedFrom: step.toolCalls.find(c => c.action === 'user.ask')?.reusedFrom
      })) };
    })()`), { source });
    const first = await launch();
    if (failure) throw failure;
    if (legacyHistory) {
      assert.ok(rejected);
      const saved = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(saved, /模拟拒绝正文/);
      assert.deepEqual(JSON.parse(saved).messages['group-default'].slice(0, 4), legacy);
      console.log('Verified planner 403, same-group retry, legacy message isolation and persistence.');
    }
    if (restart) {
      assert.equal(first.status, 'paused', first.reply.error);
      assert.equal(first.dialogs, subjects ? 2 : 1);
      if (fileRevision) assert.equal(fs.readFileSync(report, 'utf8'), '排版初稿');
      assert.deepEqual(first.steps.map(step => step.status), delegated ? [...Array(evidenceIndex).fill('queued'), replace ? 'queued' : 'completed']
        : refresh ? ['queued', 'queued', 'completed'] : [revise ? 'queued' : 'completed', 'queued']);
      const saved = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(saved, /报告版式？|双栏|单栏|报告内文|数据附表|自适应版式/);
      if (replan) assert.doesNotMatch(saved, /核实原始回执时间戳|如何独立确认签收记录/);
      const checkpoint = JSON.parse(saved).checkpoints[first.reply.runId];
      if (delegated) {
        assert.equal(checkpoint.state.version, replace ? 8 : consultFirst ? 7 : recursive ? 6 : 5);
        if (replace) {
          assert.equal(first.steps[3].owner, 'agent-reviewer');
          assert.equal(first.steps[3].replaced, 'agent-multimodal');
        }
        if (consultFirst) {
          assert.doesNotMatch(saved, /请参考版本签收单|内部归档在签收清单|验收版本有哪些参考来源/);
          assert.equal(checkpoint.state.evidence.length, 1);
          const [[index, sealed]] = checkpoint.state.evidence;
          assert.equal(index, 0);
          assert.doesNotMatch(Buffer.from(sealed, 'base64').toString(), /请参考版本签收单/);
        }
        assert.doesNotMatch(saved, /需要两条可验证依据/);
      }
      assert.equal(checkpoint.state.decisions.length, subjects ? 2 : 1);
      if (refresh) {
        assert.equal(checkpoint.state.version, 9);
        assert.doesNotMatch(saved, /旧排版依据|请确认正文格式/);
      } else if (subjects) assert.equal(checkpoint.state.version, 4);
      for (const value of checkpoint.state.decisions) {
        assert.doesNotMatch(Buffer.from(value, 'base64').toString(), /报告版式？|双栏|单栏|报告内文|数据附表|自适应版式/);
      }
    }
    const result = restart ? await launch(first.reply.runId) : first;
    if (failure) throw failure;
    assert.ok(result.reply.ok, result.reply.error);
    assert.equal(result.reply.finalContent, turns.at(-1)[2]);
    assert.equal(result.status, 'completed');
    assert.equal(remaining.length, 0);
    assert.equal(result.calls, calls.length);
    if (outputLimit) {
      const run = JSON.parse(fs.readFileSync(file)).runs.find(item => item.id === result.reply.runId);
      assert.ok(run.steps[0].content === partialReport + '版本 0.6.0', '续写丢失或重复正文');
      assert.equal(run.usage.outputTokens, 12651 + 16 * (calls.length - 1));
      console.log('Verified complete member text and separate usage after SSE truncation', run.steps[0].content.length);
    }
    const owners = assignments.map(item => item.agentId);
    if (reassignGoal) owners[1] = 'agent-multimodal';
    if (delegated || refresh) owners.push('agent-engineer');
    if (recursive) owners.push(replace ? 'agent-reviewer' : 'agent-multimodal');
    assert.deepEqual(result.steps.map(step => step.owner), owners);
    assert.ok(result.steps.every(step => step.status === 'completed'));
    if (missingGoal) {
      const run = JSON.parse(fs.readFileSync(file)).runs.find(item => item.id === result.reply.runId);
      assert.deepEqual(run.plan.assignments.map(step => [step.goalIds, step.dependsOn]), [[[1], []], [[2], [0]]]);
      if (proseGoals) {
        assert.deepEqual(run.plan.goalParts.map(p => p.role), ['context', 'goal', 'goal']);
        assert.deepEqual(run.plan.goalParts.slice(1).map(p => goal.slice(p.start, p.end)), ['给我一个需求文档', '开发文档']);
      }
      assert.ok(result.steps.every(step => step.reviewed === 'passed'));
      assert.equal(run.usage.breakdown.find(item => item.phase === 'replan')?.calls, 1);
      if (crossReview) {
        const check = run.steps[1].verification;
        assert.equal(check.reviewerId, 'agent-engineer');
        assert.equal(check.secondReviewerId, 'agent-coordinator');
        assert.deepEqual(check.goals[0].opinions.map(item => item.passed), [true, true]);
        assert.equal(run.usage.breakdown.filter(item => item.phase === 'review').reduce((n, item) => n + item.calls, 0), reassignGoal ? 7 : 3);
        if (reassignGoal) {
          assert.equal(result.steps[1].replaced, 'agent-reviewer');
          assert.equal(run.plan.assignments[1].routing.model, 'local-multimodal');
          assert.equal(run.steps[1].replacement.verification.status, 'failed');
          assert.deepEqual(run.steps[1].toolCalls, []);
          assert.equal(run.usage.breakdown.filter(item => item.phase === 'rework').reduce((n, item) => n + item.calls, 0), 2);
        }
        if (evidenceReview) {
          assert.equal(check.goals[0].opinions[1].prior.feedback, '账单接口依据未定位');
          assert.equal(check.goals[0].opinions[1].quote, '账单接口');
          assert.equal(run.steps[1].rework, undefined);
          assert.equal(run.usage.breakdown.find(item => item.phase === 'evidence')?.calls, 1);
        }
      }
      console.log('Verified planning repair, owners, dependency, goal reviews and delivery.', { crossReview, evidenceReview, reassignGoal, calls });
      return;
    }
    if (refresh) {
      assert.equal(result.dialogs, 0);
      assert.equal(result.reply.runId, first.reply.runId);
      assert.deepEqual(result.steps[1].actions, ['team.ask', 'team.delegate', 'team.ask']);
      assert.equal(result.steps[2].reviewed, 'passed');
      const data = JSON.parse(fs.readFileSync(file));
      assert.equal(data.checkpoints[first.reply.runId], undefined);
      assert.deepEqual(data.runs.find(item => item.id === archived.id), archived);
      assert.deepEqual(data.messages['group-default'].slice(0, legacy.length), legacy);
      console.log('Verified revised decision, restart, refreshed answer and delivery.', { calls });
      return;
    }
    if (delegated) {
      assert.equal(result.dialogs, 0);
      assert.equal(result.reply.runId, first.reply.runId);
      assert.equal(result.steps[2].reviewed, 'passed');
      assert.ok(result.steps[evidenceIndex].reworked);
      if (recursive) {
        assert.equal(result.steps[3].reviewed, 'passed');
        if (replan) assert.deepEqual(result.steps[3].actions, ['user.ask', 'team.ask']);
        assert.deepEqual(result.steps[2].actions, ['team.delegate']);
        assert.deepEqual(result.steps[1].actions, ['team.depend', 'user.ask']);
      }
      assert.equal(result.steps[0].reviewed, 'passed');
      assert.deepEqual(result.steps[0].actions, consultFirst ? ['team.ask', 'team.delegate'] : ['team.delegate']);
      assert.equal(result.steps[1].reusedFrom, evidenceIndex);
      assert.equal(JSON.parse(fs.readFileSync(file)).checkpoints[first.reply.runId], undefined);
      console.log('Verified child review, rework, pause, restart, parent continuation and delivery.', { calls });
      return;
    }
    if (parallel) {
      assert.equal(result.dialogs, 1);
      assert.deepEqual(result.steps.map(s => s.actions), [['user.ask'], ['user.ask']]);
      console.log('Verified two concurrent team questions in one dialog with separate answers.', { calls });
      return;
    }
    assert.equal(result.steps[0].reviewed, 'passed');
    assert.equal(result.steps[0].reworked, !revise);
    assert.equal(result.dialogs, sharedChoice && !restart ? 1 : 0);
    if (restart) {
      assert.equal(result.reply.runId, first.reply.runId);
      assert.equal(result.steps[1].reusedFrom, 0);
      assert.equal(JSON.parse(fs.readFileSync(file)).checkpoints[first.reply.runId], undefined);
    }
    const questions = Array(subjects ? 2 : Number(sharedChoice)).fill('user.ask');
    const expectedActions = ['team.ask', ...questions];
    if (fileRevision) {
      expectedActions.push('fs.write', 'fs.read', 'fs.read', 'fs.write', 'fs.read');
      assert.equal(fs.readFileSync(report, 'utf8'), '报告定稿 0.6.0');
    }
    assert.deepEqual(result.steps[0].actions, expectedActions);
    assert.deepEqual(result.steps[1].actions, questions);
    if (followUp) assert.equal(result.steps[0].via, 'local-reviewer');
    console.log('Verified planning, peer consultation, rejection, revision, approval, dependency and synthesis.',
      { dialogs: first.dialogs, resumedDialogs: restart ? result.dialogs : undefined, calls });
  } catch (error) {
    console.error('Completed mock calls:', calls.length, 'of', turns.length, 'Next participant:', turns[calls.length]?.[0]);
    throw failure || error;
  } finally {
    server.close();
    server.closeAllConnections();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });

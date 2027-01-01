'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { withClient, evaluate } = require('./smoke-packaged.cjs');
const { verifiedGoals } = require('../src/main/team/goal-list');
const { fingerprint } = require('../src/main/services/craft-checkpoint');
const goal = '示例企业有多个网点，跨地区业务较多，主要是摄影器材租赁，采用分时计费。计划开发一套财务软件，给我一个需求文档和开发文档。';
const source = process.argv.includes('--source');
const shareReviewDocuments = process.argv.includes('--share-new-docs');
const root = path.resolve(__dirname,'..');
const base = path.join(root,'release','0.7.3-live');
const home = path.join(process.env.APPDATA,'MiracleAgents NG');
const read = name => JSON.parse(fs.readFileSync(path.join(home,name),'utf8'));
const write = (folder,name,value) => fs.writeFileSync(path.join(folder,name),value);
function archiveDocuments(profile,out,run) {
  const workspace = path.join(profile,'workspace');
  const files = [];
  if (!fs.existsSync(workspace)) return files;
  assert.equal(fs.realpathSync(workspace),path.join(fs.realpathSync(profile),'workspace'));
  const folder = path.join(out,'documents');
  fs.mkdirSync(folder);
  for(const entry of fs.readdirSync(workspace,{withFileTypes:true})){
    if(!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
    const file=path.join(workspace,entry.name);
    const stat=fs.lstatSync(file);
    assert.ok(stat.isFile() && stat.nlink===1 && stat.size<=2*1024*1024);
    const step=run?.steps.find(s=>s.verification?.verifiedFiles?.includes(file) && s.status==='completed');
    fs.copyFileSync(file,path.join(folder,entry.name),fs.constants.COPYFILE_EXCL);
    files.push({name:entry.name,bytes:stat.size,owner:step?.agentId,verified:step?.verification?.status==='passed'});
  }
  return files;
}
function checkDelivery(out) {
  const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
  const { run, files } = report;
  assert.equal(run.goal, goal);
  assert.equal(run.status, 'completed');
  assert.ok(run.usage.calls > 0 && run.usage.cost <= report.limit);
  const delivery = fs.readFileSync(path.join(out, '交付.md'), 'utf8');
  const [requirements, development] = [1, 2].map(id => {
    const index = run.plan.assignments.findIndex(a => a.goalIds?.includes(id));
    const step = run.steps[index];
    assert.equal(step?.status, 'completed', '目标未完成 ' + id);
    assert.ok(verifiedGoals(run.plan.assignments[index], step));
    const check = step.verification;
    assert.equal(check.verifiedFiles.length, 1);
    const name = path.basename(check.verifiedFiles[0]);
    const file = files.find(f => f.name === name);
    assert.ok(file?.verified && file.owner === step.agentId && file.bytes > 0);
    const body = fs.readFileSync(path.join(out, 'documents', name), 'utf8');
    assert.equal(Buffer.byteLength(body), file.bytes);
    if (report.shareReviewDocuments) {
      assert.deepEqual(check.reviewedDocument, { chars: body.length, digest: fingerprint(body) },
        '复核请求正文与归档文件未能匹配 ' + name);
    }
    assert.ok(delivery.includes(name), '交付未指明文件 ' + name);
    const key = fingerprint(check.verifiedFiles[0]);
    const calls = step.toolCalls.filter(c => c.status === 'completed');
    const firstWrite = calls.findIndex(c => c.action === 'fs.write' && c.artifactKey === key);
    assert.ok(firstWrite >= 0 && calls[firstWrite].created);
    assert.ok(calls.slice(firstWrite + 1).some(c => c.action === 'fs.read' && c.artifactKey === key));
    return { index, key, before: calls.slice(0, firstWrite), owner: step.agentId, dependencies: step.dependsOn };
  });
  assert.notEqual(requirements.owner, development.owner);
  assert.notEqual(requirements.key, development.key);
  assert.ok(development.dependencies.includes(requirements.index));
  assert.ok(development.before.some(c => c.action === 'fs.read' && c.sourceSteps?.includes(requirements.index)
    && c.artifactKey === requirements.key), '工程成员未在写入前读取上游需求');
  console.log('PASS 2/2', run.usage.calls, run.usage.totalTokens, run.usage.cost);
}

async function main() {
  if (process.argv[2] === '--check') return checkDelivery(path.resolve(process.argv[3]));
  assert.ok(process.argv.includes('--live'));
  const binary = source ? require('electron') : path.join(process.env.LOCALAPPDATA,'Programs','MiracleAgents NG','MiracleAgents NG.exe');
  assert.ok(fs.existsSync(binary));
  const {agents,groups,version} = read('team.json');
  const group = groups.find(g=>g.id==='group-default');
  assert.equal(group.projectId,'default');
  const members = agents.filter(a=>group.memberIds.includes(a.id) && a.enabled);
  const budgetArg = process.argv.indexOf('--budget');
  const budget = budgetArg < 0 ? 5 : Number(process.argv[budgetArg + 1]);
  assert.ok(Number.isFinite(budget) && budget > 0 && budget <= 5 && Math.round(budget * 100) / 100 === budget);
  const limit = Math.min(budget,group.runCostLimit || 5);
  fs.mkdirSync(base,{recursive:true});
  const out = fs.mkdtempSync(path.join(base,source?'source-':'installed-'));
  console.log(out);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(),'ma-live-team-'));
  try {
    for (const name of ['Local State','ma-ng-settings.json','model-usage.json','model-usage.json.pending']) {
      const file = path.join(home,name);
      if (fs.existsSync(file)) fs.copyFileSync(file,path.join(profile,name),fs.constants.COPYFILE_EXCL);
    }
    write(profile,'team.json',JSON.stringify({version,agents:members,groups:[group],runs:[],messages:[],checkpoints:[]}));
    await withClient(binary, profile, async socket=>{
      await evaluate(socket, `(() => {
        const badge=document.createElement('div');
        badge.textContent='隔离验收 · 设置不保留';
        badge.style.cssText='position:fixed;z-index:99999;top:0;left:45%;pointer-events:none;background:#604010;color:white;padding:4px 12px;border-radius:0 0 8px 8px';
        document.body.append(badge);
        window.liveIssues = [];
        window.ma.team.onEvent(event => {
          if (event.type === 'step-activity' && event.phase === 'tool-failed' && window.liveIssues.length < 40) {
            window.liveIssues.push({ step: event.stepIndex, label: event.label.slice(0, 200) });
          }
        });
      })()`);
      const bindings = members.map(({id,model,providerId,reasoningEffort})=>({id,model,providerId,reasoningEffort}));
      const actual = await evaluate(socket, "(async()=>{await window.ma.memories.setAutoExtract(false);const t=await window.ma.team.snapshot();return t.agents.filter(a=>t.groups.find(g=>g.id==='group-default').memberIds.includes(a.id)&&a.enabled).map(({id,model,providerId,reasoningEffort})=>({id,model,providerId,reasoningEffort}))})()");
      assert.deepEqual(actual.sort((a,b)=>a.id.localeCompare(b.id)),bindings.sort((a,b)=>a.id.localeCompare(b.id)));
      const input = { groupId: group.id, text: goal, runCostLimit: limit, shareReviewDocuments };
      await evaluate(socket, "void window.ma.team.send("+JSON.stringify(input)+").then(v=>window.liveResult=v).catch(e=>window.liveResult={ok:false,error:String(e)})");
      let last='';
      for(let i=0;i<900;i++){
        await delay(2000);
        const state=await evaluate(socket,"(async()=>{const t=await window.ma.team.snapshot();const r=t.runs[0];return {status:r?.status,steps:r?.steps.map(s=>[s.agentId,s.status,s.toolCalls.length,s.invalidToolRounds,s.error?.slice(0,90)]),calls:r?.usage?.calls,dialog:document.querySelector('.task-question[open]')?.textContent?.slice(0,240),done:!!window.liveResult}})()");
        if(last!==JSON.stringify(state)){last=JSON.stringify(state);console.log(new Date().toISOString(),last);}
        if(!state.done) continue;
        const {result,run}=await evaluate(socket,"(async()=>({result:window.liveResult,run:(await window.ma.team.snapshot()).runs[0]}))()");
        assert.ok(!run || run.goal===goal);
        const files=archiveDocuments(profile,out,run);
        const issues = await evaluate(socket, 'window.liveIssues');
        write(out,'report.json',JSON.stringify({source,goal,limit,bindings,shareReviewDocuments,run,files,issues,error:result.error},null,2));
        for(const step of run?.steps||[]) if(step.content) write(out,'step-'+step.index+'.md',step.content);
        if(result.finalContent) write(out,'交付.md',result.finalContent.split(path.join(profile,'workspace')).join('./documents'));
        console.log('final',run?.status,result.error?.slice(0,300),run?.usage?.totalTokens,run?.usage?.cost);
        assert.ok(result.ok && run.status==='completed' && result.finalContent);
        checkDelivery(out);
        return;
      }
      await evaluate(socket,"window.ma.team.snapshot().then(t=>window.ma.team.cancel(t.runs[0].id))");
      throw Error('live test timeout');
    },{source});
  } finally {
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:5});
  }
}
main().catch(e=>{ console.error(e.message.slice(0,450));process.exitCode=1; });

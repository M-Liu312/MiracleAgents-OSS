import { useMutation } from '@tanstack/react-query';
import type { ProviderConfig, StepVerification, TeamAgent, TeamRouteCost, TeamRun, TeamStep, TeamToolCall } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { formatCost, formatHitRatio } from '../../shared/lib/usage';
import { CODEX, effortLabel } from '../models/useCodexModels';

type StepRoute = Pick<TeamStep, 'routing' | 'difficulty' | 'verification' | 'rework' | 'replacement'>;

export const verificationLabel = {
  checking: '正在验收', passed: '验收通过', failed: '验收未通过', unverified: '尚未核实', reworking: '正在返工'
};

export interface TeamModelSettings {
  model?: { model?: string; providerLabel?: string };
  providers?: ProviderConfig[];
}

export function goalSources(goal?: string, plan?: TeamRun['plan']) {
  if (!goal || !plan) return [];
  if (plan.goalParts) return plan.goalParts.filter(part => part.role === 'goal').map(part => goal.slice(part.start, part.end));
  if (!plan.goalLines) return [];
  const lines = goal.split('\n');
  return plan.goalLines.map(index => lines[index]?.trim());
}

export function VerifiedFiles({ step, runId, refs }: {
  step: Pick<TeamStep, 'index' | 'verification'>; runId: string; refs?: number[];
}) {
  const reveal = useMutation({
    mutationFn: (fileIndex: number) => getIpc().workspaces.artifact({ runId, stepIndex: step.index, fileIndex })
  });
  return <>
    {step.verification?.verifiedFiles?.map((file, index) => (!refs || refs.includes(index + 1)) &&
      <div key={file}><code>{file}</code>
        {step.verification?.status === 'passed' && <button type="button" disabled={reveal.isPending}
          aria-label={`定位 ${file}`} onClick={() => reveal.mutate(index)}>定位</button>}
      </div>)}
    {reveal.error && <span role="alert">{reveal.error.message}</span>}
  </>;
}

export function GoalFeedback({ check, item }: {
  check?: StepVerification; item: NonNullable<StepVerification['goals']>[number];
}) {
  if (!item.opinions) return <span>{item.feedback}</span>;
  const names = [check?.reviewerName, check?.secondReviewerName];
  return <>{item.opinions.map((opinion, i) => {
    const label = <>{names[i]} · <strong data-status={opinion.passed ? 'passed' : 'failed'}>
      {opinion.prior && '求证后'}{opinion.passed ? '通过' : '退回'}
    </strong></>;
    if (!opinion.prior) return <span className="goal-opinion" key={i}>{label} {opinion.feedback}</span>;
    return <details className="goal-opinion" key={`${item.id}-${i}`}>
      <summary>{label}</summary>
      <div>初审 · {opinion.prior.feedback}</div>
      {opinion.quote && <div>原文 · “{opinion.quote}”</div>}
      {opinion.fileRefs?.length && <div>文件 · {opinion.fileRefs.join('、')}</div>}
      {opinion.checkRefs?.length && <div>检查 · {opinion.checkRefs.join('、')}</div>}
      <div>复核 · {opinion.feedback}</div>
    </details>;
  })}</>;
}

function ReworkFeedback({ check, fallback, stage = '' }: { check?: StepVerification; fallback: string; stage?: string }) {
  const disputed = check?.goals?.filter(goal => !goal.passed && goal.opinions);
  if (!disputed?.length) return <p>{stage}{fallback}</p>;
  return <>{disputed.map(item => <div className="goal-item" key={item.id}>{stage}目标 {item.id} · 退回
    <GoalFeedback check={check} item={item} />
  </div>)}</>;
}

export function VerificationNote({ step, runId, goal, plan }: {
  step: StepRoute & { index: number }; runId?: string; goal?: string; plan?: TeamRun['plan'];
}) {
  const detailed = Boolean(runId);
  const { verification, rework, replacement } = step;
  if (!verification && !replacement) return null;
  const { status, verifiedFiles = [], exitCodes = [], goals = [], reviewerName, reason, feedback } = verification ?? {};
  const sources = goals.length && detailed ? goalSources(goal, plan) : [];
  return (
    <div className="team-verification" tabIndex={detailed ? -1 : undefined}
      role={detailed ? 'group' : undefined} aria-label={detailed ? `第 ${step.index + 1} 步验收记录` : undefined}>
      {status && <strong data-status={status}>{verificationLabel[status]}</strong>}
      {replacement && <span>接替{replacement.rework.agentName} · 独立重做</span>}
      {rework && <span>{rework.first ? '第 2 次返工' : rework.upgraded ? '升级返工' : '原成员返工'} · {rework.model}</span>}
      {rework?.consultPeer && <span>补充求证 · {rework.consultPeer}</span>}
      {verifiedFiles.length > 0 && <span>回读一致 · {verifiedFiles.length} 个文件</span>}
      {detailed && verification?.reviewedDocument && (
        <span title="复核请求包含回读核实的文件全文">已送审原文 · {verification.reviewedDocument.chars.toLocaleString()} 字符</span>
      )}
      {exitCodes.length > 0 && <span>检查退出码 · {exitCodes.map(code => code ?? '未核实').join(' / ')}</span>}
      {detailed && !goals.length && (reason || feedback) && <span>{reason || feedback}</span>}
      {runId && verifiedFiles.length > 0 && <VerifiedFiles step={step} runId={runId} />}
      {detailed && replacement && (
        <details>
          <summary>改派前 · {replacement.rework.model}</summary>
          <ReworkFeedback check={replacement.rework.verification} stage="初审 · " fallback={replacement.rework.reason} />
          <pre>{replacement.rework.draft}</pre>
          <ReworkFeedback check={replacement.verification} stage="复评 · " fallback={replacement.reason} />
          <pre>{replacement.draft}</pre>
        </details>
      )}
      {detailed && rework && (
        <details>
          <summary>查看{rework.agentName}的未通过稿</summary>
          {rework.first && <>
            <ReworkFeedback check={rework.first.verification} stage="初审 · "
              fallback={rework.first.verification.pending?.join('、') || rework.first.verification.reason} />
            <pre>{rework.first.draft}</pre>
          </>}
          <ReworkFeedback check={rework.verification} fallback={rework.reason} />
          <pre>{rework.draft}</pre>
        </details>
      )}
      {detailed && goals.length > 0 && (
        <details className="goal-review">
          <summary>{verification?.secondReviewerId ? '交叉' : reviewerName}复核 · {goals.filter(item => item.passed).length}/{goals.length} 通过</summary>
          {goals.map(item => <div className="goal-item" key={item.id}>
            {sources[item.id - 1] && <span className="goal-source">{sources[item.id - 1]}</span>}
            <strong data-status={item.passed ? 'passed' : 'failed'}>目标 {item.id} · {item.passed ? '通过' : '未通过'}</strong>
            {' '}<GoalFeedback check={verification} item={item} />
          </div>)}
        </details>
      )}
    </div>
  );
}

export function routeModelLabel(route?: TeamRouteCost & { codexEffort?: string }) {
  if (!route) return '';
  return [route.provider, route.model, route.codexEffort && `推理${effortLabel(route.codexEffort)}`].filter(Boolean).join(' · ');
}

function RouteCost({ label, route }: { label: string; route: TeamRouteCost }) {
  const { estimate, referenceCost } = route;
  const cost = estimate?.cost ?? referenceCost;
  return (
    <li>
      <strong>{label} · {routeModelLabel(route)}</strong>
      <strong>{cost === null ? '未定价' : formatCost(cost)}</strong>
      {estimate ? <small>
        首次验收通过 {estimate.passed}/{estimate.samples} 次 · 预计返工 {formatCost(estimate.reworkCost)} ·
        {estimate.cacheHitRatio === null ? ' 未计缓存优惠' : ` 历史缓存命中率 ${formatHitRatio(estimate)}`}
        {estimate.consecutiveFailures && ' · 最近 3 次最终验收均失败'}
      </small> : <small>可用样本不足，按目录价估算</small>}
    </li>
  );
}

export function RoutingNote({ step, initial }: { step: StepRoute; initial?: TeamStep['routing'] }) {
  const { routing, difficulty } = step;
  if (!routing || !difficulty) return null;
  const label = { simple: '简单', standard: '常规', complex: '复杂' }[difficulty];
  const cost = routing.estimate?.cost ?? routing.referenceCost;
  return (
    <>
      <small className="team-routing-note">
        {label}任务 · {routing.reason}
        {cost !== null && ` · 参考费用 ${formatCost(cost)}（4 千输入、1 千输出 Tokens）`}
      </small>
      {initial?.alternative && (
        <details className="team-routing-details">
          <summary>查看初次分工依据</summary>
          <ul>
            <RouteCost label="选用" route={initial} />
            <RouteCost label="候选" route={initial.alternative} />
          </ul>
          <small>按相同用量和分工时的单价比较，实际支出见费用页。</small>
        </details>
      )}
    </>
  );
}

export function agentModelLabel(agent: TeamAgent, settings?: TeamModelSettings | null) {
  if (agent.providerId === CODEX) {
    return ['codex', agent.model || '未选模型', agent.codexEffort ? effortLabel(agent.codexEffort) : '默认强度'].join(' · ');
  }
  const provider = settings?.providers?.find(item => item.id === agent.providerId);
  const model = agent.model?.trim() || provider?.selectedModel || settings?.model?.model || '默认模型';
  const providerLabel = agent.providerId
    ? provider?.label || '供应商不可用'
    : settings?.model?.providerLabel || '默认通道';
  return `${providerLabel} · ${model}`;
}

const answerStatus = { running: '等待答复', completed: '已答复', failed: '未获得答复', interrupted: '咨询中断' };

export function Consultations({ calls }: { calls?: TeamToolCall[] }) {
  return calls?.map((call, index) => {
    if (call.decisionId && call.status === 'completed') {
      return (
        <small className="team-routing-note" key={index}>
          决定 {call.decisionId} · {call.reusedFrom === undefined ? '已确认' : `沿用步骤 ${call.reusedFrom + 1}`}
        </small>
      );
    }
    if (!call.peerName) return null;
    return (
      <small className="team-routing-note" key={index}>
        咨询{[call.peerName, call.peerModel].filter(Boolean).join(' · ')}
        {call.viaName && ` → ${[call.viaName, call.viaModel].filter(Boolean).join(' · ')}`}
        {' · '}{answerStatus[call.status]}
      </small>
    );
  });
}

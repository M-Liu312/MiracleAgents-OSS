import type { TeamRun, TeamStep } from '../../../../preload/types';
import { formatTime } from '../../shared/lib/format';
import { formatHitRatio, formatUsageCost } from '../../shared/lib/usage';
import { GoalFeedback, goalSources, VerifiedFiles } from './StepEvidence';
import { stepStatusLabel } from './stepOutcome';

export function traceGoals(goal: string | undefined, plan: TeamRun['plan'] | undefined, steps: TeamStep[]) {
  const sources = goalSources(goal, plan);
  if (!sources.length) return [];
  const owners = new Map<number, TeamStep>();
  for (const step of steps) {
    const ids = plan?.assignments[step.index]?.goalIds ?? step.verification?.goals?.map(item => item.id);
    ids?.forEach(id => owners.set(id, step));
  }
  return sources.flatMap((source, i) => {
    const id = i + 1;
    const step = owners.get(id);
    if (!step) return [];
    const check = step.verification;
    const result = check?.goals?.find(item => item.id === id);
    const final = check?.status === 'passed' || check?.status === 'failed';
    const label = final && result ? (result.passed ? '通过' : '未通过')
      : check?.status === 'checking' ? '复核中' : check?.status === 'reworking' ? '返工中'
      : check?.status === 'unverified' ? '待核实' : step.status === 'completed' ? '未复核' : stepStatusLabel(step, steps);
    return [{ id, source, step, label, result: final ? result : undefined }];
  });
}

type Target = ReturnType<typeof traceGoals>[number];

export function GoalList({ items, current, name, select }: {
  items: Target[]; current: Target; name: (step: TeamStep) => string; select: (item: Target) => void;
}) {
  return <div className="graph-paths goal-list" role="group" aria-label="按目标查看">
    {items.map(item => (
      <button key={item.id} type="button" data-step={item.step.index} data-goal={item.id}
        data-status={item.result ? item.result.passed ? 'completed' : 'failed' : item.step.status}
        aria-pressed={current.id === item.id} onClick={() => select(item)}>
        <span className="step-number">{item.id}</span>
        <span className="goal-title">{item.source}</span>
        <span className="step-state-label">{item.label}</span>
        <span className="goal-member">{name(item.step)}</span>
      </button>
    ))}
  </div>;
}

export function GoalDetail({ item, runId, owner, usage, openStep, children }: {
  children?: React.ReactNode;
  item: Target; runId: string; owner: string; usage: TeamRun['usage']; openStep: () => void;
}) {
  const { id, step, source, result, label } = item;
  const check = step.verification;
  const totals = usage?.byStep?.find(entry => entry.stepIndex === step.index);
  const ended = step.status === 'completed' && step.endedAt;
  return <section className="graph-detail goal-detail" aria-label={`目标 ${id} 详情`}>
    <strong>目标 {id} · {label}</strong>
    <p>{source}</p>
    <div className="goal-people">{owner}{check?.reviewerName && ` · ${check.secondReviewerId ? '交叉' : check.reviewerName}复核`}</div>
    {children}
    {result && <div className="team-verification">
      <GoalFeedback check={check} item={result} />
      {result.fileRefs && <VerifiedFiles step={step} runId={runId} refs={result.fileRefs} />}
      {check?.exitCodes?.map((code, index) => result.checkRefs?.includes(index + 1) &&
        <span key={index}>检查 {index + 1} · {code == null ? '未核实' : `退出码 ${code}`}</span>)}
    </div>}
    <div className="goal-step">
      <button type="button" onClick={openStep}>查看步骤 {step.index + 1} →</button>
      {ended && <time dateTime={ended}>完成于 {formatTime(ended)}</time>}
      {totals && <span>步骤费用 {formatUsageCost(totals)} · {totals.calls} 次调用
        {totals.cacheHitRatio != null && ` · 缓存命中 ${formatHitRatio(totals)}`}</span>}
    </div>
  </section>;
}

import { useId } from 'react';
import type { TeamAgent, TeamRun, TeamStep } from '../../../../preload/types';
import { formatTime } from '../../shared/lib/format';
import { Icon } from '../../shared/ui/Icon';
import { RunBudget } from './RunBudget';
import { Consultations, RoutingNote, VerificationNote } from './StepEvidence';
import { operationLabel, operationResult, stepProgress, stepStatusLabel } from './stepOutcome';
import { stepState } from './executionLayout';
import { runStatusText } from './teamEvents';
import { agentName } from './teamRoster';
import type { InteractionFeedItem, LiveRun } from './useTeamRuntime';
import './TeamRunDetails.css';

export type DetailView = 'timeline' | 'cost' | null;

interface Props {
  view: DetailView;
  onChange: (next: DetailView) => void;
  run: TeamRun | null;
  live?: LiveRun;
  groupName?: string;
  agents: TeamAgent[];
  feed: InteractionFeedItem[];
}

function lastActivity(step: TeamStep) {
  const call = step.toolCalls?.at(-1);
  return step.endedAt || call?.endedAt || call?.startedAt || step.startedAt || undefined;
}

function Timeline({ run, live, agents, feed }: Pick<Props, 'run' | 'live' | 'agents' | 'feed'>) {
  const id = live?.runId ?? run?.id;
  const status = live?.status ?? run?.status;
  if (!status) return null;
  const events = feed.filter(item => item.runId === id).reverse();
  const steps = live?.steps ?? run?.steps ?? [];
  const waiting = status === 'running' && stepProgress(steps).allWaiting;
  const plan = live?.plan ?? run?.plan;
  const stamp = (step: TeamStep) => Date.parse(lastActivity(step) ?? '') || 0;
  const ordered = [...steps].sort((a, b) => stamp(b) - stamp(a) || a.index - b.index);
  const evidence = ordered.map(step => {
    const call = step.toolCalls?.at(-1);
    return (
      <div className={`timeline-item ${stepState(step)}`} key={step.index}>
        <b>{step.index + 1} · {agentName(agents, step.agentId)}</b>
        <span>{stepStatusLabel(step, steps)}</span>
        <p>{step.task}</p>
        {call && <div>{operationLabel(call)} · {operationResult(call)}</div>}
        <time>{formatTime(lastActivity(step))}</time>
        <Consultations calls={step.toolCalls} />
        <RoutingNote step={step} initial={plan?.assignments[step.index]?.routing} />
        <VerificationNote step={step} runId={id} plan={plan} goal={live?.goal ?? run?.goal} />
      </div>
    );
  });
  return (
    <div className="run-timeline">
      <strong>{run?.interruptedPhase ? '已中断' : waiting ? '等待中' : runStatusText[status]}</strong>
      <p>{plan?.summary || run?.goal || live?.summary}</p>
      {events.length ? <>
        {steps.length > 0 && <details><summary>步骤详情 · {steps.length}</summary>{evidence}</details>}
        <ol className="team-interaction-feed" aria-label="最近交互">
          {events.map(item => (
            <li key={item.id} className={item.tone}>
              <time title={formatTime(item.at)}>{new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false })}</time>
              <span>{item.text}</span>
            </li>
          ))}
        </ol>
      </> : evidence}
    </div>
  );
}

export function TeamRunDetails({ view, onChange, run, live, groupName, agents, feed }: Props) {
  const id = useId();
  return (
    <section className="team-run-details" aria-label="运行详情">
      <div className="team-detail-switch">
        {(['timeline', 'cost'] as const).map(key => (
          <button key={key} type="button" aria-expanded={view === key} aria-controls={id}
            onClick={() => onChange(view === key ? null : key)}>
            <Icon name={key === 'timeline' ? 'activity' : 'cost'} size={15} />
            {key === 'timeline' ? '时间线' : '费用'}
          </button>
        ))}
      </div>
      <div id={id} className="team-detail-scroll" hidden={!view} key={`${view}-${live?.runId ?? run?.id}`}>
        {view && (live || run ? <>
          {groupName && <strong>{groupName}</strong>}
          {view === 'cost'
            ? <RunBudget limit={live?.runCostLimit ?? run?.runCostLimit} error={run?.error} usage={live?.usage ?? run?.usage} />
            : <Timeline run={run} live={live} agents={agents} feed={feed} />}
        </> : <p>暂无运行记录</p>)}
      </div>
    </section>
  );
}

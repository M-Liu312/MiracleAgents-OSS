import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TeamAgent, TeamRun, TeamStep } from '../../../../preload/types';
import { stepOutcomes, stepStatusLabel } from './stepOutcome';
import { Consultations, routeModelLabel, RoutingNote, VerificationNote } from './StepEvidence';
import { SplitPane } from '../../shared/ui/ResizablePanels';
import { moveButtonFocus, switchSegment } from '../../shared/lib/keyboard';
import { flowLayout, stepDependencies, stepState } from './executionLayout';
import { FlowDiagram, GanttChart } from './TeamRunChart';
import { GoalDetail, GoalList, traceGoals } from './GoalTrace';
import './TeamExecutionGraph.css';

interface GraphProps {
  visible: boolean;
  runId: string;
  selection: number | null;
  showStep: boolean;
  onSelect: (index: number | null) => void;
  onLocateResume?: () => void;
  onLocateOperation: (stepIndex: number) => void;
  status: TeamRun['status'];
  interruptedPhase?: TeamRun['interruptedPhase'];
  plan?: TeamRun['plan'];
  goal?: string;
  usage?: TeamRun['usage'];
  summary?: string;
  steps: TeamStep[];
  agents: TeamAgent[];
  coordinatorId?: string;
}

const phases = {
  planning: '正在分工', running: '成员协作', synthesizing: '正在汇总', paused: '已暂停',
  completed: '已交付', partial: '部分交付', failed: '任务失败', canceled: '已取消'
};

const interrupted = { planning: '规划中断', running: '协作中断', synthesizing: '汇总中断' };

export function TeamExecutionGraph({
  runId, steps, agents, plan, goal, usage, status, interruptedPhase, summary, coordinatorId, selection, onSelect,
  visible, showStep, onLocateResume, onLocateOperation
}: GraphProps) {
  const [mode, setView] = useState<'flow' | 'gantt' | 'goals'>('flow');
  const [goalId, setGoalId] = useState<number>();
  const list = useRef<HTMLDivElement>(null);
  const focusFollow = useRef(false);
  const layout = useMemo(() => flowLayout(steps), [steps]);
  const rows = useMemo(() => layout.nodes.map(node => node.step), [layout]);
  const { working, waiting, completed, failed, blocked, blockers, uncertain } = useMemo(() => stepOutcomes(rows), [rows]);
  const selected = rows.find(step => step.index === selection)
    ?? working[0]
    ?? waiting[0]
    ?? uncertain[0]
    ?? rows.find(step => step.status === 'failed')
    ?? rows.find(step => step.status === 'queued')
    ?? rows.at(-1);
  const selectedIndex = selected?.index;
  const goals = useMemo(() => traceGoals(goal, plan, steps), [goal, plan, steps]);
  const current = goals.find(item => item.step.index === selectedIndex && item.id === goalId)
    ?? goals.find(item => item.step.index === selectedIndex);
  const target = mode === 'goals' && !showStep ? current : undefined;
  const view = mode === 'goals' && !target ? 'flow' : mode;
  useLayoutEffect(() => {
    if (showStep && mode === 'goals') setView('flow');
  }, [showStep, mode]);
  useLayoutEffect(() => {
    if (!visible || selectedIndex === undefined) return;
    const node = list.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (focusFollow.current) {
      focusFollow.current = false;
      node?.focus({ preventScroll: true });
    }
    const reveal = () => node?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    const observer = new ResizeObserver(reveal);
    if (list.current) observer.observe(list.current);
    return () => observer.disconnect();
  }, [visible, selectedIndex, selection, runId, view, goalId, rows.length]);
  const coordinator = agents.find(agent => agent.id === coordinatorId);
  const direct = rows.length === 1 && rows[0].difficulty === 'simple';
  const phase = interruptedPhase ? interrupted[interruptedPhase]
    : direct && status === 'completed' ? '已直接交付' : phases[status];
  const resumeLink = onLocateResume && (
    <button type="button" className="graph-resume-link" onClick={onLocateResume}>查看续接选项</button>
  );
  if (!selected) {
    return <div className="inspector-block"><b role="status">{coordinator?.name || '总调度'} · {phase}</b>{resumeLink}{summary && <p>{summary}</p>}</div>;
  }

  const name = (step: TeamStep) => agents.find(agent => agent.id === step.agentId)?.name || '原成员已移除';
  const causes = blockers.get(selected) ?? [];
  const affected = blocked.filter(step => blockers.get(step)?.includes(selected));
  const inputs = stepDependencies(selected);
  const before = rows.filter(step => inputs.includes(step.index) && !causes.includes(step));
  const after = rows.filter(step => !affected.includes(step) && stepDependencies(step).includes(selected.index));
  const executing = status === 'running' && !interruptedPhase;
  const allDone = completed.length === rows.length;
  const finished = status === 'partial' || status === 'failed';
  const pending = finished || status === 'paused' || status === 'canceled' || status === 'completed'
    ? goals.filter(item => !item.result?.passed) : [];
  const nextGoal = pending[pending.findIndex(item => item.id === target?.id) + 1] ?? pending[0];
  const showOutcomes = pending.length > 0 || uncertain.length > 0 || (executing && (waiting.length > 0 || failed.length > 0 || blocked.length > 0))
    || (finished && (failed.length > 0 || completed.length > 0));
  const model = routeModelLabel(selected.routing);
  function select(index: number) {
    if (mode === 'goals') setView('flow');
    onSelect(index);
    const focus = () => list.current?.querySelector<HTMLButtonElement>(`[data-step="${index}"]`)?.focus();
    if (target) requestAnimationFrame(focus);
    else focus();
  }
  function selectGoal(item: typeof goals[number]) {
    setGoalId(item.id);
    setView('goals');
    onSelect(item.step.index);
  }
  const chart = { rows, selected: selected.index, name, select, executing };
  function shortcut(label: string, items: TeamStep[]) {
    if (!items.length) return null;
    const next = items[(items.findIndex(step => step.index === selectedIndex) + 1) % items.length];
    return (
      <button type="button" title={`定位第 ${next.index + 1} 步`} onClick={() => select(next.index)}>
        {label} {items.length}
      </button>
    );
  }
  function links(label: string, related: TeamStep[]) {
    if (!related.length) return null;
    return (
      <div className="step-links">
        <span>{label}</span>
        {related.map(step => (
          <button key={step.index} type="button" title={step.task} onClick={() => select(step.index)}>
            {step.index + 1} · {name(step)}（{stepStatusLabel(step, rows)}）
            {causes.includes(step) && step.error && <small className="step-cause">{step.error}</small>}
          </button>
        ))}
      </div>
    );
  }
  const shortcuts = showOutcomes && (
    <div className="step-outcomes" role="group" aria-label="定位步骤">
      {executing && shortcut('等待', waiting)}
      {shortcut('待核实', uncertain)}
      {shortcut('失败', failed)}
      {shortcut('被阻塞', blocked)}
      {nextGoal && <button type="button" className="step-pending-goals" title={`查看目标 ${nextGoal.id}`}
        onClick={() => {
          if (nextGoal === target) list.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus();
          else {
            focusFollow.current = true;
            selectGoal(nextGoal);
          }
        }}>待处理目标 {pending.length}</button>}
      {!executing && shortcut('已完成', completed)}
      {allDone && summary && <span>{summary}</span>}
    </div>
  );
  return (
    <section className="execution-graph" aria-label="任务依赖与成员协作" data-visible={visible}>
      <div className="graph-overview">
        <strong role="status" aria-atomic="true">{phase} · 完成 {completed.length}/{rows.length} 步
          <span className="graph-status-summary">{[
            executing && working.length && `${working.length} 步执行中`,
            executing && waiting.length && `${waiting.length} 步等待`,
            failed.length && `${failed.length} 步失败`,
            blocked.length && `${blocked.length} 步被阻塞`
          ].filter(Boolean).join('，')}</span>
        </strong>
        {coordinator && !direct && <span className="step-coordinator">调度 · {coordinator.name}</span>}
        {resumeLink}
        {executing && working.length > 0 && <span>{working.length} 步执行中</span>}
        {executing && shortcuts}
        {executing && selection !== null &&
          <button type="button" className="graph-follow" onClick={() => {
            focusFollow.current = true;
            if (mode === 'goals') setView('flow');
            onSelect(null);
          }}>跟随执行</button>}
        <div className="segments graph-switch" role="group" aria-label="监控图表"
          onKeyDown={switchSegment}>
          <button type="button" aria-pressed={view === 'flow'} className={view === 'flow' ? 'active' : ''}
            onClick={() => setView('flow')}>流程图</button>
          {goals.length > 0 && <button type="button" aria-pressed={view === 'goals'} className={target ? 'active' : ''}
            onClick={() => selectGoal(current ?? goals[0])}>目标</button>}
          <button type="button" aria-pressed={view === 'gantt'} className={view === 'gantt' ? 'active' : ''}
            onClick={() => setView('gantt')}>甘特图</button>
        </div>
      </div>
      {!executing && shortcuts}
      <SplitPane key={target ? 'goals' : 'steps'} className="graph-body" label={target ? '目标与详情' : '图表与详情'}
        storageKey={target ? 'ma.split.team.goals' : 'ma.split.team.steps'}
        ratio={target ? 0.45 : 0.62} min={target ? [180, 244] : [260, 196]} stackedMin={[78, 64]}>
        <div className="graph-steps" ref={list} role="group" aria-label={target ? '选择目标' : '选择步骤'}
          onKeyDown={event => moveButtonFocus(event, 'button[data-step]', 'both')?.click()}>
          <div className={`graph-viewport ${view}`}>
            {target ? <GoalList items={goals} current={target} name={name} select={selectGoal} />
              : view === 'flow' ? <FlowDiagram {...chart} layout={layout} /> : <GanttChart {...chart} visible={visible} />}
          </div>
        </div>
        {target ? <GoalDetail key={`${runId}-goal-${target.id}`} runId={runId} item={target} usage={usage}
          owner={name(selected)} openStep={() => select(selected.index)}>
          {links('受阻于', causes)}
        </GoalDetail>
        : <section className="graph-detail" tabIndex={-1} key={`${runId}-${selected.index}`} aria-label={`第 ${selected.index + 1} 步详情`}>
          <strong>第 {selected.index + 1} 步 · {name(selected)}
            {selected.parentIndex !== undefined && ` · 步骤 ${selected.parentIndex + 1} 的子任务`}
            {(selected.attemptNo ?? 0) > 1 && ` · 第 ${selected.attemptNo} 次执行`}</strong>
          {model && <span className="step-model">{model}</span>}
          <p>{selected.task}</p>
          {selected.status === 'running' && selected.activity &&
            <div className="step-current" data-status={stepState(selected)}>{selected.activity}</div>}
          {uncertain.includes(selected) && <div className="step-error">请先核实操作结果，避免重复执行。
            <button className="step-check-operation" type="button" onClick={() => onLocateOperation(selected.index)}>查看操作</button>
          </div>}
          {selected.error && !causes.length && <div className="step-error">{selected.error}</div>}
          {links('受阻于', causes)}
          {affected.length > 0 && <div className="step-links step-impact">
            <span>阻塞 {affected.length} 步</span>
            {affected.map(step => <button key={step.index} type="button" onClick={() => select(step.index)}>
              {step.index + 1} · {step.task}
            </button>)}
          </div>}
          {links('前置', before)}
          {links('后续', after)}
          <Consultations calls={selected.toolCalls} />
          <VerificationNote step={selected} runId={runId} plan={plan} goal={goal} />
          <RoutingNote step={selected} initial={plan?.assignments[selected.index]?.routing} />
          {selected.content && <details><summary>{selected.status === 'completed' ? '查看步骤输出' : '查看未交付草稿'}</summary><p>{selected.content}</p></details>}
        </section>}
      </SplitPane>
    </section>
  );
}

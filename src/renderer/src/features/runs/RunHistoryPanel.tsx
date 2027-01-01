import { memo } from 'react';
import { useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { TeamRuntime } from '../team/useTeamRuntime';
import { confirmAction, reportError } from '../../shared/ui/ActionDialog';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ACTIVE_RUN_STATUSES, TEAM_KEY } from '../team/teamEvents';
import { getIpc } from '../../shared/ipc';
import { formatTime } from '../../shared/lib/format';
import { moveButtonFocus } from '../../shared/lib/keyboard';
import { Icon } from '../../shared/ui/Icon';
import { StatusPill } from '../../shared/ui/Card';
import { DeliveryButton } from '../team/TeamDelivery';
import { MarkdownText } from '../../shared/ui/MarkdownText';
import type { TeamRun, TeamSnapshot } from '../../../../preload/types';
import { operationLabel, operationResult, stepOutcomes, stepStatusLabel } from '../team/stepOutcome';
import { stepState } from '../team/executionLayout';
import { DecisionPreview } from '../team/DecisionPreview';

const STATUS_LABEL: Record<TeamRun['status'], string> = {
  planning: '规划中',
  running: '执行中',
  paused: '已暂停',
  synthesizing: '汇总中',
  partial: '部分交付',
  completed: '已完成',
  failed: '失败',
  canceled: '已取消'
};

const RUN_PHASE = { planning: '任务规划', running: '成员协作', synthesizing: '结果汇总' };
function RunInterruption({ run }: { run: TeamRun }) {
  const phase = run.interruptedPhase;
  const calls = run.steps.flatMap(step => (step.toolCalls ?? [])
    .filter(call => call.uncertain || step.interruptedPhase)
    .map(call => ({ call, stepIndex: step.index })));
  const uncertain = calls.filter(item => item.call.uncertain);
  if (!phase && !uncertain.length) return null;
  const actions = new Set(uncertain.map(item => item.call.action));
  const checks = [
    (actions.has('fs.write') || actions.has('fs.mkdir')) && '检查目标文件或目录',
    actions.has('shell.exec') && '查看进程和命令产物',
    actions.has('mcp.call') && '查看外部服务的操作记录'
  ].filter(Boolean);
  const guidance = checks.length ? `${checks.join('，')}。确认结果前请勿重复执行。`
    : phase === 'planning' ? '尚未派发成员步骤。核对原任务后可重新派发。'
      : phase === 'synthesizing' ? '请先查看成员成果和主会话，确认是否已有最终答复。'
        : '请核对已保存的成员成果和验收记录，再安排剩余工作。';
  return (
    <div className="run-interruption">
      <strong>{[phase && `${RUN_PHASE[phase]}中断`, uncertain.length ? `${uncertain.length} 项操作待核实` : null]
        .filter(Boolean).join(' · ')}</strong>
      <p>{guidance}</p>
      {calls.length > 0 && (
        <details>
          <summary>查看操作记录（{calls.length}）</summary>
          <ol>
            {calls.map(({ call, stepIndex }, i) => (
              <li key={i} data-uncertain-step={call.uncertain ? stepIndex : undefined} tabIndex={call.uncertain ? -1 : undefined}>
                <span>第 {stepIndex + 1} 步 · {operationLabel(call)}</span>
                <span className={call.uncertain ? 'uncertain' : ''}>{operationResult(call)}</span>
                {call.path && <code>{call.path}</code>}
                {call.startedAt && <time dateTime={call.startedAt}>请求于 {formatTime(call.startedAt)}</time>}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}

export function RunContinuation({ run }: { run: TeamRun }) {
  const client = useQueryClient();
  const paused = run.status === 'paused';
  const change = useMutation({
    mutationFn: async () => {
      const team = getIpc().team;
      if (paused) {
        const result = await team.resume(run.id);
        if (!result.ok && !result.paused && !result.partial && !result.canceled) {
          throw new Error(result.error || '无法继续任务');
        }
      } else {
        const result = await team.pause(run.id);
        if (!result.ok) throw new Error(result.error || '无法暂停任务');
      }
    },
    onSettled: () => client.invalidateQueries({ queryKey: TEAM_KEY })
  });
  if (run.origin === 'automation' || (!paused && !['planning', 'running'].includes(run.status))) return null;
  return (
    <div className="run-continuation">
      <button type="button" className={paused ? 'primary' : ''} disabled={change.isPending || run.pauseRequested}
        title={paused ? '核对目录、文件和费用后，沿用已有成果继续' : '不再派发新步骤，等待当前步骤和验收结束'}
        onClick={() => change.mutate()}>
        {paused ? change.isPending ? '核对中…' : '继续任务' : run.pauseRequested || change.isPending ? '等待步骤结束…' : '暂停'}
      </button>
      {paused && !change.isPending && <DecisionPreview run={run} />}
      {change.error && <small role="alert">{change.error.message}</small>}
    </div>
  );
}

interface RunHistoryPanelProps {
  runtime: TeamRuntime;
  snapshot?: TeamSnapshot;
  runs: TeamRun[];
  selectedRunId: string | null;
  selectedStep: number | null;
  onOpenStep: (runId: string, index: number, button: HTMLButtonElement) => void;
  onSelectRun: (runId: string) => void;
}

export const RunHistoryPanel = memo(function RunHistoryPanel({
  runtime, snapshot, runs, selectedRunId, selectedStep, onOpenStep, onSelectRun
}: RunHistoryPanelProps) {
  const ipc = getIpc();
  const queryClient = useQueryClient();
  const live = useStore(runtime.store, useShallow(groups => runs.map(run =>
    groups.get(run.groupId)?.runs.find(item => item.runId === run.id))));

  const cancelMutation = useMutation({
    mutationFn: (runId: string) => ipc.team.cancel(runId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: TEAM_KEY })
  });

  const deleteMutation = useMutation({
    mutationFn: async (runId: string) => {
      const result = await ipc.team.deleteRun(runId);
      if (!result.ok) throw new Error(result.error || '删除失败');
      return result;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: TEAM_KEY }),
    onError: error => {
      reportError(error instanceof Error ? error.message : '删除运行记录失败');
    }
  });

  const agents = new Map((snapshot?.agents ?? []).map(agent => [agent.id, agent.name]));
  const groups = new Map((snapshot?.groups ?? []).map(group => [group.id, group.name]));

  if (!snapshot) {
    return <div className="card run-empty">正在读取运行记录…</div>;
  }

  if (runs.length === 0) {
    return (
      <div className="card run-empty embedded-empty">
        <b>暂无运行记录</b>
      </div>
    );
  }

  return (
    <div className="run-record-list embedded">
      {runs.map((saved, index) => {
        const current = live[index];
        const run = current ? { ...saved, status: current.status, steps: current.steps, plan: current.plan ?? saved.plan } : saved;
        const { completed, failed, blocked, allWaiting } = stepOutcomes(run.steps);
        const waiting = run.status === 'running' && allWaiting;
        const active = ACTIVE_RUN_STATUSES.has(run.status);
        const tone = run.status === 'completed'
          ? 'success'
          : run.status === 'failed'
            ? 'danger'
            : waiting || run.status === 'canceled' || run.status === 'paused' || run.status === 'partial'
              ? 'warning'
              : 'active';

        const selected = selectedRunId === run.id;

        return (
          <article
            key={run.id}
            data-run-id={run.id}
            className={`card run-record-card selectable ${selected ? 'selected' : ''}`}
            onClick={() => onSelectRun(run.id)}
          >
            <header>
              <div className="run-record-title">
                <h3><button type="button" aria-pressed={selected}>{run.goal}</button></h3>
                <p>{groups.get(run.groupId) ?? '未知工作群'} · {formatTime(run.createdAt)}</p>
              </div>
              <div className="run-record-actions" onClick={event => event.stopPropagation()}>
                <StatusPill tone={tone}>{run.interruptedPhase ? '已中断' : waiting ? '等待中' : STATUS_LABEL[run.status]}</StatusPill>
                <DeliveryButton run={run} onOpenStep={onOpenStep} />
                <RunContinuation key={run.id + run.status} run={run} />
                {active ? (
                  <button className="stop-button" onClick={() => cancelMutation.mutate(run.id)}>
                    停止
                  </button>
                ) : (
                  <button
                    className="run-delete-button"
                    disabled={deleteMutation.isPending && deleteMutation.variables === run.id}
                    title="删除运行记录（保留会话消息）"
                    onClick={async () => {
                      if (await confirmAction({ title: '删除运行记录？', detail: run.status === 'paused'
                        ? '删除后将无法从此进度继续任务。' : '会话消息会保留，仅删除运行卡片、步骤状态和统计记录。' })) {
                        deleteMutation.mutate(run.id);
                      }
                    }}
                  >
                    {deleteMutation.isPending && deleteMutation.variables === run.id ? '删除中' : '删除'}
                  </button>
                )}
              </div>
            </header>

            <RunInterruption run={run} />
            {run.plan?.summary && (
              <div className="run-plan-summary">
                <b>分工摘要</b>
                <span><MarkdownText content={run.plan.summary} compact /></span>
              </div>
            )}

            {run.steps.length > 0 && (
              <div className="run-step-grid" role="group" aria-label="查看步骤"
                onKeyDown={event => moveButtonFocus(event, 'button', 'vertical')}>
                {[...run.steps].sort((a, b) => a.index - b.index).map(step => {
                  const files = step.verification?.verifiedFiles?.length;
                  const checks = step.verification?.exitCodes?.length;
                  const error = step.status === 'failed' && !step.interruptedPhase && step.error;
                  const label = `第 ${step.index + 1} 步 · ${agents.get(step.agentId) ?? '原成员'}`;
                  return (
                    <button type="button" key={step.index} data-index={step.index} className={`run-step-chip ${stepState(step)}`}
                      aria-current={selected && selectedStep === step.index ? 'step' : undefined}
                      title={[label, step.task, error].filter(Boolean).join('\n')}
                      onClick={event => {
                        event.stopPropagation();
                        onOpenStep(run.id, step.index, event.currentTarget);
                      }}>
                      <b>{label}</b>
                      <em>{stepStatusLabel(step, run.steps)}</em>
                      <span>{step.task}</span>
                      <small>{[files && `${files} 文件`, checks && `${checks} 检查`].filter(Boolean).join(' · ')}</small>
                      {error && <span className="run-error-text">{error}</span>}
                      <Icon name="chevron" size={13} />
                    </button>
                  );
                })}
              </div>
            )}

            <footer>
              <span>{run.steps.length ? `完成 ${completed.length}/${run.steps.length} 步` : '尚未生成步骤'}</span>
              {run.status === 'paused' && <span>{run.pauseReason}</span>}
              {failed.length > 0 && <span className="run-failed-count">失败 {failed.length}</span>}
              {blocked.length > 0 && <span>被阻塞 {blocked.length}</span>}
              {run.error && !run.interruptedPhase && (
                <span className="run-error-text">
                  <MarkdownText content={run.error} compact />
                </span>
              )}
            </footer>
          </article>
        );
      })}
    </div>
  );
});

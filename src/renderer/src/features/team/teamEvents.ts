import type { TeamEvent } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';

export const TEAM_KEY = ['team-snapshot'] as const;
export const ACTIVE_RUN_STATUSES = new Set(['planning', 'running', 'synthesizing']);

export const runStatusText: Record<string, string> = {
  paused: '已暂停',
  planning: '规划中',
  running: '执行中',
  synthesizing: '汇总中',
  partial: '部分交付',
  completed: '已完成',
  failed: '失败或中断',
  canceled: '已停止'
};

type EventScope = Pick<TeamEvent, 'groupId' | 'runId'> & { stepIndex?: number | null; threadKey?: string };

function matchesBoundary(boundary: EventScope, update: EventScope) {
  return boundary.groupId === update.groupId && boundary.runId === update.runId
    && boundary.threadKey === update.threadKey
    && (boundary.stepIndex == null || boundary.stepIndex === update.stepIndex);
}

// 三类 delta 都携带累计正文。状态变更前先提交正文，避免结束后又被旧帧改回执行中。
export function subscribeTeamEvents(receive: (event: TeamEvent) => void) {
  const pending = new Map<string, TeamEvent>();
  let frame: number | undefined;
  let visible = true;
  function flush(boundary?: TeamEvent) {
    for (const [key, update] of pending) {
      // 仅提交正在变更状态的步骤或独立会话，保留并行分支未显示的正文。
      if (boundary && !matchesBoundary(boundary, update)) continue;
      pending.delete(key);
      receive(update);
    }
  }
  const unsubscribe = getIpc().team.onEvent(event => {
    if (event.type !== 'agent-delta' && event.type !== 'agent-message-delta' && event.type !== 'synthesis-delta') {
      if (event.type !== 'run-usage') flush(event);
      receive(event);
      return;
    }
    const scope: EventScope = event;
    pending.set(JSON.stringify([event.type, event.groupId, event.runId, scope.stepIndex, scope.threadKey, event.attemptId]), event);
    if (visible && frame === undefined) {
      frame = requestAnimationFrame(() => {
        frame = undefined;
        flush();
      });
    }
  });
  return {
    setVisible(next: boolean) {
      visible = next;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      if (visible) flush();
    },
    unsubscribe() {
      unsubscribe();
      if (frame !== undefined) cancelAnimationFrame(frame);
      pending.clear();
    }
  };
}

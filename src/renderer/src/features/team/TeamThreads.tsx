import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { confirmAction, reportError } from '../../shared/ui/ActionDialog';
import { useElapsedClock } from './useElapsedClock';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import type { TeamAgent, TeamHistoryStats, TeamStep } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { formatTime } from '../../shared/lib/format';
import { isSubmitKey, moveButtonFocus } from '../../shared/lib/keyboard';
import { AutoTextarea } from '../../shared/ui/AutoTextarea';
import { MarkdownText } from '../../shared/ui/MarkdownText';
import { useStickToBottom } from '../../shared/hooks/useStickToBottom';
import { draftKeys, useDraftStore } from '../../shared/store/draft-store';
import { stepStatusLabel } from './stepOutcome';
import { stepState, stepWait } from './executionLayout';
import { TeamHistory, useTeamHistory, type HistoryItem } from './TeamHistory';
import { agentModelLabel, Consultations, routeModelLabel, RoutingNote, VerificationNote, type TeamModelSettings } from './StepEvidence';
import { TEAM_KEY } from './teamEvents';
import './TeamThreads.css';

export interface ThreadProgress {
  phase?: string;
  label?: string;
  content?: string;
  at: number;
}

export function ThreadSwitcher({ runId, steps, agents, selected, progress, onSelect }: {
  runId: string;
  steps: TeamStep[];
  agents: TeamAgent[];
  selected: string | null;
  progress: Record<string, ThreadProgress>;
  onSelect: (thread: string | null) => void;
}) {
  return (
    <nav className="thread-switcher" aria-label="团队会话"
      onKeyDown={event => moveButtonFocus(event, 'button', 'horizontal')?.click()}>
      <button type="button" aria-pressed={!selected} onClick={() => onSelect(null)}>总调度</button>
      {[...steps].sort((a, b) => a.index - b.index).map(step => {
        const key = `${runId}:${step.index}`;
        const name = agents.find(item => item.id === step.agentId)?.name || '原成员已移除';
        const status = progress[key] ? '回复中' : stepStatusLabel(step, steps);
        return (
          <button type="button" key={key} aria-pressed={key === selected} title={step.task}
            data-status={progress[key] ? 'running' : stepState(step)} onClick={() => onSelect(key)}>
            <span>{step.index + 1} · {name}</span>
            <small>{status}</small>
          </button>
        );
      })}
    </nav>
  );
}

export function formatDurationMs(durationMs: number) {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '';
  if (durationMs < 1000) return '<1秒';
  const seconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(seconds / 60);
  if (minutes > 0) return `${minutes}分${seconds % 60}秒`;
  return `${seconds}秒`;
}

export function formatElapsed(startedAt?: string | null, endedAt?: string | null, now = Date.now()) {
  if (!startedAt) return '';
  const start = new Date(startedAt).getTime();
  const end = endedAt ? new Date(endedAt).getTime() : now;
  if (!Number.isFinite(start) || end < start) return '';
  const seconds = Math.floor((end - start) / 1000);
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}分${seconds % 60}秒` : `${seconds}秒`;
}

export function stepOperationLabel(step: TeamStep) {
  const wait = stepWait(step);
  if (wait) return step.wait ? step.activity || wait : wait;
  if (step.status === 'failed') return step.activity || '执行失败';
  if (step.status === 'completed') return step.activity || '已完成处理';
  if (step.status === 'queued') return step.activity || '等待依赖完成';
  const latestTool = step.toolCalls?.at(-1);
  if (latestTool?.status === 'running') return step.activity || `正在执行：${latestTool.action}`;
  return step.activity || '正在调用模型分析任务…';
}

export function AgentOperationLine({ label, active = true }: { label: string; active?: boolean }) {
  return (
    <div className={`agent-operation-line ${active ? 'running' : 'done'}`}>
      <i className={active ? 'agent-operation-spinner' : 'agent-operation-dot'} />
      <span>{label}</span>
    </div>
  );
}

export function AgentThread({
  budgetBlock,
  children,
  visible,
  groupId,
  runId,
  step,
  agent,
  settings,
  stats,
  progress,
  cleared = false,
  busy = false
}: {
  visible: boolean;
  groupId: string;
  runId: string;
  step: TeamStep;
  children?: ReactNode;
  agent?: TeamAgent;
  settings?: TeamModelSettings | null;
  stats?: TeamHistoryStats;
  progress?: ThreadProgress;
  cleared?: boolean;
  busy?: boolean;
  budgetBlock?: string;
}) {
  const ipc = getIpc();
  const queryClient = useQueryClient();
  const threadKey = `${runId}:${step.index}`;
  const draftKey = draftKeys.teamThread(threadKey);
  const draft = useDraftStore(state => state.drafts[draftKey] ?? '');
  const setDraft = useDraftStore(state => state.setDraft);
  const mutationKey = ['agent-send', threadKey];
  const sending = useIsMutating({ mutationKey }) > 0;
  const [readingHistory, setReadingHistory] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const initialRunning = step.status === 'running';
  const { attemptId } = step;
  const cancelKey = ['team-cancel-step', runId, step.index, attemptId];
  const cancelStep = useMutation({
    mutationKey: cancelKey,
    mutationFn: (attemptId: string) => ipc.team.cancelStep(runId, step.index, attemptId)
  });
  const stopping = useIsMutating({ mutationKey: cancelKey }) > 0
    || (cancelStep.variables === attemptId && cancelStep.data?.ok);
  const cancelError = cancelStep.variables === attemptId && (cancelStep.error?.message || cancelStep.data?.error);

  const storageKey = `team-thread-messages:${threadKey}`;
  const { page, queryKey, failure } = useTeamHistory(groupId, threadKey, stats, storageKey, visible);
  const history = useMemo(() => {
    const items: HistoryItem[] = [];
    let lastRequest = page?.requestAt;
    for (const message of page?.messages ?? []) {
      let durationLabel = '';
      if (message.kind === 'agent-user') lastRequest = message.createdAt;
      if (message.kind === 'agent-result' && step.startedAt && message.stepRevision === step.revision) {
        durationLabel = formatElapsed(step.startedAt, step.endedAt || message.createdAt);
      } else if (message.kind === 'agent-direct-result' && lastRequest) {
        durationLabel = formatDurationMs(Date.parse(message.createdAt) - Date.parse(lastRequest));
      }
      items.push({ message, durationLabel });
    }
    return items;
  }, [page, step.startedAt, step.endedAt, step.revision]);

  const messageScroll = useStickToBottom<HTMLDivElement>(
    [page?.messages.at(-1)?.id, progress, step.status, step.content],
    threadKey,
    96,
    { storageKey: page ? storageKey : null }
  );

  const restoreDraft = (text: string) => {
    if (!useDraftStore.getState().drafts[draftKey]) setDraft(draftKey, text);
  };
  const sendMutation = useMutation({
    mutationKey,
    onMutate: () => {
      useDraftStore.getState().clearDraft(draftKey);
      messageScroll.scrollToBottom('smooth');
    },
    mutationFn: (text: string) => ipc.team.agentSend({
      groupId, agentId: step.agentId, text, runId, stepIndex: step.index, threadKey
    }),
    onSuccess: (result, text) => {
      if (!result.ok) restoreDraft(text);
    },
    onError: (_error, text) => restoreDraft(text)
  });
  const sendError = sendMutation.error?.message || sendMutation.data?.error;

  const clearMutation = useMutation({
    mutationFn: () => ipc.team.clearMessages({
      groupId,
      scope: 'thread',
      threadKey,
      runId
    }),
    onSuccess: result => {
      if (!result.ok) {
        reportError(result.error || '清空成员会话失败。');
        return;
      }
      setSelectionMode(false);
      setSelectedIds(new Set());
      queryClient.invalidateQueries({ queryKey: TEAM_KEY });
    },
    onError: error => {
      reportError(error instanceof Error ? error.message : '清空成员会话失败。');
    }
  });

  const deleteMessagesMutation = useMutation({
    mutationFn: (ids: string[]) => ipc.team.deleteMessages({
      groupId,
      scope: 'thread',
      threadKey,
      runId,
      ids
    }),
    onSuccess: result => {
      if (!result.ok) {
        reportError(result.error || '删除选中消息失败。');
        return;
      }
      setSelectionMode(false);
      setSelectedIds(new Set());
      queryClient.invalidateQueries({ queryKey: TEAM_KEY });
    },
    onError: error => {
      reportError(error instanceof Error ? error.message : '删除选中消息失败。');
    }
  });

  const followUpActive = sending || Boolean(progress);
  const now = useElapsedClock(visible && (initialRunning || followUpActive));
  const elapsedLabel = formatElapsed(step.startedAt, step.endedAt, now);
  const initialDetail = step.content || '';
  const isToolProgressText = /^(正在请求工具操作|已完成工具操作|工具操作未完成)/.test(initialDetail);
  const showInitialLive = !cleared
    && !stats?.hasResult
    && (initialRunning || (step.status === 'completed' && !step.messageId));
  const deletePending = deleteMessagesMutation.isPending;
  const selectionDisabled = busy || followUpActive || clearMutation.isPending || deletePending;

  const canSend = Boolean(agent && draft.trim() && !followUpActive && !budgetBlock);
  const send = () => {
    if (canSend) sendMutation.mutate(draft.trim());
  };

  const toggleSelected = useCallback((id: string) => {
    setSelectedIds(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const deleteMessages = deleteMessagesMutation.mutate;
  const requestDeleteMessages = useCallback(async (ids: string[]) => {
    if (ids.length === 0 || selectionDisabled) return;
    const label = ids.length === 1 ? '这条消息' : `选中的 ${ids.length} 条消息`;
    if (await confirmAction({ title: `删除${label}？`, detail: '运行记录会保留。此操作不可撤销。' })) {
      deleteMessages(ids);
    }
  }, [selectionDisabled, deleteMessages]);

  const renderItem = useCallback(({ message, durationLabel }: HistoryItem) => {
    const label = message.kind === 'agent-user'
      ? '我的补充'
      : message.kind === 'error'
        ? '执行异常'
        : agent?.name || '成员回复';
    const selected = selectedIds.has(message.id);
    return (
      <div
        key={message.id}
        data-message-id={message.id}
        className={`agent-bubble ${message.role} ${message.kind || ''} ${selectionMode ? 'selectable' : ''} ${selected ? 'selected' : ''}`}
        onClick={selectionMode ? () => toggleSelected(message.id) : undefined}
      >
        <div className="agent-bubble-meta">
          <span>{label}</span>
          {step.revision && message.stepRevision !== step.revision && <em>修订前</em>}
          <time>{formatTime(message.createdAt)}</time>
          {durationLabel && <em>处理 {durationLabel}</em>}
          <span className="message-actions">
            {selectionMode ? (
              <label className="message-select-control" onClick={event => event.stopPropagation()}>
                <input
                  type="checkbox"
                  checked={selected}
                  disabled={deletePending}
                  onChange={() => toggleSelected(message.id)}
                />
                选择
              </label>
            ) : (
              <button
                type="button"
                className="agent-message-delete-button"
                disabled={selectionDisabled}
                onClick={event => {
                  event.stopPropagation();
                  requestDeleteMessages([message.id]);
                }}
              >
                删除
              </button>
            )}
          </span>
        </div>
        <MarkdownText content={message.content} compact />
      </div>
    );
  }, [agent?.name, step.revision, selectedIds, selectionMode, deletePending, selectionDisabled, requestDeleteMessages, toggleSelected]);

  return (
    <article className="team-agent-thread" aria-label={`第 ${step.index + 1} 步成员会话`}>
      <header>
        <div>
          <strong>{agent?.name || '原成员已移除'}</strong>
          <small>{agent ? `追问使用 · ${agentModelLabel(agent, settings)}` : routeModelLabel(step.routing)}</small>
        </div>
        {busy && initialRunning && !followUpActive && step.routing?.provider === 'codex' && attemptId &&
          step.verification?.status !== 'checking' && (
          <button type="button" className="team-thread-stop-step" title="仅停止当前成员的这一步"
            disabled={stopping} onClick={() => {
              if (!queryClient.isMutating({ mutationKey: cancelKey })) cancelStep.mutate(attemptId);
            }}>
            {stopping ? '停止中…' : '停止此步'}
          </button>
        )}
        <button
          type="button"
          className="team-thread-select-button"
          title="选择并删除部分消息"
          aria-pressed={selectionMode}
          disabled={selectionDisabled || history.length === 0}
          onClick={() => {
            setSelectionMode(value => !value);
            setSelectedIds(new Set());
          }}
        >
          {selectionMode ? '完成' : '选择'}
        </button>
        <button
          type="button"
          className="team-thread-clear-button"
          title="清空该成员的历史会话"
          aria-label={`清空${agent?.name || '该成员'}的历史会话`}
          disabled={selectionDisabled}
          onClick={async () => {
            if (await confirmAction({ title: `清空「${agent?.name || '该成员'}」的当前会话？`, action: '清空',
              detail: '运行记录会保留。此操作不可撤销。' })) {
              clearMutation.mutate();
            }
          }}
        >
          {clearMutation.isPending ? '清空中' : '清空'}
        </button>
      </header>
      {cancelError && <div className="inline-error" role="alert">{cancelError}</div>}

      {selectionMode && (
        <div className="team-selection-bar compact">
          <span>已选 {selectedIds.size} 条</span>
          <button
            type="button"
            className="danger-button"
            disabled={selectedIds.size === 0 || deletePending}
            onClick={() => requestDeleteMessages([...selectedIds])}
          >
            {deletePending ? '删除中' : '删除选中'}
          </button>
          <button
            type="button"
            onClick={() => {
              setSelectionMode(false);
              setSelectedIds(new Set());
            }}
          >
            取消
          </button>
        </div>
      )}

      <div className="thread-reading">
        <div
          className="team-agent-thread-body"
          data-position-key={storageKey}
          ref={messageScroll.containerRef}
          onScroll={event => {
            messageScroll.handleScroll();
            const body = event.currentTarget;
            setReadingHistory(body.scrollHeight - body.clientHeight - body.scrollTop > 96);
          }}
        >
          {!cleared && (
            <div className="agent-task-bubble">
              <div className="agent-bubble-meta">
                <span>初始任务</span>
                {step.startedAt && <time>{formatTime(step.startedAt)}</time>}
                {(initialRunning || step.endedAt) && elapsedLabel && (
                  <em>{initialRunning ? `已处理 ${elapsedLabel}` : `耗时 ${elapsedLabel}`}</em>
                )}
              </div>
              <MarkdownText content={step.task} compact />
              {step.routing?.codexEffort && <small className="team-routing-note">{routeModelLabel(step.routing)}</small>}
              <RoutingNote step={step} />
              <VerificationNote step={step} runId={runId} />
              <Consultations calls={step.toolCalls} />
            </div>
          )}

          {cleared && !stats?.count && (
            <div className="team-thread-empty">历史会话已清空，可继续向该成员追问。</div>
          )}

          {showInitialLive && (
            <div className={`agent-bubble assistant ${initialRunning ? 'streaming' : ''}`}>
              <div className="agent-bubble-meta">
                <span>{agent?.name || '成员执行中'}</span>
                {initialRunning && elapsedLabel && <em>已处理 {elapsedLabel}</em>}
              </div>
              {initialRunning && (
                <AgentOperationLine
                  active={!stepWait(step)} label={stepOperationLabel(step)}
                />
              )}
              {initialDetail && (!initialRunning || !isToolProgressText) && (
                <MarkdownText content={initialDetail} compact />
              )}
              {!initialRunning && !initialDetail && (
                <MarkdownText content="正在整理结果…" compact />
              )}
            </div>
          )}

          {failure}
          {page && history.length > 0 && <TeamHistory storageKey={storageKey} items={history} renderItem={renderItem}
            page={page} queryKey={queryKey} />}

          {followUpActive && (
            <div className="agent-bubble assistant streaming">
              <div className="agent-bubble-meta">
                <span>{agent?.name || '成员回复'}</span>
                <em>
                  {progress?.phase === 'tool-completed' ? '正在整理结果' : '正在处理'}
                  {progress?.at ? ` · ${formatDurationMs(now - progress.at)}` : ''}
                </em>
              </div>
              {progress?.label ? (
                <AgentOperationLine
                  label={progress.label}
                  active={progress.phase !== 'tool-completed' && progress.phase !== 'tool-failed'}
                />
              ) : progress?.content ? (
                <MarkdownText content={progress.content} compact />
              ) : (
                <AgentOperationLine label="正在等待成员响应…" />
              )}
            </div>
          )}

          {!cleared && step.status === 'failed' && step.error && (
            <div className="agent-bubble system error">
              <MarkdownText content={step.error} compact />
            </div>
          )}
          {!cleared && (step.status === 'skipped' || step.status === 'canceled') && step.error && (
            <div className="agent-bubble system skipped">
              <MarkdownText content={step.error} compact />
            </div>
          )}
        </div>

        {readingHistory && (
          <button type="button" className="thread-latest" onClick={() => {
            messageScroll.scrollToBottom();
            setReadingHistory(false);
          }}>回到最新</button>
        )}
      </div>
      <footer className="composer-shell">
        {budgetBlock && !followUpActive && <div className="inline-error" role="alert">codex 未定价，与{budgetBlock}不兼容。请更换成员模型。</div>}
        {sendError && !followUpActive && !sendMutation.data?.message && <div className="inline-error" role="alert">{sendError}</div>}
        <div className="composer">
          <AutoTextarea
            value={draft} disabled={!agent}
            aria-label={`向${agent?.name || '该成员'}追问`}
            placeholder={agent ? `向${agent.name}追问` : '成员已移除，仅可查看'}
            onChange={event => setDraft(draftKey, event.target.value)}
            onKeyDown={event => {
              if (!isSubmitKey(event)) return;
              event.preventDefault();
              send();
            }}
          />
          <div className="composer-bar">
            <span className="composer-hint">第 {step.index + 1} 步 · {agent?.name || '原成员'}</span>
            {children}
            <button className="send-button" type="button" disabled={!canSend} onClick={send}>
              {followUpActive ? '回复中' : '发送'}
            </button>
          </div>
        </div>
      </footer>
    </article>
  );
}

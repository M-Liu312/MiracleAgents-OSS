import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ModelPriceEditor, type PriceTarget } from '../models/ModelPriceEditor';
import { CODEX } from '../models/useCodexModels';
import { getIpc } from '../../shared/ipc';
import { formatTime } from '../../shared/lib/format';
import { StatusPill } from '../../shared/ui/Card';
import { AutoTextarea } from '../../shared/ui/AutoTextarea';
import { isSubmitKey } from '../../shared/lib/keyboard';
import { Icon, MiracleMark } from '../../shared/ui/Icon';
import { confirmAction } from '../../shared/ui/ActionDialog';
import { MarkdownText } from '../../shared/ui/MarkdownText';
import { useStickToBottom } from '../../shared/hooks/useStickToBottom';
import { draftKeys, useDraftStore } from '../../shared/store/draft-store';
import type { ProjectWorkspace, PublicSettings, TeamAgent, TeamGroup, TeamMessage, TeamRun, TeamSnapshot } from '../../../../preload/types';
import { TEAM_KEY, runStatusText } from './teamEvents';
import { stepWait } from './executionLayout';
import { stepProgress } from './stepOutcome';
import { useGroupActivity, type TeamRuntime } from './useTeamRuntime';
import { agentName, type teamRoster } from './teamRoster';
import { TeamHistory, useTeamHistory, type HistoryItem } from './TeamHistory';
import { AgentThread, ThreadSwitcher, AgentOperationLine, formatDurationMs, stepOperationLabel } from './TeamThreads';
import { RunCostLine, budgetError, limitText } from './RunBudget';
import { RunContinuation } from '../runs/RunHistoryPanel';
import { DeliveryButton } from './TeamDelivery';

const reviewSharingHint = '仅限本次派发。新文档副本只发给指定复核人，可能跨模型服务。';

function MessageBubble({
  message,
  agents,
  durationLabel = '',
  selectionMode = false,
  selected = false,
  onToggleSelect,
  runLink,
  onDelete,
  deleteDisabled = false
}: {
  message: TeamMessage;
  agents: TeamAgent[];
  durationLabel?: string;
  selectionMode?: boolean;
  selected?: boolean;
  onToggleSelect?: () => void;
  runLink?: ReactNode;
  onDelete?: () => void;
  deleteDisabled?: boolean;
}) {
  const actionControl = selectionMode ? (
    <label
      className="message-select-control"
      onClick={event => event.stopPropagation()}
    >
      <input
        type="checkbox"
        checked={selected}
        disabled={deleteDisabled}
        onChange={() => onToggleSelect?.()}
      />
      选择
    </label>
  ) : onDelete ? (
    <button
      type="button"
      className="message-delete-button"
      disabled={deleteDisabled}
      onClick={event => {
        event.stopPropagation();
        onDelete();
      }}
    >
      删除
    </button>
  ) : null;

  if (message.role === 'system') {
    return (
      <div
        data-message-id={message.id}
        className={`team-system ${message.kind === 'error' ? 'error' : ''} ${selectionMode ? 'selectable' : ''} ${selected ? 'selected' : ''}`}
        onClick={selectionMode ? onToggleSelect : undefined}
      >
        <div className="message-selection-row">
          {actionControl}
          <MarkdownText content={message.content} compact />
          {runLink}
        </div>
      </div>
    );
  }
  const isUser = message.role === 'user';
  return (
    <article
      data-message-id={message.id}
      className={`message ${isUser ? 'user' : 'assistant'} ${selectionMode ? 'selectable' : ''} ${selected ? 'selected' : ''}`}
      onClick={selectionMode ? onToggleSelect : undefined}
    >
      <div className="message-avatar">{isUser ? <Icon name="person" /> : <MiracleMark size={24} />}</div>
      <div className="message-body">
        <div className="message-meta">
          <b>{isUser ? '你' : agentName(agents, message.agentId)}</b>
          <time>{formatTime(message.createdAt)}</time>
          {durationLabel && <span className="message-duration">处理 {durationLabel}</span>}
          {message.kind === 'final-answer' && (runLink || <span className="message-tag">汇总结果</span>)}
          {message.kind === 'partial-answer' && (runLink || <span className="message-tag">部分交付</span>)}
          <span className="message-actions">{actionControl}</span>
        </div>
        <div className="message-content">
          <MarkdownText content={message.content} />
        </div>
      </div>
    </article>
  );
}

interface Props {
  visible: boolean;
  group: TeamGroup | null;
  workspace?: ProjectWorkspace;
  snapshot?: TeamSnapshot;
  settings?: PublicSettings;
  roster: ReturnType<typeof teamRoster>;
  latestRun: TeamRun | null;
  runtime: TeamRuntime;
  viewSwitch: ReactNode;
  panelToggle: ReactNode;
  onEdit: (group: TeamGroup) => void;
  onOpenRun: (id: string, index?: number) => void;
}

export function TeamChat({ visible, group, workspace, snapshot, settings, roster, latestRun, runtime, viewSwitch, panelToggle, onEdit, onOpenRun }: Props) {
  const ipc = getIpc();
  const queryClient = useQueryClient();
  const groupId = group?.id ?? '';
  const { runs, progress, error, activeThread } = useGroupActivity(runtime, groupId);
  const live = runs[0];
  const activeRunId = live?.runId ?? latestRun?.id ?? null;
  const displaySteps = live?.steps ?? latestRun?.steps ?? [];
  const agents = snapshot?.agents ?? [];
  const messageStats = snapshot?.messageStats[groupId];
  const groupRuns = useMemo(() => new Map(snapshot?.runs.filter(run => run.groupId === groupId).map(run => [run.id, run])),
    [snapshot?.runs, groupId]);
  const setActiveThread = (thread: string | null) => runtime.update(groupId, { activeThread: thread });
  const setError = (message: string) => runtime.update(groupId, { error: message });
  const setDraft = useDraftStore(state => state.setDraft);
  const clearDraft = useDraftStore(state => state.clearDraft);
  const [mainSelectionMode, setMainSelectionMode] = useState(false);
  const [selectedMainIds, setSelectedMainIds] = useState<Set<string>>(new Set());
  const mainDraftKey = group ? draftKeys.teamMain(group.id) : draftKeys.teamMain('none');
  const draft = useDraftStore(state => state.drafts[mainDraftKey] ?? '');
  const limitKey = draftKeys.teamLimit(group?.id ?? 'none');
  const limit = useDraftStore(state => state.drafts[limitKey] ?? '');
  const limitError = budgetError(limit, group?.runCostLimit);
  // 授权只保留在本次派发控件中。换群、成员或模型连接时重新挂载，草稿恢复不带授权。
  const reviewSharing = useRef<HTMLInputElement>(null);
  const reviewScope = useMemo(() => JSON.stringify([
    groupId, group?.projectId, group?.coordinatorId,
    roster.members.map(agent => {
      const providerId = agent.providerId || settings?.activeProviderId;
      const provider = settings?.providers.find(item => item.id === providerId);
      return [agent.id, agent.updatedAt, agent.enabled, providerId, provider?.updatedAt, agent.model || provider?.selectedModel];
    })
  ]), [groupId, group?.projectId, group?.coordinatorId, roster.members, settings]);
  const [pricing, setPricing] = useState<PriceTarget>();
  const budget = useQuery({ queryKey: ['usage-summary'], queryFn: () => getIpc().usage.summary(),
    enabled: visible && !live }).data?.budget;
  const nativeMember = roster.enabled.find(agent => agent.providerId === CODEX);
  const monthlyCap = budget?.enabled && budget.hardStop && (budget.monthlyCostLimit || budget.monthlyTokenLimit);
  const nativeLimit = monthlyCap ? '月度硬上限' : group?.runCostLimit ? '工作群费用上限' : '';
  const blockedByLimit = nativeMember && (nativeLimit || limit);
  const needsPrices = Boolean(!live && !limitError && !roster.error && (limit || group?.runCostLimit
    || (budget?.enabled && budget.hardStop && budget.monthlyCostLimit)));
  const missing = useMemo(() => {
    const targets = new Map<string, PriceTarget>();
    if (!settings || !needsPrices) return targets;
    for (const agent of roster.enabled) {
      const provider = settings.providers.find(item => item.id === (agent.providerId || settings.activeProviderId));
      const id = agent.model || provider?.selectedModel || provider?.models[0]?.id;
      if (!provider || !id) continue;
      const model = provider.models.find(item => item.id === id) ?? { id };
      if (model.input == null || model.output == null) targets.set(JSON.stringify([provider.id, id]), { provider, model });
    }
    return targets;
  }, [needsPrices, roster.enabled, settings]);
  const threadStep = displaySteps.find(step => activeThread === `${activeRunId}:${step.index}`);
  const threadAgent = threadStep && agents.find(agent => agent.id === threadStep.agentId);
  const mainStorageKey = group ? `team-main-messages:${group.id}` : '';
  const main = useTeamHistory(group?.id ?? '', null, messageStats?.main, mainStorageKey,
    visible && !threadStep);
  const mainMessages = useMemo(() => {
    const items: HistoryItem[] = [];
    let lastUserAt = main.page?.requestAt ? Date.parse(main.page.requestAt) : null;
    for (const message of main.page?.messages ?? []) {
      let durationLabel = '';
      if (message.role === 'user') {
        lastUserAt = new Date(message.createdAt).getTime();
      } else if (message.role === 'assistant' && lastUserAt !== null) {
        durationLabel = formatDurationMs(new Date(message.createdAt).getTime() - lastUserAt);
        lastUserAt = null;
      }
      items.push({ message, durationLabel });
    }
    return items;
  }, [main.page]);

  const mainScroll = useStickToBottom<HTMLDivElement>(
    [main.page?.messages.at(-1)?.id, live?.summary, live?.synthesis, live?.status],
    group?.id,
    96,
    { storageKey: main.page ? mainStorageKey : null }
  );

  const mutationKey = ['team-send', groupId];
  const sending = useIsMutating({ mutationKey }) > 0;
  const sendMutation = useMutation({
    mutationKey,
    onMutate: ({ groupId }) => {
      setError('');
      clearDraft(draftKeys.teamMain(groupId));
      mainScroll.scrollToBottom('smooth');
    },
    mutationFn: (input: Parameters<typeof ipc.team.send>[0]) => ipc.team.send(input),
    onSuccess: (result, { groupId, text }) => {
      if (!result.ok && !result.partial && !result.canceled && !result.paused) {
        if (result.error) setError(result.error);
        const key = draftKeys.teamMain(groupId);
        if (!useDraftStore.getState().drafts[key]) setDraft(key, text);
      } else {
        clearDraft(draftKeys.teamLimit(groupId));
      }
      queryClient.invalidateQueries({ queryKey: TEAM_KEY });
    },
    onError: (cause, { groupId, text }) => {
      setError(cause instanceof Error ? cause.message : '团队任务启动失败');
      const key = draftKeys.teamMain(groupId);
      if (!useDraftStore.getState().drafts[key]) setDraft(key, text);
    }
  });

  const running = Boolean(live);
  const canDispatch = Boolean(group && !roster.error && draft.trim() && !limitError && !blockedByLimit && !sending && !running);
  const dispatchTask = () => {
    if (!canDispatch || !group) return;
    const share = reviewSharing.current?.checked;
    if (reviewSharing.current) reviewSharing.current.checked = false;
    sendMutation.mutate({
      groupId: group.id, text: draft.trim(), runCostLimit: limit ? Number(limit) : null,
      ...(share && { shareReviewDocuments: true })
    });
  };

  const modifyMain = useMutation({
    mutationFn: (ids: string[] | null) => ids
      ? ipc.team.deleteMessages({ groupId, scope: 'main', ids })
      : ipc.team.clearMessages({ groupId, scope: 'main' }),
    onSuccess: (result, ids) => {
      if (!result.ok) {
        setError(result.error || (ids ? '删除选中消息失败。' : '清空主会话失败。'));
        return;
      }
      setMainSelectionMode(false);
      setSelectedMainIds(new Set());
      void queryClient.invalidateQueries({ queryKey: TEAM_KEY });
    },
    onError: cause => setError(cause.message || '修改会话失败。')
  });
  const toggleMainSelected = useCallback((id: string) => {
    setSelectedMainIds(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const deleteMain = modifyMain.mutate;
  const deleteDisabled = running || sending || modifyMain.isPending;
  const requestDeleteMainMessages = useCallback(async (ids: string[]) => {
    if (!group || ids.length === 0 || deleteDisabled) return;
    const label = ids.length === 1 ? '这条消息' : `选中的 ${ids.length} 条消息`;
    if (await confirmAction({ title: `删除${label}？`, detail: '成员独立会话和运行记录会保留。此操作不可撤销。' })) {
      deleteMain(ids);
    }
  }, [group, deleteDisabled, deleteMain]);

  const renderMainMessage = useCallback(({ message, durationLabel }: HistoryItem) => {
    const { kind, runId } = message;
    const showRun = kind === 'partial-answer' || kind === 'error' || kind === 'canceled';
    const run = !mainSelectionMode && runId ? groupRuns.get(runId) : undefined;
    const showDelivery = run?.finalMessageId === message.id && (kind === 'final-answer' || kind === 'partial-answer');
    const runLink = run && (showRun || showDelivery) && <>
      {showRun && <button type="button" className="team-run-link" onClick={() => onOpenRun(run.id)}>
        {kind === 'partial-answer' ? '部分交付 · 查看步骤' : '查看记录'}
      </button>}
      {showDelivery && <DeliveryButton run={run} onOpenStep={onOpenRun} />}
    </>;
    return (
      <MessageBubble key={message.id} message={message} agents={agents} durationLabel={durationLabel}
        selectionMode={mainSelectionMode} selected={selectedMainIds.has(message.id)} runLink={runLink}
        onToggleSelect={() => toggleMainSelected(message.id)}
        onDelete={() => requestDeleteMainMessages([message.id])}
        deleteDisabled={deleteDisabled} />
    );
  }, [agents, mainSelectionMode, selectedMainIds, toggleMainSelected, requestDeleteMainMessages, deleteDisabled, groupRuns, onOpenRun]);

  const runControls = running && (
    <>
      {live && live.status !== 'synthesizing' && latestRun?.id === live.runId && (
        <RunContinuation key={live.runId} run={latestRun} />
      )}
      <button className="stop-button" onClick={() => live && ipc.team.cancel(live.runId)}>停止任务</button>
    </>
  );
  const { working, waiting, allWaiting } = stepProgress(displaySteps);
  const operations = [...working, ...waiting].slice(0, 3);
  const queued = displaySteps.filter(step => step.status === 'queued').length;
  const statusTone = running ? (allWaiting ? 'warning' : 'active') : latestRun?.status === 'failed' ? 'danger'
    : latestRun?.status === 'completed' ? 'success' : latestRun?.status === 'partial' ? 'warning' : 'idle';
  const statusLabel = running
    ? live?.status === 'synthesizing' ? '汇总中' : allWaiting ? '等待中' : '协作执行中'
    : latestRun ? runStatusText[latestRun.status] : '待命';

  return (
    <section className="chat-column team-chat-column">
      <header className="chat-header">
        <div className="team-title-block">
          {panelToggle}
          <div>
            <h1>{group?.name || '团队协作'}</h1>
            {workspace && <small className="team-project-name" title={workspace.path}>{workspace.name}</small>}
          </div>
        </div>
        <div className="team-header-actions">
          {!threadStep && <>
            <button
              type="button"
              className="team-main-select-button"
              title="选择并删除部分主会话消息"
              aria-pressed={mainSelectionMode}
              disabled={!group || deleteDisabled || mainMessages.length === 0}
              onClick={() => {
                setMainSelectionMode(value => !value);
                setSelectedMainIds(new Set());
              }}
            >
              {mainSelectionMode ? '完成选择' : '选择删除'}
            </button>
            <button
              type="button"
              className="team-main-clear-button"
              title="清空当前工作群的主会话记录"
              disabled={!group || deleteDisabled || mainMessages.length === 0}
              onClick={async () => {
                if (await confirmAction({ title: '清空当前工作群的主会话？', action: '清空',
                  detail: '成员独立会话和运行记录会保留。此操作不可撤销。' })) {
                  modifyMain.mutate(null);
                }
              }}
            >
              {modifyMain.isPending && !modifyMain.variables ? '清空中' : '清空主会话'}
            </button>
          </>}
          {viewSwitch}
          <StatusPill tone={statusTone} announce>{statusLabel}</StatusPill>
        </div>
      </header>

      {activeRunId && displaySteps.length > 0 && (
        <ThreadSwitcher runId={activeRunId} steps={displaySteps} agents={agents}
          selected={threadStep ? activeThread : null} progress={progress} onSelect={setActiveThread} />
      )}
      {threadStep && activeThread && activeRunId && group ? (
        <AgentThread key={activeThread} groupId={group.id} runId={activeRunId} visible={visible}
          step={threadStep} agent={threadAgent}
          budgetBlock={threadAgent?.providerId === CODEX
            ? nativeLimit || ((live || latestRun)?.runCostLimit ? '原任务费用上限' : '') : ''}
          settings={settings} stats={messageStats?.threads[activeThread]} progress={progress[activeThread]}
          cleared={group.clearedThreadKeys?.includes(activeThread)} busy={running}>
          {live && <RunCostLine usage={live.usage} limit={live.runCostLimit} />}
          {runControls}
        </AgentThread>
      ) : <>
        {mainSelectionMode && (
          <div className="team-selection-bar">
            <span>已选 {selectedMainIds.size} 条主会话消息</span>
            <button
              type="button"
              className="danger-button"
              disabled={selectedMainIds.size === 0 || modifyMain.isPending}
              onClick={() => requestDeleteMainMessages([...selectedMainIds])}
            >
              {modifyMain.isPending ? '删除中' : '删除选中'}
            </button>
            <button
              type="button"
              onClick={() => {
                setMainSelectionMode(false);
                setSelectedMainIds(new Set());
              }}
            >
              取消
            </button>
          </div>
        )}

        <div
          className="message-scroll team-main-scroll"
          key={mainStorageKey}
          data-position-key={mainStorageKey}
          ref={mainScroll.containerRef}
          onScroll={mainScroll.handleScroll}
        >
          {!messageStats?.main.count && !live ? (
            <div className="welcome">
              <div className="welcome-mark"><Icon name="team" size={25} /></div>
              <h2>希望团队完成什么？</h2>
            </div>
          ) : (
            <div className="message-list">
              {main.failure}
              {main.page && mainMessages.length > 0 && (
                <TeamHistory items={mainMessages} storageKey={mainStorageKey} renderItem={renderMainMessage}
                  page={main.page} queryKey={main.queryKey} />
              )}
              {live && (
                <div className="team-live">
                  <div className="team-plan-card">
                    <b>总调度分工</b>
                    <p>{live.summary}</p>
                    {live.status === 'running' && <small>{[
                      working.length && `${working.length} 步执行中`, waiting.length && `${waiting.length} 步等待`, queued && `${queued} 步待执行`
                    ].filter(Boolean).join(' · ')}</small>}
                    {(live.status === 'synthesizing' || operations.length > 0) && (
                      <div className="team-live-operations">
                        {live.status === 'synthesizing' ? (
                          <AgentOperationLine label="总调度官正在汇总各成员结果…" />
                        ) : operations.map(step => (
                          <AgentOperationLine
                            key={step.index}
                            active={!stepWait(step)}
                            label={`${agentName(agents, step.agentId)}：${stepOperationLabel(step)}`}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                  {live.status === 'synthesizing' && (
                    <article className="message assistant">
                      <div className="message-avatar"><MiracleMark size={24} /></div>
                      <div className="message-body">
                        <div className="message-meta"><b>总调度官</b><span>汇总中</span></div>
                        <div className="message-content streaming">
                          <MarkdownText content={live.synthesis || '正在综合成员结果…'} />
                        </div>
                      </div>
                    </article>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {error && <div className="inline-error">{error}</div>}
        {settings && !settings.model.apiKeyConfigured && roster.enabled.some(agent => !agent.providerId) && (
          <div className="inline-error">请先在设置的“模型连接”配置默认模型密钥。</div>
        )}

        <footer className="composer-shell">
          {!live && latestRun?.status === 'paused' && (
            <div className="team-paused">
              <div>
                <strong>已暂停 · 已完成 {latestRun.steps.filter(step => step.status === 'completed').length}/{latestRun.steps.length} 步</strong>
                <span title={latestRun.goal}>{latestRun.goal}</span>
              </div>
              <RunContinuation key={latestRun.id} run={latestRun} />
            </div>
          )}
          <div className="composer">
            <AutoTextarea
              value={draft}
              aria-label="团队任务"
              aria-description="Enter 发送，Shift + Enter 换行"
              placeholder="描述目标与交付要求"
              onChange={event => setDraft(mainDraftKey, event.target.value)}
              onKeyDown={event => {
                if (isSubmitKey(event)) {
                  event.preventDefault();
                  dispatchTask();
                }
              }}
            />
            {group && roster.error && !live && (
              <div className="team-cost-warning" role="alert">
                {roster.error} <button type="button" onClick={() => onEdit(group)}>工作群设置</button>
              </div>
            )}
            {limitError && !live && <div className="team-cost-warning" role="alert">{limitError}</div>}
            {blockedByLimit && !live && !limitError && !roster.error && (
              <div className="team-cost-warning" role="alert">
                「{nativeMember.name}」使用未定价的 codex，与{nativeLimit || '本次费用上限'}不兼容。请更换成员或模型。
              </div>
            )}
            {missing.size > 0 && <div className="team-price-notice" role="status">
              缺少单价
              {Array.from(missing, ([key, target]) => <button type="button" className="link-button" key={key}
                title="启用费用上限时，该模型需先补全单价" onClick={() => setPricing(target)}>
                {target.provider.label} · {target.model.id}
              </button>)}
            </div>}
            <div className="composer-bar">
              <span className="composer-hint">{group ? `${roster.enabled.length} 名启用成员` : '请先创建工作群'}
                {nativeMember && !blockedByLimit && !live && ' · codex 未定价'}</span>
              {live ? <RunCostLine usage={live.usage} limit={live.runCostLimit} /> : group && (
                <label className="team-cost-input" title="仅限本次派发。留空沿用工作群上限，月度预算仍然有效。">
                  本次上限 ¥
                  <input aria-label="本次费用上限（元）" inputMode="decimal" value={limit}
                    placeholder={limitText(group.runCostLimit) || '未设置'}
                    aria-invalid={Boolean(limitError)} disabled={sending}
                    onChange={event => setDraft(limitKey, event.target.value.trim())} />
                </label>
              )}
              {group && !live && !roster.error && roster.enabled.length > 1 && (
                <label className="checkbox-line" title={reviewSharingHint}>
                  <input key={reviewScope} ref={reviewSharing} type="checkbox" role="switch" disabled={sending}
                    aria-description={reviewSharingHint} />
                  共享新文档给复核人
                </label>
              )}
              {runControls || (
                <button className="send-button" disabled={!canDispatch} onClick={dispatchTask}>
                  {sending ? '启动中…' : '派发任务'}
                </button>
              )}
            </div>
          </div>
        </footer>
      </>}
      {pricing && <ModelPriceEditor {...pricing} onClose={() => setPricing(undefined)} />}
    </section>
  );
}

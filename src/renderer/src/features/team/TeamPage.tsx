import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { usePageVisible } from '../../shared/hooks/usePageVisible';
import { usePageSection } from '../../app/Navigation';
import { switchSegment } from '../../shared/lib/keyboard';
import { useQuery } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import { TeamExecutionGraph } from './TeamExecutionGraph';
import { useTeamSection } from './useTeamSection';
import { Icon } from '../../shared/ui/Icon';
import { TeamRunDetails, type DetailView } from './TeamRunDetails';
import { StatusPill } from '../../shared/ui/Card';
import { ColumnResizer, SplitPane, useResizablePanels } from '../../shared/ui/ResizablePanels';
import type { TeamGroup } from '../../../../preload/types';
import { ACTIVE_RUN_STATUSES, TEAM_KEY } from './teamEvents';
import { useGroupActivity, useTeamRuntime } from './useTeamRuntime';
import { TeamParallelBoard } from './TeamParallelBoard';
import { TeamChat } from './TeamChat';
import { TeamGroups } from './TeamGroups';
import { TeamMembers } from './TeamMembers';
import { teamRoster } from './teamRoster';
import { useWorkspaces } from '../../shared/ui/WorkspaceField';
import { RunHistoryPanel } from '../runs/RunHistoryPanel';

const ACTIVE_GROUP_STORAGE_KEY = 'ma.active_team_group_v1';

type RunSelection = { runId: string; step: number | null };
type HistoryPosition = { runId: string; offset: number };

export function TeamPage() {
  const visible = usePageVisible('/team');
  const ipc = getIpc();
  const [view, setView] = usePageSection<'chat' | 'runs'>('/team', 'chat');
  const [allRuns, setAllRuns] = useState(false);
  const monitoring = visible && view === 'runs';
  const snapshotQuery = useQuery({
    enabled: visible,
    queryKey: TEAM_KEY,
    queryFn: () => ipc.team.snapshot(),
    refetchInterval: query => monitoring && query.state.data?.runs.some(run => ACTIVE_RUN_STATUSES.has(run.status))
      ? 1500 : false
  });
  const refreshSnapshot = snapshotQuery.refetch;
  useEffect(() => {
    if (monitoring) void refreshSnapshot({ cancelRefetch: false });
  }, [monitoring, refreshSnapshot]);
  const settingsQuery = useQuery({ queryKey: ['settings'], queryFn: () => ipc.settings.get() });

  const agents = snapshotQuery.data?.agents ?? [];
  const groups = snapshotQuery.data?.groups ?? [];
  const projects = useWorkspaces();
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(ACTIVE_GROUP_STORAGE_KEY);
    } catch {
      return null;
    }
  });
  const [editingGroup, setEditingGroup] = useState<TeamGroup | 'new' | null>(null);
  const [selections, setSelections] = useState(() => new Map<string, RunSelection>());
  const positions = useRef(new Map<string, HistoryPosition | null>());
  const history = useRef<HTMLDivElement | null>(null);
  const panels = useResizablePanels('ma.panel-widths.team.v4', [{ initial: 264, min: 232, max: 420 }]);
  const [detailView, setDetailView] = useState<DetailView>(null);
  const [showSidebar, setShowSidebar] = useState(false);
  const [panelOpen, setPanelOpen] = useTeamSection('workspace', 'sidebar', true);
  const sidebarToggle = useRef<HTMLButtonElement>(null);
  const monitor = useRef<HTMLElement>(null);
  const switcher = useRef<HTMLDivElement>(null);
  const focusSwitch = useRef(false);
  const [jump, setJump] = useState<RunSelection | null>(null);
  const stepOrigin = useRef<HTMLButtonElement | null>(null);
  function switchView(next: typeof view) {
    if (next === view) return;
    focusSwitch.current = true;
    setView(next);
  }
  useLayoutEffect(() => {
    if (!focusSwitch.current) return;
    focusSwitch.current = false;
    switcher.current?.querySelector<HTMLButtonElement>('[aria-pressed=true]')?.focus({ preventScroll: true });
  }, [view]);
  const group = useMemo<TeamGroup | null>(() => {
    return groups.find(item => item.id === selectedGroupId) ?? groups[0] ?? null;
  }, [groups, selectedGroupId]);
  const localScope = 'group:' + group?.id;
  const scope = allRuns && view === 'runs' ? 'all:' + group?.id : localScope;
  const selection = view === 'runs' ? selections.get(scope) : undefined;
  const selectRun = useCallback((runId: string, step: number | null = null) => {
    setSelections(previous => new Map(previous).set(scope, { runId, step }));
  }, [scope]);
  const openRun = useCallback((runId: string, index?: number) => {
    setShowSidebar(false);
    const target = { runId, step: index ?? null };
    stepOrigin.current = null;
    setJump(target);
    positions.current.delete(localScope);
    setSelections(previous => new Map(previous).set(localScope, target));
    setAllRuns(false);
    setView('runs');
  }, [localScope, setView]);
  const selectGroup = useCallback((id: string) => {
    setSelectedGroupId(id);
    setShowSidebar(false);
    setAllRuns(false);
  }, []);
  const roster = useMemo(() => teamRoster(agents, group?.memberIds ?? [], group?.coordinatorId), [agents, group]);
  const initialRuns = snapshotQuery.isFetchedAfterMount && snapshotQuery.isSuccess ? snapshotQuery.data.runs : undefined;
  const runtime = useTeamRuntime(visible, initialRuns, (groupId, runId) => {
    const key = 'group:' + groupId;
    if (view === 'chat' && groupId === group?.id) setAllRuns(false);
    positions.current.delete(key);
    setSelections(previous => new Map(previous).set(key, { runId, step: null }));
  });
  const activity = useGroupActivity(runtime, group?.id);
  const live = activity.runs[0] ?? null;

  useEffect(() => {
    if (group?.id) {
      try {
        window.localStorage.setItem(ACTIVE_GROUP_STORAGE_KEY, group.id);
      } catch {
        // 本地存储不可用时仅放弃工作群记忆。
      }
    }
  }, [group?.id]);

  const workspace = projects.data?.find(item => item.id === group?.projectId);
  const groupRuns = useMemo(
    () => (snapshotQuery.data?.runs ?? []).filter(run => run.groupId === group?.id),
    [group?.id, snapshotQuery.data?.runs]
  );
  const latestRun = live ? groupRuns.find(item => item.id === live.runId) ?? null : groupRuns[0] ?? null;
  const runs = allRuns && view === 'runs' ? snapshotQuery.data?.runs ?? [] : groupRuns;
  const selectedRun = runs.find(run => run.id === selection?.runId) ?? latestRun ?? (live ? null : runs[0] ?? null);
  const monitorRun = view === 'runs' ? selectedRun : latestRun;
  const otherGroup = Boolean(monitorRun && monitorRun.groupId !== group?.id);
  const monitorGroup = otherGroup ? groups.find(item => item.id === monitorRun?.groupId) : group;
  const activeRunCount = runs.filter(run => ACTIVE_RUN_STATUSES.has(run.status)).length;
  const graphRunId = monitorRun?.id ?? live?.runId;
  const monitorActivity = useGroupActivity(runtime, monitorGroup?.id);
  const monitoredLive = monitorActivity.runs.find(run => run.runId === graphRunId);
  const displaySteps = monitoredLive?.steps ?? monitorRun?.steps ?? [];
  const groupSteps = otherGroup ? live?.steps ?? latestRun?.steps ?? [] : displaySteps;
  const graphStatus = monitoredLive?.status ?? monitorRun?.status;
  const monitorPlan = monitoredLive?.plan ?? monitorRun?.plan;

  const boardRunId = otherGroup ? live?.runId ?? latestRun?.id : graphRunId;
  const pinnedStep = selection && selection.runId === graphRunId ? selection.step : null;
  // 记录首个可见任务和相对位置。插入新记录或改变列数后仍能回到原处。
  const rememberHistory = useCallback((list: HTMLDivElement) => {
    if (list.scrollTop === 0) {
      positions.current.set(scope, null);
      return;
    }
    const top = list.getBoundingClientRect().top;
    const first = Array.from(list.querySelectorAll<HTMLElement>('[data-run-id]'))
      .find(card => card.getBoundingClientRect().bottom > top);
    if (first?.dataset.runId) positions.current.set(scope, {
      runId: first.dataset.runId, offset: first.getBoundingClientRect().top - top
    });
  }, [scope]);
  const bindHistory = useCallback((list: HTMLDivElement | null) => {
    // 刚滚动就切群时，浏览器可能还没有发出 scroll 事件。
    if (!list && history.current) rememberHistory(history.current);
    history.current = list;
  }, [rememberHistory]);
  const openHistoryStep = useCallback((runId: string, step: number, button: HTMLButtonElement) => {
    if (history.current) rememberHistory(history.current);
    const target = { runId, step };
    stepOrigin.current = button;
    setJump(target);
    setSelections(previous => new Map(previous).set(scope, target));
  }, [scope, rememberHistory]);
  function locateRecordControl(stepIndex?: number) {
    const card = history.current?.querySelector('.run-record-card.selected');
    const control = stepIndex === undefined
      ? card?.querySelector<HTMLElement>('.run-continuation button.primary')
      : card?.querySelector<HTMLElement>(`[data-uncertain-step="${stepIndex}"]`);
    if (!control) return;
    const details = control.closest('details');
    if (details) details.open = true;
    control.focus({ preventScroll: true });
    control.scrollIntoView({ block: 'nearest' });
  }
  const historyLayout = useMemo(() => view === 'runs' ? JSON.stringify(runs.map(run => [run.id, run.status])) : '', [view, runs]);
  useLayoutEffect(() => {
    const list = history.current;
    if (!list || !monitorRun || jump === selection) return;
    const saved = positions.current.get(scope);
    if (saved === null) {
      list.scrollTop = 0;
      return;
    }
    const anchor = saved && Array.from(list.querySelectorAll<HTMLElement>('[data-run-id]'))
      .find(card => card.dataset.runId === saved.runId);
    if (saved && anchor) {
      list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset;
    } else {
      positions.current.delete(scope);
      list.querySelector('.run-record-card.selected h3')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }, [scope, historyLayout, monitorRun?.id]);

  useLayoutEffect(() => {
    if (!jump) return;
    if (jump !== selection || view !== 'runs') {
      setJump(null);
      return;
    }
    if (graphRunId !== jump.runId) return;
    setJump(null);
    if (stepOrigin.current) {
      const detail = monitor.current?.querySelector<HTMLElement>('.graph-detail');
      const evidence = detail?.querySelector<HTMLElement>('.team-verification');
      (evidence ?? detail)?.focus({ preventScroll: true });
      if (detail) detail.scrollTop = 0;
      evidence?.scrollIntoView({ block: 'nearest' });
      return;
    }
    const card = monitor.current?.querySelector<HTMLElement>('.run-record-card.selected');
    card?.scrollIntoView({ block: 'start', inline: 'nearest' });
    const step = monitor.current?.querySelector<HTMLButtonElement>('.graph-paths [aria-pressed="true"]');
    (step ?? card?.querySelector('h3 button'))?.focus({ preventScroll: true });
    step?.scrollIntoView({ block: 'nearest' });
  }, [jump, view, graphRunId, selection]);

  const panelToggle = (
    <button type="button" className="team-panel-toggle" aria-controls="team-panel" aria-expanded={panelOpen}
      aria-label={panelOpen ? '收起工作群面板' : '展开工作群面板'} title={panelOpen ? '收起工作群面板' : '展开工作群面板'}
      onClick={() => setPanelOpen(!panelOpen)}><Icon name="sidebar" size={17} /></button>
  );
  const viewSwitch = (
    <div ref={switcher} className="mode-switch compact team-view-switch segments" role="group" aria-label="团队工作台视图"
      onKeyDown={switchSegment}>
      <button type="button" aria-pressed={view === 'chat'} className={view === 'chat' ? 'active' : ''} onClick={() => switchView('chat')}>协作</button>
      <button type="button" aria-pressed={view === 'runs'} className={view === 'runs' ? 'active' : ''} onClick={() => switchView('runs')}>
        运行监控{activeRunCount > 0 && <i className="team-view-count">{activeRunCount}</i>}
      </button>
    </div>
  );

  return (
    <div
      className={`workspace team-workspace ${view === 'chat' ? 'team-chat-mode' : 'team-runs-mode'}`}
      data-panel-hidden={!panelOpen || undefined}
      style={panels.panelStyle}
    >
      <aside id="team-panel" className="sidebar team-sidebar">
        <button ref={sidebarToggle} type="button" className="team-narrow-toggle" aria-expanded={showSidebar}
          aria-controls="team-sidebar-content" onClick={() => setShowSidebar(!showSidebar)}>
          {showSidebar ? '收起工作群' : '工作群与成员'}
        </button>
        <SplitPane className="team-sidebar-split" storageKey="ma.split.team.details" ratio={0.61}
          min={[192, 138]} label="并行状态与运行详情" collapsed={!detailView}>
          <div className="team-sidebar-main" id="team-sidebar-content" onKeyDown={event => {
            if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing || !sidebarToggle.current?.offsetWidth) return;
            setShowSidebar(false);
            sidebarToggle.current.focus();
          }}>
            <TeamGroups snapshot={snapshotQuery.data} settings={settingsQuery.data} selectedId={group?.id}
              editor={editingGroup} onEdit={setEditingGroup} onSelect={selectGroup} />
            <TeamMembers key={group?.id} snapshot={snapshotQuery.data} settings={settingsQuery.data}
              group={group} roster={roster} latestRun={latestRun} live={live} />
            <TeamParallelBoard key={'progress:' + group?.id} groupId={group?.id} monitoring={view === 'runs'}
              steps={groupSteps} agents={agents} visible={visible}
              selectedIndex={boardRunId === graphRunId ? pinnedStep ?? undefined : undefined}
              onOpen={index => boardRunId && openRun(boardRunId, index)} />
          </div>
          <TeamRunDetails view={detailView} onChange={setDetailView} run={monitorRun} live={monitoredLive}
            groupName={otherGroup ? monitorGroup?.name ?? '其他工作群' : undefined}
            agents={agents} feed={monitorActivity.feed} />
        </SplitPane>
      </aside>
      <ColumnResizer side="left" panels={panels} label="工作群与成员面板宽度" />

      {view === 'chat' && (
        <TeamChat key={group?.id} visible={visible} group={group} workspace={workspace} snapshot={snapshotQuery.data}
          settings={settingsQuery.data} roster={roster} latestRun={latestRun} runtime={runtime}
          panelToggle={panelToggle} viewSwitch={viewSwitch} onEdit={target => {
            setPanelOpen(true);
            setShowSidebar(true);
            setEditingGroup(target);
          }} onOpenRun={openRun} />
      )}

      {view === 'runs' && (
        <section className="chat-column team-runs-page" ref={monitor}>
          <header className="chat-header">
            <div className="team-title-block">
              {panelToggle}
              <div><h1>运行监控</h1>
              {monitorRun && <p className="team-header-subtitle">
                {otherGroup && `${monitorGroup?.name ?? '未知工作群'} · `}{monitorRun.goal}
              </p>}</div>
            </div>
            <div className="team-header-actions">
              {viewSwitch}
              <StatusPill tone={activeRunCount ? 'active' : 'idle'} announce>
                {activeRunCount ? `${activeRunCount} 个运行中` : '暂无运行中的任务'}
              </StatusPill>
            </div>
          </header>

          <SplitPane className="team-runs-split" label="协作结构与运行记录"
            ratio={0.54} min={[206, 142]} storageKey="ma.split.team.runs">
            <section className="team-runs-graph-pane team-monitor-scroll" aria-label="实时协作结构"
              onKeyDown={event => {
                if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
                const button = stepOrigin.current;
                if (!button || !history.current?.contains(button)
                  || button.closest<HTMLElement>('[data-run-id]')?.dataset.runId !== graphRunId) return;
                event.preventDefault();
                stepOrigin.current = null;
                button.focus({ preventScroll: true });
                button.scrollIntoView({ block: 'nearest' });
              }}>
              {graphRunId && graphStatus ? (
                <TeamExecutionGraph key={graphRunId} visible={visible} runId={graphRunId} steps={displaySteps}
                  selection={pinnedStep}
                  showStep={jump === selection && pinnedStep !== null}
                  onSelect={index => selectRun(graphRunId, index)}
                  onLocateResume={graphStatus === 'paused' && monitorRun && monitorRun.origin !== 'automation'
                    ? () => locateRecordControl() : undefined}
                  onLocateOperation={locateRecordControl}
                  agents={agents} plan={monitorPlan} goal={monitoredLive?.goal ?? monitorRun?.goal}
                  usage={monitoredLive?.usage ?? monitorRun?.usage}
                  coordinatorId={monitorRun?.coordinatorId ?? monitorGroup?.coordinatorId}
                  status={graphStatus} interruptedPhase={monitorRun?.interruptedPhase}
                  summary={monitoredLive?.summary || monitorRun?.error || monitorRun?.plan?.summary} />
              ) : <div className="inspector-block">暂无协作结构</div>}
            </section>

            <section className="team-runs-history-pane" aria-label="运行记录">
              <div className="team-runs-history-head">
                {groups.length > 1 || (snapshotQuery.data?.runs.length ?? 0) !== groupRuns.length ? (
                  <div className="member-scope" role="group" aria-label="运行记录范围" onKeyDown={switchSegment}>
                    <button aria-pressed={!allRuns} onClick={() => setAllRuns(false)}>本群</button>
                    <button aria-pressed={allRuns} onClick={() => setAllRuns(true)}>全部</button>
                  </div>
                ) : <h3>运行记录</h3>}
                <em>{runs.length} 条</em>
              </div>
              <div className="team-runs-history-scroll team-runs-scroll" key={scope} ref={bindHistory}
                onScroll={event => rememberHistory(event.currentTarget)}>
                {snapshotQuery.isError && <button onClick={() => void refreshSnapshot()}>重新读取记录</button>}
                {!snapshotQuery.isError && <RunHistoryPanel
                  runtime={runtime} snapshot={snapshotQuery.data} runs={runs}
                  selectedRunId={monitorRun?.id ?? null}
                  selectedStep={pinnedStep} onOpenStep={openHistoryStep}
                  onSelectRun={id => {
                    if (monitorRun?.id === id) return;
                    positions.current.delete(scope);
                    selectRun(id);
                  }}
                />}
              </div>
            </section>
          </SplitPane>
        </section>
      )}
    </div>
  );
}

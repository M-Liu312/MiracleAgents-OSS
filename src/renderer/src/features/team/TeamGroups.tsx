import { memo, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { PublicSettings, TeamGroup, TeamRun, TeamSnapshot } from '../../../../preload/types';
import { formatTime } from '../../shared/lib/format';
import { moveButtonFocus } from '../../shared/lib/keyboard';
import { Icon } from '../../shared/ui/Icon';
import { GroupEditor } from './GroupEditor';
import { agentModelLabel } from './StepEvidence';
import { formatElapsed } from './TeamThreads';
import { ACTIVE_RUN_STATUSES, TEAM_KEY } from './teamEvents';

interface Props {
  snapshot?: TeamSnapshot;
  settings?: PublicSettings;
  selectedId?: string;
  editor: TeamGroup | 'new' | null;
  onEdit: (group: Props['editor']) => void;
  onSelect: (id: string) => void;
}

function summarizeGroups(snapshot?: TeamSnapshot) {
  const summaries = new Map<string, { lastAt: number; latest?: TeamRun }>();
  for (const group of snapshot?.groups ?? []) {
    summaries.set(group.id, { lastAt: snapshot?.messageStats[group.id]?.lastAt ?? 0 });
  }
  for (const run of snapshot?.runs ?? []) {
    const summary = summaries.get(run.groupId);
    if (!summary) continue;
    summary.lastAt = Math.max(summary.lastAt, Date.parse(run.endedAt || run.updatedAt || run.createdAt) || 0);
    if (!summary.latest || run.createdAt > summary.latest.createdAt) summary.latest = run;
  }
  return summaries;
}

export const TeamGroups = memo(function TeamGroups({ snapshot, settings, selectedId, editor, onEdit, onSelect }: Props) {
  const client = useQueryClient();
  const summaries = useMemo(() => summarizeGroups(snapshot), [snapshot]);
  const editing = editor && editor !== 'new' ? editor : undefined;
  const hasHistory = editing && (snapshot?.messageStats[editing.id]?.count || summaries.get(editing.id)?.latest);
  return (
    <>
      <div className="sidebar-head">
        <h2>工作群</h2>
        <button className="primary-icon" onClick={() => onEdit('new')} aria-label="新建工作群" title="新建工作群">
          <Icon name="plus" size={16} />
        </button>
      </div>
      <div className="conversation-list team-group-list" role="group" aria-label="工作群"
        onKeyDown={event => moveButtonFocus(event, '.team-group-link', 'vertical')?.click()}>
        {snapshot?.groups.map(item => {
          const summary = summaries.get(item.id);
          const latest = summary?.latest;
          const active = latest && ACTIVE_RUN_STATUSES.has(latest.status);
          const duration = latest?.endedAt && !active ? formatElapsed(latest.createdAt, latest.endedAt) : '';
          const time = summary?.lastAt ? formatTime(new Date(summary.lastAt).toISOString()) : '';
          const selected = selectedId === item.id;
          return (
            <div key={item.id} className={`conversation-item team-group-item ${selected ? 'active' : ''}`}
              title={`${item.name} · ${item.memberIds.length} 名成员${time ? ' · ' + time : ''}`}>
              <button type="button" className="team-group-link" aria-current={selected || undefined}
                onClick={() => onSelect(item.id)} onDoubleClick={() => onEdit(item)}>
                <span className="team-group-avatar" aria-hidden="true"><Icon name="team" size={16} /></span>
                <span className="conversation-main">
                  <b>{item.name}</b>
                  <span>{item.memberIds.length} 名成员</span>
                  <span className="team-group-time">
                    {active ? '处理中 · ' : ''}{time || '暂无记录'}{duration && ` · ${duration}`}
                  </span>
                </span>
              </button>
              <div className="conversation-actions">
                <button type="button" title="工作群设置" aria-label={`工作群设置，${item.name}`} onClick={() => onEdit(item)}>
                  <Icon name="edit" size={15} />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {editor && (
        <GroupEditor group={editing} agents={snapshot?.agents ?? []} hasHistory={Boolean(hasHistory)}
          modelLabel={agent => agentModelLabel(agent, settings)} onClose={() => onEdit(null)}
          onSaved={saved => {
            void client.invalidateQueries({ queryKey: TEAM_KEY });
            if (editor === 'new') onSelect(saved.id);
            onEdit(null);
          }} />
      )}
    </>
  );
});

import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { TeamAgent, TeamGroup } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { WorkspaceField } from '../../shared/ui/WorkspaceField';
import { CODEX } from '../models/useCodexModels';
import { TeamEditor } from './TeamEditor';
import { capabilityLabels, filterMembers, teamRoster } from './teamRoster';
import { budgetError, limitText } from './RunBudget';

interface Props {
  group?: TeamGroup;
  hasHistory?: boolean;
  agents: TeamAgent[];
  modelLabel: (agent: TeamAgent) => string;
  onClose: () => void;
  onSaved: (group: TeamGroup) => void;
}

export function GroupEditor({ group, hasHistory, agents, modelLabel, onClose, onSaved }: Props) {
  const [projectId, setProject] = useState(group?.projectId || 'default');
  const [limit, setLimit] = useState(limitText(group?.runCostLimit));
  const limitError = budgetError(limit);
  const [search, setSearch] = useState('');
  const [name, setName] = useState(group?.name ?? '');
  const [memberIds, setMembers] = useState(() => group?.memberIds ?? agents.map(agent => agent.id));
  const [coordinatorId, setCoordinator] = useState(group?.coordinatorId ?? '');
  const { enabled, automatic, coordinator, error } = teamRoster(agents, memberIds, coordinatorId);
  const matches = filterMembers(agents, search, modelLabel);
  const save = useMutation({
    mutationFn: () => getIpc().team.saveGroup({
      id: group?.id, projectId, name: name.trim(), memberIds, coordinatorId, runCostLimit: limit ? Number(limit) : null
    }),
    onSuccess: onSaved
  });

  return (
    <TeamEditor title={group ? '工作群设置' : '新建工作群'} className="team-group-editor"
      submit={group ? '保存' : '创建'} onClose={onClose} onSave={() => save.mutate()}
      pending={save.isPending} disabled={!name.trim() || Boolean(error || limitError)}
      error={error || limitError || save.error?.message}>
      <section>
        <label>工作群名称
          <input name="name" required value={name} maxLength={60} onChange={event => setName(event.target.value)} />
        </label>
        <WorkspaceField value={projectId} locked={hasHistory} onChange={setProject} />
        <label>总调度
          <select name="coordinator" title="负责拆解任务和汇总成果" value={coordinatorId} aria-invalid={Boolean(coordinatorId && !coordinator)}
            onChange={event => setCoordinator(event.target.value)}>
            <option value="">自动选择{automatic && ` · ${automatic.name}`}</option>
            {coordinatorId && !coordinator && <option value={coordinatorId} disabled>请重新选择总调度</option>}
            {enabled.map(agent => <option key={agent.id} value={agent.id}>{agent.name} · {modelLabel(agent)}</option>)}
          </select>
        </label>
        <label>单任务费用上限（元）
          <input inputMode="decimal" value={limit} placeholder="留空不设单任务上限"
            aria-invalid={Boolean(limitError)} onChange={event => setLimit(event.target.value.trim())} />
          <small>{enabled.some(agent => agent.providerId === CODEX)
            ? 'codex 未定价，设置费用上限会阻止派发及 codex 追问。'
            : '含自动任务，派发时可调低。追问只受月度预算限制。'}</small>
        </label>
      </section>
      <section className="editor-roster" aria-label="参与成员">
        <div><strong>参与成员</strong><small aria-live="polite">已选 {memberIds.length} 人 · {enabled.length} 人启用</small></div>
        <input type="search" aria-label="搜索成员、岗位、标签或模型" placeholder="搜索成员"
          value={search} onChange={event => setSearch(event.target.value)}
          onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
        <div className="roster-list">
          {matches.map(agent => (
            <label key={agent.id}>
              <input type="checkbox" checked={memberIds.includes(agent.id)} onChange={event => {
                setMembers(event.target.checked ? [...memberIds, agent.id] : memberIds.filter(id => id !== agent.id));
              }} />
              <span>
                <strong>{agent.name}</strong>
                {agent.id === coordinator?.id && <em>总调度</em>}
                <small>{[agent.role, agent.enabled === false ? '已停用' : capabilityLabels[agent.capability ?? 'standard']].filter(Boolean).join(' · ')}</small>
                <small>{modelLabel(agent)}</small>
              </span>
            </label>
          ))}
          {!matches.length && <p role="status">没有匹配的成员</p>}
        </div>
      </section>
    </TeamEditor>
  );
}

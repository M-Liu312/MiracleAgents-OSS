import { memo, useId, useMemo, useRef, useState } from 'react';
import { useTeamSection } from './useTeamSection';
import { CODEX } from '../models/useCodexModels';
import { switchSegment } from '../../shared/lib/keyboard';
import { useQueryClient } from '@tanstack/react-query';
import type { ProviderConfig, PublicSettings, TeamAgent, TeamGroup, TeamRun, TeamSnapshot, TeamStep } from '../../../../preload/types';
import { Icon } from '../../shared/ui/Icon';
import { AgentEditor } from './AgentEditor';
import { agentModelLabel } from './StepEvidence';
import { ACTIVE_RUN_STATUSES, TEAM_KEY } from './teamEvents';
import { filterMembers, type teamRoster } from './teamRoster';
import { stepWait } from './executionLayout';
import { stepStatusLabel } from './stepOutcome';

type AgentStatusTone =
  | 'working'
  | 'quota'
  | 'rate'
  | 'auth'
  | 'offline'
  | 'interrupted'
  | 'unconfigured'
  | 'disabled'
  | 'waiting'
  | 'ready';

interface AgentStatus {
  tone: AgentStatusTone;
  label: string;
  detail: string;
}

function classifyErrorText(error?: string | null): TeamStep['errorCategory'] {
  const text = String(error || '').toLowerCase();
  if (
    /insufficient[_\s-]?(balance|quota|credit)|quota[_\s-]?exceeded|out of (credit|quota|balance)|billing|arrears|余额不足|额度不足|额度已用尽|欠费|账户余额|可用额度/.test(text)
  ) return 'quota_exhausted';
  if (/rate[_\s-]?limit|too many requests|限流|请求过于频繁|频率限制/.test(text)) return 'rate_limited';
  if (/\b401\b|\b403\b|invalid[_\s-]?api[_\s-]?key|unauthorized|forbidden|密钥无效|无权限|鉴权失败|认证失败/.test(text)) return 'auth_error';
  if (/timeout|timed out|network error|fetch failed|econnreset|enotfound|econnrefused|超时|网络异常|连接失败|服务不可用|bad gateway|gateway timeout/.test(text)) return 'unavailable';
  return 'failed';
}

function getAgentStatus({
  agent,
  provider,
  globalKeyConfigured,
  globalModel,
  working,
  waiting,
  lastStep,
  latestRun
}: {
  agent: TeamAgent;
  provider?: ProviderConfig;
  globalKeyConfigured: boolean;
  globalModel: string;
  working: boolean;
  waiting?: string;
  lastStep?: TeamStep;
  latestRun?: TeamRun | null;
}): AgentStatus {
  if (agent.enabled === false) {
    return { tone: 'disabled', label: '已停用', detail: '该成员未参与自动分工。' };
  }

  if (working) {
    return { tone: 'working', label: '工作中', detail: '正在并行执行当前团队任务。' };
  }
  if (waiting) {
    return { tone: 'waiting', label: waiting, detail: waiting };
  }

  const keyConfigured = agent.providerId
    ? Boolean(provider?.apiKeyConfigured)
    : globalKeyConfigured;
  const effectiveModel = agent.model?.trim()
    || provider?.selectedModel
    || (!agent.providerId ? globalModel : '');

  if (agent.providerId !== CODEX && !keyConfigured) {
    return { tone: 'unconfigured', label: '缺 Key', detail: '尚未配置该成员使用的 API Key。' };
  }
  if (!effectiveModel) {
    return { tone: 'unconfigured', label: '缺模型', detail: '尚未选择该成员使用的模型。' };
  }

  if (lastStep?.status === 'failed') {
    const category = lastStep.errorCategory || classifyErrorText(lastStep.error);
    if (category === 'budget') {
      return { tone: 'quota', label: '预算受限', detail: lastStep.error || '本次模型请求未获预算。' };
    }
    if (category === 'quota_exhausted') {
      return { tone: 'quota', label: '额度不足', detail: lastStep.error || 'API 额度或账户余额不足。' };
    }
    if (category === 'rate_limited') {
      return { tone: 'rate', label: '限流', detail: lastStep.error || '请求过于频繁，被供应商限流。' };
    }
    if (category === 'auth_error') {
      return { tone: 'auth', label: 'Key 异常', detail: lastStep.error || 'API Key 无效、过期或无权限。' };
    }
    if (category === 'unavailable') {
      return { tone: 'offline', label: '连接异常', detail: lastStep.error || '网络、超时或供应商服务暂时不可用。' };
    }
    if (category === 'interrupted') {
      return { tone: 'interrupted', label: '已中断', detail: lastStep.error || '任务因应用退出或重启而中断。' };
    }
    return { tone: 'offline', label: '调用失败', detail: lastStep.error || '最近一次调用失败。' };
  }

  const runActive = latestRun && ACTIVE_RUN_STATUSES.has(latestRun.status);

  if (runActive && lastStep?.status === 'running') {
    return { tone: 'working', label: '工作中', detail: '正在执行当前团队任务。' };
  }
  if (runActive && lastStep?.status === 'queued') {
    return { tone: 'waiting', label: '排队中', detail: '已分配任务，等待前序步骤完成。' };
  }
  if (
    runActive
    && (latestRun?.status === 'planning' || latestRun?.status === 'synthesizing')
    && agent.id === latestRun.coordinatorId
  ) {
    return { tone: 'working', label: '工作中', detail: latestRun.status === 'planning' ? '正在规划分工。' : '正在汇总成员结果。' };
  }

  if (lastStep?.status === 'completed') {
    return { tone: 'ready', label: '待命', detail: '最近一次调用成功，当前等待新任务。' };
  }

  return { tone: 'ready', label: '待命', detail: agent.providerId === CODEX ? '写入和命令逐次确认 · 未定价' : 'Key 与模型已配置，等待任务调用。' };
}

interface Props {
  snapshot?: TeamSnapshot;
  settings?: PublicSettings;
  group: TeamGroup | null;
  roster: ReturnType<typeof teamRoster>;
  latestRun: TeamRun | null;
  live: { status: TeamRun['status']; steps: TeamStep[]; synthesisAgentId?: string | null } | null;
}

export const TeamMembers = memo(function TeamMembers({ snapshot, settings, group, roster, latestRun, live }: Props) {
  const client = useQueryClient();
  const [editor, setEditor] = useState<TeamAgent | 'new' | null>(null);
  const [allMembers, setAllMembers] = useState(false);
  const [search, setSearch] = useState<string | null>(null);
  const [expanded, setExpanded] = useTeamSection(group?.id, 'members', false);
  const listId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const agents = snapshot?.agents ?? [];
  const providers = useMemo(() => new Map(settings?.providers.map(item => [item.id, item])), [settings]);
  const lastSteps = useMemo(() => new Map(latestRun?.steps.map(step => [step.agentId, step])), [latestRun]);
  const visible = expanded ? filterMembers(allMembers ? agents : roster.members, search ?? '', agent => agentModelLabel(agent, settings)) : [];
  const working = new Set<string>();
  const waiting = new Map<string, string>();
  if (live?.status === 'planning' && roster.coordinator) working.add(roster.coordinator.id);
  if (live?.status === 'synthesizing' && live.synthesisAgentId) working.add(live.synthesisAgentId);
  const steps = live?.steps ?? [];
  for (const step of steps) {
    const reason = stepWait(step);
    if (reason) waiting.set(step.agentId, reason);
    else if (step.status === 'running') working.add(step.agentId);
    else if (step.status === 'queued' && !waiting.has(step.agentId)) {
      waiting.set(step.agentId, stepStatusLabel(step, steps));
    }
  }

  return (
    <>
      <div className="team-member-head compact">
        <button ref={toggle} type="button" className="member-toggle" aria-expanded={expanded} aria-controls={listId}
          onClick={() => setExpanded(!expanded)}>
          <Icon name="chevron" size={13} />成员 <span>{roster.members.length}</span>
          {!expanded && working.size > 0 && <span>{working.size} 工作中</span>}
        </button>
        <div className="member-actions">
          <button ref={searchButton} type="button" aria-label="搜索团队成员" title="搜索成员" aria-expanded={expanded && search !== null}
            onClick={() => { setExpanded(true); setSearch(expanded && search !== null ? null : search ?? ''); }}><Icon name="search" size={15} /></button>
          <button type="button" aria-label="新增成员" title="新增成员" onClick={() => setEditor('new')}><Icon name="plus" size={16} /></button>
        </div>
      </div>
      <div id={listId} className="team-roster" hidden={!expanded} onKeyDown={event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
        event.preventDefault();
        setExpanded(false);
        toggle.current?.focus();
      }}>
        <div className="member-scope" role="group" aria-label="成员范围" onKeyDown={switchSegment}>
          <button type="button" aria-pressed={!allMembers} onClick={() => setAllMembers(false)}>本群 {roster.members.length}</button>
          <button type="button" aria-pressed={allMembers} onClick={() => setAllMembers(true)}>全部 {agents.length}</button>
        </div>
        {expanded && search !== null && (
          <input className="member-search" type="search" autoFocus aria-label="查找团队成员" placeholder="成员、岗位或模型"
            value={search} onChange={event => setSearch(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              setSearch(null);
              searchButton.current?.focus();
            }} />
        )}
        <div className="team-member-chip-grid">
          {visible.map(agent => {
            const status = getAgentStatus({
              agent, provider: agent.providerId ? providers.get(agent.providerId) : undefined,
              globalKeyConfigured: Boolean(settings?.model.apiKeyConfigured),
              globalModel: settings?.model.model || '',
              working: working.has(agent.id),
              waiting: waiting.get(agent.id),
              lastStep: lastSteps.get(agent.id),
              latestRun
            });
            const label = [agent.name, agent.id === roster.coordinator?.id && '总调度', agentModelLabel(agent, settings), status.label]
              .filter(Boolean).join(' · ');
            return (
              <button key={agent.id} className="team-member-chip" onClick={() => setEditor(agent)}
                title={status.detail === status.label ? label : label + '｜' + status.detail} aria-label={label}>
                <b>{agent.name}</b>
                <i className={`agent-dot ${status.tone}`} />
              </button>
            );
          })}
          {search && !visible.length && <small role="status">没有匹配成员</small>}
        </div>
      </div>
      {editor && (
        <AgentEditor agent={editor === 'new' ? undefined : editor} group={group} groups={snapshot?.groups ?? []}
          settings={settings} onClose={() => setEditor(null)}
          onSaved={() => {
            setExpanded(true);
            void client.invalidateQueries({ queryKey: TEAM_KEY });
            setEditor(null);
          }} />
      )}
    </>
  );
});

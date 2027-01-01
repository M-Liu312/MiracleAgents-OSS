import { useEffect, useMemo, useState } from 'react';
import { confirmAction } from '../../shared/ui/ActionDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import { Card } from '../../shared/ui/Card';
import { OpenDirectoryButton } from '../../shared/ui/OpenDirectoryButton';
import { AutoTextarea } from '../../shared/ui/AutoTextarea';
import { formatTime } from '../../shared/lib/format';
import type { MemoryItem, TeamAgent } from '../../../../preload/types';
import { ToolsTab } from './ToolsTab';
import { ExtensionCatalog } from './ExtensionCatalog';
import { PreferencePage, usePageSection } from '../../app/Navigation';
import { usePageVisible } from '../../shared/hooks/usePageVisible';
import { TEAM_KEY } from '../team/teamEvents';

type Tab = 'skills' | 'memory' | 'tools' | 'discover';

function SkillsTab() {
  const ipc = getIpc();
  const qc = useQueryClient();
  const { data: skills = [] } = useQuery({ queryKey: ['skills'], queryFn: () => ipc.skills.list() });
  const [selectedId, setSelectedId] = useState<string | null>(skills[0]?.id || null);
  const [markdown, setMarkdown] = useState('');
  const selected = useMemo(() => skills.find(item => item.id === selectedId) || null, [skills, selectedId]);

  useEffect(() => {
    if (!selectedId && skills[0]) setSelectedId(skills[0].id);
  }, [skills, selectedId]);

  useEffect(() => {
    setMarkdown(selected?.markdown || '');
  }, [selected?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const invalidate = () => qc.invalidateQueries({ queryKey: ['skills'] });
  const [failure, setFailure] = useState('');
  const feedback = {
    onMutate: () => setFailure(''),
    onError: (error: Error) => setFailure(error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ''))
  };
  const createMutation = useMutation({
    ...feedback,
    mutationFn: () => ipc.skills.create({ name: `新技能 ${skills.length + 1}` }),
    onSuccess: skill => { invalidate(); setSelectedId(skill.id); }
  });
  const importMutation = useMutation({
    ...feedback,
    mutationFn: (source: 'local' | 'codex') => ipc.skills.importDir(source),
    onSuccess: result => { if (result.skill) { invalidate(); setSelectedId(result.skill.id); } }
  });
  const saveMutation = useMutation({ ...feedback, mutationFn: () => ipc.skills.save(selectedId!, markdown), onSuccess: invalidate });
  const toggleMutation = useMutation({
    ...feedback,
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) => ipc.skills.toggle(id, enabled),
    onSuccess: invalidate
  });
  const deleteMutation = useMutation({
    ...feedback,
    mutationFn: (id: string) => ipc.skills.remove(id),
    onSuccess: () => {
      setSelectedId(null);
      invalidate();
      void qc.invalidateQueries({ queryKey: TEAM_KEY });
    }
  });

  return (
    <div className="capability-grid skills-grid">
      <Card title="技能库" action={<OpenDirectoryButton open={ipc.skills.openDir}>目录</OpenDirectoryButton>}>
        <div className="capability-toolbar">
          <button onClick={() => createMutation.mutate()}>新建</button>
          <button disabled={importMutation.isPending} onClick={() => importMutation.mutate('local')}>导入</button>
          <button disabled={importMutation.isPending} title="从 Codex 导入技能" aria-label="从 Codex 导入技能" onClick={() => importMutation.mutate('codex')}>从 Codex 导入</button>
        </div>
        {failure && <p className="form-message error" role="alert">{failure}</p>}
        <div className="capability-list">
          {skills.map(skill => (
            <button key={skill.id} className={selectedId === skill.id ? 'capability-item active' : 'capability-item'} onClick={() => setSelectedId(skill.id)}>
              <b>{skill.name}</b>
              <span>{skill.enabled ? '已启用' : '已停用'}</span>
            </button>
          ))}
        </div>
      </Card>
      <Card
        title={selected?.name || '技能内容'}
        action={selected ? (
          <div className="card-actions">
            <button
              className="danger-button"
              onClick={async () => { if (await confirmAction({ title: `删除技能「${selected.name}」？` })) deleteMutation.mutate(selected.id); }}
            >
              删除
            </button>
            <button onClick={() => toggleMutation.mutate({ id: selected.id, enabled: !selected.enabled })}>{selected.enabled ? '停用' : '启用'}</button>
            <button className="primary" onClick={() => saveMutation.mutate()}>保存</button>
          </div>
        ) : null}
      >
        {selected ? (
          <AutoTextarea className="skill-editor" value={markdown} onChange={e => setMarkdown(e.target.value)} />
        ) : <div className="capability-empty">选择或新建技能</div>}
      </Card>
    </div>
  );
}

function memorySourceLabel(source?: string) {
  if (source === 'manual') return '手动添加';
  if (source === 'auto-project') return '对话提炼';
  if (source === 'auto-run') return '团队提炼';
  if (source?.startsWith('auto')) return '自动提炼';
  return source || '记忆';
}

function MemoryTab({ agents }: { agents: TeamAgent[] }) {
  const ipc = getIpc();
  const qc = useQueryClient();
  const { data: memories = [] } = useQuery({ queryKey: ['memories'], queryFn: () => ipc.memories.list() });
  const { data: settings } = useQuery({ queryKey: ['memory-settings'], queryFn: () => ipc.memories.settings() });
  const [content, setContent] = useState('');
  const [agentId, setAgentId] = useState('');
  const [keyword, setKeyword] = useState('');
  const [sourceFilter, setSourceFilter] = useState<'all' | 'manual' | 'auto'>('all');

  const invalidate = () => qc.invalidateQueries({ queryKey: ['memories'] });

  useEffect(() => {
    const unsubscribe = ipc.memories.onEvent?.(event => {
      if (event?.type === 'created') invalidate();
    });
    return unsubscribe;
  }, [ipc]); // eslint-disable-line react-hooks/exhaustive-deps

  const filteredMemories = useMemo(() => {
    const term = keyword.trim().toLocaleLowerCase();
    return memories.filter((memory: MemoryItem) => {
      if (sourceFilter === 'manual' && memory.source !== 'manual') return false;
      if (sourceFilter === 'auto' && memory.source === 'manual') return false;
      if (!term) return true;
      const owner = memory.scope === 'agent'
        ? agents.find(agent => agent.id === memory.agentId)?.name || ''
        : '全局';
      return `${memory.content} ${owner} ${memorySourceLabel(memory.source)}`.toLocaleLowerCase().includes(term);
    });
  }, [memories, keyword, sourceFilter, agents]);

  const autoCount = memories.filter((memory: MemoryItem) => memory.source !== 'manual').length;

  const saveMutation = useMutation({
    mutationFn: () => ipc.memories.save({
      content,
      scope: agentId ? 'agent' : 'global',
      agentId: agentId || undefined,
      source: 'manual'
    }),
    onSuccess: () => { setContent(''); invalidate(); }
  });
  const deleteMutation = useMutation({ mutationFn: (id: string) => ipc.memories.remove(id), onSuccess: invalidate });
  const autoMutation = useMutation({
    mutationFn: (enabled: boolean) => ipc.memories.setAutoExtract(enabled),
    onSuccess: data => qc.setQueryData(['memory-settings'], data)
  });

  return (
    <div className="capability-grid memory-grid">
      <Card title="添加记忆">
        <div className="capability-form memory-form">
          <label>
            <span>作用范围</span>
            <select value={agentId} onChange={e => setAgentId(e.target.value)}>
              <option value="">全局（所有任务与成员）</option>
              {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
            </select>
          </label>
          <AutoTextarea rows={8} aria-label="记忆内容" value={content} onChange={e => setContent(e.target.value)} placeholder="偏好、项目约束或关键决策" />
          <label className="checkbox-line memory-auto-toggle">
            <input type="checkbox" role="switch" disabled={!settings} aria-busy={autoMutation.isPending}
              checked={settings?.autoExtract === true} onChange={e => !autoMutation.isPending && autoMutation.mutate(e.target.checked)} />
            <span>对话和团队任务完成后自动提炼</span>
          </label>
          {autoMutation.error && <span className="inline-error" role="alert">未能更新自动提炼设置</span>}
          <div className="capability-actions">
            <div className="memory-count-pill">共 {memories.length} 条 · 自动 {autoCount} 条</div>
            <div className="spacer" />
            <button className="primary" disabled={!content.trim() || saveMutation.isPending} onClick={() => saveMutation.mutate()}>保存记忆</button>
          </div>
        </div>
      </Card>
      <Card
        title={`记忆 · ${filteredMemories.length}`}
      >
        <div className="memory-toolbar">
          <input value={keyword} onChange={e => setKeyword(e.target.value)} placeholder="搜索记忆内容、范围或来源" />
          <select value={sourceFilter} onChange={e => setSourceFilter(e.target.value as typeof sourceFilter)}>
            <option value="all">全部来源</option>
            <option value="manual">仅手动添加</option>
            <option value="auto">仅自动提炼</option>
          </select>
        </div>
        <div className="memory-list">
          {filteredMemories.length === 0 && (
            <div className="capability-empty">
              {memories.length === 0 ? '暂无记忆' : '无匹配记忆'}
            </div>
          )}
          {filteredMemories.map((memory: MemoryItem) => (
            <div key={memory.id} className="memory-item">
              <div className="memory-meta">
                <b>{memory.scope === 'global' ? '全局' : agents.find(a => a.id === memory.agentId)?.name || '指定成员'}</b>
                <span className={`memory-source ${memory.source === 'manual' ? 'manual' : 'auto'}`}>{memorySourceLabel(memory.source)}</span>
                <time>{formatTime(memory.updatedAt)}</time>
                <button
                  className="danger-button"
                  onClick={async () => {
                    if (await confirmAction({ title: '删除这条长期记忆？', detail: '后续对话将不再使用这条记忆。' })) deleteMutation.mutate(memory.id);
                  }}
                >
                  删除
                </button>
              </div>
              <p>{memory.content}</p>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

export function CapabilitiesPage() {
  const ipc = getIpc();
  const [tab] = usePageSection<Tab>('/capabilities', 'skills');
  const [visitedTabs, setVisitedTabs] = useState<Tab[]>([]);
  const visible = usePageVisible('/capabilities');
  const teamQuery = useQuery({ queryKey: TEAM_KEY, queryFn: () => ipc.team.snapshot(), enabled: visible && tab === 'memory' });
  const agents = teamQuery.data?.agents ?? [];

  useEffect(() => {
    setVisitedTabs(current => current.includes(tab) ? current : [...current, tab]);
  }, [tab]);

  return (
    <PreferencePage className="capabilities-page" section={tab}>
      {visitedTabs.includes('discover') && (
        <div className={tab === 'discover' ? 'tab-layer active' : 'tab-layer'} hidden={tab !== 'discover'}>
          <ExtensionCatalog />
        </div>
      )}
      {visitedTabs.includes('skills') && (
        <div className={tab === 'skills' ? 'tab-layer active' : 'tab-layer'} hidden={tab !== 'skills'}>
          <SkillsTab />
        </div>
      )}
      {visitedTabs.includes('memory') && (
        <div className={tab === 'memory' ? 'tab-layer active' : 'tab-layer'} hidden={tab !== 'memory'}>
          <MemoryTab agents={agents} />
        </div>
      )}
      {visitedTabs.includes('tools') && (
        <div className={tab === 'tools' ? 'tab-layer active' : 'tab-layer'} hidden={tab !== 'tools'}>
          <ToolsTab />
        </div>
      )}
    </PreferencePage>
  );
}

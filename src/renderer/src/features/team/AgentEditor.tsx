import { useRef, useState } from 'react';
import { confirmAction } from '../../shared/ui/ActionDialog';
import { useMutation, useQuery } from '@tanstack/react-query';
import type { PublicSettings, ReasoningEffort, TeamAgent, TeamGroup } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { formatCost } from '../../shared/lib/usage';
import { CODEX, codexEfforts, effortLabel, useCodexModels } from '../models/useCodexModels';
import { capabilityLabels } from './teamRoster';
import { TeamEditor } from './TeamEditor';

interface Props {
  agent?: TeamAgent;
  group: TeamGroup | null;
  groups: TeamGroup[];
  settings?: PublicSettings;
  onClose: () => void;
  onSaved: () => void;
}

export function AgentEditor({ agent, group, groups, settings, onClose, onSaved }: Props) {
  const [rulesOpen, setRulesOpen] = useState(false);
  const skills = useQuery({ queryKey: ['skills'], queryFn: () => getIpc().skills.list(), enabled: rulesOpen });
  const [form, setForm] = useState({
    name: agent?.name ?? '', role: agent?.role ?? '', tags: agent?.tags.join(', ') ?? '',
    skillIds: agent?.skillIds ?? [], systemPrompt: agent?.systemPrompt ?? '',
    providerId: agent?.providerId ?? '', model: agent?.model ?? '', reasoningEffort: agent?.reasoningEffort ?? '',
    codexEffort: agent?.codexEffort ?? null,
    capability: agent?.capability ?? 'standard', enabled: agent?.enabled ?? true
  });
  const [manual, setManual] = useState(false);
  const providerDrafts = useRef(new Map<string, { model: string; reasoningEffort: string; manual: boolean }>());
  const [join, setJoin] = useState(Boolean(group && !agent));
  const memberships = agent ? groups.filter(item => item.memberIds.includes(agent.id)) : [];
  const leads = memberships.filter(item => item.coordinatorId === agent?.id).map(item => item.name);
  const native = form.providerId === CODEX;
  const { catalog, models: available = [] } = useCodexModels(native);
  const selected = form.model ? available.find(item => item.id === form.model)
    : available.find(item => item.isDefault) ?? (available.length === 1 ? available[0] : undefined);
  const nativeEfforts = codexEfforts(selected, form.codexEffort);
  const modelError = !native ? '' : catalog.isError ? catalog.error.message
    : !catalog.isSuccess ? ''
    : !available.length ? '请在「模型连接」勾选 codex 模型。'
    : !selected && form.model ? '原模型已隐藏或不可用，请重选。'
    : selected && nativeEfforts.invalid ? '推理档位已变更，请重选。' : '';
  const providers = settings?.providers ?? [];
  const provider = providers.find(item => item.id === (form.providerId || settings?.activeProviderId));
  const effectiveModel = manual ? form.model.trim() : form.model || provider?.selectedModel || provider?.models[0]?.id
    || (!form.providerId && settings?.model.model) || '';
  const models = new Set(provider?.models.map(item => item.id));
  if (agent?.model && form.providerId === agent.providerId) models.add(agent.model);
  if (!manual && form.model) models.add(form.model);
  const price = provider?.models.find(item => item.id === effectiveModel);
  const efforts: ReasoningEffort[] = provider?.effortOptions?.length ? provider.effortOptions : ['low', 'medium', 'high', 'max'];
  const tags = form.tags.split(/[,，\s]+/).filter(Boolean);
  const invalid = tags.length > 12 ? '最多可填写 12 个能力标签。'
    : form.skillIds.length > 20 ? '最多可绑定 20 项技能。'
    : !native && settings && form.providerId && !provider ? '原供应商已移除，请重新选择。' : modelError;

  const save = useMutation({
    mutationFn: () => getIpc().team.saveAgent({
      ...form, model: native ? selected?.id : form.model.trim(), id: agent?.id, name: form.name.trim(), tags,
      reasoningEffort: native ? '' : form.reasoningEffort, codexEffort: native ? form.codexEffort : null,
      joinGroupId: join ? group?.id : undefined
    }),
    onSuccess: onSaved
  });
  const remove = useMutation({
    mutationFn: () => getIpc().team.deleteAgent(agent!.id),
    onSuccess: onSaved
  });
  const pending = save.isPending || remove.isPending;
  const changeProvider = (providerId: string) => {
    if (!native) providerDrafts.current.set(form.providerId, { model: form.model, reasoningEffort: form.reasoningEffort, manual });
    const draft = providerDrafts.current.get(providerId);
    setManual(draft?.manual ?? false);
    setForm({ ...form, providerId, model: draft?.model ?? '', reasoningEffort: draft?.reasoningEffort ?? '', codexEffort: null });
  };
  const warning = !provider && form.providerId ? '' : provider?.apiKeyUnavailable ? '密钥不可读，请在“模型连接”重新保存。'
    : !(provider?.apiKeyConfigured ?? settings?.model.apiKeyConfigured) ? '请在“模型连接”补充密钥。'
    : !effectiveModel ? '请在“模型连接”选择模型。' : '';

  return (
    <TeamEditor title={agent ? '成员设置' : '新增成员'} className="team-agent-editor"
      submit={agent ? '保存成员' : '创建成员'} onClose={onClose} pending={pending}
      disabled={!form.name.trim() || Boolean(invalid) || (manual && !effectiveModel) || (native && (!selected || catalog.isFetching))}
      onSave={() => { remove.reset(); save.mutate(); }}
      error={invalid || save.error?.message || remove.error?.message}
      action={agent && (
        <button type="button" className="editor-delete" disabled={pending} onClick={async () => {
          const impact = memberships.length ? `将从 ${memberships.length} 个工作群中移除。` : '';
          const lead = leads.length ? `${leads.join('、')}需要重新指定总调度。` : '';
          if (await confirmAction({ title: `删除成员「${agent.name}」？`, detail: impact + lead })) {
            save.reset();
            remove.mutate();
          }
        }}>删除成员</button>
      )}>
      <section>
        <label>名称
          <input name="name" maxLength={40} required value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
        </label>
        <label>岗位与职责
          <input maxLength={120} value={form.role} placeholder="例如，代码审查与测试" onChange={e => setForm({ ...form, role: e.target.value })} />
        </label>
        <label>能力标签
          <input value={form.tags} placeholder="代码，测试，文档" onChange={e => setForm({ ...form, tags: e.target.value })} />
        </label>
        <label>适合的任务
          <select value={form.capability} onChange={e => setForm({ ...form, capability: e.target.value as typeof form.capability })}>
            {Object.entries(capabilityLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label className="editor-check">
          <input type="checkbox" role="switch" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
          参与自动分工
        </label>
        {!agent && group && <label className="editor-check">
          <input name="joinGroup" type="checkbox" checked={join} onChange={e => setJoin(e.target.checked)} />
          加入「{group.name}」
        </label>}
        {agent && <small>{memberships.length ? `更改同步至「${memberships.map(item => item.name).join('」「')}」` : '未加入工作群'}</small>}
        {!form.enabled && leads.length > 0 && <small role="alert">停用后，{leads.join('、')}需要重新指定总调度。</small>}
      </section>
      <section className="agent-model-grid">
        <label>模型供应商
          <select name="provider" value={form.providerId} onChange={e => changeProvider(e.target.value)}>
            <option value="">跟随默认供应商</option>
            <option value={CODEX}>codex</option>
            {!native && form.providerId && !provider && <option value={form.providerId} disabled>原供应商已移除</option>}
            {providers.map(item => <option key={item.id} value={item.id}>{item.label}{item.apiKeyConfigured ? '' : '（缺密钥）'}</option>)}
          </select>
        </label>
        {native ? <>
          <label>模型
            <select name="model" value={selected?.id ?? ''} disabled={!available.length || catalog.isFetching}
              aria-invalid={!!form.model && !selected && catalog.isSuccess}
              onChange={e => setForm({ ...form, model: e.target.value, codexEffort: null })}>
              {!selected && <option value="" disabled>{catalog.isFetching ? '连接中…' : '选择模型'}</option>}
              {available.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
            </select>
          </label>
          <label>推理强度
            <select name="effort" value={form.codexEffort ?? ''} aria-invalid={!!selected && nativeEfforts.invalid}
              disabled={!selected || (!nativeEfforts.options.length && !nativeEfforts.invalid) || catalog.isFetching}
              onChange={e => setForm({ ...form, codexEffort: e.target.value || null })}>
              {nativeEfforts.invalid && form.codexEffort && <option value={form.codexEffort} disabled>重选强度</option>}
              <option value="">{nativeEfforts.defaultEffort ? `默认 · ${effortLabel(nativeEfforts.defaultEffort)}` : '自动'}</option>
              {nativeEfforts.options.map(item => <option key={item} value={item}>{effortLabel(item)}</option>)}
            </select>
          </label>
          <div className="model-preview" aria-live="polite">
            <strong>codex · 未定价</strong>
            <small>手动派发时，写入和命令逐次确认。追问与自动任务只读。</small>
            <small>启用费用或月度 Token 硬上限时无法调用。</small>
            <button className="link-button" type="button" disabled={catalog.isFetching} onClick={() => void catalog.refetch()}>
              {catalog.isFetching ? '刷新中…' : '刷新模型'}
            </button>
          </div>
        </> : <>
          <label>模型
            <select name="model" value={manual ? '__manual__' : form.model} onChange={e => {
              const custom = e.target.value === '__manual__';
              setManual(custom);
              setForm({ ...form, model: custom ? '' : e.target.value,
                providerId: e.target.value ? provider?.id ?? form.providerId : form.providerId });
            }}>
              <option value="">{form.providerId ? '跟随供应商默认模型' : '跟随全局默认模型'}</option>
              {[...models].map(id => <option key={id} value={id}>{id}</option>)}
              <option value="__manual__">手动输入模型 ID…</option>
            </select>
          </label>
          {manual && <label>模型 ID
            <input name="modelId" autoFocus required autoComplete="off" spellCheck={false}
              value={form.model} onChange={e => setForm({ ...form, model: e.target.value })}
              placeholder="完整模型 ID" />
          </label>}
          <label>推理强度
            <select name="effort" disabled={!provider?.reasoningSupported || (!form.providerId && !form.model)}
              value={provider?.reasoningSupported ? form.reasoningEffort : ''}
              onChange={e => setForm({ ...form, reasoningEffort: e.target.value })}>
              <option value="">{provider?.reasoningSupported ? '跟随供应商默认' : '服务端自适应'}</option>
              {efforts.map(item => <option key={item} value={item}>{item}</option>)}
            </select>
          </label>
          <div className="model-preview" aria-live="polite">
            <strong>{provider?.label || (form.providerId ? '原供应商已移除' : settings?.model.providerLabel || '默认供应商')} · {effectiveModel || '未选模型'}</strong>
            <small>{form.model.trim() ? '执行和返工使用此模型'
              : manual ? '请填写模型 ID' : '新任务跟随默认模型'}</small>
            {price?.input != null && price.output != null
              ? <small>每百万 Tokens · 输入 {formatCost(price.input)} · 输出 {formatCost(price.output)}</small>
              : <small>暂无完整单价，费用可能无法统计。</small>}
            {price?.cacheRead != null && <small>每百万缓存读取 Tokens · {formatCost(price.cacheRead)}</small>}
            {warning && <small role="alert">{warning}</small>}
          </div>
        </>}
      </section>
      <details className="editor-rules" onToggle={event => setRulesOpen(event.currentTarget.open)}>
        <summary>工作规则与技能{form.skillIds.length > 0 && ` · 已绑定 ${form.skillIds.length} 项`}</summary>
        <label>系统提示
          <textarea rows={5} value={form.systemPrompt} onChange={e => setForm({ ...form, systemPrompt: e.target.value })} />
        </label>
        {skills.isLoading && <small role="status">读取技能…</small>}
        {skills.isError && <button type="button" onClick={() => void skills.refetch()}>重试加载技能</button>}
        {!!skills.data?.length && <div className="skill-chip-list">
          {skills.data.map(skill => {
            const selected = form.skillIds.includes(skill.id);
            return <button type="button" key={skill.id} title={skill.description} aria-pressed={selected}
              className={selected ? 'skill-chip active' : 'skill-chip'}
              onClick={() => setForm({ ...form, skillIds: selected
                ? form.skillIds.filter(id => id !== skill.id) : [...form.skillIds, skill.id] })}>{skill.name}</button>;
          })}
        </div>}
      </details>
    </TeamEditor>
  );
}

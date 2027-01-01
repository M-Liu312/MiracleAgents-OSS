import { Icon } from '../../shared/ui/Icon';
import { confirmAction } from '../../shared/ui/ActionDialog';
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import { Card } from '../../shared/ui/Card';
import { AutoTextarea } from '../../shared/ui/AutoTextarea';
import { ColumnResizer, useResizablePanels } from '../../shared/ui/ResizablePanels';
import { MarkdownText } from '../../shared/ui/MarkdownText';
import { formatTime } from '../../shared/lib/format';
import type {
  AutomationPlan,
  AutomationRule,
  AutomationWorkflowNode,
  TeamAgent,
  TeamGroup,
  ReasoningEffort
} from '../../../../preload/types';

type TriggerType = AutomationRule['trigger']['type'];

interface ModelOverrideValue {
  providerId: string;
  model: string;
  reasoningEffort: string;
}

interface AutomationForm {
  name: string;
  goal: string;
  enabled: boolean;
  triggerType: TriggerType;
  groupId: string;
  agentId: string;
  providerId: string;
  model: string;
  reasoningEffort: string;
  scheduleMode: 'interval' | 'daily';
  intervalMinutes: number;
  at: string;
  keywords: string;
  prompt: string;
  workflow: AutomationWorkflowNode[];
  feedbackOnComplete: boolean;
  feedbackOnFailure: boolean;
  notifyInGroup: boolean;
  summaryInstruction: string;
}

const examples = [
  { label: "项目早报", text: "每天早上 9 点检查项目待办和代码仓库更新，整理风险并把今日任务发到项目组。" },
  { label: "反馈汇总", text: "每隔 2 小时跟进一次客户反馈，汇总高频问题，安排工程成员处理并同步进展。" },
  { label: "风险复盘", text: "团队开发任务完成后，如果结果包含测试失败或风险，自动让审查成员复盘并给出修复清单。" }
];

const PLANNER_MODEL_STORAGE_KEY = 'ma.planner-model.automation';

function readPlannerModel(): ModelOverrideValue {
  const fallback: ModelOverrideValue = { providerId: '', model: '', reasoningEffort: '' };
  try {
    const raw = localStorage.getItem(PLANNER_MODEL_STORAGE_KEY);
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback;
  } catch {
    return fallback;
  }
}

function describeSchedule(rule: AutomationRule) {
  const trigger = rule.trigger;
  if (trigger.type === 'startup') return '应用启动后';
  if (trigger.type === 'manual') return '手动触发';
  if (trigger.type === 'team_run_completed') {
    const keywords = Array.isArray(trigger.keywords) ? trigger.keywords.join('、') : trigger.keywords;
    return `团队完成 · ${keywords || '全部结果'}`;
  }
  if (trigger.scheduleMode === 'daily') return `每日 ${trigger.at || '09:00'}`;
  return `每 ${trigger.intervalMinutes || 60} 分钟`;
}

function emptyForm(groupId = ''): AutomationForm {
  return {
    name: '',
    goal: '',
    enabled: true,
    triggerType: 'interval',
    groupId,
    agentId: '',
    providerId: '',
    model: '',
    reasoningEffort: '',
    scheduleMode: 'interval',
    intervalMinutes: 60,
    at: '09:00',
    keywords: '',
    prompt: '',
    workflow: [],
    feedbackOnComplete: true,
    feedbackOnFailure: true,
    notifyInGroup: true,
    summaryInstruction: ''
  };
}

function ruleToForm(rule: AutomationRule): AutomationForm {
  return {
    name: rule.name,
    goal: rule.goal || '',
    enabled: rule.enabled,
    triggerType: rule.trigger.type,
    groupId: rule.trigger.groupId || rule.action.groupId,
    agentId: rule.action.agentId || '',
    providerId: rule.action.providerId || '',
    model: rule.action.model || '',
    reasoningEffort: rule.action.reasoningEffort || '',
    scheduleMode: rule.trigger.scheduleMode === 'daily' ? 'daily' : 'interval',
    intervalMinutes: rule.trigger.intervalMinutes || 60,
    at: rule.trigger.at || '09:00',
    keywords: Array.isArray(rule.trigger.keywords)
      ? rule.trigger.keywords.join(', ')
      : (rule.trigger.keywords || ''),
    prompt: rule.action.prompt,
    workflow: rule.workflow || [],
    feedbackOnComplete: rule.feedback?.onComplete !== false,
    feedbackOnFailure: rule.feedback?.onFailure !== false,
    notifyInGroup: rule.feedback?.notifyInGroup !== false,
    summaryInstruction: rule.feedback?.summaryInstruction || ''
  };
}

function planToForm(
  plan: AutomationPlan,
  fallbackGroupId: string,
  modelOverride?: Pick<AutomationForm, 'providerId' | 'model' | 'reasoningEffort'>
): AutomationForm {
  const base = emptyForm(plan.action.groupId || fallbackGroupId);
  return {
    ...base,
    name: plan.name,
    goal: plan.goal || '',
    enabled: plan.enabled !== false,
    triggerType: plan.trigger.type,
    groupId: plan.trigger.groupId || plan.action.groupId,
    agentId: plan.action.agentId || '',
    providerId: plan.action.providerId || modelOverride?.providerId || '',
    model: plan.action.model || modelOverride?.model || '',
    reasoningEffort: plan.action.reasoningEffort || modelOverride?.reasoningEffort || '',
    scheduleMode: plan.trigger.scheduleMode === 'daily' ? 'daily' : 'interval',
    intervalMinutes: plan.trigger.intervalMinutes || 60,
    at: plan.trigger.at || '09:00',
    keywords: Array.isArray(plan.trigger.keywords) ? plan.trigger.keywords.join(', ') : '',
    prompt: plan.action.prompt,
    workflow: plan.workflow || [],
    feedbackOnComplete: plan.feedback?.onComplete !== false,
    feedbackOnFailure: plan.feedback?.onFailure !== false,
    notifyInGroup: plan.feedback?.notifyInGroup !== false,
    summaryInstruction: plan.feedback?.summaryInstruction || ''
  };
}

const nodeKindLabel: Record<string, string> = {
  trigger: '触发',
  collect: '收集',
  analyze: '分析',
  execute: '执行',
  check: '检查',
  report: '反馈',
  task: '任务'
};

interface ModelProviderOption {
  id: string;
  label: string;
  apiKeyConfigured?: boolean;
  selectedModel?: string;
  models?: Array<{ id: string }>;
  availableModelIds?: string[];
  reasoningSupported?: boolean;
  effortOptions?: ReasoningEffort[];
}

const CUSTOM_MODEL_OPTION = '__custom_model_id__';

function ModelOverrideFields({
  idPrefix,
  providers,
  activeProviderId = '',
  globalModelId = '',
  value,
  onChange,
  emptyModelPlaceholder
}: {
  idPrefix: string;
  providers: ModelProviderOption[];
  activeProviderId?: string;
  globalModelId?: string;
  value: ModelOverrideValue;
  onChange: (patch: Partial<ModelOverrideValue>) => void;
  emptyModelPlaceholder: string;
}) {
  const explicitProvider = providers.find(item => item.id === value.providerId) ?? null;
  const globalProvider = providers.find(item => item.id === activeProviderId) ?? null;
  const provider = explicitProvider ?? (value.providerId ? null : globalProvider);
  const [customRequested, setCustomRequested] = useState(false);

  useEffect(() => {
    setCustomRequested(false);
  }, [value.providerId]);

  const modelIds = useMemo(() => {
    const ids = new Set<string>();
    provider?.models?.forEach(item => item.id && ids.add(item.id));
    provider?.availableModelIds?.forEach(id => id && ids.add(id));
    if (!value.providerId && globalModelId) ids.add(globalModelId);
    if (value.model) ids.add(value.model);
    return [...ids];
  }, [provider, value.providerId, value.model, globalModelId]);

  const isCustomModel = customRequested
    || (Boolean(value.model) && !modelIds.includes(value.model));
  const selectValue = isCustomModel ? CUSTOM_MODEL_OPTION : value.model;
  const defaultModelLabel = value.providerId
    ? '跟随该供应商 / Agent 默认模型'
    : globalModelId
      ? `跟随全局默认模型（${globalModelId}）`
      : '跟随全局默认模型';

  const handleModelSelect = (modelId: string) => {
    if (modelId === CUSTOM_MODEL_OPTION) {
      setCustomRequested(true);
      if (modelIds.includes(value.model)) onChange({ model: '' });
      return;
    }
    setCustomRequested(false);
    onChange({ model: modelId });
  };

  return (
    <>
      <label>
        <span>供应商</span>
        <select value={value.providerId} onChange={e => onChange({ providerId: e.target.value })}>
          <option value="">跟随全局默认供应商</option>
          {value.providerId && !explicitProvider && (
            <option value={value.providerId}>{value.providerId}（当前不可用）</option>
          )}
          {providers.map(item => (
            <option key={item.id} value={item.id}>
              {item.label}{item.apiKeyConfigured ? '' : '（缺 Key）'}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>具体模型</span>
        {isCustomModel ? (
          <span className="bot-custom-model-input">
            <input
              autoFocus
              value={value.model}
              onChange={e => onChange({ model: e.target.value })}
              placeholder="输入完整模型 ID"
            />
            <button
              type="button"
              title="返回模型列表选择"
              onClick={() => {
                setCustomRequested(false);
                if (!modelIds.includes(value.model)) {
                  onChange({ model: modelIds[0] || '' });
                }
              }}
            >
              列表
            </button>
          </span>
        ) : (
          <select
            id={`${idPrefix}-model-select`}
            value={selectValue}
            title={emptyModelPlaceholder}
            aria-label={emptyModelPlaceholder}
            onChange={e => handleModelSelect(e.target.value)}
          >
            <option value="">{defaultModelLabel}</option>
            {modelIds.map(model => (
              <option key={model} value={model}>{model}</option>
            ))}
            <option value={CUSTOM_MODEL_OPTION}>自定义模型 ID…</option>
          </select>
        )}
      </label>
      {provider?.reasoningSupported ? (
        <label>
          <span>推理强度</span>
          <select
            value={value.reasoningEffort}
            onChange={e => onChange({ reasoningEffort: e.target.value as ReasoningEffort | '' })}
          >
            <option value="">跟随模型/全局设置</option>
            {(provider.effortOptions || []).map(effort => (
              <option key={effort} value={effort}>{effort}</option>
            ))}
          </select>
        </label>
      ) : (
        <label>
          <span>推理强度</span>
          <input value={value.providerId ? '服务端自适应' : '跟随全局设置'} disabled readOnly />
        </label>
      )}
    </>
  );
}

export function AutomationTab({ groups, agents, visible }: { groups: TeamGroup[]; agents: TeamAgent[]; visible: boolean }) {
  const ipc = getIpc();
  const qc = useQueryClient();
  const settingsQuery = useQuery({ queryKey: ['settings'], queryFn: () => ipc.settings.get() });
  const providers = settingsQuery.data?.providers ?? [];
  const globalModel = settingsQuery.data?.model;
  const [natural, setNatural] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [form, setForm] = useState<AutomationForm>(() => emptyForm(groups[0]?.id || ''));
  const [plannerModel, setPlannerModel] = useState<ModelOverrideValue>(readPlannerModel);
  const panels = useResizablePanels('ma.panel-widths.automation', [
    { initial: 280, min: 240, max: 460 },
    { initial: 330, min: 240, max: 460 }
  ]);

  useEffect(() => {
    try {
      localStorage.setItem(PLANNER_MODEL_STORAGE_KEY, JSON.stringify(plannerModel));
    } catch {}
  }, [plannerModel]);

  const automationsQuery = useQuery({
    enabled: visible,
    queryKey: ['automations'],
    queryFn: () => ipc.automations.list(),
    refetchInterval: query => query.state.data?.active?.length ? 2000 : 10000
  });
  const rules = automationsQuery.data?.rules ?? [];
  const runs = automationsQuery.data?.runs ?? [];
  const activeRuleIds = new Set((automationsQuery.data?.active ?? []).map(item => item.ruleId));

  const selectedAgent = agents.find(agent => agent.id === form.agentId) ?? null;

  const providerLabel = (providerId?: string | null) =>
    providers.find(provider => provider.id === providerId)?.label
    || (providerId ? '自定义供应商' : '');

  const updateExecutionModel = (patch: Partial<ModelOverrideValue>) => {
    setForm(current => {
      if (patch.providerId === undefined) return { ...current, ...patch };
      const provider = providers.find(item => item.id === patch.providerId);
      return {
        ...current,
        ...patch,
        model: provider?.selectedModel || provider?.models?.[0]?.id || '',
        reasoningEffort: ''
      };
    });
  };

  const updatePlannerModel = (patch: Partial<ModelOverrideValue>) => {
    setPlannerModel(current => {
      if (patch.providerId === undefined) return { ...current, ...patch };
      const provider = providers.find(item => item.id === patch.providerId);
      return {
        ...current,
        ...patch,
        model: provider?.selectedModel || provider?.models?.[0]?.id || '',
        reasoningEffort: ''
      };
    });
  };

  const plannerModelText = plannerModel.model || globalModel?.model || '未配置模型';
  const executionModelText = form.model
    ? `${providerLabel(form.providerId) || globalModel?.providerLabel || '当前供应商'} · ${form.model}`
    : selectedAgent?.model
      ? `${providerLabel(selectedAgent.providerId) || '成员模型'} · ${selectedAgent.model}`
      : `${globalModel?.providerLabel || '默认供应商'} · ${globalModel?.model || '未配置模型'}`;

  const describeRuleModel = (rule: AutomationRule) => {
    if (rule.action.model) {
      return `${providerLabel(rule.action.providerId) || '指定模型'} · ${rule.action.model}`;
    }
    const agent = agents.find(item => item.id === rule.action.agentId);
    if (agent?.model) {
      return `${providerLabel(agent.providerId) || '成员模型'} · ${agent.model}`;
    }
    return `跟随默认模型 · ${globalModel?.model || '未配置'}`;
  };

  useEffect(() => {
    if (!form.groupId && groups[0]) {
      setForm(current => ({ ...current, groupId: groups[0].id }));
    }
  }, [groups, form.groupId]);

  useEffect(() => {
    if (!visible) return;
    const unsubscribe = ipc.automations.onEvent?.(event => {
      if (event?.type === 'automation-run-started' || event?.type === 'automation-run-finished') {
        qc.invalidateQueries({ queryKey: ['automations'] });
      }
    });
    return unsubscribe;
  }, [ipc, qc, visible]);

  const invalidate = () => qc.invalidateQueries({ queryKey: ['automations'] });

  const planMutation = useMutation({
    mutationFn: () => ipc.automations.plan({
      text: natural,
      groupId: form.groupId,
      agentId: form.agentId,
      plannerProviderId: plannerModel.providerId,
      plannerModel: plannerModel.model,
      plannerReasoningEffort: plannerModel.reasoningEffort
    }),
    onSuccess: plan => {
      setSelectedId(null);
      setForm(current => planToForm(plan, groups[0]?.id || '', current));
    }
  });

  const saveMutation = useMutation({
    mutationFn: () => ipc.automations.save({
      id: selectedId || undefined,
      name: form.name.trim() || form.goal.slice(0, 32) || '未命名规则',
      enabled: form.enabled,
      goal: form.goal,
      workflow: form.workflow,
      feedback: {
        onComplete: form.feedbackOnComplete,
        onFailure: form.feedbackOnFailure,
        notifyInGroup: form.notifyInGroup,
        summaryInstruction: form.summaryInstruction
      },
      trigger: {
        type: form.triggerType,
        groupId: form.groupId,
        scheduleMode: form.scheduleMode,
        intervalMinutes: Number(form.intervalMinutes),
        at: form.at,
        keywords: form.keywords
      },
      action: {
        groupId: form.groupId,
        agentId: form.agentId,
        providerId: form.providerId,
        model: form.model,
        reasoningEffort: form.reasoningEffort,
        prompt: form.prompt
      }
    }),
    onSuccess: () => {
      invalidate();
      setSelectedId(null);
      setNatural('');
      setForm(emptyForm(groups[0]?.id || ''));
    }
  });

  const runMutation = useMutation({
    mutationFn: (id: string) => ipc.automations.run(id),
    onSuccess: invalidate
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => ipc.automations.remove(id),
    onSuccess: () => {
      invalidate();
      setSelectedId(null);
      setForm(emptyForm(groups[0]?.id || ''));
    }
  });

  const editRule = (rule: AutomationRule) => {
    setSelectedId(rule.id || null);
    setNatural(rule.goal || '');
    setForm(ruleToForm(rule));
  };

  const resetForm = () => {
    setSelectedId(null);
    setNatural('');
    setForm(emptyForm(groups[0]?.id || ''));
  };

  const selectedRunning = Boolean(selectedId && activeRuleIds.has(selectedId));

  return (
    <div className="bot-page">
      <Card className="bot-composer-card">
        <div className="bot-composer">
          <label className="bot-prompt-label" htmlFor="bot-prompt">想自动完成什么？</label>
          <AutoTextarea
            id="bot-prompt"
            rows={3}
            value={natural}
            onChange={event => setNatural(event.target.value)}
            placeholder="每天 9 点汇总项目进展"
          />
          <div className="bot-composer-actions">
            <div className="bot-examples">
              {examples.map(example => (
                <button key={example.label} title={example.text} type="button" onClick={() => setNatural(example.text)}>
                  {example.label}
                </button>
              ))}
            </div>
            <button
              className="primary"
              disabled={!natural.trim() || planMutation.isPending}
              onClick={() => planMutation.mutate()}
            >
              {planMutation.isPending ? '正在分析流程…' : '生成流程'}
            </button>
          </div>
          <details className="bot-model-options">
            <summary>
              <Icon name="settings" size={16} />
              <b>模型设置</b>
              <span title={plannerModelText}>解析 · {plannerModelText}</span>
              <span title={executionModelText}>执行 · {executionModelText}</span>
              <Icon name="chevron" size={15} />
            </summary>
            <div className="bot-model-groups">
              <section className="bot-model-group">
                <div className="bot-model-group-head">
                  <b>计划解析模型</b>
                  <span>仅用于生成流程</span>
                </div>
                <div className="bot-model-grid">
                  <ModelOverrideFields
                    idPrefix="planner-model"
                    providers={providers}
                    activeProviderId={settingsQuery.data?.activeProviderId}
                    globalModelId={globalModel?.model}
                    value={plannerModel}
                    onChange={updatePlannerModel}
                    emptyModelPlaceholder="留空使用全局默认模型，也可手动输入模型 ID"
                  />
                </div>
              </section>
              <section className="bot-model-group">
                <div className="bot-model-group-head">
                  <b>执行模型</b>
                  <span>留空优先用成员模型，其次用全局默认模型。</span>
                </div>
                <div className="bot-model-grid">
                  <ModelOverrideFields
                    idPrefix="execution-model"
                    providers={providers}
                    activeProviderId={settingsQuery.data?.activeProviderId}
                    globalModelId={globalModel?.model}
                    value={form}
                    onChange={updateExecutionModel}
                    emptyModelPlaceholder="留空跟随 Agent / 默认模型，也可手动输入模型 ID"
                  />
                </div>
              </section>
            </div>
          </details>
          {planMutation.error && <div className="inline-error">{planMutation.error.message}</div>}
        </div>
      </Card>

      <div className="bot-grid" style={panels.panelStyle}>
        <Card title={`自动化规则 · ${rules.length}${activeRuleIds.size ? ` · ${activeRuleIds.size} 个执行中` : ''}`}>
          <div className="capability-list">
            {rules.length === 0 && <div className="capability-empty">暂无规则</div>}
            {rules.map(rule => {
              const running = Boolean(rule.id && activeRuleIds.has(rule.id));
              return (
                <button
                  key={rule.id}
                  type="button"
                  className={selectedId === rule.id ? 'capability-item active' : 'capability-item'}
                  onClick={() => editRule(rule)}
                >
                  <span className="bot-rule-title">
                    <b>{rule.name}</b>
                    {running && <em className="bot-running-pill">执行中</em>}
                  </span>
                  <span>{describeSchedule(rule)}{!running && (rule.enabled ? ' · 已启用' : ' · 已停用')}</span>
                  <small className="bot-rule-model">模型：{describeRuleModel(rule)}</small>
                  {!running && rule.nextRunAt && rule.enabled && <small>下次：{formatTime(rule.nextRunAt)}</small>}
                </button>
              );
            })}
          </div>
        </Card>
        <ColumnResizer side="left" panels={panels} label="自动化规则列表宽度" />

        <Card
          className="bot-plan"
          title={selectedId ? '编辑规则' : '流程计划'}
          action={selectedId ? <button onClick={resetForm}>新建</button> : null}
        >
          <div className="capability-form bot-form">
            <div className="form-grid">
              <label><span>任务名称</span><input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></label>
              <label>
                <span>触发方式</span>
                <select value={form.triggerType} onChange={e => setForm({ ...form, triggerType: e.target.value as TriggerType })}>
                  <option value="interval">定时执行</option>
                  <option value="manual">手动执行</option>
                  <option value="startup">启动应用后</option>
                  <option value="team_run_completed">团队任务完成后</option>
                </select>
              </label>
              <label>
                <span>执行工作群</span>
                <select value={form.groupId} onChange={e => setForm({ ...form, groupId: e.target.value })}>
                  {groups.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
                </select>
              </label>
              <label>
                <span>负责 Agent</span>
                <select value={form.agentId} onChange={e => setForm({ ...form, agentId: e.target.value })}>
                  <option value="">自动分工</option>
                  {agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                </select>
              </label>
              {form.triggerType === 'interval' && (
                <>
                  <label>
                    <span>频率类型</span>
                    <select value={form.scheduleMode} onChange={e => setForm({ ...form, scheduleMode: e.target.value as 'interval' | 'daily' })}>
                      <option value="interval">间隔分钟</option>
                      <option value="daily">每日固定时间</option>
                    </select>
                  </label>
                  {form.scheduleMode === 'interval' ? (
                    <label><span>间隔分钟</span><input type="number" min={1} value={form.intervalMinutes} onChange={e => setForm({ ...form, intervalMinutes: Number(e.target.value) })} /></label>
                  ) : (
                    <label><span>执行时间</span><input type="time" value={form.at} onChange={e => setForm({ ...form, at: e.target.value })} /></label>
                  )}
                </>
              )}

              {form.triggerType === 'team_run_completed' && (
                <label className="form-wide"><span>完成结果关键词</span><input value={form.keywords} onChange={e => setForm({ ...form, keywords: e.target.value })} placeholder="逗号分隔；留空匹配全部结果" /></label>
              )}
            </div>

            {form.workflow.length > 0 && (
              <div className="bot-flow">
                <div className="bot-section-label">可视化工作节点</div>
                <div className="bot-flow-track">
                  {form.workflow.map((node, index) => (
                    <div className="bot-node" key={`${node.title}-${index}`}>
                      <div className="bot-node-index">{index + 1}</div>
                      <div className="bot-node-body">
                        <div className="bot-node-head">
                          <b>{node.title}</b>
                          <span>{nodeKindLabel[node.kind || 'task'] || '任务'}</span>
                        </div>
                        {node.detail && <p>{node.detail}</p>}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <label className="form-wide">
              <span>执行指令</span>
              <AutoTextarea rows={6} value={form.prompt} onChange={e => setForm({ ...form, prompt: e.target.value })} />
            </label>

            <div className="bot-feedback-grid">
              <label className="checkbox-line"><input type="checkbox" role="switch" checked={form.feedbackOnComplete} onChange={e => setForm({ ...form, feedbackOnComplete: e.target.checked })} /><span>完成后反馈摘要</span></label>
              <label className="checkbox-line"><input type="checkbox" role="switch" checked={form.feedbackOnFailure} onChange={e => setForm({ ...form, feedbackOnFailure: e.target.checked })} /><span>失败时反馈原因</span></label>
              <label className="checkbox-line"><input type="checkbox" role="switch" checked={form.notifyInGroup} onChange={e => setForm({ ...form, notifyInGroup: e.target.checked })} /><span>同步到工作群</span></label>
            </div>
            <label className="form-wide">
              <span>反馈格式要求（可选）</span>
              <input value={form.summaryInstruction} onChange={e => setForm({ ...form, summaryInstruction: e.target.value })} placeholder="完成事项、风险、下一步" />
            </label>

            <label className="checkbox-line"><input type="checkbox" role="switch" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} /><span>保存后启用</span></label>
            {saveMutation.error && <div className="inline-error">{saveMutation.error.message}</div>}

            <div className="capability-actions">
              {selectedId && (
                <button className="danger-button" onClick={async () => {
                  if (await confirmAction({ title: '删除这条自动化规则？' })) deleteMutation.mutate(selectedId);
                }}>删除</button>
              )}
              <div className="spacer" />
              {selectedId && (
                <button disabled={selectedRunning || runMutation.isPending} onClick={() => runMutation.mutate(selectedId)}>
                  {selectedRunning ? '正在执行…' : '立即执行'}
                </button>
              )}
              <button className="primary" disabled={saveMutation.isPending || !form.prompt.trim() || !form.groupId} onClick={() => saveMutation.mutate()}>
                {selectedId ? '保存修改' : '创建规则'}
              </button>
            </div>
          </div>
        </Card>

        <Card title="执行反馈">
          <div className="capability-runs bot-runs">
            {runs.length === 0 && <div className="capability-empty">暂无执行记录</div>}
            {runs.slice(0, 30).map(run => (
              <div key={run.id} className="capability-run bot-run">
                <div className="bot-run-head">
                  <b>{run.ruleName}</b>
                  <span className={run.status === 'completed' ? 'run-ok' : run.status === 'failed' ? 'run-failed' : undefined}>
                    {run.status === 'completed' ? '完成' : run.status === 'partial' ? '部分完成' : run.status === 'canceled' ? '已停止' : run.status === 'failed' ? '失败' : run.status}
                  </span>
                  <time>{formatTime(run.startedAt)}</time>
                </div>
                {run.summary && (
                  <div className="bot-run-summary">
                    <MarkdownText content={run.summary} compact />
                  </div>
                )}
                {run.error && (
                  <div className="run-failed">
                    <MarkdownText content={run.error} compact />
                  </div>
                )}
              </div>
            ))}
          </div>
        </Card>
        <ColumnResizer side="right" panels={panels} label="执行反馈宽度" />
      </div>
    </div>
  );
}

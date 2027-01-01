import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { usePageVisible } from '../../shared/hooks/usePageVisible';
import { PreferencePage, usePageSection } from '../../app/Navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import { Card } from '../../shared/ui/Card';
import { CODEX, useCodexModels } from './useCodexModels';
import { UsageBudgetPanel } from './UsageBudgetPanel';
import { ModelPriceEditor, type PriceTarget } from './ModelPriceEditor';
import type { ModelProtocol, ReasoningEffort } from '../../../../preload/types';

const EFFORTS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'max', label: '最大' }
];

function formatPrice(value?: number) {
  return typeof value === 'number' && Number.isFinite(value)
    ? `¥${value.toLocaleString('zh-CN', { maximumFractionDigits: 8 })}` : '—';
}

export function ModelsPage() {
  const ipc = getIpc();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery({ queryKey: ['settings'], queryFn: () => ipc.settings.get() });
  const providers = settingsQuery.data?.providers ?? [];

  const [selectedId, setSelectedId] = useState('');
  const [pricing, setPricing] = useState<PriceTarget>();
  const [label, setLabel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [protocol, setProtocol] = useState<ModelProtocol>('chat');
  const [selectedModel, setSelectedModel] = useState('');
  const [limitDraft, setLimitDraft] = useState<{ key: string; contextWindow: string; maxOutputTokens: string }>();
  const [reasoningSupported, setReasoningSupported] = useState(false);
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');
  const [apiKey, setApiKey] = useState('');
  const location = useLocation();
  const [section, setSection] = usePageSection<'providers' | 'billing'>('/models', 'providers');
  const billing = section === 'billing';
  const visible = usePageVisible('/models');
  const keyInput = useRef<HTMLInputElement>(null);
  const requestedProvider = location.pathname === '/models' ? location.state?.providerId : undefined;
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  const activeId = selectedId || settingsQuery.data?.activeProviderId || providers[0]?.id || CODEX;
  const { catalog, models, preferences, update } = useCodexModels(visible && !billing && activeId === CODEX);
  const provider = useMemo(
    () => providers.find(item => item.id === activeId) ?? null,
    [providers, activeId]
  );

  useEffect(() => {
    if (requestedProvider) {
      setSection('providers');
      setSelectedId(requestedProvider);
    }
  }, [requestedProvider]);

  useEffect(() => {
    if (!provider) return;
    setLabel(provider.label);
    setBaseUrl(provider.baseUrl);
    setProtocol(provider.protocol);
    setSelectedModel(provider.selectedModel);
    setReasoningSupported(provider.reasoningSupported);
    setReasoningEffort(provider.reasoningEffort || 'medium');
    setApiKey('');
    setMessage(null);
  }, [provider?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (billing || !requestedProvider || provider?.id !== requestedProvider) return;
    keyInput.current?.closest('.card')?.scrollIntoView({ block: 'start' });
    keyInput.current?.focus();
  }, [requestedProvider, provider?.id, billing]);

  const selectedEntry = provider?.models.find(item => item.id === selectedModel.trim());
  const sameEndpoint = baseUrl.trim().replace(/\/+$/, '') === provider?.baseUrl && protocol === provider?.protocol;
  const limitKey = JSON.stringify([activeId, baseUrl, protocol, selectedModel.trim()]);
  const discovered = sameEndpoint ? selectedEntry?.discoveredLimits : undefined;
  const limits = limitDraft?.key === limitKey ? limitDraft : {
    key: limitKey,
    contextWindow: String((sameEndpoint && selectedEntry?.limits?.contextWindow) || ''),
    maxOutputTokens: String((sameEndpoint && selectedEntry?.limits?.maxOutputTokens) || '')
  };

  const applySettings = (data: Awaited<ReturnType<typeof ipc.settings.get>>) => {
    queryClient.setQueryData(['settings'], data);
  };

  const saveMutation = useMutation({
    mutationFn: async (extra?: Partial<{ makeActive: boolean }>) => {
      if (!provider) throw new Error('请先选择供应商。');
      return ipc.providers.save({
        id: provider.id,
        label,
        baseUrl,
        protocol,
        selectedModel,
        limits: {
          contextWindow: limits.contextWindow ? Number(limits.contextWindow) : undefined,
          maxOutputTokens: limits.maxOutputTokens ? Number(limits.maxOutputTokens) : undefined
        },
        reasoningSupported,
        reasoningEffort,
        enabled: true,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...extra
      });
    },
    onSuccess: data => {
      applySettings(data);
      setApiKey('');
      setLimitDraft(undefined);
      setMessage({ tone: 'ok', text: '配置已保存。' });
    },
    onError: error => setMessage({ tone: 'error', text: error instanceof Error ? error.message : '保存失败' })
  });

  const activateMutation = useMutation({
    mutationFn: (id: string) => ipc.providers.activate(id),
    onSuccess: applySettings
  });

  const fetchModelsMutation = useMutation({
    mutationFn: async () => {
      await saveMutation.mutateAsync();
      return ipc.providers.fetchModels(provider!.id);
    },
    onSuccess: result => {
      queryClient.invalidateQueries({ queryKey: ['settings'] });
      setMessage({ tone: 'ok', text: `已获取 ${result.models.length} 个可用模型：${result.models.join('、')}` });
    },
    onError: error => setMessage({ tone: 'error', text: error instanceof Error ? error.message : '模型列表获取失败' })
  });

  const testMutation = useMutation({
    mutationFn: async () => {
      await saveMutation.mutateAsync();
      return ipc.model.test({ providerId: provider!.id, model: selectedModel, reasoningEffort });
    },
    onSuccess: result => {
      setMessage({
        tone: 'ok',
        text: `连接成功：${result.protocol} / ${result.model}，${result.latencyMs}ms。返回：${result.content}`
      });
    },
    onError: error => setMessage({ tone: 'error', text: error instanceof Error ? error.message : '连接失败' })
  });

  const activeProviderId = settingsQuery.data?.activeProviderId;

  return (
    <PreferencePage className="models-page" section={section}>

      <div className={billing ? 'tab-layer active' : 'tab-layer'} hidden={!billing}>
        <UsageBudgetPanel visible={visible && billing} />
      </div>
      <div className={billing ? 'models-layout tab-layer' : 'models-layout tab-layer active'} hidden={billing}>
        <Card className="provider-list-card" title="供应商" subtitle={`API 已配置 ${providers.filter(item => item.apiKeyConfigured).length} / ${providers.length}`}>
          <div className="provider-list">
            <button type="button" className={`provider-row codex-provider ${activeId === CODEX ? 'active' : ''}`}
              onClick={() => setSelectedId(CODEX)} aria-pressed={activeId === CODEX}>
              <span className="provider-dot" data-state={catalog.isSuccess ? 'ready' : 'idle'} />
              <span className="provider-row-main"><b>codex</b><small>本机账号</small></span>
              <span className="provider-state">{catalog.isSuccess && models ? models.length + ' 个模型' : ''}</span>
            </button>
            {providers.map(item => (
              <button
                key={item.id}
                className={`provider-row ${item.id === activeId ? 'active' : ''}`}
                onClick={() => setSelectedId(item.id)}
              >
                <span className="provider-dot" data-state={item.apiKeyConfigured ? 'ready' : 'missing'} />
                <span className="provider-row-main">
                  <b>{item.label}</b>
                  <small>{item.selectedModel || '未选择模型'}</small>
                </span>
                <span className="provider-state">
                  {item.apiKeyUnavailable ? '密钥不可读' : activeProviderId === item.id ? '当前' : item.apiKeyConfigured ? '已存 Key' : '缺 Key'}
                </span>
              </button>
            ))}
          </div>
        </Card>

        {activeId === CODEX && (
          <div className="models-detail">
            <Card title="codex" subtitle={catalog.isSuccess ? '已选 ' + models?.length + ' / ' + catalog.data.models.length : undefined}
              action={<button type="button" className="secondary compact" disabled={catalog.isFetching}
                onClick={() => void catalog.refetch()}>{catalog.isFetching ? '连接中…' : '刷新模型'}</button>}>
              {catalog.isError && <p role="alert" className="form-message error">{catalog.error.message}</p>}
              {catalog.isSuccess && <div className="codex-choices" role="group" aria-label="可用模型">
                {catalog.data.models.map(item => (
                  <label key={item.id}>
                    <input type="checkbox" value={item.id} checked={!preferences.hidden.includes(item.id)}
                      onChange={event => update({ hidden: event.target.checked
                        ? preferences.hidden.filter(id => id !== item.id) : [...preferences.hidden, item.id] })} />
                    {item.name}
                  </label>
                ))}
              </div>}
            </Card>
            <label className="card codex-resume">
              <span>原生会话续接<small id="codex-storage">开启后，codex 也会在本机保存会话。</small></span>
              <input type="checkbox" role="switch" aria-label="原生会话续接" aria-describedby="codex-storage"
                checked={preferences.resume} onChange={event => update({ resume: event.target.checked })} />
            </label>
            <label className="card codex-resume">
              <span>写入前预览<small id="codex-preview">逐次确认改动。高危操作始终询问。</small></span>
              <input type="checkbox" role="switch" aria-label="写入前预览" aria-describedby="codex-preview"
                checked={preferences.previewWrites} onChange={event => update({ previewWrites: event.target.checked })} />
            </label>
          </div>
        )}
        {provider && (
          <div className="models-detail">
            <Card
              title={provider.label}
              action={
                <button
                  className="secondary compact"
                  disabled={activateMutation.isPending || activeProviderId === provider.id}
                  onClick={() => activateMutation.mutate(provider.id)}
                >
                  {activeProviderId === provider.id ? '当前使用' : '设为当前'}
                </button>
              }
            >
              <div className="form-grid">
                <label>
                  <span>显示名称</span>
                  <input value={label} onChange={event => setLabel(event.target.value)} />
                </label>
                <label>
                  <span>API Base URL</span>
                  <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} spellCheck={false} />
                </label>
                <label>
                  <span>调用协议</span>
                  <select value={protocol} onChange={event => setProtocol(event.target.value as ModelProtocol)}>
                    <option value="chat">Chat Completions</option>
                    <option value="responses">Responses</option>
                    <option value="gemini">Gemini Native</option>
                  </select>
                </label>
                <label>
                  <span>当前模型 ID</span>
                  <input
                    list={`model-options-${provider.id}`}
                    value={selectedModel}
                    onChange={event => setSelectedModel(event.target.value)}
                    placeholder="选择或输入模型 ID"
                    spellCheck={false}
                  />
                  <datalist id={`model-options-${provider.id}`}>
                    {provider.models.map(item => <option key={item.id} value={item.id} />)}
                  </datalist>
                </label>
                <label>
                  <span>上下文窗口 · Tokens</span>
                  <input type="number" min={1} step={1} value={limits.contextWindow}
                    onChange={event => setLimitDraft({ ...limits, contextWindow: event.target.value })}
                    placeholder={discovered?.contextWindow ? '供应商提供 ' + discovered.contextWindow : '未声明，按 32768 估算'} />
                </label>
                <label>
                  <span>最大输出 · Tokens</span>
                  <input type="number" min={1} step={1} value={limits.maxOutputTokens}
                    onChange={event => setLimitDraft({ ...limits, maxOutputTokens: event.target.value })}
                    placeholder={discovered?.maxOutputTokens ? '供应商提供 ' + discovered.maxOutputTokens : '按任务预留'} />
                </label>
                <label>
                  <span>推理强度</span>
                  <select
                    value={reasoningSupported ? reasoningEffort : 'auto'}
                    disabled={!reasoningSupported}
                    onChange={event => setReasoningEffort(event.target.value as ReasoningEffort)}
                  >
                    {!reasoningSupported && <option value="auto">服务端自适应</option>}
                    {EFFORTS.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
                  </select>
                </label>
                <label className="form-check">
                  <input
                    type="checkbox" role="switch"
                    checked={reasoningSupported}
                    onChange={event => setReasoningSupported(event.target.checked)}
                  />
                  <span>供应商支持指定推理强度</span>
                </label>
                <label className="form-wide">
                  <span>API Key {provider.apiKeyConfigured || provider.apiKeyUnavailable ? '（留空表示不修改）' : ''}</span>
                  <input
                    ref={keyInput}
                    type="password"
                    aria-describedby={provider.apiKeyUnavailable ? 'provider-key-help' : undefined}
                    value={apiKey}
                    autoComplete="off"
                    onChange={event => setApiKey(event.target.value)}
                    placeholder={provider.apiKeyUnavailable ? '输入新密钥以替换原记录' : provider.apiKeyConfigured ? '已加密保存' : '输入该供应商的 Key'}
                  />
                </label>
              </div>

              {provider.apiKeyUnavailable && (
                <div className="form-message error" id="provider-key-help" role="status">
                  无法读取已保存的密钥。请先检查系统安全存储。若仍无法读取，请重新输入密钥并保存。
                </div>
              )}
              {message && <div className={`form-message ${message.tone}`}>{message.text}</div>}

              <div className="button-row wrap">
                <button className="primary" disabled={saveMutation.isPending} onClick={() => saveMutation.mutate()}>
                  {saveMutation.isPending ? '保存中…' : '保存配置'}
                </button>
                <button disabled={fetchModelsMutation.isPending} onClick={() => fetchModelsMutation.mutate()}>
                  {fetchModelsMutation.isPending ? '拉取中…' : '拉取可用版本'}
                </button>
                <button disabled={testMutation.isPending} onClick={() => testMutation.mutate()}>
                  {testMutation.isPending ? '测试中…' : '测试真实对话'}
                </button>
              </div>
            </Card>

            <Card title="模型价格" subtitle="元 / 百万 Tokens · 以供应商账单为准">
              <div className="price-table-scroll">
                <table className="price-table">
                  <thead>
                    <tr>
                      <th>模型</th>
                      <th>输入</th>
                      <th>输出</th>
                      <th>缓存读</th>
                      <th>缓存写</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {provider.models.length === 0 && (
                      <tr><td colSpan={6} className="table-empty">暂无模型</td></tr>
                    )}
                    {provider.models.map(item => (
                      <tr key={item.id} className={item.id === selectedModel ? 'selected' : ''}>
                        <td><code>{item.id}</code></td>
                        <td>{formatPrice(item.input)}</td>
                        <td>{formatPrice(item.output)}</td>
                        <td>{formatPrice(item.cacheRead)}</td>
                        <td>{formatPrice(item.cacheWrite)}</td>
                        <td>
                          <div className="price-actions">
                            <button className="link-button" aria-label={`编辑 ${item.id} 单价`}
                              disabled={!sameEndpoint} onClick={() => setPricing({ provider, model: item })}>
                              {item.manualPricing ? '自定义' : item.input == null || item.output == null ? '补单价' : '编辑'}
                            </button>
                            {item.id === selectedModel ? (
                              <span className="price-current">当前</span>
                            ) : (
                              <button className="link-button" onClick={() => {
                                setSelectedModel(item.id);
                                if (provider.apiKeyConfigured) {
                                  ipc.providers.updateRuntime(provider.id, { selectedModel: item.id }).then(applySettings);
                                }
                              }}>
                                选择
                              </button>
                            )}
                            {(() => {
                              const availableIds = provider.availableModelIds ?? [];
                              if (availableIds.length === 0) return null;
                              const listed = availableIds.includes(item.id);
                              return (
                                <span className={`availability-tag ${listed ? 'online' : 'unlisted'}`}>
                                  {listed ? '网关可用' : '未列出'}
                                </span>
                              );
                            })()}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        )}
      </div>
      {pricing && <ModelPriceEditor {...pricing} onClose={() => setPricing(undefined)} />}
    </PreferencePage>
  );
}

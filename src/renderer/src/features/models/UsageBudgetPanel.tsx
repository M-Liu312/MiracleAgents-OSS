import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import { Card } from '../../shared/ui/Card';
import { formatCost, formatUsageCost, formatHitRatio } from '../../shared/lib/usage';
import type { UsageBudget } from '../../../../preload/types';

const numberFormatter = new Intl.NumberFormat('zh-CN');

function formatTokens(value: number) {
  if (value >= 100_000_000) return `${(value / 100_000_000).toFixed(2)} 亿`;
  if (value >= 10_000) return `${(value / 10_000).toFixed(1)} 万`;
  return numberFormatter.format(value || 0);
}

function formatTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const SOURCE_LABELS: Record<string, string> = {
  'project-chat': '项目对话',
  'connection-test': '连接测试',
  'automation-plan': '自动化解析',
  direct: '直接调用',
  stream: '流式调用',
  team: '团队协作',
  automation: '自动化任务'
};

function ProgressBar({ ratio, tone }: { ratio: number; tone: 'ok' | 'warning' | 'danger' }) {
  const width = `${Math.min(100, Math.max(0, ratio * 100))}%`;
  return (
    <div className={`usage-progress ${tone}`}>
      <span style={{ width }} />
    </div>
  );
}

export function UsageBudgetPanel({ visible }: { visible: boolean }) {
  const ipc = getIpc();
  const queryClient = useQueryClient();
  const usageQuery = useQuery({
    enabled: visible,
    queryKey: ['usage-summary'],
    queryFn: () => ipc.usage.summary(),
    refetchInterval: 15000
  });

  const summary = usageQuery.data;
  const budget = summary?.budget;
  const status = summary?.budgetStatus;
  const totals = summary?.totals;

  const [enabled, setEnabled] = useState(false);
  const [costLimit, setCostLimit] = useState('');
  const [tokenLimit, setTokenLimit] = useState('');
  const [warningRatio, setWarningRatio] = useState(0.8);
  const [hardStop, setHardStop] = useState(true);
  const [savedText, setSavedText] = useState('');

  useEffect(() => {
    if (!budget) return;
    setEnabled(budget.enabled);
    setCostLimit(budget.monthlyCostLimit === null ? '' : String(budget.monthlyCostLimit));
    setTokenLimit(budget.monthlyTokenLimit === null ? '' : String(budget.monthlyTokenLimit));
    setWarningRatio(budget.warningRatio);
    setHardStop(budget.hardStop);
  }, [budget]);

  const saveMutation = useMutation({
    mutationFn: () => {
      const patch: Partial<UsageBudget> = {
        enabled,
        warningRatio,
        hardStop
      };
      if (costLimit.trim() === '') patch.monthlyCostLimit = null;
      else patch.monthlyCostLimit = Number(costLimit);
      if (tokenLimit.trim() === '') patch.monthlyTokenLimit = null;
      else patch.monthlyTokenLimit = Number(tokenLimit);
      return ipc.usage.updateBudget(patch);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['usage-summary'] });
      setSavedText('预算已保存');
    },
    onError: error => {
      setSavedText(error instanceof Error ? error.message : '保存失败');
    }
  });

  const maxDailyCost = Math.max(1, ...(summary?.daily.map(item => item.cost) || [0]));
  const warningThreshold = budget?.warningRatio ?? 0.8;
  const costTone = status?.costBlocked
    ? 'danger'
    : status?.warning && status.costRatio >= warningThreshold ? 'warning' : 'ok';
  const tokenTone = status?.tokenBlocked
    ? 'danger'
    : status?.warning && status.tokenRatio >= warningThreshold ? 'warning' : 'ok';

  return (
    <Card
      className="usage-card"
      title="本月用量"
      action={
        <button className="secondary compact" onClick={() => usageQuery.refetch()}>
          刷新
        </button>
      }
    >
      {!summary || !totals || !status || !budget ? (
        <div className="form-message">正在读取本机用量记录…</div>
      ) : (
        <>
          <div className="usage-kpi-grid">
            <div>
              <span>估算费用</span>
              <b className={costTone === 'danger' ? 'danger-text' : costTone === 'warning' ? 'warning-text' : ''}>
                {formatUsageCost(totals)}
              </b>
              {totals.pricedCalls < totals.calls && <small>已计价 {totals.pricedCalls} / {totals.calls} 次</small>}
            </div>
            <div>
              <span>总 Tokens</span>
              <b>{formatTokens(totals.totalTokens)}</b>
              <small>输入 {formatTokens(totals.inputTokens)} · 输出 {formatTokens(totals.outputTokens)}</small>
              {(totals.cacheWriteTokens > 0 || totals.reasoningTokens > 0) &&
                <small>缓存写入 {formatTokens(totals.cacheWriteTokens)} · 推理 {formatTokens(totals.reasoningTokens)}</small>}
            </div>
            <div>
              <span>输入缓存命中率</span>
              <b>{formatHitRatio(totals)}</b>
              <small>读取 {formatTokens(totals.cacheReadTokens)} / {formatTokens(totals.cacheInputTokens)} · {totals.cacheReportedCalls} 次上报</small>
            </div>
            <div>
              <span>调用次数</span>
              <b>{numberFormatter.format(totals.calls)}</b>
              <small>{summary.month}{totals.unknownCalls > 0 && ` · ${totals.unknownCalls} 次未返回用量`}</small>
            </div>
          </div>

          <details className="usage-method">
            <summary>如何计算</summary>
            <p>费用按供应商返回的用量和目录单价估算。缓存命中率为缓存读取量占输入量的比例，仅统计已上报缓存数据的请求。</p>
          </details>
          {budget.enabled && (
            <div className={`budget-status ${status.blocked ? 'danger' : status.warning ? 'warning' : 'ok'}`} role="status">
              <b>{status.blocked ? '已触发预算中断' : status.warning ? '已达到预警阈值' : '预算监控中'}</b>
              <p>
                {status.blocked ? status.reasons.join('；')
                  : budget.hardStop ? '预计用量超出剩余额度时暂停新请求。' : '达到预警阈值时仅提示。'}
                {summary.reserved.calls > 0 && <> 正在预占 {summary.reserved.calls} 次请求 · {formatTokens(summary.reserved.totalTokens)} Tokens · {formatCost(summary.reserved.cost)}</>}
              </p>
              {(summary.remaining.cost != null || summary.remaining.totalTokens != null) && (
                <div className="budget-meter-grid">
                  {summary.remaining.cost != null && (
                    <label>
                      <span>费用已用 {(status.costRatio * 100).toFixed(1)}% · 剩余 {formatCost(summary.remaining.cost)}</span>
                      <ProgressBar ratio={status.costRatio} tone={costTone} />
                    </label>
                  )}
                  {summary.remaining.totalTokens != null && (
                    <label>
                      <span>Token 已用 {(status.tokenRatio * 100).toFixed(1)}% · 剩余 {formatTokens(summary.remaining.totalTokens)}</span>
                      <ProgressBar ratio={status.tokenRatio} tone={tokenTone} />
                    </label>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="usage-chart-block">
            <div className="usage-section-title">近 14 天费用趋势</div>
            <div className="usage-chart">
              {summary.daily.map(item => (
                <div className="usage-bar-column" key={item.day} title={`${item.day}：${formatCost(item.cost)} · ${formatTokens(item.totalTokens)} Tokens`}>
                  <div className="usage-bar-track">
                    <span style={{ height: `${Math.max(item.cost > 0 ? 4 : 0, (item.cost / maxDailyCost) * 100)}%` }} />
                  </div>
                  <small>{item.day.slice(5)}</small>
                </div>
              ))}
            </div>
          </div>

          <div className="usage-bottom-grid">
            <div className="usage-table-wrap">
              <div className="usage-section-title">按模型汇总</div>
              <table className="price-table usage-table">
                <thead>
                  <tr>
                    <th>模型</th>
                    <th>调用</th>
                    <th>Tokens</th>
                    <th>缓存命中</th>
                    <th>估算费用</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.byModel.length === 0 && (
                    <tr><td colSpan={5} className="table-empty">本月还没有模型调用记录。</td></tr>
                  )}
                  {summary.byModel.slice(0, 8).map(item => (
                    <tr key={`${item.providerId}-${item.model}`}>
                      <td>
                        <code>{item.model}</code>
                        <small className="usage-provider-label">{item.providerLabel}</small>
                      </td>
                      <td>{item.calls}</td>
                      <td>{formatTokens(item.totalTokens)}</td>
                      <td title={`${item.cacheReportedCalls} 次上报`}>{formatHitRatio(item)}</td>
                      <td>{formatUsageCost(item)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="usage-section-title recent-title">最近调用</div>
              <div className="usage-recent-list">
                {summary.recent.length === 0 && <div className="capability-empty">暂无调用明细。</div>}
                {summary.recent.slice(0, 6).map(item => (
                  <div className="usage-recent-item" key={item.id}>
                    <div>
                      <b>{item.model}</b>
                      <small>{SOURCE_LABELS[item.source] || item.source} · {formatTime(item.at)}</small>
                    </div>
                    <span>{formatTokens(item.totalTokens)} Tokens</span>
                    <em>{item.unknownUsage ? '未上报' : item.priced ? formatCost(item.cost) : '未定价'}</em>
                  </div>
                ))}
              </div>
            </div>

            <form
              className="budget-form"
              onSubmit={event => {
                event.preventDefault();
                saveMutation.mutate();
              }}
            >
              <div className="usage-section-title">预警与自动中断</div>
              <label className="checkbox-line budget-enable">
                <input type="checkbox" role="switch" checked={enabled} onChange={event => setEnabled(event.target.checked)} />
                <span>启用月度预算监控</span>
              </label>

              <label>
                <span>月度费用上限（元，留空表示不限制）</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={costLimit}
                  disabled={!enabled}
                  onChange={event => setCostLimit(event.target.value)}
                  placeholder="例如 200"
                />
              </label>

              <label>
                <span>月度 Token 上限（留空表示不限制）</span>
                <input
                  type="number"
                  min="0"
                  step="1000"
                  value={tokenLimit}
                  disabled={!enabled}
                  onChange={event => setTokenLimit(event.target.value)}
                  placeholder="例如 50000000"
                />
              </label>

              <label>
                <span>预警阈值</span>
                <select value={warningRatio} disabled={!enabled} onChange={event => setWarningRatio(Number(event.target.value))}>
                  <option value={0.5}>50%</option>
                  <option value={0.7}>70%</option>
                  <option value={0.8}>80%</option>
                  <option value={0.9}>90%</option>
                  <option value={0.95}>95%</option>
                  <option value={1}>100%</option>
                </select>
              </label>

              <label className="checkbox-line">
                <input
                  type="checkbox" role="switch"
                  checked={hardStop}
                  disabled={!enabled}
                  onChange={event => setHardStop(event.target.checked)}
                />
                <span>达到上限后自动中断新请求</span>
              </label>

              <button className="primary" disabled={saveMutation.isPending}>
                {saveMutation.isPending ? '保存中…' : '保存预算设置'}
              </button>
              {savedText && <div className="form-message">{savedText}</div>}
              <p className="budget-note">
                每月重置。硬上限按预计输入和输出上限预占。启用费用硬上限后，未定价模型暂停调用。未上报用量无法结算，以供应商账单为准。
              </p>
            </form>
          </div>
        </>
      )}
    </Card>
  );
}

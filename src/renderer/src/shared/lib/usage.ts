import type { UsageTotals } from '../../../../preload/types';

export function formatCost(value: number) {
  if (!value) return '¥0.00';
  return '¥' + value.toLocaleString('zh-CN', {
    minimumFractionDigits: 2, maximumFractionDigits: value < 0.01 ? 8 : value < 1 ? 4 : 2
  });
}

export function formatUsageCost(usage: Pick<UsageTotals, 'calls' | 'pricedCalls' | 'cost'> & { unknownCalls?: number }) {
  if (usage.calls && !usage.pricedCalls) return usage.unknownCalls === usage.calls ? '用量未返回' : '未定价';
  return formatCost(usage.cost) + (usage.calls > usage.pricedCalls ? '（部分）' : '');
}

export function formatHitRatio(usage: { cacheHitRatio?: number | null }) {
  return usage.cacheHitRatio == null ? '未上报' : (usage.cacheHitRatio * 100).toFixed(1) + '%';
}

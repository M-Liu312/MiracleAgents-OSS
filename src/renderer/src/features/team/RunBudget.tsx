import { useState } from 'react';
import { switchSegment } from '../../shared/lib/keyboard';
import type { TeamReservation, TeamRunUsage, UsageTotals } from '../../../../preload/types';
import { formatCost, formatHitRatio, formatUsageCost } from '../../shared/lib/usage';

const phases = {
  plan: '规划', replan: '补规划', work: '执行', consult: '咨询', review: '评审', evidence: '分歧求证',
  rework: '返工', summary: '汇总', delivery: '汇总核对', memory: '提取记忆'
};

const groupLabels = { breakdown: '阶段', byMember: '成员', byModel: '模型' };
type Group = keyof typeof groupLabels;
type Settled = NonNullable<TeamRunUsage[Group]>[number];

function costRows(usage: TeamRunUsage, group: Group) {
  const rows = new Map<string, { name: string; detail: Set<string>; settled?: Settled; pending: TeamReservation[] }>();
  function add(item: Settled | TeamReservation) {
    const member = ('agentName' in item && item.agentName) || '未知成员';
    const agentId = 'agentId' in item ? item.agentId : undefined;
    const phase = 'phase' in item ? item.phase : undefined;
    const providerId = 'providerId' in item ? item.providerId : undefined;
    const model = 'model' in item ? item.model : '';
    const key = JSON.stringify(group === 'byMember' ? [agentId] : group === 'byModel' ? [providerId, model]
      : [phase, agentId, providerId, model]);
    let row = rows.get(key);
    if (!row) {
      const name = group === 'byModel' ? model : group === 'byMember' ? member
        : (phase ? phases[phase] : '其他') + ' · ' + member;
      row = { name, detail: new Set(), pending: [] };
      rows.set(key, row);
    }
    if ('models' in item) item.models.forEach(name => row.detail.add(name));
    else row.detail.add(group === 'byModel' && 'providerLabel' in item ? item.providerLabel : model);
    if ('calls' in item) row.settled = item;
    else row.pending.push(item);
  }
  usage[group]?.forEach(add);
  usage.reservations?.forEach(add);
  return Array.from(rows).sort(([, a], [, b]) => Number(!!b.pending.length) - Number(!!a.pending.length));
}

function reservationLabel(pending: TeamReservation[]) {
  const priced = pending.every(item => item.priced);
  const amount = pending.reduce((sum, item) => sum + (priced ? item.cost : item.totalTokens), 0);
  return '预占 ' + (priced ? formatCost(amount) : amount.toLocaleString() + ' Tokens');
}

export function budgetError(text: string, ceiling?: number | null) {
  if (!text) return '';
  if (!/^\d+(\.\d{1,8})?$/.test(text) || !Number.isFinite(Number(text)) || Number(text) <= 0) {
    return '请输入大于 0 的金额，最多 8 位小数。';
  }
  return ceiling && Number(text) > ceiling ? `本次上限不能超过工作群上限 ¥${ceiling}。` : '';
}

export function limitText(limit?: number | null) {
  return limit ? limit.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 8 }) : '';
}

export function RunCostLine({ usage, limit }: { usage?: TeamRunUsage; limit?: number | null }) {
  return (
    <span className="team-cost-line">
      {usage?.calls ? formatUsageCost(usage) : usage?.reservations?.length ? '计价中' : '暂无计价记录'}
      {limit ? ` / ¥${limitText(limit)}` : ''}
      {usage?.reservedCost ? ` · 已预占 ${formatCost(usage.reservedCost)}` : ''}
    </span>
  );
}

function cacheLabel(item: Partial<UsageTotals>) {
  const coverage = item.cacheReportedCalls ?? 0;
  const partial = coverage > 0 && coverage < (item.calls ?? 0);
  return `缓存命中率 ${formatHitRatio(item)}${partial ? `（${coverage}/${item.calls} 次上报）` : ''}`;
}

export function RunBudget({ limit, error, usage }: { limit?: number | null; error?: string | null; usage?: TeamRunUsage }) {
  const [group, setGroup] = useState<Group>('breakdown');
  const groups = (Object.keys(groupLabels) as Group[]).filter(key => usage?.[key]?.length || usage?.reservations?.length);
  const active = groups.includes(group) ? group : groups[0];
  const rows = usage && active ? costRows(usage, active) : [];
  const spent = usage?.cost ?? 0;
  const reserved = usage?.reservedCost ?? 0;
  const unpriced = usage ? usage.calls - usage.pricedCalls : 0;
  return (
    <section className="run-budget" aria-label="本次任务费用">
      <div className="run-cost-head">
        <div>
          <RunCostLine usage={usage} limit={limit} />
        </div>
        {groups.length > 1 && (
          <div className="segments run-cost-switch" role="group" aria-label="费用分组" onKeyDown={switchSegment}>
            {groups.map(key => (
              <button key={key} type="button" className={active === key ? 'active' : ''} aria-pressed={active === key}
                onClick={() => setGroup(key)}>{groupLabels[key]}</button>
            ))}
          </div>
        )}
      </div>
      {limit ? <>
        <div className="run-cost-meter">
          <progress value={Math.min(limit, spent + reserved)} max={limit} aria-label="已计价与预占费用占任务上限的比例" />
          {!unpriced && spent <= limit && <small>剩余 {formatCost(Math.max(0, limit - spent - reserved))}</small>}
        </div>
        {spent > limit && <p className="team-cost-warning">返回用量折算的费用超过上限 {formatCost(spent - limit)}。</p>}
      </> : <small>未设置单任务上限</small>}
      {error && <p className="team-cost-warning">{error}</p>}
      {unpriced > 0 && <p className="team-cost-warning">{unpriced} 次调用缺少用量或价格，合计仅含已计价部分。</p>}
      {rows.map(([key, { settled: item, name, detail, pending }]) => (
        <div key={key} className="run-cost-row">
          <div>
            <strong>{name}</strong>
            <small>{[...detail].join('、')}{item && ` · ${item.calls} 次 · ${item.totalTokens.toLocaleString()} Tokens`}</small>
            {item?.cacheReportedCalls != null && <small>{cacheLabel(item)}</small>}
            {item && 'rework' in item && item.rework && <small>其中返工调用 {item.rework.calls} 次 · {formatUsageCost(item.rework)}</small>}
          </div>
          <span>{item && formatUsageCost(item)}
            {pending.length > 0 && <small className="run-reservation">{reservationLabel(pending)}</small>}
          </span>
        </div>
      ))}
      {usage && usage.calls > 0 && <p>{usage.calls} 次调用 · {usage.totalTokens.toLocaleString()} Tokens · {cacheLabel(usage)}</p>}
      <small>预占按最高输入单价和输出上限估算，实付以供应商账单为准。</small>
    </section>
  );
}

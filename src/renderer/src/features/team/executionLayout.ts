import type { TeamStep } from '../../../../preload/types';

// 节点和连线共享同一套坐标，缩放字体或改变分栏宽度时仍能对齐。
const nodeWidth = 176;
const nodeHeight = 68;
const columnGap = 54;
const rowGap = 16;

export function stepDependencies(step: TeamStep) {
  return [...new Set([...(step.dependsOn ?? []), ...(step.waitForSources ?? [])])];
}

// 只沿已跳过的依赖回溯。中断前未派发的步骤不代表依赖失败。
export function blockingSteps(step: TeamStep, steps: TeamStep[]) {
  if (step.status !== 'skipped' || step.interruptedPhase) return [];
  const byIndex = new Map(steps.map(item => [item.index, item]));
  const pending = new Set(stepDependencies(step));
  const causes: TeamStep[] = [];
  for (const index of pending) {
    const parent = byIndex.get(index);
    if (!parent || parent.interruptedPhase) continue;
    if (parent.status === 'failed' || parent.status === 'canceled') causes.push(parent);
    if (parent.status === 'skipped') stepDependencies(parent).forEach(id => pending.add(id));
  }
  return causes;
}

export function stepWait(step: TeamStep) {
  if (step.status !== 'running' || step.interruptedPhase) return;
  if (step.wait) return { network: '等待网络', queued: '模型排队', retry: '等待重试' }[step.wait];
  const call = step.toolCalls?.at(-1);
  if (call?.status !== 'running') return;
  if (call.action === 'user.ask') return '等你回答';
  if (call.action === 'team.ask') return '等成员答复';
}

export function stepState(step: TeamStep) {
  if (step.interruptedPhase) return 'interrupted';
  return stepWait(step) ? 'waiting' : step.status;
}

export function flowLayout(steps: TeamStep[]) {
  const byId = new Map(steps.map(step => [step.index, step]));
  const depth = new Map<number, number>();
  function level(id: number): number {
    const known = depth.get(id);
    if (known !== undefined) return known;
    depth.set(id, 0);
    const inputs = stepDependencies(byId.get(id)!).filter(index => byId.has(index));
    const value = inputs.length ? Math.max(...inputs.map(level)) + 1 : 0;
    depth.set(id, value);
    return value;
  }

  const columns: TeamStep[][] = [];
  for (const step of [...steps].sort((a, b) => a.index - b.index)) {
    (columns[level(step.index)] ??= []).push(step);
  }
  const count = Math.max(1, ...columns.map(column => column?.length ?? 0));
  const width = Math.max(1, columns.length) * (nodeWidth + columnGap) - columnGap;
  const height = count * (nodeHeight + rowGap) - rowGap;
  const nodes = columns.flatMap((column, rank) => column.map((step, row) => ({
    step, rank, x: rank * (nodeWidth + columnGap),
    y: (row + (count - column.length) / 2) * (nodeHeight + rowGap)
  })));
  const positions = new Map(nodes.map(node => [node.step.index, node]));
  const edges = nodes.flatMap(target => {
    const dependencies = stepDependencies(target.step);
    const sources = dependencies.map(id => positions.get(id))
      .filter((node): node is typeof target => !!node && node.rank < target.rank);
    const waiting = target.step.status === 'queued' && !target.step.interruptedPhase
      && dependencies.every(id => {
        const step = byId.get(id);
        const state = step && stepState(step);
        return state === 'running' || state === 'completed';
      });
    return sources.sort((a, b) => a.y - b.y).map((source, i) => {
      const x = source.x + nodeWidth;
      const y = source.y + nodeHeight / 2;
      const end = target.x - 3;
      const port = (i - (sources.length - 1) / 2) * Math.min(12, 48 / sources.length);
      const targetY = target.y + nodeHeight / 2 + port;
      // 跨层依赖从节点上方绕过，避免穿过中间步骤。
      const path = target.rank === source.rank + 1
        ? `M${x} ${y} C${x + 26} ${y} ${end - 26} ${targetY} ${end} ${targetY}`
        : `M${x} ${y} Q${x + 16} ${y} ${x + 16} ${y - 16} V0 Q${x + 16} -10 ${x + 26} -10
           H${end - 26} Q${end - 16} -10 ${end - 16} 0 V${targetY - 12} Q${end - 16} ${targetY} ${end} ${targetY}`;
      return { from: source.step.index, to: target.step.index, path,
        advancing: Boolean(waiting && source.step.status === 'running') };
    });
  });
  return { width, height, nodeWidth, nodeHeight, nodes, edges };
}

interface Span {
  start: number;
  end: number;
  kind: 'delegated' | 'linked' | 'reassigned' | 'live' | 'finished';
}

function stepSpans(step: TeamStep, now: number | null) {
  const spans: Span[] = [];
  if (step.replacement) {
    const start = Date.parse(step.replacement.startedAt);
    const end = Date.parse(step.replacement.endedAt);
    if (end >= start) spans.push({ start, end, kind: 'reassigned' });
  }
  const change = step.toolCalls?.find(call => call.action === 'team.delegate' || call.action === 'team.depend');
  if (change?.status === 'completed') {
    const start = Date.parse(change.startedAt ?? '');
    const end = Date.parse(change.endedAt ?? '');
    if (end >= start) spans.push({ start, end, kind: change.action === 'team.delegate' ? 'delegated' : 'linked' });
  }
  // 中断时的结束戳来自重启核对，不能据此推算执行时长。
  if (!step.startedAt || step.interruptedPhase || step.status === 'queued' || step.status === 'skipped') return spans;
  const start = Date.parse(step.startedAt);
  const live = step.status === 'running' && !step.endedAt;
  const end = live ? now : Date.parse(step.endedAt ?? '');
  if (end !== null && end >= start) spans.push({ start, end, kind: live ? 'live' : 'finished' });
  return spans;
}

export function ganttLayout(steps: TeamStep[], now: number | null) {
  const rows = steps.map(step => ({ step, spans: stepSpans(step, now) }));
  const spans = rows.flatMap(row => row.spans);
  const start = spans.length ? Math.min(...spans.map(span => span.start)) : 0;
  const end = spans.length ? Math.max(...spans.map(span => span.end)) : 0;
  return { rows, start, duration: Math.max(1, end - start), timed: spans.length > 0 };
}

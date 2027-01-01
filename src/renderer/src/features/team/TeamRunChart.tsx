import { useId, type CSSProperties } from 'react';
import type { TeamStep } from '../../../../preload/types';
import { flowLayout, ganttLayout, stepState } from './executionLayout';
import { stepStatusLabel } from './stepOutcome';
import { useElapsedClock } from './useElapsedClock';

interface ChartProps {
  rows: TeamStep[];
  selected: number;
  name: (step: TeamStep) => string;
  select: (index: number) => void;
  executing: boolean;
}

function stepProps(step: TeamStep, props: ChartProps) {
  const status = stepState(step);
  const label = `第 ${step.index + 1} 步 · ${props.name(step)} · ${stepStatusLabel(step, props.rows)}\n${step.task}`;
  return {
    'data-step': step.index,
    'data-status': status,
    'data-live': props.executing && status === 'running' || undefined,
    'aria-pressed': props.selected === step.index,
    'aria-label': label,
    title: label,
    onClick: () => props.select(step.index)
  };
}

export function FlowDiagram({ layout, ...props }: ChartProps & { layout: ReturnType<typeof flowLayout> }) {
  const marker = useId();
  const { width, height, nodeWidth, nodeHeight, nodes, edges } = layout;
  return (
    <div className="flow-canvas graph-paths" style={{
      '--flow-width': width, '--flow-height': height / 16
    } as CSSProperties}>
      <svg className="step-connections" aria-hidden="true" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
        <defs>
          <marker id={marker} markerWidth="6" markerHeight="7" refX="5" refY="3.5" orient="auto">
            <polygon points="0,0 6,3.5 0,7" fill="context-stroke" />
          </marker>
        </defs>
        {edges.map(({ from, to, path, advancing }) => (
          <g key={`${from}-${to}`} data-from={from} data-to={to}>
            <path d={path} markerEnd={`url(#${marker})`}
              data-active={props.executing && advancing || undefined}
              className={from === props.selected || to === props.selected ? 'connected' : undefined} />
            {props.executing && advancing && (
              <polyline className="step-direction" points="-4,-4 0,0 -4,4"
                style={{ offsetPath: `path("${path.replace(/\s+/g, ' ')}")` }} />
            )}
          </g>
        ))}
      </svg>
      {nodes.map(({ step, x, y }) => (
        <button key={step.index} type="button" {...stepProps(step, props)}
          style={{ left: `${100 * x / width}%`, top: `${100 * y / height}%`,
            width: `${100 * nodeWidth / width}%`, height: `${100 * nodeHeight / height}%` }}>
          <span className="step-number">{step.index + 1}</span>
          <strong>{props.name(step)}</strong>
          <span className="step-state-label">{stepStatusLabel(step, props.rows)}</span>
          <span className="step-task">{step.task}</span>
        </button>
      ))}
    </div>
  );
}

function elapsed(ms: number) {
  if (ms === 0) return '0秒';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${Number((ms / 1000).toFixed(1))}秒`;
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export function GanttChart({ visible, ...props }: ChartProps & { visible: boolean }) {
  const ticking = props.executing && props.rows.some(step => step.status === 'running' && step.startedAt && !step.endedAt);
  const now = useElapsedClock(visible && ticking);
  const { rows, start, duration, timed } = ganttLayout(props.rows, ticking ? now : null);
  return (
    <div className="gantt-chart graph-paths">
      <div className="gantt-axis">
        <span>{timed ? `${clock.format(start)} 起` : '暂无计时记录'}</span>
        {timed && <div><span>0</span><span>{elapsed(duration / 2)}</span><span>{elapsed(duration)}</span></div>}
      </div>
      {rows.map(({ step, spans }) => {
        const button = stepProps(step, props);
        const ranges = spans.map(span => {
          const label = { delegated: '拆分前', linked: '补充依赖前', reassigned: '改派前', live: '执行', finished: '执行' }[span.kind];
          const end = span.kind === 'live' ? '现在' : clock.format(span.end);
          return `${label} ${clock.format(span.start)} – ${end} · ${elapsed(span.end - span.start)}`;
        });
        const status = stepStatusLabel(step, props.rows);
        const total = spans.reduce((sum, span) => sum + span.end - span.start, 0);
        const description = [button.title, ...ranges].join('\n');
        return (
          <button type="button" key={step.index} {...button} title={description} aria-label={description}>
            <span className="gantt-name"><strong>{step.index + 1} · {props.name(step)}</strong>
              <span className="step-state-label">{status}</span>
            </span>
            <span className="gantt-track">
              {spans.map(span => (
                <span key={span.kind} className={`gantt-bar ${span.kind}`} style={{
                  left: `${100 * (span.start - start) / duration}%`,
                  width: `${100 * (span.end - span.start) / duration}%`
                }} />
              ))}
              {spans.length === 0 && <span className="gantt-missing">
                {step.interruptedPhase && step.interruptedPhase !== 'queued' ? '结束时间未知'
                  : step.status === 'queued' || step.status === 'skipped' ? '未开始' : '缺少计时'}
              </span>}
            </span>
            <span className="gantt-duration">{spans.length ? elapsed(total) : '—'}</span>
          </button>
        );
      })}
    </div>
  );
}

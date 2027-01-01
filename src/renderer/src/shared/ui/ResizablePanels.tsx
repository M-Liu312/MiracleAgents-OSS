import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import './ResizablePanels.css';

export type PanelSide = 'left' | 'right';

interface PanelSize {
  initial: number;
  min: number;
  max: number;
}

function readSizes(storageKey: string, initial: number[]) {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return initial;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return initial;
    return initial.map((width, index) => {
      const candidate = Number(parsed[index]);
      return Number.isFinite(candidate) ? candidate : width;
    });
  } catch {
    return initial;
  }
}

function useStoredSizes(storageKey: string, initial: number[]) {
  const [preferred, setPreferred] = useState(() => readSizes(storageKey, initial));

  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(preferred));
    } catch {
      // 隐私模式或存储已满时仅保留本次运行状态。
    }
  }, [storageKey, preferred]);

  function save(index: number, next: number) {
    setPreferred(current => current[index] === next
      ? current
      : current.map((width, i) => i === index ? next : width));
  }
  return [preferred, save] as const;
}

export function useResizablePanels(storageKey: string, sizes: PanelSize[]) {
  const [preferred, save] = useStoredSizes(storageKey, sizes.map(size => size.initial));
  const clamp = (value: number, index: number) =>
    Math.max(sizes[index].min, Math.min(sizes[index].max, Math.round(value)));
  const widths = preferred.map(clamp);
  const resize = (index: number, value: number) => save(index, clamp(value, index));

  const panelStyle = {
    '--panel-left-width': `${widths[0]}px`,
    '--panel-right-width': `${widths[1] ?? widths[0]}px`
  } as CSSProperties;

  return { widths, sizes, panelStyle, resize };
}

export function ColumnResizer({ side, panels, label }: {
  side: PanelSide;
  panels: ReturnType<typeof useResizablePanels>;
  label: string;
}) {
  const index = side === 'left' ? 0 : 1;
  return <PanelSeparator className={`column-resizer ${side}`} label={label}
    direction={side === 'left' ? 1 : -1} value={panels.widths[index]} {...panels.sizes[index]}
    onResize={size => panels.resize(index, size)} />;
}

interface SeparatorProps extends PanelSize {
  className: string;
  label: string;
  value: number;
  stacked?: boolean;
  direction?: number;
  onResize: (size: number) => void;
}

function PanelSeparator({ className, label, value, min, max, initial, stacked, direction = 1, onResize }: SeparatorProps) {
  const drag = useRef<{ origin: number; size: number } | null>(null);
  const axis = stacked ? 'clientY' : 'clientX';

  return (
    <div
      className={className}
      role="separator"
      tabIndex={0}
      aria-orientation={stacked ? 'horizontal' : 'vertical'}
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-valuetext={`${value} 像素`}
      title={`${label}，拖动或按${stacked ? '上下' : '左右'}方向键调整，双击或按 Enter 复原`}
      onKeyDown={event => {
        if (event.altKey || event.ctrlKey || event.metaKey) return;
        const step = direction * (event.shiftKey ? 1 : 10);
        const next: Record<string, number> = {
          [stacked ? 'ArrowUp' : 'ArrowLeft']: value - step,
          [stacked ? 'ArrowDown' : 'ArrowRight']: value + step,
          Home: min, End: max, Enter: initial
        };
        if (!Object.hasOwn(next, event.key)) return;
        event.preventDefault();
        onResize(next[event.key]);
      }}
      onDoubleClick={() => onResize(initial)}
      onPointerDown={event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { origin: event[axis], size: value };
      }}
      onPointerMove={event => {
        if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        onResize(drag.current.size + direction * (event[axis] - drag.current.origin));
      }}
      onLostPointerCapture={() => { drag.current = null; }}
    >
      <span />
    </div>
  );
}

interface SplitProps {
  className: string;
  storageKey: string;
  label: string;
  ratio: number;
  min: [number, number];
  stackedMin?: [number, number];
  collapsed?: boolean;
  children: [ReactElement, ReactElement];
}

export function SplitPane({ className, storageKey, label, ratio, min, stackedMin, collapsed, children }: SplitProps) {
  const container = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState({ available: 0, stacked: false });
  // 分别保存并排和上下布局的比例，窗口缩小时不覆盖用户偏好。
  const [ratios, save] = useStoredSizes(storageKey, [ratio, ratio]);
  useLayoutEffect(() => {
    if (collapsed) return;
    const element = container.current!;
    const observer = new ResizeObserver(([entry]) => {
      const stacked = getComputedStyle(element).flexDirection === 'column';
      const available = Math.max(0, Math.round(stacked ? entry.contentRect.height : entry.contentRect.width) - 12);
      setLayout(previous => previous.stacked === stacked && previous.available === available
        ? previous : { stacked, available });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [collapsed]);

  const { available, stacked } = layout;
  const index = stacked ? 1 : 0;
  const [first, second] = stacked && stackedMin ? stackedMin : min;
  const lower = Math.min(first, Math.floor(available * first / (first + second)));
  const upper = Math.max(lower, available - second);
  const clamp = (value: number) => Math.max(lower, Math.min(upper, Math.round(value)));
  const size = clamp(available * ratios[index]);
  const initial = Math.round(available * ratio);
  return (
    <div ref={container} className={`split-pane ${className}`} data-collapsed={collapsed || undefined}
      style={{ '--split-size': available ? `${size}px` : `${ratio * 100}%` } as CSSProperties}>
      {children[0]}
      {!collapsed && <PanelSeparator className="split-handle" label={label} stacked={stacked}
        value={size} min={lower} max={upper} initial={initial}
        onResize={value => available && save(index, value === initial ? ratio : clamp(value) / available)} />}
      {children[1]}
    </div>
  );
}

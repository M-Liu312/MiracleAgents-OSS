import { useId, useRef } from 'react';
import { useTeamSection } from './useTeamSection';
import { useElapsedClock } from './useElapsedClock';
import type { TeamAgent, TeamStep } from '../../../../preload/types';
import { Icon } from '../../shared/ui/Icon';
import { formatElapsed } from './TeamThreads';
import { stepProgress, stepStatusLabel } from './stepOutcome';
import { stepState } from './executionLayout';
import { moveButtonFocus } from '../../shared/lib/keyboard';
import './TeamParallelBoard.css';

interface Props {
  groupId?: string;
  monitoring: boolean;
  steps: TeamStep[];
  agents: TeamAgent[];
  visible: boolean;
  selectedIndex?: number;
  onOpen: (index: number) => void;
}

export function TeamParallelBoard({ groupId, monitoring, steps, agents, visible, selectedIndex, onOpen }: Props) {
  const [expanded, setExpanded] = useTeamSection(groupId, 'progress', monitoring || steps.some(step => step.status !== 'completed'));
  const toggle = useRef<HTMLButtonElement>(null);
  const listId = useId();
  const { working, waiting } = stepProgress(steps);
  const failed = steps.filter(step => stepState(step) === 'failed').length;
  const completed = steps.filter(step => step.status === 'completed').length;
  const ticking = visible && expanded && steps.some(step => step.status === 'running' && step.startedAt && !step.endedAt);
  const now = useElapsedClock(ticking);

  if (!steps.length) return null;

  return (
    <section className="team-monitor-board" aria-label="并行状态">
      <button ref={toggle} className="team-monitor-toggle" type="button" aria-expanded={expanded}
        aria-controls={listId} onClick={() => setExpanded(!expanded)}>
        <strong>并行状态</strong>
        <span>{completed}/{steps.length} 完成{failed > 0 ? ` · ${failed} 失败`
          : waiting.length > 0 ? ` · ${waiting.length} 等待` : working.length > 0 && ` · ${working.length} 执行中`}</span>
        <Icon name="chevron" size={13} />
      </button>
      <div id={listId} className="team-side-monitor-body" hidden={!expanded}
        onKeyDown={event => {
          if (event.key !== 'Escape') return moveButtonFocus(event, '.team-monitor-row', 'vertical');
          event.preventDefault();
          setExpanded(false);
          toggle.current?.focus();
        }}>
        {expanded && [...steps].sort((a, b) => a.index - b.index).map(step => {
          const name = agents.find(agent => agent.id === step.agentId)?.name || step.agentId;
          const status = stepStatusLabel(step, steps);
          const elapsed = step.endedAt || step.status === 'running' ? formatElapsed(step.startedAt, step.endedAt, now) : '';
          const label = `第 ${step.index + 1} 步 · ${name} · ${status}\n${step.task}`;
          return (
            <button key={step.index} type="button" className="team-monitor-row" data-step={step.index}
              data-status={stepState(step)}
              aria-current={selectedIndex === step.index ? 'step' : undefined}
              aria-label={`查看结构图，${label}`} title={elapsed ? `${label}\n用时 ${elapsed}` : label}
              onClick={() => onOpen(step.index)}>
              <span className="parallel-index">{step.index + 1}</span>
              <b>{name}</b>
              <span className="parallel-task">{step.task}</span>
              <span className="parallel-status">{status}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

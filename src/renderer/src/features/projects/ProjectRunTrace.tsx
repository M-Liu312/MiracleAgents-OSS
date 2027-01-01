import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useMatch } from 'react-router-dom';
import { Icon } from '../../shared/ui/Icon';
import { getIpc } from '../../shared/ipc';
import type { ProjectStream } from './useProjectStream';
import type { ProjectArtifact, ProjectRunContext, ProjectRunRecord, ProjectRunStep, ProjectTraceRef } from '../../../../preload/types';

const batchStop = {
  active: '', next_batch: '', hard_limit: '轮数已用完', no_success: '本批无成功操作',
  failure_streak: '连续失败', repeated_request: '重复请求', unfinished: '操作未结束'
};

function craftProgress(run: ProjectRunRecord) {
  const context = run.context?.diagnostics?.toolContext;
  const batch = context?.batch;
  if (run.mode !== 'craft' || !context || !batch?.batchSize || !batch.maxToolRounds) return null;
  return {
    batch: Math.ceil(batch.limit / batch.batchSize),
    used: run.completedRounds ?? Math.max(context.toolRounds ?? 0, run.toolRounds ?? 0),
    max: batch.maxToolRounds,
    stop: batch.reason && batchStop[batch.reason]
  };
}

export function liveStatus(stream: ProjectStream | null) {
  if (stream?.restoring) return '恢复中';
  if (stream?.wait === 'approval') return '等待授权';
  if (stream?.wait === 'question') return '等待回答';
  if (stream?.wait === 'queued') return '模型排队中';
  if (stream?.wait === 'retry') return '等待重试';
  if (stream?.wait === 'network') return '等待网络恢复';
  const run = stream?.run;
  const last = run?.steps.at(-1);
  if (last?.type === 'tool') return last.status === 'running' ? '工具执行中' : '整理结果';
  if (stream?.generating) return '生成中';
  if (!last) return '准备中';
  if (run?.context?.diagnostics?.toolContext?.retry) return '缩减后重试';
  return run && craftProgress(run)?.stop ? '生成答复' : '请求模型';
}

const categories = [
  ['rules', '系统指令'], ['goal', '当前要求'], ['history', '历史消息'],
  ['attachments', '附件'], ['tools', '工具记录']
] as const;

export function ContextUsage({ diagnostics }: { diagnostics?: ProjectRunContext['diagnostics'] }) {
  const context = diagnostics?.toolContext;
  if (!context?.breakdown) return null;
  const { breakdown, estimatedTokens, originalTokens, inputTokens } = context;
  const originalLimit = diagnostics?.inputTokens;
  return (
    <details className="context-usage">
      <summary>输入明细 · 估算</summary>
      <dl className="kv compact-kv">
        {categories.map(([key, label]) => (
          <div key={key}>
            <dt>{label}</dt>
            <dd><progress aria-label={label + '占输入预算'} value={breakdown[key]} max={inputTokens} />
              {breakdown[key].toLocaleString()}</dd>
          </div>
        ))}
      </dl>
      {originalTokens != null && originalTokens > estimatedTokens && (
        <p>压缩前 {originalTokens.toLocaleString()} → {estimatedTokens.toLocaleString()} Tokens</p>
      )}
      {originalLimit != null && originalLimit > inputTokens && (
        <p>上游拒绝后缩减 · {originalLimit.toLocaleString()} → {inputTokens.toLocaleString()}</p>
      )}
    </details>
  );
}

export function formatRunDuration(durationMs?: number | null) {
  if (!Number.isFinite(durationMs)) return '';
  const value = Number(durationMs);
  if (value < 1000) return `${Math.round(value)} ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)} s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

export function formatUsageTokens(usage?: Record<string, unknown> | null) {
  if (!usage) return null;
  const readNumber = (...keys: string[]) => {
    for (const key of keys) {
      const value = usage[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return null;
  };
  const input = readNumber('inputTokens', 'prompt_tokens', 'input_tokens', 'promptTokenCount');
  const output = readNumber('outputTokens', 'completion_tokens', 'output_tokens', 'candidatesTokenCount');
  const total = readNumber('totalTokens', 'total_tokens', 'totalTokenCount');
  if (input === null && output === null && total === null) return null;
  return { input, output, total };
}

function stepDetail(step: ProjectRunStep) {
  const args = step.args ?? {};
  if (step.action === 'shell.exec' && args.command) return `$ ${args.command}`;
  if (step.action?.startsWith('fs.') && args.path) {
    return String(args.path);
  }
  if (step.action === 'mcp.call') {
    return `${args.server || ''}/${args.tool || ''}`;
  }
  return '';
}

function StepStatus({ step }: { step: ProjectRunStep }) {
  if (step.status === 'running') return <em className="is-running">执行中</em>;
  if (step.status === 'failed') return <em className="is-failed">失败</em>;
  if (step.status === 'canceled') return <em className="is-canceled">已停止</em>;
  return <em>完成{step.durationMs ? ` · ${formatRunDuration(step.durationMs)}` : ''}</em>;
}

export function ProjectRunTrace({ run, live = false, compact = false }: {
  run: ProjectRunRecord; live?: boolean; compact?: boolean
}) {
  const [expanded, setExpanded] = useState(false);
  const steps = run.steps ?? [];
  const last = steps.at(-1);
  const progress = live && craftProgress(run);
  const action = last?.type === 'tool' && last.status === 'running' ? last.label : '';
  const count = run.toolRounds ?? 0;
  if (!last && !run.stepCount && !run.reasoning && !run.context?.restored?.length) return null;
  if (!compact) return <TraceDetails run={run} />;
  return (
    <div className="trace-disclosure">
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon name="activity" size={16} />
        <span>{progress ? <>第 {progress.batch} 批{action && ` · ${action}`}</>
          : live ? last?.label || '准备请求' : '执行记录'}</span>
        <small>{progress ? `工具 ${progress.used} / ${progress.max} 轮`
          : count > 0 ? `${count} 次工具调用` : '模型请求'}{run.durationMs != null && ` · ${formatRunDuration(run.durationMs)}`}</small>
        <Icon name="next" size={14} />
      </button>
      {expanded && <TraceDetails run={run} />}
    </div>
  );
}

type ToolStepProps = { trace: ProjectTraceRef; step: ProjectRunStep };

function ToolStepDetails({ trace, step }: ToolStepProps) {
  const { data, error, refetch, isLoading } = useQuery({
    queryKey: ['project-step', trace, step.id, step.status],
    queryFn: () => getIpc().projectChat.step(trace, step.id),
    staleTime: Infinity, gcTime: 0, retry: false
  });
  if (isLoading) return <span role="status">读取中…</span>;
  if (error) return <p role="alert">{error.message} <button onClick={() => void refetch()}>重试</button></p>;
  if (!data) return null;
  const detail = stepDetail(data);
  return <>
    {detail && <code className="project-step-detail">{detail}</code>}
    {data.outputPreview && <p className="project-step-output">{data.outputPreview}</p>}
    {data.error && <p className="project-step-error">{data.error}</p>}
    {data.observation && <div className="project-step-observation"><pre>{JSON.stringify(data.observation, null, 2)}</pre></div>}
  </>;
}

const ToolStep = memo(function ToolStep({ trace, step }: ToolStepProps) {
  const [open, setOpen] = useState(false);
  const active = useMatch('/projects');
  return (
    <details className="project-tool-step" open={open && Boolean(active)} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="project-step-head">
        <b>{step.label}{step.round != null && ` · ${step.round}`}</b>
        <StepStatus step={step} />
      </summary>
      {open && active && <ToolStepDetails trace={trace} step={step} />}
    </details>
  );
});

function TraceDetails({ run }: { run: ProjectRunRecord }) {
  const [visible, setVisible] = useState(10);
  const trace = useMemo(() => ({
    conversationId: run.conversationId, assistantMessageId: run.assistantMessageId, runId: run.id
  }), [run.conversationId, run.assistantMessageId, run.id]);
  const history = useQuery({
    queryKey: ['project-steps', trace],
    queryFn: () => getIpc().projectChat.steps(trace),
    enabled: Boolean(run.stepCount), staleTime: Infinity, gcTime: 30_000, retry: false
  });
  const steps = run.stepCount ? history.data ?? [] : run.steps;
  const context = run.context?.diagnostics?.toolContext;
  const restored = run.context?.restored ?? [];
  const reasoning = run.reasoning?.trim();
  const progress = craftProgress(run);
  return (
    <div className="project-run-trace">
      {context && progress && (
        <div className="craft-progress">
          <div><span>第 {progress.batch} 批</span>
            <b>工具预算 {progress.used} / {progress.max} 轮</b>
          </div>
          <progress aria-label="已用工具轮数" value={progress.used} max={progress.max} />
          {progress.stop && <span>{progress.stop} · 工具已停止</span>}
          <span>预计输入 {context.estimatedTokens.toLocaleString()} / {context.inputTokens.toLocaleString()} Tokens</span>
          {context.summarizedRounds > 0 && <span>已摘要 {context.summarizedRounds} 轮{context.compactCheckpoint && ' · 已合并重复路径'}</span>}
          {context.latestCompressed && <span>最近结果已压缩</span>}
        </div>
      )}
      {restored.length > 0 && (
        <details className="project-step-observation">
          <summary>检查点恢复前的 {restored.length} 轮记录</summary>
          {restored.map(item => (
            <div key={item.round} className="project-step-detail">
              {item.round}. {item.action} {item.path} · {({ completed: '成功', failed: '失败', unknown: '结果未知', invalid: '未执行' })[item.status]}
              {item.exitCode != null && ` · 退出码 ${item.exitCode}`}
              {item.validation && ` · ${JSON.stringify(item.validation)}`}
            </div>
          ))}
        </details>
      )}
      {reasoning && (
        <details className="project-reasoning">
          <summary>模型返回的推理摘要</summary>
          <pre>{reasoning}</pre>
        </details>
      )}

      {history.error && <p role="alert">{history.error.message} <button onClick={() => void history.refetch()}>重试</button></p>}
      {steps.length > 0 && (
        <div className="project-step-list">
          {steps.slice(-visible).reverse().map(step => (
            <div key={step.id} className={`project-step ${step.type} ${step.status}`}>
              <i />
              <div className="project-step-body">
                {step.type === 'tool' ? <ToolStep trace={trace} step={step} /> : (
                  <div className="project-step-head">
                    <b>{step.label}</b>
                    <StepStatus step={step} />
                  </div>
                )}
              </div>
            </div>
          ))}
          {steps.length > visible && (
            <button className="full-width-secondary" onClick={() => setVisible(n => n + 20)}>
              查看更早步骤 · 还有 {steps.length - visible} 步
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ProjectArtifactList({ conversationId, artifacts, emptyHint, selected }: {
  conversationId: string; artifacts: ProjectArtifact[]; emptyHint: string;
  selected: Pick<ProjectArtifact, 'type' | 'path'> | null;
}) {
  const ipc = getIpc();
  const [failure, setFailure] = useState('');
  const selectedCard = useRef<HTMLElement>(null);
  const match = selected && artifacts.find(item => item.type === selected.type && item.path === selected.path);
  useLayoutEffect(() => {
    selectedCard.current?.scrollIntoView({ block: 'center' });
  }, [match, selected]);
  const show = async (item: ProjectArtifact, open: boolean) => {
    setFailure('');
    try {
      await ipc.workspaces.artifact({ conversationId, artifactId: item.id, expectedPath: item.path, open });
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : '文件无法打开');
    }
  };
  if (!artifacts.length) {
    return (
      <div className="artifact-empty">
        <b>暂无文件产物</b>
        <span>{emptyHint}</span>
      </div>
    );
  }

  return (
    <div className="project-artifact-list">
      {failure && <p role="alert" className="project-run-error">{failure}</p>}
      {artifacts.map(item => (
        <article key={item.type + item.path} className={`artifact-card ${item.type}`}
          ref={item === match ? selectedCard : undefined} aria-current={item === match || undefined}>
          <span className="artifact-icon">{item.type === 'directory' ? 'DIR' : 'FILE'}</span>
          <div className="artifact-main">
            <b title={item.path}>{item.name}</b>
            <small title={item.path}>{item.path}</small>
            <span>
              {item.type === 'directory' ? '目录' : '文件'}
              {item.size !== null && item.size !== undefined ? ` · ${(item.size / 1024).toFixed(1)} KB` : ''}
            </span>
          </div>
          <div className="artifact-actions">
            <button type="button" onClick={() => void show(item, true)}>打开</button>
            <button type="button" onClick={() => void show(item, false)}>定位</button>
          </div>
        </article>
      ))}
    </div>
  );
}

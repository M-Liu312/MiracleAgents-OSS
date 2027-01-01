import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import type { TeamRun, TeamStep } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { Modal } from '../../shared/ui/ActionDialog';
import { StatusPill } from '../../shared/ui/Card';
import { Icon } from '../../shared/ui/Icon';
import { MarkdownText } from '../../shared/ui/MarkdownText';
import { traceGoals } from './GoalTrace';
import { VerifiedFiles } from './StepEvidence';
import { stepStatusLabel } from './stepOutcome';
import './TeamDelivery.css';

function verifiedStep(step: TeamStep) {
  return step.status === 'completed' && step.verification?.status === 'passed';
}

function DeliveryDialog({ run, close, openStep }: {
  run: TeamRun; close: () => void; openStep: (index: number) => void;
}) {
  const answer = useQuery({
    queryKey: ['team-delivery', run.groupId, run.id, run.finalMessageId],
    queryFn: () => getIpc().team.delivery(run.groupId, run.id),
    retry: false, gcTime: 0
  });
  const partial = run.status === 'partial';
  const goals = traceGoals(run.goal, run.plan, run.steps);
  // 子任务只为父步骤提供依据，不单列为交付成果。
  const roots = run.steps.filter(step => step.parentIndex == null).sort((a, b) => a.index - b.index);
  const files = new Set(roots.filter(verifiedStep).flatMap(step => step.verification?.verifiedFiles ?? []));
  const checks = roots.reduce((sum, step) => sum + (step.verification?.exitCodes?.length ?? 0), 0);
  const totals = [files.size && `${files.size} 个文件`, checks && `${checks} 项检查`].filter(Boolean).join(' · ');
  return createPortal(
    <Modal className="team-editor team-delivery" aria-labelledby="delivery-title" dismiss={close}>
      <header>
        <h2 id="delivery-title">交付成果</h2>
        <StatusPill tone={partial ? 'warning' : 'success'}>{partial ? '部分交付' : '已交付'}</StatusPill>
        <span className="delivery-goal" title={run.goal}>{run.goal}</span>
        <button type="button" aria-label="关闭" onClick={close}><Icon name="close" size={16} /></button>
      </header>
      <div className="delivery-body">
        <section className="delivery-answer" aria-label="最终答复" tabIndex={0}>
          {partial && run.error && !answer.data?.includes(run.error) && <p className="delivery-warning">{run.error}</p>}
          {answer.isPending ? <span role="status">正在读取答复…</span>
            : answer.isError ? <button type="button" onClick={() => void answer.refetch()}>重新读取答复</button>
            : answer.data ? <MarkdownText content={answer.data} />
            : <p role="status">原答复已不可用</p>}
        </section>
        <section className="delivery-evidence" aria-label="交付明细" tabIndex={0}>
          <h3>交付明细{totals && <span>{totals}</span>}</h3>
          {roots.length === 0 && <span>暂无步骤记录</span>}
          {roots.map(step => {
            const check = step.verification;
            const verified = verifiedStep(step);
            const assigned = goals.filter(item => item.step === step);
            const issue = step.error || (!verified && check?.reason);
            return <div className="delivery-step" key={step.index}>
              <button type="button" className="delivery-step-link" onClick={() => openStep(step.index)}>
                <span>{step.index + 1} · {step.task}</span>
                <Icon name="chevron" size={14} />
              </button>
              <span className="delivery-state" data-status={verified ? 'passed' : step.status}>
                {verified ? '验收通过' : stepStatusLabel(step, run.steps)}
              </span>
              {assigned.map(item => <p key={item.id}>目标 {item.id} · {item.label}
                {item.source && item.source.trim() !== step.task.trim() && `　${item.source}`}
              </p>)}
              {issue && <p className="delivery-warning">{issue}</p>}
              {verified && <VerifiedFiles step={step} runId={run.id} />}
              {check?.exitCodes?.map((code, i) => <p key={i} className={code === 0 ? '' : 'delivery-warning'}>
                检查 {i + 1} · {code == null ? '未核实' : `退出码 ${code}`}
              </p>)}
            </div>;
          })}
        </section>
      </div>
    </Modal>, document.body
  );
}

export function DeliveryButton({ run, onOpenStep }: {
  run: TeamRun; onOpenStep: (runId: string, index: number, button: HTMLButtonElement) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  if (run.status !== 'completed' && run.status !== 'partial') return null;
  return <>
    <button type="button" className="team-run-link delivery-trigger" ref={trigger} aria-haspopup="dialog"
      onClick={() => setOpen(true)}>查看成果</button>
    {open && <DeliveryDialog run={run} close={() => setOpen(false)} openStep={index => {
      setOpen(false);
      if (trigger.current) onOpenStep(run.id, index, trigger.current);
    }} />}
  </>;
}

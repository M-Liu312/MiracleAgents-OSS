import { useEffect, useState } from 'react';
import { Modal } from '../../shared/ui/ActionDialog';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { TEAM_KEY } from './teamEvents';
import type { TeamDecisionPreview, TeamRun } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { Icon } from '../../shared/ui/Icon';
import './TeamEditor.css';
import './DecisionPreview.css';

const groups = { direct: '直接使用', downstream: '关联下游', other: '未发现关联' };
const routes = { plan: '依赖', consult: '咨询', file: '读取文件' };
const operations = { 'fs.write': '写入文件', 'fs.mkdir': '创建目录', 'shell.exec': '执行命令', 'mcp.call': 'MCP 调用' };

type EditMode = 'preview' | 'edit' | 'saving';

function DecisionDetails({ run, id, mode, setMode, onClose }: {
  run: TeamRun; id: number; mode: EditMode; setMode: (mode: EditMode) => void; onClose: () => void;
}) {
  const client = useQueryClient();
  const [preview, setPreview] = useState<TeamDecisionPreview>();
  const [failed, setFailed] = useState(false);
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let current = true;
    getIpc().team.previewDecision(run.id, id).then(result => {
      if (current) setPreview(result);
    }, () => {
      if (current) setFailed(true);
    });
    return () => { current = false; };
  }, [run.id, id]);
  if (failed) return <p role="alert">无法读取决定，请核对任务状态和系统账户。</p>;
  if (!preview) return <p role="status">正在读取…</p>;
  const saving = mode === 'saving';
  const save = async () => {
    setMode('saving');
    setError('');
    try {
      await getIpc().team.reviseDecision({ runId: run.id, id, checkpointKey: preview.checkpointKey, answer: answer.trim() });
    } catch (err) {
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : '保存失败');
      setMode('edit');
      return;
    }
    await client.invalidateQueries({ queryKey: TEAM_KEY });
    onClose();
  };
  return (
    <>
      <section className="decision-answer">
        <h3>{preview.subject && <><bdi>{preview.subject}</bdi> · </>}{preview.question}</h3>
        {mode === 'preview' ? (
          <div className="decision-value">
            <p>{preview.answer}</p>
            {!preview.blocked && <button type="button" onClick={() => {
              setAnswer(preview.answer); setError(''); setMode('edit');
            }}>修改</button>}
          </div>
        ) : (
          <div className="decision-edit">
            <div role="group" aria-label="原有选项">
              {preview.options.map(option => (
                <button type="button" key={option} disabled={saving} aria-pressed={answer === option}
                  onClick={() => setAnswer(option)}>{option}</button>
              ))}
            </div>
            <textarea autoFocus aria-label="修订回答" maxLength={1600} rows={2} value={answer}
              disabled={saving} onChange={event => setAnswer(event.target.value)} />
            <div className="decision-value">
              <small>{preview.redoCount ? `继续后重做 ${preview.redoCount} 步` : '继续后应用'}
                {preview.fileCount > 0 && ` · 核对 ${preview.fileCount} 个文件`}
                {Boolean(preview.refreshCount) && ` · 更新 ${preview.refreshCount} 项依据`}</small>
              <button type="button" disabled={saving} onClick={() => setMode('preview')}>取消</button>
              <button type="button" className="primary" onClick={save}
                disabled={saving || !answer.trim() || answer.trim() === preview.answer}>{saving ? '保存中…' : '保存修订'}</button>
            </div>
            {error && <div role="alert">{error}</div>}
          </div>
        )}
        {preview.blocked && <small>{preview.blocked}</small>}
        {preview.version > 1 && mode === 'preview' && <small>第 {preview.version} 版</small>}
      </section>
      {Object.entries(groups).map(([kind, label]) => {
        const rows = preview.steps.filter(item => item.kind === kind);
        if (!rows.length) return null;
        return (
          <section key={kind} aria-label={label}>
            <h3>{label} · {rows.length}</h3>
            <ul>
              {rows.map(({ index, via, from, effects }) => {
                const step = run.steps[index];
                const origin = index === preview.stepIndex ? '首次确认' : '复用';
                const route = via && from !== undefined ? `${routes[via]} · 步骤 ${from + 1}` : '';
                return (
                  <li key={index}>
                    <b>{index + 1}</b>
                    <div>
                      {step.task}
                      {effects.length > 0 && <small>{effects.map(key => operations[key]).join('、')} · 变更前核实</small>}
                    </div>
                    <span>{step.revision && step.status === 'queued' ? '待修订'
                      : kind === 'direct' ? origin : route || (step.status === 'completed' ? '已完成' : '未开始')}</span>
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </>
  );
}

function PreviewDialog({ run, ids, onClose }: { run: TeamRun; ids: number[]; onClose: () => void }) {
  const [id, setId] = useState(ids[0]);
  const [mode, setMode] = useState<EditMode>('preview');
  return createPortal(
    <Modal className="team-editor decision-preview" aria-labelledby="decision-title"
      dismiss={() => {
        if (mode === 'edit') setMode('preview');
        if (mode === 'preview') onClose();
      }}>
      <header>
        <h2 id="decision-title">决定影响范围</h2>
        {ids.length > 1 && (
          <select value={id} disabled={mode !== 'preview'} onChange={event => setId(Number(event.target.value))} aria-label="选择决定">
            {ids.map(value => <option key={value} value={value}>决定 {value}</option>)}
          </select>
        )}
        <button type="button" aria-label="关闭" disabled={mode === 'saving'} onClick={onClose}><Icon name="close" size={16} /></button>
      </header>
      <div className="decision-body" key={id} aria-live="polite">
        <DecisionDetails run={run} id={id} mode={mode} setMode={setMode} onClose={onClose} />
      </div>
    </Modal>, document.body
  );
}

export function DecisionPreview({ run }: { run: TeamRun }) {
  const [open, setOpen] = useState(false);
  const ids = run.steps.flatMap(step => step.toolCalls?.flatMap(call =>
    call.action === 'user.ask' && call.status === 'completed' && call.decisionId && call.reusedFrom === undefined
      ? [call.decisionId] : []) ?? []).sort((a, b) => a - b);
  if (!ids.length) return null;
  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>查看决定</button>
      {open && <PreviewDialog run={run} ids={ids} onClose={() => setOpen(false)} />}
    </>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { Modal } from '../../shared/ui/ActionDialog';
import { getIpc } from '../../shared/ipc';
import type { PermissionQueueSnapshot, PermissionRequest } from '../../../../preload/types';

type Draft = { selected: number | null; text: string };
type Reply = { choice: number } | { answer: string } | { replies: Array<{ id: string; choice?: number; answer?: string }> };

function TeamOrigin({ context }: Pick<PermissionRequest, 'context'>) {
  return (
    <>
      <bdi>{context.groupName || context.groupId}</bdi> · <strong><bdi>{context.agentName || context.agentId}</bdi></strong>
      {context.stepIndex != null && ` · 步骤 ${context.stepIndex + 1}`}
    </>
  );
}

function QuestionField({ request, draft, grouped, busy, titleId, change }: {
  request: PermissionRequest; draft: Draft; grouped: boolean; busy: boolean; titleId: string;
  change: (value: Draft) => void;
}) {
  const custom = useRef<HTMLTextAreaElement>(null);
  const { selected, text } = draft;
  return (
    <section>
      <header>
        <p>{request.context.groupId && <><TeamOrigin context={request.context} /> · </>}
          {request.title || (request.context.agentId ? `任务提问 · ${request.context.agentId}` : '任务提问')}</p>
        <h2 id={titleId}>{request.subject && <><bdi>{request.subject}</bdi> · </>}{request.reason}</h2>
      </header>
      <fieldset disabled={busy} aria-labelledby={titleId}>
        {request.options?.map((option, index) => (
          <label key={index}>
            <input type="radio" name={request.id} checked={selected === index}
              onChange={() => change({ selected: index, text })} />
            <span>{option}{request.presentation?.descriptions?.[index] &&
              <small className="question-detail">{request.presentation.descriptions[index]}</small>}</span>
            {index === 0 && !request.presentation?.descriptions && <small>推荐</small>}
          </label>
        ))}
        {request.presentation?.allowOther !== false && <label>
          <input type="radio" name={request.id} checked={selected === -1}
            onChange={() => { change({ selected: -1, text }); custom.current?.focus(); }} />
          <span>其他</span>
        </label>}
        {request.presentation?.allowOther !== false && (!grouped || selected === -1) && (
          <textarea ref={custom} rows={2} maxLength={1600} aria-label="自定义回答" placeholder="填写你的想法"
            value={text} autoFocus={grouped} onFocus={() => change({ selected: -1, text })}
            onChange={event => change({ selected: -1, text: event.target.value })} />
        )}
      </fieldset>
    </section>
  );
}

function QuestionDialog({ requests, busy, error, syncFailed, refresh, submit }: {
  requests: PermissionRequest[];
  busy: boolean;
  error?: string;
  syncFailed: boolean;
  refresh: () => Promise<void>;
  submit: (approved: boolean, reply?: Reply) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const grouped = requests.length > 1;
  const items = requests.map(request => {
    const draft = drafts[request.id] ?? { selected: grouped || request.presentation?.explicit ? null : 0, text: '' };
    const reply = draft.selected !== null && draft.selected >= 0 ? { choice: draft.selected } : { answer: draft.text.trim() };
    return { request, draft, reply };
  });
  const disabled = busy || syncFailed || items.some(({ reply }) => reply.answer === '');
  const send = (approved: boolean) => {
    if (!grouped) return submit(approved, approved ? items[0].reply : undefined);
    submit(approved, { replies: items.map(({ request, reply }) => ({ id: request.id, ...(approved && reply) })) });
  };
  return (
    <Modal className="permission-modal task-question" aria-labelledby={grouped ? 'question-group' : 'question-title'}
      dismiss={() => { if (!busy) send(false); }}>
      <form onSubmit={event => {
        event.preventDefault();
        if (!disabled) send(true);
      }}>
        {grouped && <h2 id="question-group" aria-live="polite">团队提问 · {items.length}</h2>}
        <div className={grouped ? 'question-list' : undefined}>
          {items.map(({ request, draft }, index) => (
            <QuestionField key={request.id} request={request} draft={draft} busy={busy} grouped={grouped}
              titleId={index ? 'question-title-' + index : 'question-title'}
              change={value => setDrafts(current => ({ ...current, [request.id]: value }))} />
          ))}
        </div>
        {error && <p role="alert">{error}</p>}
        {syncFailed && <button type="button" onClick={() => void refresh()}>重试同步</button>}
        <footer>
          <button type="button" disabled={busy} onClick={() => send(false)}>{grouped ? '取消回答' : '取消任务'}</button>
          <button className="primary" disabled={disabled} type="submit">继续</button>
        </footer>
      </form>
    </Modal>
  );
}

const operationLabel: Record<string, string> = {
  read: '读取',
  list: '浏览',
  write: '写入',
  mkdir: '创建文件夹',
  delete: '删除',
  execute: '执行命令',
  mcp_call: '调用 MCP 工具'
};

function WritePreview({ preview }: { preview: NonNullable<PermissionRequest['preview']> }) {
  return (
    <section className="write-preview" aria-label="文件改动">
      <header><strong>{preview.block ? '替换区间' : '文件改动'}</strong>
        <span>{preview.before.toLocaleString()} → {preview.after.toLocaleString()} 字节</span></header>
      {preview.hidden ? <p>敏感内容已隐藏</p> : preview.rows?.length ? (
        <div tabIndex={0} role="region" aria-label="逐行差异">
          {preview.rows.map(row => (
            <div key={row.sign + row.line} data-change={row.sign}>
              <span>{row.line}</span><b>{row.sign}</b><code dir="ltr">{row.text}</code><small>{row.ending}</small>
            </div>
          ))}
        </div>
      ) : !preview.truncated && <p>内容相同</p>}
      {preview.truncated && <p>改动较长，未完整展示</p>}
    </section>
  );
}

export function PermissionRequestDialog() {
  const ipc = getIpc();
  const [latest, setQueue] = useState<PermissionQueueSnapshot>({ revision: -1, requests: [] });
  const [inFlight, setInFlight] = useState<PermissionQueueSnapshot | null>(null);
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const [syncFailed, setSyncFailed] = useState(false);
  const lock = useRef(false);
  const applySnapshot = useCallback((next: PermissionQueueSnapshot) => {
   setQueue(current => next.revision > current.revision ? next : current);
   setSyncFailed(false);
  }, []);

  const refresh = useCallback(async () => {
   try {
   applySnapshot(await ipc.permissions.pending());
   } catch {
   setSyncFailed(true);
   }
  }, [ipc, applySnapshot]);

  useEffect(() => {
   let active = true;
   const unsubscribe = ipc.permissions.onPendingChanged(next => {
   if (active) applySnapshot(next);
   });
   const onFocus = () => { void refresh(); };
   onFocus();
   window.addEventListener('focus', onFocus);
   return () => {
   active = false;
   unsubscribe();
   window.removeEventListener('focus', onFocus);
   };
  }, [ipc, refresh, applySnapshot]);

  // 主进程可能先推送下一位成员的请求。提交完成后再切换，确保新弹窗能聚焦拒绝按钮。
  const queue = inFlight ?? latest;
  const submitting = inFlight !== null;
  const request = queue.requests[0];
  if (!request) return syncFailed ? (
   <div role="alert" className="permission-request-meta">
   审批队列同步失败。
   <button onClick={() => void refresh()}>重试同步</button>
   </div>
  ) : null;

  const resolve = async (approved: boolean, remember: 'once' | 'run' | 'session' = 'once', reply?: Reply) => {
   if (lock.current || (approved && syncFailed)) return;
   lock.current = true;
   setInFlight(queue);
   setFailure(null);
   const id = request.id;
   try {
   const result = await ipc.permissions.resolve(id, request.kind === 'question' ? { approved, ...reply } : {
   approved,
   remember,
   rootPath: request.suggestedRoot,
   sessionScope: 'tool'
   });
   if (!result.ok) setFailure({ id, message: result.error || '审批请求已失效。' });
   } catch {
   setFailure({ id, message: '提交状态未知，请先核对审批队列。' });
   } finally {
   await refresh();
   lock.current = false;
   setInFlight(null);
   }
  };

  if (request.kind === 'question') return (
    <QuestionDialog key={request.id} requests={queue.requests.slice(0, queue.questionCount ?? 1)} busy={submitting}
      error={failure?.id === request.id ? failure.message : undefined} syncFailed={syncFailed}
      refresh={refresh} submit={(approved, reply) => void resolve(approved, 'once', reply)} />
  );

  const title = request.kind === 'command'
    ? '命令执行确认'
    : request.kind === 'mcp'
      ? 'MCP 工具调用确认'
      : '文件访问确认';
  const badge = request.kind === 'command'
    ? (request.risk === 'high' ? '高风险命令' : request.risk === 'network' ? '网络/依赖操作' : '命令')
    : request.kind === 'mcp'
      ? (request.mcp?.destructive ? '可能变更外部状态' : 'MCP')
      : (request.risk === 'high' ? '高风险操作 · ' : '') + (operationLabel[request.operation] || request.operation);
  const sessionLabel = request.sessionLabel
    || (request.kind === 'command' ? '记住相同命令' : '记住此文件夹');
  const runLabel = request.runLabel || '本次运行允许';
  const canRun = request.allowRun === true && Boolean(request.context.runId);

  return (
    <Modal key={request.id} className="permission-modal" aria-labelledby="permission-dialog-title" initialFocus=".danger-button"
      aria-describedby={request.context.groupId ? 'permission-origin' : undefined}
      aria-busy={submitting} dismiss={() => { if (!submitting) void resolve(false); }}>
        <header>
          <div>
            <h2 id="permission-dialog-title">{title}</h2>
            {request.context.groupId && <p id="permission-origin"><TeamOrigin context={request.context} /></p>}
            {queue.requests.length > 1 && <p aria-live="polite">待确认 1 / {queue.requests.length}</p>}
            <p>{request.reason}</p>
          </div>
        </header>

        <div className="permission-request-path">
          <span className={request.risk === 'high' || request.mcp?.destructive ? 'danger-badge' : ''}>{badge}</span>
          {request.kind === 'command' ? (
            <>
              <code title={request.command || request.targetPath}>{request.command || request.targetPath}</code>
              {request.cwd && <small>工作目录：{request.cwd}</small>}
            </>
          ) : request.kind === 'mcp' ? (
            <>
              <code>{request.targetPath}</code>
              {request.mcp?.argumentsPreview && (
                <pre className="permission-args">{request.mcp.argumentsPreview}</pre>
              )}
            </>
          ) : (
            <code title={request.targetPath}>{request.targetPath}</code>
          )}
        </div>

        {request.preview && <WritePreview preview={request.preview} />}
        {request.context.agentId && !request.context.groupId && (
          <div className="permission-request-meta">发起成员：{request.context.agentId}</div>
        )}
        {canRun && (
          <div className="permission-run-hint">
            本次运行的授权仅限同类常规操作。任务结束后失效，高风险操作仍需逐次确认。
          </div>
        )}

        {failure?.id === request.id && <p role="alert">{failure.message}</p>}
        {syncFailed && (
         <p role="alert">
         审批队列同步失败。
         <button disabled={submitting} onClick={() => void refresh()}>重试同步</button>
         </p>
        )}
        <footer>
         <button disabled={submitting} className="danger-button" onClick={() => void resolve(false)}>拒绝</button>
         <div className="spacer" />
         <button disabled={submitting || syncFailed} className="primary" onClick={() => void resolve(true, 'once')}>仅本次允许</button>
         {request.allowSession !== false && (
         <button disabled={submitting || syncFailed} title={sessionLabel} onClick={() => void resolve(true, 'session')}>
         {sessionLabel}
         </button>
         )}
         {canRun && (
         <button disabled={submitting || syncFailed} onClick={() => void resolve(true, 'run')}>
         {runLabel}
         </button>
         )}
        </footer>
    </Modal>
  );
}

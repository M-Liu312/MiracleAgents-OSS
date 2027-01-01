import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import type { ProjectRunRecord, ProjectTracePatch, ProjectWait } from '../../../../preload/types';

export const CONVERSATIONS_KEY = ['project-conversations'] as const;

export interface ProjectStream {
  requestId: string;
  conversationId: string;
  projectId: string;
  content: string;
  restoring: boolean;
  generating: boolean;
  wait: ProjectWait | null;
  run?: ProjectRunRecord;
}

function applyTrace(run: ProjectRunRecord, patch: ProjectTracePatch): ProjectRunRecord {
  const { offset, steps, diagnostics, artifact, ...counts } = patch;
  let artifacts = run.artifacts;
  if (artifact) {
    const index = artifacts.findIndex(item => item.id === artifact.id);
    artifacts = artifacts.slice();
    artifacts[index < 0 ? artifacts.length : index] = artifact;
  }
  return {
    ...run, ...counts, artifacts,
    context: diagnostics ? { ...run.context, diagnostics } : run.context,
    steps: [...run.steps.slice(0, offset), ...steps]
  };
}

export function useProjectStream() {
  const queryClient = useQueryClient();
  const pending = useRef<ProjectStream | null>(null);
  const frame = useRef<number | null>(null);
  const [streaming, setStreaming] = useState<ProjectStream | null>(null);

  function begin(requestId: string, conversationId: string, projectId: string, restoring: boolean) {
    pending.current = { requestId, conversationId, projectId, content: '', restoring, generating: false, wait: null };
    setStreaming(pending.current);
  }

  function finish() {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
    pending.current = null;
    setStreaming(null);
  }

  useEffect(() => {
    const unsubscribe = getIpc().projectChat.onEvent(event => {
      const current = pending.current;
      if (!current || current.requestId !== event.requestId || current.conversationId !== event.conversationId) return;
      if (event.type === 'started') {
        void queryClient.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
        return;
      }
      if (event.type === 'done' || event.type === 'error' || event.type === 'canceled') {
        finish();
        return;
      }
      // 逐条合并增量，按帧绘制。等待状态只属于当前回复，不进入历史记录。
      if (event.type === 'run-ready') {
        if (current.run) return;
        pending.current = { ...current, run: event.run, restoring: false };
      } else if (!current.run || !('assistantMessageId' in event) || current.run.assistantMessageId !== event.assistantMessageId) {
        return;
      } else if (event.type === 'wait-changed') {
        pending.current = { ...current, wait: event.wait, generating: false };
      } else if (event.type === 'delta') {
        const content = event.replace ? event.delta : current.content + event.delta;
        pending.current = { ...current, content, generating: Boolean(content) };
      } else if (event.type === 'reasoning') {
        const reasoning = event.replace ? event.delta : (current.run.reasoning || '') + event.delta;
        pending.current = { ...current, generating: Boolean(reasoning), run: { ...current.run, reasoning } };
      } else if ('patch' in event) {
        pending.current = { ...current, generating: false, run: applyTrace(current.run, event.patch) };
      } else return;
      if (frame.current !== null) return;
      frame.current = requestAnimationFrame(() => {
        frame.current = null;
        setStreaming(pending.current);
      });
    });
    return () => {
      unsubscribe();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, [queryClient]);

  return { streaming, begin, finish };
}

import { useState } from 'react';
import { createStore, type StoreApi } from 'zustand';
import type { AttachmentDraft, AttachmentProgress } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';

interface Draft {
  items: AttachmentDraft[];
  requestId?: string;
  progress?: StoreApi<AttachmentProgress | null>;
  canceling?: boolean;
  cancelFailed?: boolean;
}

export function useAttachmentDraft(key: string, conversationId?: string) {
  const api = getIpc().attachments;
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const getAttachmentDraft = (target: string): Draft => drafts[target] ?? { items: [] };
  const draft = getAttachmentDraft(key);

  function setAttachments(items: AttachmentDraft[], target = key) {
    setDrafts(previous => ({ ...previous, [target]: { ...previous[target], items } }));
  }

  function forgetAttachments(target: string) {
    setDrafts(previous => {
      const next = { ...previous };
      delete next[target];
      return next;
    });
  }

  async function pick(kind: 'image' | 'file') {
    if (draft.requestId) return;
    const requestId = crypto.randomUUID();
    const remaining = 12 - draft.items.filter(item => item.relativePath).length;
    const progress = createStore<AttachmentProgress | null>(() => null);
    setDrafts(previous => ({ ...previous, [key]: { items: draft.items, requestId, progress } }));

    // 异步完成时只更新发起导入的草稿，保留导入期间的移除和选段操作。
    const update = (change: (current: Draft) => Draft) => setDrafts(previous =>
      previous[key]?.requestId === requestId ? { ...previous, [key]: change(previous[key]) } : previous);
    const unsubscribe = api.onProgress(event => {
      if (event.requestId === requestId) progress.setState(event, true);
    });
    try {
      const picked = await api.pick(kind, { requestId, conversationId, remaining });
      update(current => ({ items: [...current.items, ...picked] }));
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : '选择附件失败';
      update(current => ({ items: [...current.items, { id: requestId, kind: 'error', name: '导入失败', error }] }));
    } finally {
      unsubscribe();
    }
  }

  async function cancel() {
    const { requestId } = draft;
    if (!requestId || draft.canceling) return;
    const setCanceling = (canceling: boolean) => setDrafts(previous => previous[key]?.requestId === requestId
      ? { ...previous, [key]: { ...previous[key], canceling, cancelFailed: !canceling } } : previous);
    setCanceling(true);
    try {
      if (!await api.cancel(requestId)) setCanceling(false);
    } catch {
      setCanceling(false);
    }
  }

  return {
    attachments: draft.items, getAttachmentDraft, setAttachments, forgetAttachments,
    picking: Boolean(draft.requestId), progress: draft.progress, canceling: draft.canceling, cancelFailed: draft.cancelFailed, pick, cancel
  };
}

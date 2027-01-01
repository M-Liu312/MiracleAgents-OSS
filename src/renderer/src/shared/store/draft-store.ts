import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface DraftState {
  drafts: Record<string, string>;
  setDraft: (draftKey: string, text: string) => void;
  clearDraft: (draftKey: string) => void;
}

/**
 * 项目会话沿用裸 conversationId 作为 key；团队会话使用带前缀的 key，
 * 避免不同业务实体的 ID 碰撞，并保证切换工作群/成员线程后草稿仍可恢复。
 */
export const draftKeys = {
  project: (conversationId: string) => conversationId,
  projectNew: (projectId = 'default') => projectId === 'default' ? '__project_new__' : '__project_new__:' + projectId,
  teamMain: (groupId: string) => `team-main:${groupId}`,
  teamLimit: (groupId: string) => `team-limit:${groupId}`,
  teamThread: (threadKey: string) => `team-thread:${threadKey}`
} as const;

export const useDraftStore = create<DraftState>()(
  persist(
    set => ({
      drafts: {},
      setDraft: (draftKey, text) =>
        set(state => ({ drafts: { ...state.drafts, [draftKey]: text } })),
      clearDraft: draftKey =>
        set(state => {
          const drafts = { ...state.drafts };
          delete drafts[draftKey];
          return { drafts };
        })
    }),
    { name: 'ma-ng-project-drafts-v1', version: 1 }
  )
);

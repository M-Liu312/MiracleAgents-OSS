import { useState } from 'react';

// 每个工作群分别记住用户主动选择的状态，默认状态由当前任务决定。
export function useTeamSection(groupId: string | undefined, name: 'members' | 'progress' | 'sidebar', initial: boolean) {
  const key = groupId && 'ma.team.section.' + name + '.' + groupId;
  const [choice, setChoice] = useState<boolean | null>(() => {
    if (!key) return null;
    try {
      const saved = localStorage.getItem(key);
      return saved === null ? null : saved === 'open';
    } catch { return null; }
  });
  function setOpen(open: boolean) {
    setChoice(open);
    if (!key) return;
    try { localStorage.setItem(key, open ? 'open' : 'closed'); }
    catch { /* 存储不可用时仍可切换。 */ }
  }
  return [choice ?? initial, setOpen] as const;
}

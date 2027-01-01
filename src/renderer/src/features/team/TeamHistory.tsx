import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { TeamHistoryStats, TeamMessage, TeamMessagePage } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { readHistoryStart } from '../../shared/hooks/useStickToBottom';

export type HistoryItem = { message: TeamMessage; durationLabel: string };

export function useTeamHistory(groupId: string, threadKey: string | null, stats: TeamHistoryStats | undefined,
  storageKey: string, visible: boolean) {
  const queryKey = useMemo(() => ['team-messages', groupId, threadKey, stats?.count, stats?.lastId] as const,
    [groupId, threadKey, stats?.count, stats?.lastId]);
  const query = useQuery({
    queryKey,
    enabled: visible && Boolean(stats?.count),
    queryFn: () => getIpc().team.messages(groupId, threadKey, { firstId: readHistoryStart(storageKey) }),
    placeholderData: (previous, query) => stats?.count && query?.queryKey[1] === groupId
      && query.queryKey[2] === threadKey ? previous : undefined,
    staleTime: Infinity,
    gcTime: 30_000,
    retry: false
  });
  const failure = query.error && <div role="alert" className="empty-mini">
    <span>{query.error.message}</span>
    <button onClick={() => void query.refetch()}>重新读取</button>
  </div>;
  return { page: query.data, queryKey, failure };
}

export const TeamHistory = memo(function TeamHistory({ items, storageKey, renderItem, page, queryKey }: {
  items: HistoryItem[];
  storageKey: string;
  page: TeamMessagePage;
  queryKey: ReturnType<typeof useTeamHistory>['queryKey'];
  renderItem: (item: HistoryItem) => ReactNode;
}) {
  const queryClient = useQueryClient();
  const [firstId, setFirstId] = useState(() => readHistoryStart(storageKey) ?? items.at(-page.pageSize)?.message.id);
  const saved = firstId ? items.findIndex(item => item.message.id === firstId) : -1;
  const hidden = saved >= 0 ? saved : Math.max(0, items.length - page.pageSize);
  const earlier = page.earlier + hidden;
  const anchor = useRef<{ scroll: HTMLElement; row: HTMLElement; top: number } | null>(null);
  function remember(button: HTMLButtonElement) {
    const scroll = button.closest<HTMLElement>('[data-position-key]');
    const row = scroll?.querySelector<HTMLElement>('[data-message-id]');
    if (scroll && row) anchor.current = { scroll, row, top: row.getBoundingClientRect().top };
  }
  const load = useMutation({
    gcTime: 0,
    mutationFn: ({ all, source }: { button: HTMLButtonElement; all: boolean; source: TeamMessagePage }) =>
      getIpc().team.messages(queryKey[1], queryKey[2], { beforeId: source.messages[0].id, all }),
    onSuccess: (previous, { button, source }) => {
      if (!button.isConnected || queryClient.getQueryData(queryKey) !== source) return;
      if (previous.earlier + previous.messages.length !== page.earlier) {
        void queryClient.invalidateQueries({ queryKey });
        return;
      }
      remember(button);
      queryClient.setQueryData<TeamMessagePage>(queryKey, {
        ...previous, messages: [...previous.messages, ...page.messages]
      });
      setFirstId(previous.messages[0]?.id);
    }
  });
  function reveal(button: HTMLButtonElement, all: boolean) {
    if (page.earlier && (all || hidden < page.pageSize)) {
      load.mutate({ button, all, source: page });
      return;
    }
    remember(button);
    setFirstId(items[all ? 0 : Math.max(0, hidden - page.pageSize)].message.id);
  }

  useLayoutEffect(() => {
    const saved = anchor.current;
    if (!saved) return;
    saved.scroll.scrollTop += saved.row.getBoundingClientRect().top - saved.top;
    anchor.current = null;
  }, [earlier]);

  return <>
    {earlier > 0 && (
      <div className="history-earlier">
        <button type="button" disabled={load.isPending} onClick={event => reveal(event.currentTarget, false)}>
          加载更早的 {Math.min(earlier, page.pageSize)} 条
        </button>
        {earlier > page.pageSize && <button type="button" disabled={load.isPending} onClick={event => reveal(event.currentTarget, true)}>
          显示全部 {page.earlier + items.length} 条
        </button>}
        {load.error && <span role="alert">{load.error.message}</span>}
      </div>
    )}
    {items.slice(hidden).map(renderItem)}
  </>;
});

import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { ProjectArtifactHit, ProjectConversation } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { Icon } from '../../shared/ui/Icon';
import { CONVERSATIONS_KEY } from './useProjectStream';

interface Props {
  scope: string;
  keyword: string;
  conversations: ProjectConversation[];
  selected: ProjectArtifactHit | null;
  onSelect: (item: ProjectArtifactHit) => void;
}

export function ArtifactResults({ scope, keyword, conversations, selected, onSelect }: Props) {
  const titles = useMemo(() => new Map(conversations.map(item => [item.id, item.title])), [conversations]);
  const result = useInfiniteQuery({
    queryKey: [...CONVERSATIONS_KEY, 'artifacts', scope, keyword],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => getIpc().projectChat.artifacts(keyword, scope || undefined, pageParam),
    getNextPageParam: page => page.nextOffset,
    gcTime: 0,
    retry: false
  });

  if (result.isPending) return <div className="empty-mini" role="status">正在查找…</div>;
  if (result.isError && !result.isFetchNextPageError) {
    return <button onClick={() => void result.refetch()}>读取失败，点击重试</button>;
  }
  const items = result.data.pages.flatMap(page => page.items).filter(item => titles.has(item.conversationId));
  if (!items.length && !result.hasNextPage) {
    return <div className="empty-mini"><b>{keyword ? '没有匹配产物' : '暂无产物'}</b></div>;
  }
  return (
    <>
      {items.map(item => {
        const current = selected?.conversationId === item.conversationId &&
          selected.type === item.type && selected.path === item.path;
        return (
          <div className={current ? 'task-row selected' : 'task-row'} key={item.conversationId + ':' + item.type + ':' + item.path}>
            <button className="task-link" title={item.path} aria-current={current || undefined} onClick={() => onSelect(item)}>
              <Icon name={item.type === 'file' ? 'file' : 'folder'} size={17} />
              <span><b>{item.name}</b><small>{titles.get(item.conversationId)}</small></span>
            </button>
          </div>
        );
      })}
      {result.hasNextPage && <button disabled={result.isFetching} onClick={() => void result.fetchNextPage()}>
        {result.isFetchNextPageError ? '重试' : '显示更多'}
      </button>}
    </>
  );
}

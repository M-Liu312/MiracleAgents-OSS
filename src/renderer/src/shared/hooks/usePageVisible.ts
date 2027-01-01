import { useSyncExternalStore } from 'react';
import { useMatch } from 'react-router-dom';

function subscribe(notify: () => void) {
  document.addEventListener('visibilitychange', notify);
  return () => document.removeEventListener('visibilitychange', notify);
}

const windowVisible = () => !document.hidden;

// 缓存页面保留草稿，只让前台页面驱动轮询和计时。
export function usePageVisible(path: string) {
  const active = useMatch(path);
  const visible = useSyncExternalStore(subscribe, windowVisible);
  return Boolean(active) && visible;
}

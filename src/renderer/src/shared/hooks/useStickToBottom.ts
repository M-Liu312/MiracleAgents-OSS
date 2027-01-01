import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

const SCROLL_POSITIONS_KEY = 'ma-ng-scroll-positions-v1';
const MAX_PERSISTED_POSITIONS = 160;
const RESTORE_WINDOW_MS = 1200;

type ScrollPositionMap = Record<string, number | { top: number; firstId: string }>;

type StickToBottomOptions = {
  /** 持久化和恢复位置使用的唯一键；不传时使用 resetKey。 */
  storageKey?: string | null;
  /** 是否在组件切换/卸载后保留滚动位置，默认 true。 */
  persistPosition?: boolean;
};

function readPositions(): ScrollPositionMap {
  try {
    const raw = window.localStorage.getItem(SCROLL_POSITIONS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed as ScrollPositionMap : {};
  } catch {
    return {};
  }
}

export function readHistoryStart(key: string) {
  const saved = readPositions()[key];
  return typeof saved === 'object' ? saved?.firstId : undefined;
}

function writePositions(positions: ScrollPositionMap) {
  try {
    const keys = Object.keys(positions);
    const trimmed = keys.length > MAX_PERSISTED_POSITIONS
      ? Object.fromEntries(keys.slice(-MAX_PERSISTED_POSITIONS).map(key => [key, positions[key]]))
      : positions;
    window.localStorage.setItem(SCROLL_POSITIONS_KEY, JSON.stringify(trimmed));
  } catch {
    // 隐私模式或存储满时不影响聊天滚动。
  }
}

function distanceFromBottom(element: HTMLElement) {
  return element.scrollHeight - element.scrollTop - element.clientHeight;
}

function savePosition(key: string | null, element: HTMLElement | null) {
  // 卸载后的容器尺寸为零，不能据此判断已回到底部。
  if (!key || !element?.isConnected || !element.clientHeight || (element.dataset.positionKey && element.dataset.positionKey !== key)) return;
  const positions = readPositions();
  const top = Math.max(0, Math.round(element.scrollTop));
  const firstId = element.dataset.positionKey
    ? element.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId
    : undefined;
  if (firstId && distanceFromBottom(element) <= 2) {
    if (!(key in positions)) return;
    delete positions[key];
  } else {
    positions[key] = firstId ? { top, firstId } : top;
  }
  writePositions(positions);
}

/**
 * 仅在用户当前贴近底部时跟随新内容。
 * 用户向上翻阅历史时保持滚动位置；切换会话、主导航或离开页面后恢复到上次位置。
 */
export function useStickToBottom<T extends HTMLElement = HTMLDivElement>(
  deps: unknown[],
  resetKey?: unknown,
  threshold = 96,
  options: StickToBottomOptions = {}
) {
  const { persistPosition = true } = options;
  const storageKey = options.storageKey === undefined
    ? (resetKey === null || resetKey === undefined ? null : String(resetKey))
    : options.storageKey;

  const containerRef = useRef<T | null>(null);
  const [containerElement, setContainerElement] = useState<T | null>(null);
  const [activationTick, setActivationTick] = useState(0);
  const stickToBottomRef = useRef(true);
  const restoringRef = useRef(false);
  const interruptRestoreRef = useRef<(() => void) | null>(null);
  const storageKeyRef = useRef<string | null>(storageKey);
  const saveFrameRef = useRef<number | null>(null);

  storageKeyRef.current = storageKey;

  const setContainer = useCallback((element: T | null) => {
    const previous = containerRef.current;
    if (!element && previous && persistPosition) {
      savePosition(previous.dataset.positionKey ?? storageKeyRef.current, previous);
    }
    containerRef.current = element;
    setContainerElement(current => (current === element ? current : element));
  }, [persistPosition]);

  const schedulePersistPosition = useCallback(() => {
    if (saveFrameRef.current !== null) window.cancelAnimationFrame(saveFrameRef.current);
    saveFrameRef.current = window.requestAnimationFrame(() => {
      saveFrameRef.current = null;
      savePosition(storageKeyRef.current, containerRef.current);
    });
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const element = containerRef.current;
    if (!element) return;
    interruptRestoreRef.current?.();
    stickToBottomRef.current = true;
    const reduceMotion = behavior === 'smooth' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollTo({ top: element.scrollHeight, behavior: reduceMotion ? 'auto' : behavior });
    schedulePersistPosition();
  }, [schedulePersistPosition]);

  const handleScroll = useCallback(() => {
    const element = containerRef.current;
    if (!element) return;
    // 恢复历史位置时产生的 scroll 事件不能把“正在阅读历史”误判为贴底。
    if (!restoringRef.current) {
      stickToBottomRef.current = distanceFromBottom(element) <= threshold;
    }
    schedulePersistPosition();
  }, [threshold, schedulePersistPosition]);

  // 主导航保活层仅切换 aria-hidden/visibility，不会卸载 DOM。重新显示时主动校正一次，
  // 防止隐藏期间消息高度变化或浏览器滚动锚定把阅读位置带到顶部。
  useEffect(() => {
    if (!containerElement) return undefined;
    const layer = containerElement.closest<HTMLElement>('.route-layer, .tab-layer');
    if (!layer) return undefined;

    const isLayerVisible = () => {
      if (layer.hidden || layer.getAttribute('aria-hidden') === 'true') return false;
      const style = window.getComputedStyle(layer);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };

    let visible = isLayerVisible();
    const observer = new MutationObserver(() => {
      const nextVisible = isLayerVisible();
      if (nextVisible === visible) return;

      if (nextVisible) {
        setActivationTick(value => value + 1);
      } else {
        savePosition(storageKeyRef.current, containerElement);
      }
      visible = nextVisible;
    });

    observer.observe(layer, {
      attributes: true,
      attributeFilter: ['aria-hidden', 'class', 'hidden', 'style']
    });
    return () => observer.disconnect();
  }, [containerElement]);

  // 切换会话/工作群、主导航或从运行记录返回时，在绘制前恢复该会话自己的位置。
  // 依赖 containerElement：条件渲染导致滚动 DOM 被卸载并重新挂载时，也要重新恢复。
  useLayoutEffect(() => {
    const element = containerElement;
    if (!element) return undefined;

    const position = storageKey && persistPosition ? readPositions()[storageKey] : undefined;
    const saved = typeof position === 'number' ? position : position?.top;
    const hasSavedPosition = Number.isFinite(saved) && (saved as number) >= 0;
    let frame = 0;
    let timeout = 0;
    let cancelled = false;
    let userInterrupted = false;
    let finished = false;
    let lastScrollHeight = -1;
    let stableFrames = 0;
    const startedAt = performance.now();

    stickToBottomRef.current = !hasSavedPosition;
    restoringRef.current = hasSavedPosition;

    const finish = (stick: boolean) => {
      if (finished) return;
      finished = true;
      restoringRef.current = false;
      stickToBottomRef.current = stick;
      window.clearTimeout(timeout);
      window.cancelAnimationFrame(frame);
    };

    const restore = () => {
      if (cancelled || userInterrupted || finished) return;

      const maxScrollTop = Math.max(0, element.scrollHeight - element.clientHeight);

      if (!hasSavedPosition) {
        element.scrollTop = maxScrollTop;
        finish(true);
        schedulePersistPosition();
        return;
      }

      const savedTop = saved as number;
      // 切走前本来就在底部附近时，恢复期间继续跟随尚未完成布局的新内容。
      const followBottom = maxScrollTop - savedTop <= threshold;
      const target = followBottom ? maxScrollTop : Math.min(savedTop, maxScrollTop);
      element.scrollTop = target;

      const scrollHeight = element.scrollHeight;
      stableFrames = scrollHeight === lastScrollHeight ? stableFrames + 1 : 0;
      lastScrollHeight = scrollHeight;

      const reachedTarget = Math.abs(element.scrollTop - target) <= 2;
      const layoutSettled = stableFrames >= 4;
      const expired = performance.now() - startedAt > RESTORE_WINDOW_MS;

      if ((reachedTarget && layoutSettled) || expired) {
        if (followBottom) element.scrollTop = element.scrollHeight;
        const stick = distanceFromBottom(element) <= threshold;
        finish(stick);
        schedulePersistPosition();
        return;
      }

      frame = window.requestAnimationFrame(restore);
    };

    frame = window.requestAnimationFrame(restore);
    timeout = window.setTimeout(() => {
      window.cancelAnimationFrame(frame);
      restore();
      // 即使 Markdown/字体布局持续变化，也不能无限拦截用户滚动。
      if (!finished) finish(distanceFromBottom(element) <= threshold);
    }, RESTORE_WINDOW_MS + 160);

    const interruptRestore = () => {
      userInterrupted = true;
      restoringRef.current = false;
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timeout);
    };

    interruptRestoreRef.current = interruptRestore;
    const handlePageHide = () => savePosition(storageKey, element);
    element.addEventListener('wheel', interruptRestore, { passive: true });
    element.addEventListener('touchmove', interruptRestore, { passive: true });
    element.addEventListener('pointerdown', interruptRestore, { passive: true });
    element.addEventListener('keydown', interruptRestore);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      cancelled = true;
      interruptRestore();
      interruptRestoreRef.current = null;
      if (saveFrameRef.current !== null) {
        window.cancelAnimationFrame(saveFrameRef.current);
        saveFrameRef.current = null;
      }
      element.removeEventListener('wheel', interruptRestore);
      element.removeEventListener('touchmove', interruptRestore);
      element.removeEventListener('pointerdown', interruptRestore);
      element.removeEventListener('keydown', interruptRestore);
      window.removeEventListener('pagehide', handlePageHide);
      if (persistPosition) savePosition(storageKey, element);
    };
  }, [
    containerElement,
    activationTick,
    storageKey,
    threshold,
    persistPosition,
    schedulePersistPosition
  ]);

  useEffect(() => {
    if (restoringRef.current || !stickToBottomRef.current) return undefined;
    const frame = window.requestAnimationFrame(() => {
      if (!restoringRef.current && stickToBottomRef.current) scrollToBottom('auto');
    });
    return () => window.cancelAnimationFrame(frame);
    // 调用方按消息、流式文本和运行状态等具体内容传入依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return {
    containerRef: setContainer,
    handleScroll,
    scrollToBottom,
    isSticking: () => stickToBottomRef.current
  };
}

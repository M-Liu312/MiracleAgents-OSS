import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { NavLink, useLocation, useNavigate, useOutlet } from 'react-router-dom';
import { management, preferences, QuickAccess, SettingsDock, work } from './Navigation';
import { getStoredThemePreference, persistThemePreference, watchSystemTheme } from '../shared/theme';
import { PermissionRequestDialog } from '../features/permissions/PermissionRequestDialog';
import { ActionDialog } from '../shared/ui/ActionDialog';
import { Icon, MiracleMark } from '../shared/ui/Icon';
import { useLiquidGlass } from '../shared/hooks/useLiquidGlass';
import { moveButtonFocus } from '../shared/lib/keyboard';
import { ColumnResizer, useResizablePanels } from '../shared/ui/ResizablePanels';

function DockGroup({ items, label }: { items: typeof work | typeof management; label: string }) {
  const { pathname } = useLocation();
  const selected = items.findIndex(item => item.to === pathname);
  const selection = useLiquidGlass<HTMLSpanElement>(selected >= 0);
  return (
    <nav className="dock-items" aria-label={label}>
      {selected >= 0 && <span className="dock-selection" ref={selection} aria-hidden="true"
        style={{ '--row': selected } as CSSProperties} />}
      {items.map(item => (
        <NavLink key={item.to} to={item.to} aria-label={item.label}
          aria-keyshortcuts={item.to === '/settings' ? 'Control+, Meta+,' : undefined}
          className={({ isActive }) => `dock-item ${isActive ? 'active' : ''}`} title={item.label}>
          <Icon name={item.icon} />
          <span className="dock-label">{item.label}</span>
        </NavLink>
      ))}
    </nav>
  );
}

export interface ProjectLayout {
  historyHost: HTMLDivElement | null;
  createHost: HTMLDivElement | null;
  panels: ReturnType<typeof useResizablePanels>;
}

function KeepAliveOutlet(layout: ProjectLayout) {
  const location = useLocation();
  const outlet = useOutlet(layout);
  const cacheRef = useRef(new Map<string, ReactNode>());
  const lastFocus = useRef<HTMLElement | null>(null);
  const settings = preferences.some(item => item.path === location.pathname);
  const previous = useRef(location.pathname);
  useLayoutEffect(() => {
    const from = previous.current;
    previous.current = location.pathname;
    if (from === location.pathname) return;
    const fromSettings = preferences.some(item => item.path === from);
    if (!settings && !fromSettings) lastFocus.current = null;
    if (location.state?.section || document.querySelector('dialog[open], [aria-modal="true"]')) return;
    if (settings && !fromSettings) {
      document.querySelector<HTMLElement>('.preferences-dock [aria-current="page"]')?.focus();
    } else if (!settings && fromSettings) {
      const active = document.querySelector('.route-layer.active');
      if (active?.contains(lastFocus.current)) lastFocus.current?.focus({ preventScroll: true });
      if (!active?.contains(document.activeElement)) {
        const fallback = active?.querySelector<HTMLElement>('.team-view-switch [aria-pressed=true], .task-composer textarea, #bot-prompt');
        (fallback ?? document.querySelector<HTMLElement>('.dock-items .dock-item.active'))?.focus();
      }
    }
  }, [location.pathname, location.state, settings]);

  // 只缓存实际业务页面；根路径和旧运行记录重定向不需要保留空层。
  const isRedirectRoute = location.pathname === '/' || location.pathname === '/runs';
  if (outlet && !isRedirectRoute) {
    cacheRef.current.set(location.pathname, outlet);
  }

  const cachedOutlet = cacheRef.current.get(location.pathname);

  return (
    <main className="app-content" onFocusCapture={event => {
      const target = event.target;
      if (!settings && target.closest('.route-layer.active') && !target.closest('dialog')) lastFocus.current = target;
    }}>
      {[...cacheRef.current.entries()].map(([path, node]) => {
        const active = path === location.pathname;
        return (
          <div
            key={path}
            className={active ? 'route-layer active' : 'route-layer'}
            aria-hidden={!active}
          >
            {node}
          </div>
        );
      })}
      {!cachedOutlet && outlet && (
        <div className="route-layer active" data-transient-route={location.pathname}>
          {outlet}
        </div>
      )}
    </main>
  );
}

function useDockPreference(key: string) {
  const [collapsed, setCollapsed] = useState<boolean | undefined>(() => {
    try {
      const value = localStorage.getItem(key);
      return value === 'compact' ? true : value === 'expanded' ? false : undefined;
    } catch {
      return undefined;
    }
  });
  function update(compact: boolean) {
    setCollapsed(compact);
    try {
      localStorage.setItem(key, compact ? 'compact' : 'expanded');
    } catch {
      // 存储不可用时仍允许在当前窗口切换。
    }
  }
  return [collapsed, update] as const;
}

export function AppShell() {
  const { pathname } = useLocation();
  const projects = pathname === '/projects';
  const currentWork = work.find(item => item.to === pathname);
  const origin = useRef<typeof work[number]>(work[0]);
  if (currentWork) origin.current = currentWork;
  const settings = preferences.some(item => item.path === pathname);
  const navigate = useNavigate();
  const [quick, setQuick] = useState(false);
  const [createHost, setCreateHost] = useState<HTMLDivElement | null>(null);
  const [historyHost, setHistoryHost] = useState<HTMLDivElement | null>(null);
  const [viewport, setViewport] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = () => setViewport(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const panels = useResizablePanels('ma.panel-widths.projects', [
    { initial: 264, min: 224, max: Math.min(420, Math.max(224, Math.floor(viewport * .26))) },
    { initial: 332, min: 286, max: Math.min(420, Math.max(286, Math.floor(viewport * .30))) }
  ]);
  const [tasksCollapsed, setTasksCollapsed] = useDockPreference('ma.dock.tasks');
  const [otherCollapsed, setOtherCollapsed] = useDockPreference('ma.dock.other');
  const compact = projects ? tasksCollapsed ?? false : otherCollapsed ?? viewport <= 1320;
  const setCompact = projects ? setTasksCollapsed : setOtherCollapsed;
  const toggleTitle = compact ? '展开侧栏' : '收起侧栏';
  const modifier = navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl';

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || document.querySelector('dialog[open], [aria-modal="true"]')) return;
      switch (event.key.toLowerCase()) {
        case 'k': setQuick(true); break;
        case ',': navigate('/settings', { state: { section: 'general' } }); break;
        default: return;
      }
      event.preventDefault();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [navigate]);

  useEffect(() => watchSystemTheme(() => {
    if (getStoredThemePreference() === 'system') {
      persistThemePreference('system');
    }
  }), []);

  return (
    <div className="app-shell" data-projects={projects} data-compact={!settings && compact} style={panels.panelStyle}>
      <aside className="dock" aria-label="工作区侧栏" hidden={settings}
        onKeyDown={event => { moveButtonFocus(event, '.dock-items .dock-item', 'vertical'); }}>
        <div className="dock-brand">
          <MiracleMark size={23} />
          <strong>MiracleAgents</strong>
          <button aria-label={toggleTitle} title={toggleTitle} aria-expanded={!compact} onClick={() => setCompact(!compact)}>
            <Icon name="sidebar" size={19} />
          </button>
        </div>
        <div className="dock-actions">
          <button className="dock-quick" aria-label="快速访问" aria-keyshortcuts="Control+k Meta+k"
            title={`快速访问 (${modifier} K)`} aria-haspopup="dialog" onClick={() => setQuick(true)}>
            <Icon name="search" size={17} /><span className="dock-label">快速访问</span><kbd>{modifier} K</kbd>
          </button>
          <div ref={setCreateHost} hidden={!projects} />
        </div>
        <DockGroup label="工作" items={work} />
        <div id="task-history" hidden={!projects || compact} ref={setHistoryHost} />
        <DockGroup label="管理" items={management} />
        {projects && !compact && <ColumnResizer side="left" panels={panels} label="任务侧栏宽度" />}
      </aside>
      {settings && <SettingsDock origin={origin.current} />}
      <KeepAliveOutlet historyHost={historyHost} createHost={createHost} panels={panels} />
      {quick && <QuickAccess close={() => setQuick(false)} expand={() => setTasksCollapsed(false)} />}
      <PermissionRequestDialog />
      <ActionDialog />
    </div>
  );
}

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { moveButtonFocus } from '../shared/lib/keyboard';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Icon, type IconName } from '../shared/ui/Icon';
import { Modal } from '../shared/ui/ActionDialog';

export const work = [
  { to: '/projects', label: '对话', icon: 'tasks' },
  { to: '/team', label: '团队协作', icon: 'team' },
  { to: '/bots', label: '自动化', icon: 'bot' }
] as const;

export const management = [
  { to: '/settings', label: '设置', icon: 'settings' }
] as const;

const pages = [...work, ...management];
type Page = typeof pages[number]['to'] | '/models' | '/capabilities';

export const preferences = [
  { path: '/settings', section: 'general', label: '通用', keywords: '主题 外观 数据 窗口 缩放 拼写 系统 通知 深色 浅色', icon: 'settings', group: '偏好' },
  { path: '/settings', section: 'permissions', label: '权限与安全', keywords: '沙箱 文件 授权 命令 MCP CLI', icon: 'shield', group: '偏好' },
  { path: '/capabilities', section: 'memory', label: '长期记忆', keywords: 'memory 个性化', icon: 'tasks', group: '偏好' },
  { path: '/models', section: 'providers', label: '模型连接', keywords: '模型中心 供应商 密钥 api key 通道 上下文', icon: 'model', group: '模型' },
  { path: '/models', section: 'billing', label: '用量与预算', keywords: '价格 费用 计费 缓存 token', icon: 'activity', group: '模型' },
  { path: '/capabilities', section: 'skills', label: '技能', keywords: 'skills 导入 能力中心', icon: 'grid', group: '扩展' },
  { path: '/capabilities', section: 'tools', label: 'MCP 服务', keywords: '浏览器 工具 连接', icon: 'craft', group: '扩展' },
  { path: '/capabilities', section: 'discover', label: '发现扩展', keywords: '插件 开源 市场 skills plugins mcp cli', icon: 'search', group: '扩展' }
] as const;

const destinations: { path: Page; section: string; label: string; keywords: string; icon: IconName }[] = [
  { path: '/projects', section: 'tasks', label: '搜索任务与消息', keywords: '任务空间 项目 历史 对话', icon: 'search' },
  { path: '/projects', section: 'artifacts', label: '项目产物', keywords: '文件 路径', icon: 'file' },
  { path: '/projects', section: 'pending', label: '待处理任务', keywords: '恢复 继续 检查点', icon: 'plan' },
  { path: '/team', section: 'chat', label: '团队协作', keywords: '成员 专家 工作群 agent', icon: 'team' },
  { path: '/team', section: 'runs', label: '团队运行监控', keywords: '团队运行记录 费用 进度 流程图 甘特图 交付 成果 验收', icon: 'activity' },
  { path: '/bots', section: 'bots', label: '自动化', keywords: '定时 Bot 自动跟进', icon: 'bot' },
  ...preferences
];

function pageLabel(path: Page) {
  return work.find(item => item.to === path)?.label ?? '设置';
}

export function SettingsDock({ origin }: { origin: typeof work[number] }) {
  const { pathname, state } = useLocation();
  const current = preferences.find(item => item.path === pathname && item.section === state?.section)
    ?? preferences.find(item => item.path === pathname && item.section !== 'memory');
  return (
    <aside className="dock preferences-dock" aria-label="设置导航">
      <Link className="settings-back" to={origin.to}><Icon name="chevron" size={16} />返回{origin.label}</Link>
      <nav aria-label="设置" onKeyDown={event => { moveButtonFocus(event, '.dock-item', 'vertical'); }}>
        {['偏好', '模型', '扩展'].map(group => (
          <section key={group}>
            <h2>{group}</h2>
            {preferences.filter(item => item.group === group).map(item => (
              <Link key={item.section} to={item.path} state={{ section: item.section }}
                data-section={item.section} aria-current={item === current ? 'page' : undefined}
                className={item === current ? 'dock-item active' : 'dock-item'}>
                <Icon name={item.icon} />{item.label}
              </Link>
            ))}
          </section>
        ))}
      </nav>
    </aside>
  );
}

export function usePageSection<T extends string>(path: Page, initial: T) {
  const { pathname, state, key } = useLocation();
  const [section, setSection] = useState<T>(() => destinations.some(item => item.path === path && item.section === state?.section)
    ? state.section : initial);
  const lastEntry = useRef<string>();
  useLayoutEffect(() => {
    if (pathname !== path || lastEntry.current === key) return;
    lastEntry.current = key;
    if (destinations.some(item => item.path === path && item.section === state?.section)) {
      setSection(state.section);
      const frame = requestAnimationFrame(() => {
        const active = document.querySelector('.route-layer.active');
        if (!active || active.contains(document.activeElement) || document.activeElement?.closest('.preferences-dock')) return;
        active.querySelector<HTMLElement>('.page-heading h1, .team-view-switch [aria-pressed=true]')?.focus({ preventScroll: true });
      });
      return () => cancelAnimationFrame(frame);
    } else if (path !== '/team') {
      setSection(initial);
    }
  }, [pathname, state, key, path, initial]);
  return [section, setSection] as const;
}

export function PreferencePage({ section, className, children }: {
  section: string; className: string; children: ReactNode;
}) {
  const { state } = useLocation();
  const navigate = useNavigate();
  const fromTools = state?.from === '/capabilities';
  const viewport = useRef<HTMLDivElement>(null);
  const offsets = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    if (viewport.current) viewport.current.scrollTop = offsets.current.get(section) ?? 0;
  }, [section]);
  return (
    <div className={`page-scroll ${className}`} ref={viewport}
      onScroll={event => offsets.current.set(section, event.currentTarget.scrollTop)}>
      <div className="page-heading">
        <div className="page-title">
          {fromTools && <button title="返回 MCP 服务" aria-label="返回 MCP 服务" onClick={() => navigate(-1)}>
            <Icon name="chevron" />
          </button>}
          <h1 tabIndex={-1}>{preferences.find(item => item.section === section)?.label}</h1>
        </div>
      </div>
      {children}
    </div>
  );
}

export function QuickAccess({ close, expand }: { close: () => void; expand: () => void }) {
  const navigate = useNavigate();
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const term = query.trim().toLowerCase();
  const words = term.split(/\s+/);
  const results = destinations.filter(item => {
    const text = `${pageLabel(item.path)}${item.label} ${item.keywords}`.toLowerCase();
    return words.every(word => text.includes(word));
  }).sort((a, b) => Number(b.label.toLowerCase().includes(term)) - Number(a.label.toLowerCase().includes(term)));
  const items = term ? [...results, { ...destinations[0], label: '在任务中搜索“' + query.trim() + '”' }] : results;

  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [index, term]);

  function open(at: number) {
    const { path, section } = items[at];
    close();
    if (path === '/projects') expand();
    navigate(path, { state: { section, query: at === results.length ? query.trim() : '' } });
    if (path === '/bots') requestAnimationFrame(() => document.getElementById('bot-prompt')?.focus());
  }

  return (
    <Modal className="quick-access" aria-label="快速访问" dismiss={close}
      onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <div className="quick-input">
        <Icon name="search" size={20} />
        <input type="search" placeholder="查找功能或搜索任务" aria-label="快速访问" role="combobox"
          aria-controls="quick-list" aria-expanded="true" aria-activedescendant={'jump-' + index}
          value={query} onChange={event => { setQuery(event.target.value); setIndex(0); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
            if (event.key === 'Enter') { event.preventDefault(); open(index); }
            if (!query && (event.key === 'Home' || event.key === 'End')) {
              event.preventDefault();
              setIndex(event.key === 'Home' ? 0 : items.length - 1);
            }
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setIndex((index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
            }
          }} />
        <button onClick={close} aria-label="关闭快速访问"><Icon name="close" size={16} /></button>
      </div>
      <div ref={list} id="quick-list" role="listbox" aria-label="目的地">
        {items.map((item, i) => (
          <div key={i} id={'jump-' + i} role="option" aria-selected={i === index} onClick={() => open(i)}>
            <Icon name={item.icon} /><span>{item.label}</span>
            {pageLabel(item.path) !== item.label && <small>{pageLabel(item.path)}</small>}
            {i === index && <kbd aria-hidden="true">↵</kbd>}
          </div>
        ))}
      </div>
    </Modal>
  );
}

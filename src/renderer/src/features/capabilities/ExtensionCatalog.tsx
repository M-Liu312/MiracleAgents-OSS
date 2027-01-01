import { useLayoutEffect, useState } from 'react';
import { switchSegment } from '../../shared/lib/keyboard';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from 'react-router-dom';
import { getIpc } from '../../shared/ipc';
import { Icon } from '../../shared/ui/Icon';
import type { CatalogKind } from '../../../../preload/types';

const catalogs = [
  { id: 'skills', label: '技能', source: 'OpenAI Skills', hint: '下载并检查后，可在技能页导入本地目录。' },
  { id: 'mcp', label: 'MCP', source: 'MCP Registry', hint: '公开目录前 100 项中的 stdio 服务。自行安装后到「MCP 服务」配置。' },
  { id: 'plugins', label: '插件', source: 'Claude Code Plugins', hint: '仅供查阅，暂不支持加载插件包。' },
  { id: 'cli', label: 'CLI', source: 'GitHub · CLI 热门项目', hint: '仅供查阅。已安装的命令行工具受命令权限约束。' }
] as const;

const directories: Record<CatalogKind, string> = {
  skills: 'https://github.com/openai/skills',
  plugins: 'https://github.com/anthropics/claude-plugins-official',
  mcp: 'https://registry.modelcontextprotocol.io/',
  cli: 'https://github.com/topics/cli'
};

export function ExtensionCatalog() {
  const [kind, setKind] = useState<CatalogKind>('skills');
  const [term, setTerm] = useState('');
  const [error, setError] = useState('');
  const location = useLocation();
  useLayoutEffect(() => {
    if (location.state?.section === 'discover' && location.state.kind === 'mcp') {
      setKind('mcp');
      setTerm('');
      setError('');
    }
  }, [location]);
  const ipc = getIpc();
  const catalog = catalogs.find(item => item.id === kind)!;
  const list = useQuery({
    queryKey: ['extension-catalog', kind],
    queryFn: () => ipc.catalog.list(kind),
    enabled: false,
    retry: false,
    networkMode: 'always',
    gcTime: 30 * 60_000
  });
  const filtered = list.data?.filter(item =>
    (item.name + ' ' + item.description).toLowerCase().includes(term.trim().toLowerCase()));
  async function open(url: string) {
    setError('');
    try {
      const result = await ipc.shell.openExternal(url);
      if (!result.ok) setError('无法打开来源。');
    } catch {
      setError('无法打开来源。');
    }
  }
  return (
    <section className="extension-browser">
      <div className="catalog-bar">
        <div className="segments" role="group" aria-label="扩展类型" onKeyDown={switchSegment}>
          {catalogs.map(item => (
            <button key={item.id} aria-pressed={item.id === kind} className={item.id === kind ? 'active' : ''}
              onClick={() => { setKind(item.id); setTerm(''); setError(''); }}>{item.label}</button>
          ))}
        </div>
        <button className="catalog-fetch" disabled={list.isFetching} onClick={() => void list.refetch()}>
          {list.isFetching ? '读取中…' : list.isError ? '重试' : list.data ? '刷新' : '获取目录'}
        </button>
      </div>
      <div className="catalog-source">
        <h2><button title="在浏览器中打开完整目录" onClick={() => void open(directories[kind])}>
          {catalog.source}<Icon name="arrow" size={16} />
        </button></h2>
        <p>{catalog.hint}</p>
        {(kind === 'skills' || kind === 'mcp') && (
          <Link to="/capabilities" state={{ section: kind === 'skills' ? 'skills' : 'tools' }}>
            {kind === 'skills' ? '管理技能' : '配置 MCP 服务'}<Icon name="chevron" size={14} />
          </Link>
        )}
      </div>
      {list.isError && <p role="alert">目录暂不可用，请检查网络或稍后重试。{list.data && '当前保留上次结果。'}</p>}
      {error && <p role="alert">{error}</p>}
      {filtered ? <>
        <input type="search" aria-label="筛选已获取的扩展" placeholder={`筛选目录 · ${list.data?.length} 项`}
          value={term} onChange={event => setTerm(event.target.value)} />
        <div className="catalog-list">
          {!filtered.length && <p role="status">{term ? '没有匹配项' : '目录中暂无可显示的项目'}</p>}
          {filtered.map(item => (
            <button key={item.url} title={item.url} onClick={() => void open(item.url)}>
              <span><b>{item.name}</b>{item.description && <small>{item.description}</small>}</span>
              <Icon name="arrow" />
            </button>
          ))}
        </div>
      </> : !list.isError && <p className="catalog-empty">按需读取公开目录，不会自动安装或运行。</p>}
    </section>
  );
}

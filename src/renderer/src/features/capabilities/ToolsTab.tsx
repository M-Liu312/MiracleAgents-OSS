import { useEffect, useMemo, useState } from 'react';
import { confirmAction } from '../../shared/ui/ActionDialog';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import { Card } from '../../shared/ui/Card';
import { AutoTextarea } from '../../shared/ui/AutoTextarea';

const statusLabels: Record<string, string> = {
  stopped: '未连接', starting: '连接中', ready: '已连接', error: '连接失败'
};

interface ServerForm {
  id?: string;
  name: string;
  description: string;
  command: string;
  argsText: string;
  envText: string;
  clearEnv: boolean;
  enabled: boolean;
  autoStart: boolean;
}

const emptyForm: ServerForm = {
  name: '',
  description: '',
  command: 'npx',
  argsText: '',
  envText: '',
  clearEnv: false,
  enabled: true,
  autoStart: false
};

export function ToolsTab() {
  const navigate = useNavigate();
  const ipc = getIpc();
  const qc = useQueryClient();
  const [form, setForm] = useState<ServerForm>(emptyForm);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [testMessage, setTestMessage] = useState('');

  const permissionsQuery = useQuery({
    queryKey: ['permissions'],
    queryFn: () => ipc.permissions.get()
  });
  const mcpQuery = useQuery({ queryKey: ['mcp-servers'], queryFn: () => ipc.mcp.list() });

  useEffect(() => {
    const unsubscribe = ipc.mcp.onEvent(() => {
      qc.invalidateQueries({ queryKey: ['mcp-servers'] });
    });
    return unsubscribe;
  }, [ipc, qc]);

  const servers = mcpQuery.data?.servers ?? [];
  const statuses = mcpQuery.data?.statuses ?? [];
  const tools = mcpQuery.data?.tools ?? [];
  const selected = useMemo(() => servers.find(item => item.id === selectedId) || null, [servers, selectedId]);

  useEffect(() => {
    if (!selected) return;
    setForm({
      id: selected.id,
      name: selected.name,
      description: selected.description || '',
      command: selected.command,
      argsText: (selected.args || []).join('\n'),
      envText: '',
      clearEnv: false,
      enabled: selected.enabled !== false,
      autoStart: selected.autoStart === true
    });
  }, [selected]);

  const invalidate = () => qc.invalidateQueries({ queryKey: ['mcp-servers'] });

  const saveMutation = useMutation({
    mutationFn: () => {
      const payload = {
        id: form.id,
        name: form.name.trim() || form.command,
        description: form.description.trim(),
        command: form.command.trim(),
        args: selected?.args?.join('\n') === form.argsText
          ? selected.args
          : form.argsText.split('\n').map(line => line.trim()).filter(Boolean),
        ...(form.clearEnv || form.envText.trim() ? { envText: form.envText } : {}),
        enabled: form.enabled,
        autoStart: form.autoStart
      };
      return ipc.mcp.save(payload);
    },
    onError: error => setTestMessage(error.message),
    onSuccess: server => {
      setForm(current => ({ ...current, envText: '', clearEnv: false }));
      setSelectedId(server.id || null);
      setTestMessage(server.enabled === false ? '已停用' : '已保存');
      invalidate();
    }
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => ipc.mcp.remove(id),
    onError: error => setTestMessage(error.message),
    onSuccess: () => {
      setTestMessage('');
      setSelectedId(null);
      setForm(emptyForm);
      invalidate();
    }
  });

  const startMutation = useMutation({
    mutationFn: (id: string) => ipc.mcp.start(id),
    onSuccess: () => { setTestMessage('连接成功，工具列表已更新。'); invalidate(); },
    onError: error => setTestMessage(`连接失败：${error.message}`)
  });
  const stopMutation = useMutation({
    mutationFn: (id: string) => ipc.mcp.stop(id),
    onSuccess: invalidate
  });
  const testMutation = useMutation({
    mutationFn: (id: string) => ipc.mcp.test(id),
    onSuccess: result => {
      setTestMessage(`连接成功，发现 ${Array.isArray(result.tools) ? result.tools.length : 0} 个工具。`);
      invalidate();
    },
    onError: error => setTestMessage(`测试失败：${error.message}`)
  });

  const fillBrowserTemplate = () => {
    setSelectedId(null);
    setForm({
      ...emptyForm,
      name: 'Playwright 浏览器',
      description: '通过官方 Playwright MCP 操作浏览器；点击、输入、跳转等动作会请求授权。',
      command: 'npx',
      argsText: '-y\n@playwright/mcp@latest'
    });
    setTestMessage('已填入模板，保存后即可连接。');
  };

  const statusOf = (id: string) => statuses.find(item => item.id === id);
  const toolCountFor = (id: string) => tools.filter(tool => tool.serverId === id).length;

  return (
    <div className="capability-grid tools-grid">
      <Card title="工具权限" action={<button onClick={() => navigate('/settings', {
        state: { section: 'permissions', from: '/capabilities' }
      })}>权限设置</button>}>
        <div className="capability-form">
          <div>{permissionsQuery.data
            ? permissionsQuery.data.level === 'auto' || permissionsQuery.data.mcpAccess === 'allow_readonly' ? '只读免确认，变更逐次确认' : '每次调用均需确认'
            : permissionsQuery.isError ? '权限读取失败' : '读取中…'}</div>
          <p className="tools-hint">连接会启动本机程序，仅连接可信服务。</p>
          <button className="discover-mcp" onClick={() => navigate('/capabilities', {
            state: { section: 'discover', kind: 'mcp' }
          })}>查找公开服务</button>
        </div>
      </Card>

      <Card
        className="mcp-editor"
        title={selectedId ? '编辑 MCP 服务' : '添加 MCP 服务'}
        action={<button onClick={fillBrowserTemplate}>浏览器模板</button>}
      >
        <div className="capability-form">
          <div className="form-grid">
            <label><span>名称</span><input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} placeholder="例如：Playwright 浏览器" /></label>
            <label><span>启动命令</span><input value={form.command} onChange={e => setForm({ ...form, command: e.target.value })} placeholder="npx" /></label>
          </div>
          <label><span>说明</span><input value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} /></label>
          <label><span>参数（每行一个）</span><AutoTextarea rows={4} value={form.argsText} onChange={e => setForm({ ...form, argsText: e.target.value })} placeholder={'-y\n@playwright/mcp@latest'} /></label>
          <label>
            <span>环境变量{selected?.envConfigured ? '（已加密，留空保留原值，输入后整组替换）' : '（加密保存，每行 KEY=VALUE）'}</span>
            <AutoTextarea rows={3} value={form.envText} disabled={form.clearEnv} spellCheck={false} autoComplete="off"
              onChange={e => setForm({ ...form, envText: e.target.value })} placeholder="BROWSER_PROFILE=..." />
          </label>
          {selected?.envConfigured && (
            <label className="checkbox-line">
              <input type="checkbox" checked={form.clearEnv} onChange={e => setForm({ ...form, envText: '', clearEnv: e.target.checked })} />
              <span>保存时清空全部环境变量</span>
            </label>
          )}
          {mcpQuery.data?.loadError && <p role="alert" className="form-message error">{mcpQuery.data.loadError}</p>}
          <div className="capability-actions">
            <label className="checkbox-line"><input type="checkbox" role="switch" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} /><span>启用</span></label>
            <label className="checkbox-line"><input type="checkbox" role="switch" checked={form.autoStart} onChange={e => setForm({ ...form, autoStart: e.target.checked })} /><span>启动应用时连接</span></label>
            <div className="spacer" />
            {selectedId && <button onClick={() => { setSelectedId(null); setForm(emptyForm); }}>新建</button>}
            {form.id && <button onClick={() => testMutation.mutate(form.id!)} disabled={selected?.enabled === false || testMutation.isPending}>连接测试</button>}
            <button className="primary" disabled={!form.command.trim() || saveMutation.isPending || Boolean(mcpQuery.data?.loadError)} onClick={() => saveMutation.mutate()}>保存</button>
          </div>
          {testMessage && <div className="tools-message">{testMessage}</div>}
        </div>
      </Card>

      <Card title={`已配置服务 · ${servers.length}`}>
        <div className="capability-list">
          {servers.length === 0 && <div className="capability-empty">暂无 MCP 服务</div>}
          {servers.map(server => {
            const status = statusOf(server.id!);
            return (
              <div key={server.id} className="mcp-item">
                <button type="button" className="capability-item" aria-pressed={selectedId === server.id} onClick={() => setSelectedId(server.id!)}>
                  <b>{server.name}</b>
                  <span>{server.enabled === false ? '已停用' : `${statusLabels[status?.status || 'stopped'] || status?.status} · ${toolCountFor(server.id!)} 个工具`}</span>
                  {status?.error && <small>{status.error}</small>}
                </button>
                <div className="mcp-item-actions">
                  {status?.status === 'ready' || status?.status === 'starting' ? (
                    <button onClick={() => stopMutation.mutate(server.id!)}>断开</button>
                  ) : (
                    <button className="primary" disabled={server.enabled === false} onClick={() => startMutation.mutate(server.id!)}>连接</button>
                  )}
                  <button className="danger-button" onClick={async () => {
                    if (await confirmAction({ title: `删除 MCP 服务「${server.name}」？` })) deleteMutation.mutate(server.id!);
                  }}>删除</button>
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      <Card title={`已发现工具 · ${tools.length}`}>
        <div className="mcp-tool-list">
          {tools.length === 0 && <div className="capability-empty">连接服务后查看工具</div>}
          {tools.map(tool => (
            <div key={`${tool.serverId}:${tool.name}`} className="mcp-tool-item">
              <div>
                <b>{tool.serverName} / {tool.name}</b>
                {tool.description && <p>{tool.description}</p>}
              </div>
              <span className={tool.destructive ? 'tool-risk high' : tool.readOnlyHint ? 'tool-risk read' : 'tool-risk'}>
                {tool.destructive ? '变更需确认' : tool.readOnlyHint ? '只读' : '需确认'}
              </span>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

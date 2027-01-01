import { useState } from 'react';
import { Icon } from '../../shared/ui/Icon';
import { moveButtonFocus } from '../../shared/lib/keyboard';
import { confirmAction, reportError } from '../../shared/ui/ActionDialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';
import { Card } from '../../shared/ui/Card';
import { OpenDirectoryButton } from '../../shared/ui/OpenDirectoryButton';
import type { CommandPolicy, FolderAccess, McpPolicy, PermissionLevel } from '../../../../preload/types';

const levelOptions: Array<{ value: PermissionLevel; title: string; hint: string }> = [
  { value: 'sandbox', title: '仅沙箱', hint: '只能写应用工作区和已授权目录' },
  { value: 'scoped', title: '按需授权', hint: '访问新位置时逐次确认' },
  { value: 'auto', title: '自动', hint: '项目内读写，风险操作单次确认' },
  { value: 'full', title: '完全访问', hint: '可读写各磁盘，受保护目录除外' }
];

export function PermissionSettingsCard() {
  const ipc = getIpc();
  const qc = useQueryClient();
  const permissionsQuery = useQuery({ queryKey: ['permissions'], queryFn: () => ipc.permissions.get() });
  const data = permissionsQuery.data;
  const [pathInput, setPathInput] = useState('');

  const invalidate = () => qc.invalidateQueries({ queryKey: ['permissions'] });
  const showMutationError = (error: unknown, fallback: string) => {
    reportError(error instanceof Error ? error.message : fallback);
  };

  const levelMutation = useMutation({
    mutationFn: (level: PermissionLevel) => ipc.permissions.setLevel(level),
    onError: error => showMutationError(error, '权限设置保存失败'),
    onSuccess: invalidate
  });
  const toolPolicyMutation = useMutation({
    mutationFn: (patch: { commandAccess?: CommandPolicy; mcpAccess?: McpPolicy }) =>
      ipc.permissions.setToolPolicies(patch),
    onSuccess: invalidate
  });
  const addMutation = useMutation({
    mutationFn: async (variables: { path?: string; allowRoot?: boolean } = {}) => {
      const result = await ipc.permissions.addFolder({ access: 'write', ...variables });
      if (!result.ok && result.code === 'root_confirmation_required' && !variables.allowRoot) {
        const rootPath = result.path || variables.path || '该磁盘根目录';
        const approved = await confirmAction({
          title: `授权整个磁盘「${rootPath}」？`, action: '授权磁盘', kind: 'permission',
          detail: 'Agent 可在整个磁盘读取、新建和修改文件。应用数据库与密钥目录仍受保护。'
        });
        if (!approved) return result;
        return ipc.permissions.addFolder({
          access: 'write',
          path: rootPath,
          allowRoot: true
        });
      }
      return result;
    },
    onSuccess: result => {
      if (result?.ok) {
        setPathInput('');
        invalidate();
      } else if (result && !result.canceled && result.code !== 'root_confirmation_required') {
        reportError(result.error || '添加授权文件夹失败。');
      }
    },
    onError: error => showMutationError(error, '添加授权文件夹失败。')
  });
  const updateMutation = useMutation({
    mutationFn: ({ id, access }: { id: string; access: FolderAccess }) => ipc.permissions.updateFolder(id, { access }),
    onSuccess: invalidate,
    onError: error => showMutationError(error, '更新文件夹权限失败。')
  });
  const removeMutation = useMutation({
    mutationFn: (id: string) => ipc.permissions.removeFolder(id),
    onSuccess: invalidate,
    onError: error => showMutationError(error, '移除授权文件夹失败。')
  });

  const changeLevel = async (level: PermissionLevel) => {
    if (level === 'full' && data?.level !== 'full') {
      const approved = await confirmAction({
        title: '开启完全访问？', action: '开启完全访问', kind: 'permission',
        detail: 'Agent 可在本机各磁盘读取、新建和修改文件。删除、高危命令及高危 MCP 操作仍需单独确认。应用数据库与密钥目录仍受写入保护。'
      });
      if (!approved) return;
    }
    levelMutation.mutate(level);
  };

  return (
    <Card
      title="电脑访问与沙箱"
      action={<OpenDirectoryButton open={ipc.permissions.openSandbox}>打开沙箱</OpenDirectoryButton>}
    >
      <div className="permission-level-grid" role="group" aria-label="电脑访问权限"
        onKeyDown={event => { moveButtonFocus(event, 'button', 'grid'); }}>
        {levelOptions.map(option => (
          <button
            key={option.value}
            disabled={!data || levelMutation.isPending}
            type="button"
            className={data?.level === option.value ? 'permission-level active' : 'permission-level'}
            onClick={() => changeLevel(option.value)}
            aria-pressed={data?.level === option.value}
          >
            <b>{option.title}</b>
            <span>{option.hint}</span>
            {data?.level === option.value && <span className="choice-check"><Icon name="check" size={14} /></span>}
          </button>
        ))}
      </div>

      <div className="permission-tool-grid">
        <label>
          <span>命令执行</span>
          <select
            value={data?.commandAccess || 'confirm'}
            onChange={event => toolPolicyMutation.mutate({ commandAccess: event.target.value as CommandPolicy })}
          >
            <option value="confirm">{data?.level === 'auto' ? '内置查询免确认' : '逐次确认'}</option>
            <option value="deny">禁止执行</option>
          </select>
        </label>
        <label>
          <span>MCP / 浏览器工具</span>
          <select
            disabled={data?.level === 'auto'}
            value={data?.level === 'auto' ? 'allow_readonly' : data?.mcpAccess || 'confirm'}
            onChange={event => toolPolicyMutation.mutate({ mcpAccess: event.target.value as McpPolicy })}
          >
            <option value="confirm">逐次确认</option>
            <option value="allow_readonly">只读免确认</option>
          </select>
        </label>
      </div>

      <p className="tools-hint">{data?.level === 'auto' ? '仅信任已绑定项目和授权目录。外部命令、敏感文件及 MCP 变更需确认。' : '命令以当前用户权限运行，无系统级隔离。高风险操作逐次确认。'}</p>
      <div className="permission-folder-head">
        <span>授权文件夹 / 磁盘{data && ` · ${data.folders.length}`}</span>
        <button onClick={() => addMutation.mutate({})} disabled={addMutation.isPending}>
          {addMutation.isPending ? '添加中…' : '选择文件夹'}
        </button>
      </div>

      <form
        className="permission-add-path"
        onSubmit={event => {
          event.preventDefault();
          const path = pathInput.trim();
          if (path && !addMutation.isPending) addMutation.mutate({ path });
        }}
      >
        <input
          value={pathInput}
          onChange={event => setPathInput(event.target.value)}
          aria-label="授权路径"
          placeholder="粘贴完整路径"
          spellCheck={false}
        />
        <button type="submit" disabled={!pathInput.trim() || addMutation.isPending}>添加路径</button>
      </form>

      <div className="permission-folder-list">
        {data?.folders.map(folder => (
          <div key={folder.id} className="permission-folder-item">
            <div className="permission-folder-info">
              <b>{folder.name}</b>
              <code title={folder.path}>{folder.path}</code>
            </div>
            <select
              value={folder.access}
              onChange={event => updateMutation.mutate({ id: folder.id, access: event.target.value as FolderAccess })}
            >
              <option value="read">只读</option>
              <option value="write">读写</option>
            </select>
            <button
              className="danger-button"
              onClick={async () => {
                if (await confirmAction({ title: `移除「${folder.name}」的访问授权？`, action: '移除' })) removeMutation.mutate(folder.id);
              }}
            >
              移除
            </button>
          </div>
        ))}
      </div>
    </Card>
  );
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ProjectWorkspace } from '../../../../preload/types';
import { getIpc } from '../ipc';
import { Icon } from './Icon';

const key = ['workspaces'];

export function useWorkspaces() {
  return useQuery({ queryKey: key, queryFn: () => getIpc().workspaces.list() });
}

interface Props {
  value: string;
  onChange: (id: string) => void;
  locked?: boolean;
}

export function WorkspaceField({ value, onChange, locked }: Props) {
  const client = useQueryClient();
  const projects = useWorkspaces();
  const selected = projects.data?.find(item => item.id === value);
  const pick = useMutation({
    mutationFn: () => getIpc().workspaces.pick(),
    onSuccess: project => {
      if (!project) return;
      client.setQueryData<ProjectWorkspace[]>(key, (items = []) =>
        [...items.filter(item => item.id !== project.id), project]);
      onChange(project.id);
    }
  });
  return (
    <div className="workspace-field">
      <label>项目目录
        <select value={value} disabled={locked || pick.isPending}
          onChange={event => { pick.reset(); onChange(event.target.value); }}>
          <option value="default">未绑定 · 使用默认工作目录</option>
          {!selected && value !== 'default' && <option disabled value={value}>目录记录不可用</option>}
          {projects.data?.map(item => <option key={item.id} value={item.id}>{item.path}</option>)}
        </select>
      </label>
      {!locked && <button type="button" disabled={pick.isPending} onClick={() => pick.mutate()}>
        <Icon name="folder" size={16} />选择目录…
      </button>}
      {selected && <small>{selected.path}</small>}
      <small>{locked ? '已有协作记录，换目录需新建工作群。'
        : '选择目录不授予权限，授权请前往设置。'}</small>
      {(pick.error || projects.error) && <span role="alert">{pick.error?.message || projects.error?.message}</span>}
    </div>
  );
}

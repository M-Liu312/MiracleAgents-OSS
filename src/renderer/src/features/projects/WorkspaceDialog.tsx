import { useState } from 'react';
import { Modal } from '../../shared/ui/ActionDialog';
import { Icon } from '../../shared/ui/Icon';
import { useMutation } from '@tanstack/react-query';
import { WorkspaceField } from '../../shared/ui/WorkspaceField';

interface Props {
  current: string;
  newTask: boolean;
  onSave: (id: string) => Promise<void>;
  onClose: () => void;
}

export function WorkspaceDialog({ current, newTask, onSave, onClose }: Props) {
  const [projectId, setProject] = useState(current);
  const save = useMutation({ mutationFn: onSave, onSuccess: onClose });

  return (
    <Modal className="agent-modal workspace-dialog" aria-labelledby="workspace-title"
      dismiss={() => { if (!save.isPending) onClose(); }}>
      <header>
        <h2 id="workspace-title">任务工作目录</h2>
        <button aria-label="关闭" disabled={save.isPending} onClick={onClose}><Icon name="close" size={16} /></button>
      </header>
      <div className="agent-form">
        <WorkspaceField value={projectId} onChange={id => { save.reset(); setProject(id); }} />
        {newTask && <small>切换目录将新建任务，原会话、草稿和检查点保留。</small>}
        {save.error && <span role="alert">{save.error.message}</span>}
      </div>
      <footer>
        <div className="spacer" />
        <button disabled={save.isPending} onClick={onClose}>取消</button>
        <button className="primary" disabled={save.isPending || current === projectId} onClick={() => save.mutate(projectId)}>
          {save.isPending ? '保存中…' : newTask ? '在此新建任务' : '使用此目录'}
        </button>
      </footer>
    </Modal>
  );
}

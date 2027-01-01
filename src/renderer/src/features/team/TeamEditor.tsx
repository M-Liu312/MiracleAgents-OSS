import { Icon } from '../../shared/ui/Icon';
import type { ReactNode } from 'react';
import { Modal } from '../../shared/ui/ActionDialog';
import './TeamEditor.css';

interface Props {
  title: string;
  className: string;
  children: ReactNode;
  action?: ReactNode;
  submit: string;
  pending: boolean;
  disabled: boolean;
  error?: string;
  onClose: () => void;
  onSave: () => void;
}

export function TeamEditor({ title, className, children, action, submit, pending, disabled, error, onClose, onSave }: Props) {
  return (
    <Modal className={`team-editor ${className}`} aria-labelledby="team-editor-title"
      initialFocus='input[name="name"]' dismiss={() => { if (!pending) onClose(); }}>
      <form onSubmit={event => {
        event.preventDefault();
        if (!disabled && !pending) onSave();
      }}>
        <header>
          <h2 id="team-editor-title">{title}</h2>
          <button type="button" aria-label="关闭" disabled={pending} onClick={onClose}><Icon name="close" size={16} /></button>
        </header>
        <fieldset className="team-editor-body" disabled={pending}>{children}</fieldset>
        {error && <div className="team-editor-error" role="alert">
          {error.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')}
        </div>}
        <footer>
          {action}
          <button type="button" disabled={pending} onClick={onClose}>取消</button>
          <button type="submit" className="primary" disabled={disabled || pending}>
            {pending ? '处理中…' : submit}
          </button>
        </footer>
      </form>
    </Modal>
  );
}

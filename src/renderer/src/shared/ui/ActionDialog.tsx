import { useLayoutEffect, useRef, type ComponentPropsWithoutRef } from 'react';
import { create } from 'zustand';
import { Icon } from './Icon';

type ModalProps = Omit<ComponentPropsWithoutRef<'dialog'>, 'open' | 'onCancel'> & {
  dismiss: () => void;
  initialFocus?: string;
};

export function Modal({ dismiss, initialFocus, ...props }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    if (initialFocus) dialog.querySelector<HTMLElement>(initialFocus)?.focus();
    return () => dialog.close();
  }, [initialFocus]);
  return <dialog {...props} ref={ref} onCancel={event => { event.preventDefault(); dismiss(); }} />;
}

type Question = { title: string; detail?: string; action?: string; kind?: 'permission' | 'replace' | 'error' };
type Pending = Question & { id: number; resolve: (accepted: boolean) => void };
const useQueue = create<Pending[]>(() => []);
let nextId = 0;

export function confirmAction(question: Question) {
  return new Promise<boolean>(resolve => {
    useQueue.setState(items => [...items, { ...question, id: ++nextId, resolve }], true);
  });
}

export function reportError(detail: string) {
  void confirmAction({ title: '操作未完成', detail, kind: 'error' });
}

export function ActionDialog() {
  const current = useQueue(items => items[0]);
  if (!current) return null;
  const { title, detail, action = '删除', kind } = current;
  const finish = (accepted: boolean) => {
    if (useQueue.getState()[0] !== current) return;
    useQueue.setState(items => items.slice(1), true);
    current.resolve(accepted);
  };
  return (
    <Modal key={current.id} className="action-dialog" role="alertdialog" aria-labelledby="action-title"
      aria-describedby={detail ? 'action-detail' : undefined} dismiss={() => finish(false)}>
      <header>
        {!kind && <Icon name="trash" size={19} />}
        {kind === 'permission' && <Icon name="shield" size={20} />}
        <h2 id="action-title">{title}</h2>
      </header>
      {detail && <p id="action-detail">{detail}</p>}
      <footer>
        {kind !== 'error' && <button type="button" onClick={() => finish(false)}>取消</button>}
        <button type="button" className={kind ? 'primary' : 'danger-button'} onClick={() => finish(true)}>
          {kind === 'error' ? '知道了' : action}
        </button>
      </footer>
    </Modal>
  );
}

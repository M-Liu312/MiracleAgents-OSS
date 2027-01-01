import type { ReactNode } from 'react';

export function Card({ title, subtitle, actions, action, className = '', children }: {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const cardActions = actions ?? action;
  return (
    <section className={`card ${className}`.trim()}>
      {(title || cardActions) && (
        <header className="card-head">
          <div>
            {title && <h3>{title}</h3>}
            {subtitle && <p>{subtitle}</p>}
          </div>
          {cardActions && <div className="card-actions">{cardActions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function StatusPill({ tone = 'idle', children, announce }: {
  announce?: boolean;
  tone?: 'idle' | 'active' | 'success' | 'danger' | 'warning';
  children: ReactNode;
}) {
  return <span role={announce ? 'status' : undefined} className={`status-pill ${tone}`}><i />{children}</span>;
}

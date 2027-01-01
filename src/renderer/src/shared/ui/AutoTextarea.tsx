import { forwardRef } from 'react';
import type { TextareaHTMLAttributes } from 'react';

type AutoTextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement>;

/**
 * 随内容自动增高的文本域。最大高度由 CSS max-height 控制，超出后内部滚动。
 */
export const AutoTextarea = forwardRef<HTMLTextAreaElement, AutoTextareaProps>(function AutoTextarea(
  { className = '', value, ...props }, ref
) {
  return (
    <textarea
      {...props}
      ref={ref}
      value={value}
      rows={props.rows ?? 1}
      className={`auto-textarea ${className}`.trim()}
    />
  );
});

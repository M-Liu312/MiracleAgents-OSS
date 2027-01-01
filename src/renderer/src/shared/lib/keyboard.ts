import type { KeyboardEvent } from 'react';

export function isSubmitKey(event: KeyboardEvent) {
  const { isComposing, keyCode } = event.nativeEvent;
  return event.key === 'Enter' && !event.shiftKey && !event.repeat && !isComposing && keyCode !== 229;
}

// 仅在同一组控件内移动，不截获输入法或系统组合键。
export function moveButtonFocus(event: KeyboardEvent<HTMLElement>, selector: string, axis: 'horizontal' | 'vertical' | 'both' | 'grid') {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const horizontal = axis !== 'vertical';
  const vertical = axis !== 'horizontal';
  const forward = (horizontal && event.key === 'ArrowRight') || (vertical && event.key === 'ArrowDown');
  const back = (horizontal && event.key === 'ArrowLeft') || (vertical && event.key === 'ArrowUp');
  if (!forward && !back && event.key !== 'Home' && event.key !== 'End') return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement | HTMLAnchorElement>(selector))
    .filter(button => !('disabled' in button && button.disabled));
  const index = buttons.indexOf(event.target as HTMLButtonElement | HTMLAnchorElement);
  if (index < 0) return;
  event.preventDefault();
  const byRow = axis === 'grid' && (event.key === 'ArrowUp' || event.key === 'ArrowDown');
  const stride = byRow ? buttons.filter(item => item.offsetTop === buttons[0].offsetTop).length : 1;
  const next = event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) : buttons[index + (forward ? stride : -stride)];
  if (!next || next === event.target) return;
  next.focus();
  return next;
}

export function switchSegment(event: KeyboardEvent<HTMLElement>) {
  moveButtonFocus(event, 'button[aria-pressed]', 'horizontal')?.click();
}

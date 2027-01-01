import { useEffect, useRef } from 'react';
import { liquidGlass } from '../vendor/liquid-glass.js';

export function useLiquidGlass<T extends HTMLElement>(visible = true) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const element = ref.current;
    if (!visible || !element) return;
    const opaque = matchMedia('(prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)');
    let lens: ReturnType<typeof liquidGlass> | undefined;
    const update = () => {
      lens?.destroy();
      lens = opaque.matches ? undefined : liquidGlass(element, {
        scale: -42, chroma: 2, mapBlur: 5, blur: 7, saturate: 1.3
      });
    };
    update();
    opaque.addEventListener('change', update);
    return () => {
      opaque.removeEventListener('change', update);
      lens?.destroy();
    };
  }, [visible]);
  return ref;
}

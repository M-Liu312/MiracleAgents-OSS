export function liquidGlass(element: HTMLElement, options?: {
  scale?: number;
  chroma?: number;
  mapBlur?: number;
  blur?: number;
  saturate?: number;
}): { supported: boolean; refresh(): void; destroy(): void };

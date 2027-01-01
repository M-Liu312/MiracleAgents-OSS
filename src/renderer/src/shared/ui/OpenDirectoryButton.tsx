import { useState } from 'react';

interface Props {
  children: string;
  open: () => Promise<{ ok: boolean; error?: string }>;
}

export function OpenDirectoryButton({ children, open }: Props) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function openDirectory() {
    setPending(true);
    setError('');
    try {
      const result = await open();
      if (!result.ok) setError(result.error || '无法打开目录');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '无法打开目录');
    } finally {
      setPending(false);
    }
  }

  return (
    <button type="button" onClick={openDirectory} disabled={pending} aria-busy={pending}
      aria-label={error ? `打开失败 · 重试（${children}）` : children} aria-description={error || undefined} title={error || undefined}>
      {error ? <span role="alert">打开失败 · 重试</span> : children}
    </button>
  );
}

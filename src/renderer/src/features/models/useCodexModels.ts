import { useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getIpc } from '../../shared/ipc';

export const CODEX = 'codex-native';
const effortLabels = new Map([
  ['none', '无'], ['minimal', '极低'], ['low', '低'], ['medium', '中'], ['high', '高'],
  ['xhigh', '超高'], ['max', '最大'], ['ultra', '极高'], ['persistent', '持续']
]);

export function effortLabel(value: string) {
  return effortLabels.get(value) ?? value;
}

export function codexEfforts(model?: { effortOptions?: string[]; defaultReasoningEffort?: string }, saved?: string | null) {
  const options = model?.effortOptions ?? [];
  const preferred = model?.defaultReasoningEffort;
  return {
    options,
    defaultEffort: preferred && options.includes(preferred) ? preferred : null,
    invalid: !!saved && !options.includes(saved)
  };
}

const key = 'ma.codex.preferences';
type Preferences = { hidden: string[]; resume: boolean; previewWrites: boolean };

function readPreferences(): Preferences {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '{}');
    return { hidden: Array.isArray(value.hidden) ? value.hidden : [], resume: value.resume === true,
      previewWrites: value.previewWrites === true };
  } catch { return { hidden: [], resume: false, previewWrites: false }; }
}

export function useCodexModels(enabled: boolean) {
  const client = useQueryClient();
  const catalog = useQuery({
    queryKey: [CODEX, 'models'], queryFn: () => getIpc().projectChat.codexModels(),
    enabled, retry: false, staleTime: 60_000, refetchOnWindowFocus: false
  });
  const { data: preferences } = useQuery({
    queryKey: [key], queryFn: readPreferences, initialData: readPreferences, staleTime: Infinity
  });
  const models = useMemo(() => catalog.data?.models.filter(m => !preferences.hidden.includes(m.id)),
    [catalog.data, preferences.hidden]);
  function update(patch: Partial<Preferences>) {
    const next = { ...preferences, ...patch };
    client.setQueryData([key], next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* 本次会话仍可切换。 */ }
  }
  return { catalog, models, preferences, update };
}

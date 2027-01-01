import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ModelPricing, ModelRates, ProviderConfig } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { TeamEditor } from '../team/TeamEditor';
import './ModelPriceEditor.css';

export interface PriceTarget {
  provider: ProviderConfig;
  model: ModelPricing;
}

const labels = { input: '输入', output: '输出', cacheRead: '缓存读', cacheWrite: '缓存写' };
const fields = Object.keys(labels) as Array<keyof ModelRates>;
const text = (value?: number) => value == null ? '' : value.toFixed(8).replace(/\.?0+$/, '');

export function ModelPriceEditor({ provider, model, onClose }: PriceTarget & { onClose: () => void }) {
  const client = useQueryClient();
  const [draft, setDraft] = useState(() => Object.fromEntries(fields.map(key => [key, text(model[key])])));
  const save = useMutation({
    mutationFn: (prices: ModelRates | null) => getIpc().providers.setPricing({
      providerId: provider.id, modelId: model.id, baseUrl: provider.baseUrl, protocol: provider.protocol, prices
    }),
    onSuccess: settings => {
      client.setQueryData(['settings'], settings);
      onClose();
    }
  });
  const invalid = fields.find(key => draft[key] && (!/^\d+(\.\d{1,8})?$/.test(draft[key])
    || Number(draft[key]) > Number.MAX_SAFE_INTEGER));
  const unchanged = fields.every(key => draft[key] === text(model[key]));
  const submit = () => save.mutate({
    input: Number(draft.input), output: Number(draft.output),
    ...(draft.cacheRead && { cacheRead: Number(draft.cacheRead) }),
    ...(draft.cacheWrite && { cacheWrite: Number(draft.cacheWrite) })
  });
  return (
    <TeamEditor title="模型单价" className="model-price-editor" submit="保存" pending={save.isPending}
      disabled={!!invalid || !draft.input || !draft.output || unchanged} onSave={submit} onClose={onClose}
      error={invalid ? '请输入非负金额，最多 8 位小数。' : save.error?.message}
      action={model.manualPricing && <button type="button" className="link-button" disabled={save.isPending}
        onClick={() => save.mutate(null)}>恢复默认</button>}>
      <div>
        <strong>{model.id}</strong>
        <small>{provider.label} · 元 / 百万 Tokens</small>
      </div>
      {fields.map(key => (
        <label key={key}>{labels[key]}
          <input name={key} inputMode="decimal" required={key === 'input' || key === 'output'}
            placeholder={key.startsWith('cache') ? '同输入' : '必填'} aria-invalid={invalid === key}
            value={draft[key]} onChange={event => {
              save.reset();
              setDraft({ ...draft, [key]: event.target.value.trim() });
            }} />
        </label>
      ))}
    </TeamEditor>
  );
}

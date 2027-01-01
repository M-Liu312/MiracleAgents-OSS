import { Icon } from '../../shared/ui/Icon';
import { switchSegment } from '../../shared/lib/keyboard';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { PreferencePage, usePageSection } from '../../app/Navigation';
import type { PublicSettings } from '../../../../preload/types';
import { getIpc } from '../../shared/ipc';
import { Card } from '../../shared/ui/Card';
import { OpenDirectoryButton } from '../../shared/ui/OpenDirectoryButton';
import { PermissionSettingsCard } from './PermissionSettingsCard';
import {
  getStoredThemePreference,
  persistThemePreference,
  type ThemePreference
} from '../../shared/theme';

const themeOptions: Array<{ value: ThemePreference; title: string }> = [
  { value: 'system', title: '跟随系统' },
  { value: 'light', title: '浅色' },
  { value: 'dark', title: '深色' }
];

export function SettingsPage() {
  const ipc = getIpc();
  const [themePreference, setThemePreference] = useState<ThemePreference>(getStoredThemePreference);

  const [section] = usePageSection<'general' | 'permissions'>('/settings', 'general');
  const general = section === 'general';
  const client = useQueryClient();
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => ipc.settings.get() });
  const info = useQuery({ queryKey: ['app-info'], queryFn: () => ipc.app.info() });
  const save = useMutation({
    scope: { id: 'desktop-options' },
    mutationFn: (patch: Partial<PublicSettings['ui']>) => ipc.settings.update({ ui: patch }),
    onSuccess: data => client.setQueryData(['settings'], data)
  });
  const ui = save.isPending ? { ...settings.data?.ui, ...save.variables } : settings.data?.ui;

  const changeTheme = (preference: ThemePreference) => {
    setThemePreference(preference);
    persistThemePreference(preference);
  };

  const openDataDirectory = async () => {
    const info = await ipc.app.info();
    return ipc.shell.openPath(info.userData);
  };

  return (
    <PreferencePage className="settings-page" section={section}>

      <div className="settings-stack tab-layer" hidden={!general}>
        <Card title="外观">
          <div className="theme-option-grid" role="group" aria-label="外观" onKeyDown={switchSegment}>
            {themeOptions.map(option => (
              <button
                key={option.value}
                type="button"
                className={`theme-option theme-tile ${themePreference === option.value ? 'active' : ''}`}
                onClick={() => changeTheme(option.value)}
                aria-pressed={themePreference === option.value}
              >
                <span className={`theme-preview ${option.value}`}>
                  <i />
                  <b />
                  <em />
                </span>
                <b className="theme-tile-title">{option.title}</b>
                {themePreference === option.value && <span className="choice-check"><Icon name="check" size={14} /></span>}
              </button>
            ))}
          </div>
        </Card>

        <Card title="系统">
          <fieldset className="desktop-options" disabled={!settings.data} aria-busy={save.isPending}>
            <label>启动窗口
              <select value={ui?.startMaximized === false ? 'normal' : 'maximized'}
                onChange={event => save.mutate({ startMaximized: event.target.value === 'maximized' })}>
                <option value="maximized">最大化</option><option value="normal">常规窗口</option>
              </select>
            </label>
            <label>界面缩放
              <select value={ui?.zoom ?? 100} onChange={event => save.mutate({ zoom: Number(event.target.value) })}>
                {[90, 100, 110, 125].map(value => <option key={value} value={value}>{value}%</option>)}
              </select>
            </label>
            <label>拼写检查<input type="checkbox" role="switch" checked={ui?.spellcheck !== false}
              onChange={event => save.mutate({ spellcheck: event.target.checked })} /></label>
            <label>后台任务完成通知<input type="checkbox" role="switch" checked={ui?.notifyCompletion === true}
              onChange={event => save.mutate({ notifyCompletion: event.target.checked })} /></label>
          </fieldset>
          {(settings.error || save.error) && <p role="alert">设置读写失败，请重试。</p>}
        </Card>

        <Card title="应用与数据">
          <div className="settings-action-row">
            <span>MiracleAgents {info.data?.version}</span>
            <OpenDirectoryButton open={openDataDirectory}>打开数据目录</OpenDirectoryButton>
          </div>
        </Card>
      </div>
      <div className="settings-stack tab-layer" hidden={general}>
        <PermissionSettingsCard />
      </div>
    </PreferencePage>
  );
}

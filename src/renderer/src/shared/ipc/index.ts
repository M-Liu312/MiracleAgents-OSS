import type { MaApi } from '../../../../preload/types';

export function getIpc(): MaApi {
  if (!window.ma) {
    throw new Error('MiracleAgents 桌面桥接未加载，请通过 Electron 启动，而不是普通浏览器直接打开。');
  }
  return window.ma;
}

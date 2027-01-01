'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

// Windows 上首次加密可在 Chromium 写入 Local State 之前成功。只检查状态，不修改该文件。
async function waitForWindowsProfile(directory, timeoutMs = 15000) {
  const file = path.join(directory, 'Local State');
  const deadline = performance.now() + timeoutMs;
  do {
    try {
      const state = JSON.parse(await fs.readFile(file, 'utf8'));
      const key = state?.os_crypt?.encrypted_key;
      if (typeof key === 'string' && key.trim()) return;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) break;
    }
    if (performance.now() >= deadline) break;
    await delay(100);
  } while (true);
  throw new Error('未能确认系统加密状态已保存。请检查用户目录写入权限，稍后重试。');
}

function createProfileStorage(storage, directory, platform = process.platform) {
  let pending;
  async function confirmed(buffer) {
    if (platform === 'win32') {
      pending ??= waitForWindowsProfile(directory).finally(() => { pending = null; });
      await pending;
    }
    return buffer;
  }
  return {
    // 模型配置沿用现有同步解密格式。MCP 和团队检查点使用异步格式。
    async encryptConfig(value) {
      if (!storage?.isEncryptionAvailable() ||
          (platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text')) {
        throw new Error('当前系统安全存储不可用，无法保存 API Key。');
      }
      return confirmed(storage.encryptString(value));
    },
    decryptConfig: value => storage?.isEncryptionAvailable() ? storage.decryptString(value) : '',
    isAsyncEncryptionAvailable: () => storage.isAsyncEncryptionAvailable(),
    getSelectedStorageBackend: () => storage.getSelectedStorageBackend?.(),
    encryptStringAsync: async value => confirmed(await storage.encryptStringAsync(value)),
    decryptStringAsync: value => storage.decryptStringAsync(value)
  };
}

module.exports = { createProfileStorage, waitForWindowsProfile };

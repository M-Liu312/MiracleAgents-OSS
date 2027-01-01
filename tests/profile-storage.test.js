'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ConfigStore } = require('../src/main/services/config-store');
const { createProfileStorage, waitForWindowsProfile } = require('../src/main/services/profile-storage');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-storage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: () => Buffer.from('opaque'),
    encryptStringAsync: async () => Buffer.from('async-opaque'),
    decryptString: () => 'test-key'
  };
  const provider = { id: 'offline', baseUrl: 'http://localhost', selectedModel: 'model', makeActive: true };
  const local = path.join(dir, 'Local State');
  const ready = () => fs.writeFileSync(local, JSON.stringify({ os_crypt: { encrypted_key: 'fixture' } }));
  return { dir, storage, provider, local, ready };
}

test('首次保存前等待完整的 Windows 状态，异步密文与模型配置均不得提前提交', async t => {
  const { dir, storage, provider, local, ready } = fixture(t);
  const shared = createProfileStorage(storage, dir, 'win32');
  const store = new ConfigStore(dir, shared);
  fs.writeFileSync(local, '{}');
  const pending = Promise.all([
    store.saveProvider({ ...provider, apiKey: 'test-key' }),
    shared.encryptStringAsync('test-env')
  ]);
  try {
    assert.equal(await Promise.race([pending, delay(40, 'waiting')]), 'waiting');
    assert.equal(fs.existsSync(store.filePath), false);
    assert.equal(store.data.providers.offline, undefined);
  } finally {
    ready();
  }
  const [settings, encrypted] = await pending;
  assert.equal(encrypted.toString(), 'async-opaque');
  assert.equal(settings.model.apiKeyConfigured, true);
  assert.doesNotMatch(fs.readFileSync(store.filePath, 'utf8'), /test-key|test-env/);
  assert.doesNotMatch(JSON.stringify(settings), /test-key|opaque/);
});

test('Windows 状态缺失、损坏或只有空字段时超时拒绝，修复后可再检查', async t => {
  const { dir, local, ready } = fixture(t);
  for (const input of [null, '{', '{}', '{"os_crypt":{"encrypted_key":""}}']) {
    if (input) fs.writeFileSync(local, input);
    await assert.rejects(waitForWindowsProfile(dir, 0), /未能确认/);
  }
  ready();
  await waitForWindowsProfile(dir, 0);
});

test('系统存储失败时新旧配置入口都保留原供应商、密钥与界面设置', async t => {
  const { dir, provider } = fixture(t);
  const store = new ConfigStore(dir, { async encryptConfig() { throw Error('unavailable'); } });
  await store.saveProvider(provider);
  store.data.secrets['providerKey:offline'] = 'saved';
  store.save();
  const before = fs.readFileSync(store.filePath, 'utf8');
  await assert.rejects(store.saveProvider({ ...provider, selectedModel: 'changed', apiKey: 'new' }), /unavailable/);
  await assert.rejects(store.update({ ui: { sidebarPinned: false }, model: { apiKey: 'new' } }), /unavailable/);
  assert.deepEqual(store.data, JSON.parse(before));
  assert.equal(fs.readFileSync(store.filePath, 'utf8'), before);
});

test('等待加密期间保存了新版本，迟到的密钥写入不得撤销用户清除操作', async t => {
  const { dir, provider } = fixture(t);
  const { promise, resolve } = Promise.withResolvers();
  const store = new ConfigStore(dir, { encryptConfig: () => promise });
  const write = store.saveProvider({ ...provider, apiKey: 'test-key' });
  await store.saveProvider({ ...provider, apiKey: '', selectedModel: 'current' });
  resolve(Buffer.from('opaque'));
  await assert.rejects(write, /配置已变更/);
  const saved = new ConfigStore(dir);
  assert.equal(saved.data.providers.offline.selectedModel, 'current');
  assert.deepEqual(saved.data.secrets, {});
});

test('非 Windows 平台无需 Local State，Linux 明文后端拒绝保存', async t => {
  const { dir, storage } = fixture(t);
  const mac = createProfileStorage(storage, dir, 'darwin');
  assert.equal((await mac.encryptConfig('test')).toString(), 'opaque');
  const linux = createProfileStorage({ ...storage, getSelectedStorageBackend: () => 'basic_text' }, dir, 'linux');
  await assert.rejects(linux.encryptConfig('test'), /安全存储不可用/);
});

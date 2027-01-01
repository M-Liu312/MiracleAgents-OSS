'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseCliArgs,
  parseIni,
  validateBootstrap,
  runProvisioning
} = require('../src/main/services/installer-provision');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ma-installer-provision-'));
}

test('parses installer CLI flags into camelCase options', () => {
  const args = parseCliArgs([
    'electron.exe',
    '--ma-provision=C:\\Temp\\bootstrap.ini',
    '--ma-provision-result=C:\\Temp\\result.ini',
    '--ma-data-dir=C:\\Temp\\data'
  ]);

  assert.equal(args.provision, 'C:\\Temp\\bootstrap.ini');
  assert.equal(args.provisionResult, 'C:\\Temp\\result.ini');
  assert.equal(args.dataDir, 'C:\\Temp\\data');
});

test('parses NSIS-written INI bootstrap values', () => {
  const ini = parseIni([
    '[provider]',
    'enabled=1',
    'baseUrl=https://api.example.com/v1/',
    'model=demo-model',
    'apiKey=secret-key'
  ].join('\n'));

  assert.equal(ini.provider.baseUrl, 'https://api.example.com/v1/');
  assert.equal(ini.provider.model, 'demo-model');
  assert.equal(ini.provider.apiKey, 'secret-key');
});

test('normalizes pasted chat completions endpoint and requires model/url with key', () => {
  const config = validateBootstrap({
    baseUrl: 'https://api.example.com/v1/chat/completions/',
    model: 'demo',
    apiKey: 'key'
  });

  assert.equal(config.baseUrl, 'https://api.example.com/v1');
  assert.equal(config.protocol, 'chat');
  assert.equal(config.providerId, 'installer-custom');

  assert.equal(validateBootstrap({ apiKey: '' }).skipped, true);
  assert.throws(() => validateBootstrap({ apiKey: 'k', baseUrl: '', model: 'm' }), /Base URL/);
  assert.throws(() => validateBootstrap({ apiKey: 'k', baseUrl: 'ftp://x', model: 'm' }), /http/);
  assert.throws(() => validateBootstrap({ apiKey: 'k', baseUrl: 'https://x', model: '' }), /模型 ID/);
});

test('successful provision tests first, encrypts through store, writes result and removes plaintext input', async () => {
  const dir = makeTempDir();
  const inputPath = path.join(dir, 'bootstrap.ini');
  const resultPath = path.join(dir, 'result.ini');
  fs.writeFileSync(inputPath, [
    '[provider]',
    'baseUrl=https://api.example.com/v1',
    'model=demo-model',
    'apiKey=secret-key'
  ].join('\n'));

  const savedProviders = [];
  const legacyUpdates = [];
  const testCalls = [];
  const store = {
    saveProvider: async input => {
      savedProviders.push(input);
      return { activeProviderId: input.id };
    },
    update: async patch => {
      legacyUpdates.push(patch);
      return {};
    }
  };

  const result = await runProvisioning({
    inputPath,
    resultPath,
    store,
    testChat: async (config, payload) => {
      testCalls.push({ config, payload });
      return { model: 'demo-model-actual', content: 'OK' };
    }
  });

  assert.equal(result.ok, true);
  assert.equal(savedProviders.length, 1);
  assert.equal(savedProviders[0].apiKey, 'secret-key');
  assert.equal(savedProviders[0].makeActive, true);
  assert.equal(legacyUpdates[0].model.model, 'demo-model');
  assert.equal(testCalls[0].config.apiKey, 'secret-key');
  assert.match(fs.readFileSync(resultPath, 'utf8'), /status=success/);
  assert.equal(fs.existsSync(inputPath), false);
});

test('安装引导等待密钥写入完成，存储失败不得报成功或继续改默认模型', async t => {
  const dir = makeTempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const inputPath = path.join(dir, 'bootstrap.ini');
  const resultPath = path.join(dir, 'result.ini');
  fs.writeFileSync(inputPath, '[provider]\nbaseUrl=https://offline.invalid/v1\nmodel=test\napiKey=offline-fixture');
  let updated = false;
  const result = await runProvisioning({
    inputPath, resultPath, testChat: async () => ({}),
    store: {
      async saveProvider() { throw new Error('系统安全存储不可用'); },
      update() { updated = true; }
    }
  });
  assert.equal(result.ok, false);
  assert.equal(updated, false);
  assert.equal(fs.existsSync(inputPath), false);
  assert.match(fs.readFileSync(resultPath, 'utf8'), /status=error/);
  assert.doesNotMatch(fs.readFileSync(resultPath, 'utf8'), /offline-fixture/);
});

test('failed model test does not save provider but removes plaintext input and writes error', async () => {
  const dir = makeTempDir();
  const inputPath = path.join(dir, 'bootstrap.ini');
  const resultPath = path.join(dir, 'result.ini');
  fs.writeFileSync(inputPath, [
    '[provider]',
    'baseUrl=https://api.example.com/v1',
    'model=bad-model',
    'apiKey=bad-key'
  ].join('\n'));

  let saveCalled = false;
  const result = await runProvisioning({
    inputPath,
    resultPath,
    store: {
      saveProvider: async () => { saveCalled = true; },
      update: async () => {}
    },
    testChat: async () => {
      throw new Error('模型请求失败（401）：invalid api key');
    }
  });

  assert.equal(result.ok, false);
  assert.match(result.message, /401/);
  assert.equal(saveCalled, false);
  assert.match(fs.readFileSync(resultPath, 'utf8'), /status=error/);
  assert.equal(fs.existsSync(inputPath), false);
});

test('blank API key is an explicit skip and does not call model', async () => {
  const dir = makeTempDir();
  const inputPath = path.join(dir, 'bootstrap.ini');
  const resultPath = path.join(dir, 'result.ini');
  fs.writeFileSync(inputPath, [
    '[provider]',
    'baseUrl=https://api.example.com/v1',
    'model=demo-model',
    'apiKey='
  ].join('\n'));

  let testCalled = false;
  const result = await runProvisioning({
    inputPath,
    resultPath,
    store: { saveProvider: async () => { throw new Error('should not save'); }, update: async () => {} },
    testChat: async () => { testCalled = true; }
  });

  assert.equal(result.skipped, true);
  assert.equal(testCalled, false);
  assert.match(fs.readFileSync(resultPath, 'utf8'), /status=skipped/);
});

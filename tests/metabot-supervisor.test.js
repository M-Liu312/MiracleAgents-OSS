'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { MetaBotSupervisor } = require('../src/main/metabot/metabot-supervisor');

function makePaths(root) {
  return {
    bundledMetaBotDir: () => path.join(root, 'runtime'),
    runtimeMetaBotDir: () => path.join(root, 'state'),
    userData: () => root
  };
}

test('MetaBot supervisor creates isolated state, bots config and bridge secret', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-metabot-test-'));
  const supervisor = new MetaBotSupervisor({
    paths: makePaths(root),
    corePort: 19292,
    bridgePort: 19191,
    getModelConfig: () => ({ apiKey: 'test-key', baseUrl: 'https://example.test/v1', model: 'demo-model' })
  });

  const paths = supervisor.ensureLayout();

  assert.equal(fs.existsSync(paths.coreDataDir), true);
  assert.equal(fs.existsSync(paths.bridgeStateDir), true);
  assert.equal(fs.existsSync(paths.workspaceDir), true);
  assert.equal(fs.existsSync(paths.botsFile), true);
  assert.equal(supervisor.apiSecret().length, 64);

  const bots = JSON.parse(fs.readFileSync(paths.botsFile, 'utf8'));
  assert.equal(bots.webBots[0].name, 'default-assistant');
  assert.equal(bots.webBots[0].engine, 'codex');
  assert.equal(bots.webBots[0].defaultWorkingDirectory, paths.workspaceDir);

  const coreEnv = supervisor.buildEnv('core');
  assert.equal(coreEnv.METABOT_CORE_HOST, '127.0.0.1');
  assert.equal(coreEnv.METABOT_CORE_PORT, '19292');
  assert.equal(coreEnv.METABOT_CORE_DATA_DIR, paths.coreDataDir);
  assert.equal(coreEnv.HOME, paths.homeDir);
  if (process.platform === 'win32') {
    assert.equal(coreEnv.USERPROFILE, paths.homeDir);
    assert.equal(coreEnv.APPDATA, paths.appDataDir);
  } else {
    assert.equal(coreEnv.XDG_CONFIG_HOME, paths.xdgConfigDir);
    assert.equal(coreEnv.XDG_DATA_HOME, paths.xdgDataDir);
  }
  assert.equal(coreEnv.CODEX_API_KEY, 'test-key');
  assert.equal(coreEnv.OPENAI_BASE_URL, 'https://example.test/v1');
  assert.equal(coreEnv.CODEX_MODEL, 'demo-model');
  assert.equal(coreEnv.BOTS_CONFIG, paths.botsFile);

  fs.writeFileSync(paths.coreTokenFile, 'core-token');
  const bridgeEnv = supervisor.buildEnv('bridge');
  assert.equal(bridgeEnv.API_PORT, '19191');
  assert.equal(bridgeEnv.API_SECRET, supervisor.apiSecret());
  assert.equal(bridgeEnv.METABOT_CORE_TOKEN, 'core-token');
});

test('MetaBot supervisor reports missing packaged runtime files without throwing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-metabot-missing-'));
  const supervisor = new MetaBotSupervisor({
    paths: makePaths(root),
    corePort: 19293,
    bridgePort: 19192
  });

  const expectedNodeBinary = process.platform === 'win32' ? 'node.exe' : 'node';
  assert.equal(path.basename(supervisor.runtimeExecutable()), expectedNodeBinary);
  assert.equal(supervisor.exists(), false);
  assert.match(supervisor.missingFiles()[0], new RegExp(`${expectedNodeBinary.replace('.', '\\.')}|embedded-entry\\.cjs`));

  const status = await supervisor.status();
  assert.equal(status.runtimeExists, false);
  assert.equal(status.coreHealthy, false);
  assert.equal(status.bridgeHealthy, false);
  assert.equal(status.apiSecretConfigured, false);
  assert.equal(status.botsConfigured, false);

  supervisor.ensureLayout();
  const initialized = await supervisor.status();
  assert.equal(initialized.apiSecretConfigured, true);
  assert.equal(initialized.botsConfigured, true);

  await assert.rejects(() => supervisor.start(), /运行时不完整/);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { win32: path } = require('node:path');
const { buildCommandEnv } = require('../src/main/permissions/command-env');

const root = 'D:\\Program Files';
const nodeDir = path.join(root, 'nodejs');
const executable = path.join(nodeDir, 'node.exe');
const defaultPath = 'D:\\Windows\\System32';
const windows = { platform: 'win32', fileExists: filename => filename === executable };
const noProbe = () => assert.fail('Unexpected filesystem probe');

test('Windows: repair a stale child PATH without changing the parent environment', () => {
  const source = Object.freeze({ Path: defaultPath, ProgramFiles: root, KEEP: 'unchanged' });
  const env = buildCommandEnv(source, windows);
  assert.notEqual(env, source);
  assert.deepEqual(env, { ...source, Path: `${defaultPath};${nodeDir}` });
  assert.equal(source.Path, defaultPath);
  assert.deepEqual(buildCommandEnv(env, windows), env);
});

test('Windows: keep custom toolchains ahead of the fallback and avoid empty entries', () => {
  const PATH = `D:\\tools\\volta;${defaultPath};`;
  const env = buildCommandEnv({ PATH, PROGRAMFILES: root }, windows);
  assert.equal(env.PATH, `${PATH}${nodeDir}`);
  assert.equal(Object.hasOwn(env, 'Path'), false);
});

test('Windows: treat quoted, differently cased and trailing-slash paths as existing entries', () => {
  const source = { Path: `${defaultPath};"${nodeDir.toUpperCase()}\\"`, ProgramFiles: root };
  assert.deepEqual(buildCommandEnv(source, { ...windows, fileExists: noProbe }), source);
});

test('Windows: use the first sorted PATH spelling just as Node child_process does', () => {
  const source = { Path: 'D:\\ignored', PATH: defaultPath, path: 'D:\\other', ProgramFiles: root };
  const env = buildCommandEnv(source, windows);
  assert.deepEqual(Object.keys(env).filter(key => /^path$/i.test(key)), ['PATH']);
  assert.equal(env.PATH, `${defaultPath};${nodeDir}`);
  assert.equal(source.Path, 'D:\\ignored');
});

test('Windows: missing or empty PATH gets only the verified directory', () => {
  assert.equal(buildCommandEnv({ ProgramW6432: root }, windows).Path, nodeDir);
  assert.equal(buildCommandEnv({ path: '', ProgramFiles: root }, windows).path, nodeDir);
});

test('Windows: prefer ProgramW6432 and try ProgramFiles if its executable is missing', () => {
  const probes = [];
  const first = 'D:\\Native Programs';
  const source = { ProgramW6432: first, ProgramFiles: root };
  const env = buildCommandEnv(source, { ...windows, fileExists(filename) {
    probes.push(filename);
    return filename === executable;
  } });
  assert.deepEqual(probes, [path.join(first, 'nodejs', 'node.exe'), executable]);
  assert.equal(env.Path, nodeDir);
  assert.equal(buildCommandEnv(source, { ...windows, fileExists: () => true }).Path, path.join(first, 'nodejs'));
});

test('Windows: missing Node leaves PATH unchanged and equivalent roots are probed once', () => {
  const source = { Path: defaultPath, ProgramW6432: root, ProgramFiles: root.toUpperCase() };
  const probes = [];
  const env = buildCommandEnv(source, { ...windows, fileExists(filename) {
    probes.push(filename);
    return false;
  } });
  assert.deepEqual(probes, [executable]);
  assert.deepEqual(env, source);
});

test('Windows: never probe relative roots, UNC shares, path lists or malformed roots', () => {
  for (const candidate of ['', 'relative', 'D:relative', '\\\\server\\share', 'D:\\apps;E:\\extra', 'D:\\bad"dir', 'D:\\bad\u0000dir']) {
    const source = { Path: defaultPath, ProgramFiles: candidate };
    assert.deepEqual(buildCommandEnv(source, { ...windows, fileExists: noProbe }), source);
  }
});

test('Non-Windows: return an untouched copy without any Windows filesystem probes', () => {
  const source = { PATH: '/usr/bin:/bin', Path: 'independent', ProgramFiles: root };
  for (const platform of ['linux', 'darwin']) {
    const env = buildCommandEnv(source, { platform, fileExists: noProbe });
    assert.notEqual(env, source);
    assert.deepEqual(env, source);
  }
});

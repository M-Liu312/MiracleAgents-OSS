'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { CommandTools } = require('../src/main/permissions/command-tools');
const { buildCommandEnv } = require('../src/main/permissions/command-env');

test('CommandTools passes a fresh child environment only after authorization', async () => {
  const events = [];
  const originalPath = process.env.PATH;
  const context = { requestId: 'env-integration' };
  const tools = new CommandTools({
    permissions: {
      async authorizeCommand(request) {
        assert.equal(request.command, 'node --version');
        assert.equal(request.context, context);
        events.push('authorized');
        return { cwd: __dirname, code: 'test_grant' };
      }
    },
    spawnImpl(command, options) {
      events.push('spawn');
      assert.equal(command, 'node --version');
      assert.equal(options.cwd, __dirname);
      assert.notEqual(options.env, process.env);
      const expected = buildCommandEnv();
      const pathEntries = env => Object.entries(env).filter(([key]) => /^path$/i.test(key));
      assert.deepEqual(pathEntries(options.env), pathEntries(expected));
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from('v24.0.0'));
        child.emit('close', 0, null);
      });
      return child;
    }
  });
  const result = await tools.execute({ command: 'node --version' }, context);
  assert.deepEqual(events, ['authorized', 'spawn']);
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'v24.0.0');
  assert.equal(result.permissionCode, 'test_grant');
  assert.equal(process.env.PATH, originalPath);
});

test('CommandTools never spawns a process if authorization rejects the command', async () => {
  let spawned = false;
  const denied = Object.assign(new Error('Denied by test policy'), { code: 'denied' });
  const tools = new CommandTools({
    permissions: { async authorizeCommand() { throw denied; } },
    spawnImpl() { spawned = true; throw new Error('Unexpected spawn'); }
  });
  await assert.rejects(tools.execute({ command: 'node --version' }), error => error === denied);
  assert.equal(spawned, false);
});

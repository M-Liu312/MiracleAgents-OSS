'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sample, request } = require('./probe.cjs');

test('health', async () => {
  assert.deepEqual(await request('/health', 200), { ready: true });
});

test('amount', async () => {
  assert.deepEqual(await request('/bills', 201, sample), { ...sample, amountMinor: 37650 });
});

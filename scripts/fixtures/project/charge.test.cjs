'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const charge = require('./billing/charge.cjs');

test('hourly', () => {
  assert.deepEqual(charge({ minutes: 180, hourlyMinor: 12550, currency: 'EUR' }),
    { amountMinor: 37650, currency: 'EUR', channel: '用户自定义渠道' });
});

test('rounding', () => {
  assert.equal(charge({ minutes: 15, hourlyMinor: 1010, currency: 'USD' }).amountMinor, 253);
  assert.equal(charge({ minutes: 15, hourlyMinor: 1009, currency: 'USD' }).amountMinor, 252);
});

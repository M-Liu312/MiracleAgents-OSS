'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { sample, request } = require('./probe.cjs');

test('idempotency', async () => {
  const bill = await request('/bills', 201, sample);
  assert.equal(bill.amountMinor, 37650);
  assert.deepEqual(await request('/bills', 200, sample), bill);
  await request('/bills', 409, { ...sample, hours: 4 });
  assert.deepEqual(await request('/bills', 200, sample), bill);
});

test('isolation', async () => {
  const base = { ...sample, station: 'Rome' };
  await request('/bills', 201, base);
  for (const changed of [{ station: 'Paris' }, { month: '2027-02' }, { currency: 'USD' }]) {
    const input = { ...base, ...changed };
    assert.deepEqual(await request('/bills', 201, input), { ...input, amountMinor: 37650 });
  }
});

test('validation', async () => {
  for (const invalid of [{ hours: -1 }, { rateMinor: 1.5 }, { month: '2027-13' }, { hours: Number.MAX_SAFE_INTEGER }]) {
    await request('/bills', 400, { ...sample, ...invalid });
  }
  await request('/missing', 404);
});

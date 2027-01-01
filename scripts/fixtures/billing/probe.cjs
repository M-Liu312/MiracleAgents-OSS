'use strict';

const { once } = require('node:events');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const server = require('./billing.cjs');
const ready = once(server, 'listening', { signal: AbortSignal.timeout(5000) });
after(() => new Promise(resolve => {
  server.close(resolve);
  server.closeAllConnections();
}));

const sample = { station: 'Milan', month: '2027-01', currency: 'EUR', hours: 3, rateMinor: 12550 };

async function request(route, status, body) {
  await ready;
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  const response = await fetch('http://127.0.0.1:' + port + route, {
    signal: AbortSignal.timeout(3000),
    redirect: 'error',
    ...(body !== undefined && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const result = await response.json();
  assert.equal(response.status, status);
  return result;
}

module.exports = { sample, request };

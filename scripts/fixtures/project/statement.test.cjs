'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const statement = require('./billing/statement.cjs');
require('./charge.test.cjs');

test('currency', () => {
  const rows = fs.readdirSync('stations').map(name => JSON.parse(fs.readFileSync('stations/' + name, 'utf8')));
  assert.equal(rows.length, 1024);
  assert.deepEqual(statement(rows, 'EUR'), { currency: 'EUR', total: 129536, label: '地面站结算 · 自定义表头' });
  assert.equal(statement(rows, 'USD').total, 51200);
  assert.equal(statement(rows, 'CNY').total, 0);
});

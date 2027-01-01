'use strict';

const charge = require('./charge.cjs');

module.exports = function statement(rows, currency) {
  const bills = rows.map(charge);
  const total = bills.reduce((sum, bill) => sum + bill.amountMinor, 0);
  return { currency, total, label: '地面站结算 · 自定义表头' };
};

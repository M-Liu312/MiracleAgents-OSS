'use strict';

module.exports = function charge({ minutes, hourlyMinor, currency }) {
  const amountMinor = Math.floor(minutes * hourlyMinor / 60);
  return { amountMinor, currency, channel: '用户自定义渠道' };
};

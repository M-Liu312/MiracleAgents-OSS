const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyModelError } = require('../src/main/services/model-error');

test('classifies quota, rate limit, auth and availability errors', () => {
  assert.equal(
    classifyModelError({ status: 429, message: 'insufficient balance or quota exhausted' }),
    'quota_exhausted'
  );
  assert.equal(
    classifyModelError({ message: '账户余额不足，请及时充值' }),
    'quota_exhausted'
  );
  assert.equal(
    classifyModelError({ status: 429, message: 'rate limit reached' }),
    'rate_limited'
  );
  assert.equal(
    classifyModelError({ status: 401, message: 'Invalid API key' }),
    'auth_error'
  );
  assert.equal(
    classifyModelError({ message: 'connect ETIMEDOUT network timeout' }),
    'unavailable'
  );
  assert.equal(classifyModelError(new Error('unknown failure')), 'failed');
});

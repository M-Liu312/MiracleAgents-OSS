'use strict';

const isChromiumDisconnect = text =>
  /\bnet::ERR_(INCOMPLETE_CHUNKED_ENCODING|CONNECTION_RESET|CONNECTION_CLOSED|INTERNET_DISCONNECTED|NETWORK_CHANGED|CONNECTION_TIMED_OUT)\b/i.test(text);

function classifyModelError(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const text = String(error?.message || error || '').toLowerCase();

  if (
    status === 402 ||
    /insufficient[_\s-]?(balance|quota|credit)|quota[_\s-]?exceeded|out of (credit|quota|balance)|billing|arrears|余额不足|额度不足|额度已用尽|欠费|账户余额|可用额度/.test(text)
  ) {
    return 'quota_exhausted';
  }

  if (
    status === 429 ||
    /rate[_\s-]?limit|too many requests|requests per (minute|hour|day)|限流|请求过于频繁|频率限制/.test(text)
  ) {
    return 'rate_limited';
  }

  if (
    status === 401 ||
    status === 403 ||
    /invalid[_\s-]?api[_\s-]?key|incorrect api key|unauthorized|forbidden|authentication|permission denied|api key.*(invalid|expired|revoked)|密钥无效|api key.*无效|无权限|鉴权失败|认证失败/.test(text)
  ) {
    return 'auth_error';
  }

  if (
    status === 408 ||
    status >= 500 ||
    isChromiumDisconnect(text) ||
    /timeout|timed out|network error|fetch failed|econnreset|enotfound|econnrefused|socket hang up|超时|网络异常|连接失败|服务不可用|bad gateway|gateway timeout/.test(text)
  ) {
    return 'unavailable';
  }

  return 'failed';
}

module.exports = { classifyModelError, isChromiumDisconnect };

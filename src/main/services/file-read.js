'use strict';

// 只用于可放弃的读取。写入和命令必须等待真实结果。
async function readWithTimeout(operation, signal, timeoutError) {
  const cancelled = () => Object.assign(new Error('读取已取消。'), { code: 'CHAT_ABORTED', retryable: false });
  if (signal?.aborted) throw cancelled();
  const stop = Promise.withResolvers();
  const controller = new AbortController();
  const interrupt = error => {
    stop.reject(error);
    controller.abort(error);
  };
  const abort = () => interrupt(cancelled());
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => interrupt(timeoutError()), 10_000);
  try {
    return await Promise.race([stop.promise, operation(controller.signal)]);
  } finally {
    controller.abort();
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

// 调用方使用 bigint 统计信息，避免丢失文件标识或纳秒精度。
function readVersion(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

module.exports = { readWithTimeout, readVersion };

'use strict';

const LONG_TASK_POLICY = Object.freeze({ toolBatchSize: 32, maxToolRounds: 96 });

// A batch boundary is not permission to exceed the caller's hard limit.
// Keep the existing tool loop, approval context and execution records intact.
function planToolBatch({ rounds = [], maxToolRounds = 32, batchSize = maxToolRounds,
  limit = Math.min(batchSize, maxToolRounds), signal } = {}) {
  if (signal?.aborted) {
    throw Object.assign(new Error('任务已取消'), { code: 'CHAT_ABORTED', retryable: false });
  }
  if (!Array.isArray(rounds) || !Number.isSafeInteger(maxToolRounds) || maxToolRounds < 0
      || !Number.isSafeInteger(batchSize) || batchSize < 0 || (maxToolRounds && !batchSize)
      || !Number.isSafeInteger(limit) || limit < 0 || limit > maxToolRounds
      || (limit < maxToolRounds && (limit === 0 || limit % batchSize !== 0))
      || rounds.length > limit) {
    throw new RangeError('工具批次预算或轮次状态无效。');
  }

  const decision = (reason, next = limit) => ({
    limit: next, maxToolRounds, batchSize, reason,
    extended: next > limit, remaining: next - rounds.length
  });
  if (rounds.length < limit) return decision('active');
  if (limit === maxToolRounds) return decision('hard_limit');

  const batch = rounds.slice(-batchSize);
  if (batch.some(round => !round || (round.record &&
    !['completed', 'failed'].includes(round.record.status)))) {
    return decision('unfinished');
  }
  // Invalid model actions have no record and must not earn another batch.
  if (!batch.some(round => round.record?.status === 'completed')) {
    return decision('no_success');
  }
  const tail = rounds.slice(-3);
  if (tail.length === 3) {
    if (tail.every(round => round?.record?.status !== 'completed')) {
      return decision('failure_streak');
    }
    const requestOf = round => round?.requestKey ?? round?.messages?.[0]?.content;
    const request = requestOf(tail[0]);
    if (typeof request === 'string' && request &&
        tail.every(round => requestOf(round) === request)) {
      return decision('repeated_request');
    }
  }
  return decision('next_batch', limit + Math.min(batchSize, maxToolRounds - limit));
}

module.exports = { planToolBatch, LONG_TASK_POLICY };

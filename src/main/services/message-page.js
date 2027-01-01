'use strict';

const PAGE_SIZE = 60;

function messagePage(messages, options = {}) {
  const { beforeId, firstId, all = false } = options || {};
  if (!options || typeof options !== 'object' || Array.isArray(options) || typeof all !== 'boolean'
      || [beforeId, firstId].some(value => value !== undefined && (typeof value !== 'string' || !value))
      || (firstId && (beforeId || all))) throw new Error('消息分页参数无效。');

  const end = beforeId ? messages.findIndex(item => item.id === beforeId) : messages.length;
  if (end < 0) throw new Error('找不到原消息，请重新打开任务。');
  const saved = firstId ? messages.findIndex(item => item.id === firstId) : -1;
  const start = all ? 0 : saved >= 0 ? saved : Math.max(0, end - PAGE_SIZE);
  return { messages: messages.slice(start, end), earlier: start, pageSize: PAGE_SIZE };
}

module.exports = { messagePage };

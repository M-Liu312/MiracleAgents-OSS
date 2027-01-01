'use strict';

const { traceText, CREDENTIAL_PATH } = require('../services/trace-redaction');

// 只生成审批弹窗所需的视图。对大变更展示连续替换区间，限制比对内存和 IPC 体积。
function writePreview(file, before, after) {
  const sizes = { before: Buffer.byteLength(before), after: Buffer.byteLength(after) };
  if (CREDENTIAL_PATH.test(file) || /[\\/]\.codex[\\/]/i.test(file)
      || /-----BEGIN [ A-Z0-9-]*PRIVATE KEY-----/i.test(before + '\n' + after)) return { ...sizes, hidden: true };
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
  if (before.length > 100000 || after.length > 100000) return { ...sizes, truncated: true, rows: [] };
  const old = lines(before);
  const next = lines(after);
  let start = 0, left = old.length, right = next.length;
  while (start < left && start < right && old[start] === next[start]) start++;
  while (left > start && right > start && old[left - 1] === next[right - 1]) { left--; right--; }
  const width = right - start + 1;
  const cells = width * (left - start + 1);
  const table = cells <= 250000 ? new Uint32Array(cells) : null;
  const index = (i, j) => (i - start) * width + j - start;
  if (table) {
    for (let i = left - 1; i >= start; i--) {
      for (let j = right - 1; j >= start; j--) {
        table[index(i, j)] = old[i] === next[j] ? table[index(i + 1, j + 1)] + 1
          : Math.max(table[index(i + 1, j)], table[index(i, j + 1)]);
      }
    }
  }
  const rows = [];
  let truncated = false;
  let i = start, j = start;
  while (i < left || j < right) {
    if (table && i < left && j < right && old[i] === next[j]) { i++; j++; continue; }
    if (rows.length === 100) { truncated = true; break; }
    const remove = j === right || (i < left && (!table || table[index(i + 1, j)] >= table[index(i, j + 1)]));
    const line = remove ? old[i++] : next[j++];
    const text = line.replace(/\r?\n$/, '').replace(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/gu, '�');
    if (text.length > 320) truncated = true;
    rows.push({ sign: remove ? '-' : '+', line: remove ? i : j, text: traceText(text, 320),
      ending: line.endsWith('\r\n') ? 'CRLF' : line.endsWith('\n') ? 'LF' : 'EOF' });
  }
  return { ...sizes, rows, truncated, block: !table };
}

module.exports = { writePreview };

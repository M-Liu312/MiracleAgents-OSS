'use strict';

const { isInside, normalizeFolderPath } = require('./permission-store');

const states = new WeakMap();

function mutationState(permissions) {
  if (!states.has(permissions)) {
    states.set(permissions, { writing: new Set(), teamWrites: new Set(), operations: new Set() });
  }
  return states.get(permissions);
}

function overlaps(a, b) {
  if (!a.nativeTeam && !b.nativeTeam) return false;
  if (!a.shell && !b.shell) return a.path === b.path;
  return (a.shell && isInside(a.path, b.path)) || (b.shell && isInside(b.path, a.path));
}

// 审批可并行。先提交的操作使其他冲突的审批失效，不能等它结束后再用原审批执行。
async function withMutation(permissions, context, target, shell, operation) {
  const { operations } = mutationState(permissions);
  const entry = {
    nativeTeam: Boolean(context.codex && context.groupId && context.agentId),
    path: normalizeFolderPath(target), shell, active: false
  };
  const busy = () => [...operations].some(other => other.active && overlaps(entry, other));
  entry.stale = busy();
  operations.add(entry);
  try {
    return await operation(resolved => {
      entry.path = normalizeFolderPath(resolved);
      if (entry.stale || busy()) {
        throw Object.assign(new Error('同一项目有冲突的命令或文件改动，请核实最新状态后重试。'), { code: 'write_conflict' });
      }
      entry.active = true;
      for (const other of operations) {
        if (other !== entry && overlaps(entry, other)) other.stale = true;
      }
    });
  } finally {
    operations.delete(entry);
  }
}

module.exports = { mutationState, withMutation };

'use strict';

const { removeDependencyCycles } = require('./plan-utils');

const MAX_DELEGATION_DEPTH = 3;

function lineage(steps, step) {
  const branch = [step];
  while (step.parentIndex !== undefined) {
    step = steps[step.parentIndex];
    if (!step || branch.includes(step)) throw new Error('子任务来源无效。');
    branch.push(step);
  }
  return branch;
}

function independentPeers(steps, step, agents, coordinatorId, isActive) {
  const excluded = new Set(lineage(steps, step).map(s => s.agentId));
  excluded.add(coordinatorId);
  return agents.filter(agent => !excluded.has(agent.id) && isActive(agent.id))
    .map(({ id, role }) => ({ id, role: role?.slice(0, 80) }));
}

// 一个原计划步骤及其所有后代共用一份工具预算。等待其他原步骤不合并两条预算。
function remainingRounds(steps, step, limit, reserveRefresh = false) {
  let current = lineage(steps, step).at(-1);
  let remaining = limit;
  for (;;) {
    remaining -= current.toolRounds || 0;
    if (reserveRefresh && current !== step && current.refreshEvidence) {
      remaining -= current.refreshEvidence.filter(i => current.toolCalls[i].action === 'team.ask').length;
    }
    if (current.childIndex === undefined) break;
    if (!(current.childIndex > current.index) || steps[current.childIndex]?.parentIndex !== current.index) {
      throw new Error('子任务链无效。');
    }
    current = steps[current.childIndex];
  }
  return Math.max(0, remaining);
}

function dependenciesOf(step) {
  return [...new Set([...(step.dependsOn || []), ...(step.waitForSources || [])])];
}

function validDependencies(steps) {
  const graph = steps.map(dependenciesOf);
  if (graph.some(edges => edges.some(i => !Number.isInteger(i) || !steps[i]))) return false;
  const cleaned = removeDependencyCycles(graph);
  return graph.every((edges, i) => edges.length === cleaned[i].length);
}

module.exports = { MAX_DELEGATION_DEPTH, lineage, independentPeers, remainingRounds, dependenciesOf, validDependencies };

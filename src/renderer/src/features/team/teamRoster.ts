import type { TeamAgent } from '../../../../preload/types';

export function agentName(agents: TeamAgent[], id?: string | null) {
  return agents.find(agent => agent.id === id)?.name || '团队成员';
}

export const capabilityLabels = {
  routine: '基础整理', standard: '常规专业工作', advanced: '复杂推理与核验'
};

export function filterMembers(agents: TeamAgent[], text: string, modelLabel: (agent: TeamAgent) => string) {
  const keyword = text.trim().toLowerCase();
  if (!keyword) return agents;
  return agents.filter(agent => [agent.name, agent.role, ...agent.tags, modelLabel(agent)]
    .some(value => value?.toLowerCase().includes(keyword)));
}

export function teamRoster(agents: TeamAgent[], memberIds: string[], coordinatorId?: string) {
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const members = memberIds.map(id => byId.get(id)).filter((agent): agent is TeamAgent => Boolean(agent));
  const enabled = members.filter(agent => agent.enabled !== false);
  const automatic = enabled.find(agent => agent.id === 'agent-coordinator') ?? enabled[0];
  const coordinator = coordinatorId ? enabled.find(agent => agent.id === coordinatorId) : automatic;
  const error = !enabled.length ? '请至少选择一位已启用的成员。'
    : !coordinator ? '指定的总调度已停用或不在本群，请重新选择。' : '';
  return { members, enabled, automatic, coordinator, error };
}

import type { TeamStep, TeamToolCall } from '../../../../preload/types';
import { blockingSteps, stepDependencies, stepState, stepWait } from './executionLayout';

const OPERATIONS: Record<string, string> = {
  'fs.list': '列出目录', 'fs.read': '读取文件', 'fs.write': '写入文件', 'fs.mkdir': '创建目录',
  'fs.search': '搜索项目文件',
  'shell.exec': '执行命令', 'mcp.call': '调用外部工具', 'team.ask': '成员咨询', 'team.delegate': '拆分子任务',
  'team.depend': '补充依赖',
  'skill.list': '查看技能目录', 'skill.read': '读取技能资料', 'user.ask': '向你提问'
};

export function operationLabel(call: TeamToolCall) {
  return OPERATIONS[call.action] ?? '工具操作';
}

export function operationResult(call: TeamToolCall) {
  if (call.code === 'verify_write') return '写入待核对';
  if (call.code === 'write_verified') return '已核对并复用';
  if (call.code === 'approval_interrupted') return '审批中断，未执行';
  if (call.code === 'awaiting_approval') return '等待审批';
  if (call.code === 'write_conflict') return '发现冲突，未提交';
  if (call.code === 'user_denied') return '已拒绝';
  if (call.timedOut) return '超时，结果未知';
  if (call.uncertain) return '结果未知';
  if (call.exitCode != null) return `退出码 ${call.exitCode}`;
  if (call.status === 'completed') return '已返回成功';
  if (call.status === 'running') return '执行中';
  return call.status === 'failed' ? '失败' : '未收到结果';
}

const STEP_PHASE = { queued: '未派发', work: '执行中断', review: '验收中断', rework: '返工中断' };

export function stepStatusLabel(step: TeamStep, steps: TeamStep[]) {
  if (step.interruptedPhase) return STEP_PHASE[step.interruptedPhase];
  if (step.status === 'running') return stepWait(step) ?? '执行中';
  if (step.status === 'completed') return '已完成';
  if (step.status === 'failed') return '失败';
  if (step.status === 'skipped') return blockingSteps(step, steps).length ? '被阻塞' : '已跳过';
  if (step.status === 'canceled') return '已取消';
  if (step.revision) return '待修订';
  if (step.replacement) return '待接手';
  if (step.childIndex !== undefined && !steps.some(item => item.index === step.childIndex && item.status === 'completed')) return '等待子任务';
  const pending = stepDependencies(step).filter(index => !steps.some(item => item.index === index && item.status === 'completed'));
  if (!pending.length) return '排队中';
  return (pending.length > 1 ? '等待 ' : '等待步骤 ') + pending.map(index => index + 1).join('、');
}

export function stepProgress(steps: TeamStep[]) {
  const working = steps.filter(step => stepState(step) === 'running');
  const waiting = steps.filter(step => stepState(step) === 'waiting');
  return { working, waiting, allWaiting: waiting.length > 0 && !working.length };
}

export function stepOutcomes(steps: TeamStep[]) {
  const blockers = new Map<TeamStep, TeamStep[]>();
  for (const step of steps) {
    const causes = blockingSteps(step, steps);
    if (causes.length) blockers.set(step, causes);
  }
  return {
    ...stepProgress(steps),
    completed: steps.filter(step => step.status === 'completed'),
    failed: steps.filter(step => step.status === 'failed' && !step.interruptedPhase),
    blocked: [...blockers.keys()],
    blockers,
    uncertain: steps.filter(step => step.toolCalls?.some(call => call.uncertain))
  };
}

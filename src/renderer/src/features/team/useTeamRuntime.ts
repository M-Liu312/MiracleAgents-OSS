import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { createStore, useStore } from 'zustand';
import type { TeamEvent, TeamRun, TeamSnapshot, TeamStep, TeamToolCall } from '../../../../preload/types';
import type { ThreadProgress } from './TeamThreads';
import { verificationLabel } from './StepEvidence';
import { operationLabel } from './stepOutcome';
import { ACTIVE_RUN_STATUSES, subscribeTeamEvents, TEAM_KEY } from './teamEvents';

function toolLabel(tool: TeamToolCall) {
  if (tool.action === 'user.ask') {
    return tool.reusedFrom === undefined ? '确认偏好' : `沿用步骤 ${tool.reusedFrom + 1} 的决定`;
  }
  if (tool.viaName) return `咨询 ${tool.peerName} → ${tool.viaName}`;
  return tool.peerName ? `向${tool.peerName}咨询` : operationLabel(tool);
}

export interface LiveRun {
  groupId: string;
  goal: string;
  usage?: TeamRun['usage'];
  runCostLimit?: number | null;
  runId: string;
  status: TeamRun['status'];
  summary: string;
  steps: TeamStep[];
  plan?: TeamRun['plan'];
  synthesis: string;
  synthesisAgentId?: string | null;
}

export interface InteractionFeedItem {
  id: string;
  runId: string;
  at: number;
  text: string;
  tone?: 'active' | 'completed' | 'failed' | 'waiting';
}

interface Activity {
  runs: LiveRun[];
  progress: Record<string, ThreadProgress>;
  feed: InteractionFeedItem[];
  activeThread: string | null;
  error: string;
}

const empty: Activity = { runs: [], progress: {}, feed: [], activeThread: null, error: '' };

function createRuntime() {
  const store = createStore<Map<string, Activity>>(() => new Map());
  let sequence = 0;
  let endedBeforeSnapshot: Set<string> | null = new Set();
  function update(groupId: string, patch: Partial<Activity>) {
    const groups = store.getState();
    const previous = groups.get(groupId) ?? empty;
    store.setState(new Map(groups).set(groupId, { ...previous, ...patch }), true);
  }

  // 首次打开团队页时，主进程可能已经开始执行。只补齐未收到启动事件的运行。
  function initialize(runs: TeamRun[]) {
    if (!endedBeforeSnapshot) return;
    for (const run of runs) {
      if (!ACTIVE_RUN_STATUSES.has(run.status) || endedBeforeSnapshot.has(run.id)) continue;
      const current = store.getState().get(run.groupId)?.runs ?? [];
      if (current.some(item => item.runId === run.id)) continue;
      const live: LiveRun = {
        runId: run.id, groupId: run.groupId, goal: run.goal, status: run.status, usage: run.usage,
        runCostLimit: run.runCostLimit, steps: run.steps, plan: run.plan, synthesis: '',
        summary: run.plan?.summary || run.goal, synthesisAgentId: run.coordinatorId
      };
      update(run.groupId, { runs: [...current, live] });
    }
    endedBeforeSnapshot = null;
  }

  function receive(event: TeamEvent) {
    const { groupId, runId } = event;
    const state = store.getState().get(groupId) ?? empty;
    const patch: Partial<Activity> = {};
    const log = (text: string, tone: InteractionFeedItem['tone'] = 'active') => {
      if (!runId) return;
      const item = { id: String(++sequence), runId, at: Date.now(), text, tone };
      patch.feed = [...state.feed.slice(-59), item];
    };

    if ('threadKey' in event) {
      const key = event.threadKey;
      const progress = { ...state.progress };
      switch (event.type) {
        case 'agent-message-started':
          progress[key] = { label: '正在分析补充要求…', at: Date.now() };
          log(`你向 ${event.agentName} 发送了补充消息。`);
          break;
        case 'agent-message-activity':
          progress[key] = { label: event.label, phase: event.phase, at: Date.now() };
          break;
        case 'agent-message-delta':
          if (/^(正在请求工具操作|已完成工具操作|工具操作未完成)/.test(event.content)) return;
          progress[key] = { content: event.content, at: progress[key]?.at ?? Date.now() };
          break;
        case 'agent-message-completed':
          delete progress[key];
          log(`${event.agentName} 已回复你的补充消息。`, 'completed');
          break;
        case 'agent-message-failed':
          delete progress[key];
          log(`${event.agentName} 回复失败：${event.error}`, 'failed');
          break;
      }
      update(groupId, { ...patch, progress });
      return;
    }

    if (event.type === 'run-started') {
      const run: LiveRun = {
        groupId, runId: event.runId, goal: event.run.goal, runCostLimit: event.run.runCostLimit, status: 'planning',
        usage: event.run.usage, steps: event.resumed ? event.run.steps : [], synthesis: '',
        summary: event.resumed ? '正在恢复已完成的步骤…' : '正在理解目标并分工…'
      };
      log(event.resumed ? '已核对任务进度，继续原有分工。' : '总调度官已接收目标，正在拆解任务。');
      const others = state.runs.filter(item => item.runId !== runId);
      const background = event.run.origin === 'automation' && others.length > 0;
      update(groupId, background ? { ...patch, runs: [...others, run] }
        : { ...patch, runs: [run, ...others], activeThread: null, error: '' });
      return;
    }

    if ('run' in event) endedBeforeSnapshot?.add(event.runId);
    const current = state.runs.find(run => run.runId === runId);
    if (!current) return;
    if ('stepIndex' in event && (event.type.startsWith('step-') || event.type.startsWith('tool-') || event.type === 'agent-delta')) {
      const step = current.steps.find(item => item.index === event.stepIndex);
      if (step?.taskId && event.taskId && step.taskId !== event.taskId) return;
      if (event.type === 'step-started') {
        if (step?.attemptNo && (event.attemptNo ?? 0) <= step.attemptNo) return;
      } else if (step?.attemptId !== event.attemptId) return;
      if (step?.attemptId && step.status !== 'running' &&
          ['step-activity', 'agent-delta', 'tool-started', 'tool-completed', 'step-completed', 'step-failed', 'step-canceled', 'step-verification'].includes(event.type)) return;
      if (step?.status === 'canceled' && event.type !== 'step-started') return;
    }
    const change = (fields: Partial<LiveRun>) => {
      patch.runs = state.runs.map(run => run === current ? { ...run, ...fields } : run);
    };
    const changeStep = (index: number, fields: Partial<TeamStep>) => {
      change({ steps: current.steps.map(step => step.index === index ? { ...step, wait: null, ...fields } : step) });
    };

    switch (event.type) {
      case 'run-usage':
        change({ usage: event.usage });
        break;
      case 'plan-ready':
        change({ status: 'running', summary: event.plan?.summary || '已完成分工', steps: event.steps, plan: event.plan });
        log(event.resumed ? `复用 ${event.steps.filter(step => step.status === 'completed').length} 个已完成步骤。`
          : `分工完成，共 ${event.steps.length} 个步骤。`);
        break;
      case 'step-reassigned':
      case 'step-dependencies': {
        const { step, plan } = event;
        change({ steps: current.steps.map(item => item.index === step.index ? step : item), plan });
        if (event.type === 'step-reassigned') {
          log(`步骤 ${step.index + 1} · ${event.agentName}接替${step.replacement?.rework.agentName}重新核验`, 'waiting');
          break;
        }
        const sources = step.toolCalls?.find(call => call.action === 'team.depend')?.sourceSteps?.map(index => index + 1).join('、');
        log(`步骤 ${step.index + 1} 补充依赖 · 步骤 ${sources}`, 'waiting');
        break;
      }
      case 'step-delegated': {
        const { child, parent, plan } = event;
        if (current.steps.some(step => step.index === child.index)) break;
        const steps = current.steps.map(step => step.index === parent.index ? parent : step);
        change({ steps: [...steps, child], plan });
        log(`${event.agentName} 拆出子任务 · 步骤 ${child.index + 1}`);
        break;
      }
      case 'step-started': {
        const previous = current.steps.find(item => item.index === event.stepIndex);
        const step: TeamStep = {
          ...previous, index: event.stepIndex, agentId: event.agentId, task: event.task,
          taskId: event.taskId ?? previous?.taskId, attemptId: event.attemptId, attemptNo: event.attemptNo,
          dependsOn: event.dependsOn ?? previous?.dependsOn, status: 'running', wait: null, content: '', activity: '开始执行',
          startedAt: previous?.startedAt ?? new Date(event.at || Date.now()).toISOString(), endedAt: null
        };
        if (previous) changeStep(step.index, step);
        else change({ steps: [...current.steps, step] });
        log(event.dependsOn?.length
          ? `${event.agentName} 的依赖已满足，开始执行步骤 ${event.stepIndex + 1}。`
          : `${event.agentName} 已并行启动步骤 ${event.stepIndex + 1}。`);
        break;
      }
      case 'step-verification': {
        const { status } = event.verification;
        let label = verificationLabel[status];
        if (status === 'reworking' && event.rework?.first) label = '第 2 次返工';
        if (status === 'reworking' && event.rework?.upgraded) label = `升级返工 · ${event.agentName}接手`;
        changeStep(event.stepIndex, {
          agentId: event.agentId, verification: event.verification, rework: event.rework, activity: label,
          ...(event.routing && { routing: event.routing }),
          ...(status === 'reworking' && { status: 'queued', content: '' })
        });
        log(`步骤 ${event.stepIndex + 1} · ${label}`, status === 'passed' ? 'completed'
          : status === 'failed' || status === 'unverified' ? 'failed' : 'active');
        break;
      }
      case 'step-activity':
        changeStep(event.stepIndex, { status: 'running', activity: event.label, wait: event.wait });
        break;
      case 'tool-started':
      case 'tool-completed': {
        const tool = event.toolCall;
        const label = toolLabel(tool);
        const outcome = tool.status === 'failed' ? '未成功' : '已完成';
        const step = current.steps.find(item => item.index === event.stepIndex);
        if (!step) return;
        const toolCalls = [...(step.toolCalls ?? [])];
        const pending = toolCalls.at(-1);
        if (event.type === 'tool-completed' && pending?.status === 'running'
          && pending.action === tool.action && pending.startedAt === tool.startedAt) {
          toolCalls[toolCalls.length - 1] = tool;
        } else {
          toolCalls.push(tool);
        }
        changeStep(step.index, { status: 'running', activity: event.type === 'tool-started' ? label : `${label} · ${outcome}`, toolCalls });
        if (event.type === 'tool-started') log(`${event.agentName} · ${label}`);
        else if (tool.peerName || tool.action === 'user.ask') log(`${event.agentName} · ${label} · ${outcome}`, tool.status === 'failed' ? 'failed' : 'completed');
        break;
      }
      case 'agent-delta':
        changeStep(event.stepIndex, { status: 'running', content: event.content, activity: '正在输出结果' });
        break;
      case 'step-completed':
        changeStep(event.stepIndex, { status: 'completed', endedAt: new Date(event.at || Date.now()).toISOString(),
          content: event.content, activity: '结果已返回总调度官' });
        log(`${event.agentName} 完成步骤 ${event.stepIndex + 1}，结果已回流。`, 'completed');
        break;
      case 'step-canceled':
        changeStep(event.stepIndex, { status: 'canceled', endedAt: new Date(event.at || Date.now()).toISOString(),
          error: event.error, activity: '已停止' });
        log(`${event.agentName} 的步骤 ${event.stepIndex + 1} 已停止。`, 'waiting');
        break;
      case 'step-failed':
      case 'step-skipped': {
        const failed = event.type === 'step-failed';
        changeStep(event.stepIndex, { status: failed ? 'failed' : 'skipped', endedAt: new Date(event.at || Date.now()).toISOString(),
          error: event.error, activity: failed ? '执行失败' : '依赖未完成，已跳过' });
        if (failed) log(`${event.agentName} 步骤失败：${event.error}`, 'failed');
        else log(`${event.agentName} 的步骤因前置依赖未完成而跳过。`, 'waiting');
        break;
      }
      case 'synthesis-started':
        change({ status: 'synthesizing', synthesisAgentId: event.agentId });
        log('各成员结果已回流，总调度官正在汇总最终回答。');
        break;
      case 'synthesis-delta':
        change({ synthesis: event.content });
        break;
      case 'run-paused':
      case 'run-partial':
      case 'run-completed':
      case 'run-failed':
      case 'run-canceled':
        patch.runs = state.runs.filter(run => run !== current);
        if (event.type === 'run-paused') log('任务已暂停，进度已保存。', 'waiting');
        if (event.type === 'run-partial') log(event.run.error || '团队部分完成，已保留成功成员的交付结果。', 'waiting');
        if (event.type === 'run-completed') log('团队任务完成，已交付最终结果。', 'completed');
        if (event.type === 'run-canceled') log('团队任务已停止。', 'waiting');
        if (event.type === 'run-failed') {
          const error = event.error || event.run.error || '团队任务失败';
          if (state.runs[0] === current) patch.error = error;
          log(error, 'failed');
        }
        break;
      default:
        return;
    }
    update(groupId, patch);
  }
  return { store, initialize, receive, update };
}

export type TeamRuntime = ReturnType<typeof createRuntime>;

export function useGroupActivity(runtime: TeamRuntime, groupId?: string) {
  return useStore(runtime.store, groups => groupId ? groups.get(groupId) ?? empty : empty);
}

export function useTeamRuntime(visible: boolean, initialRuns: TeamRun[] | undefined, onStart: (groupId: string, runId: string) => void) {
  const [runtime] = useState(createRuntime);
  const client = useQueryClient();
  const events = useRef<ReturnType<typeof subscribeTeamEvents> | null>(null);
  const started = useRef(onStart);
  useLayoutEffect(() => { started.current = onStart; }, [onStart]);
  useLayoutEffect(() => {
    if (initialRuns) runtime.initialize(initialRuns);
  }, [runtime, initialRuns]);

  useEffect(() => {
    const subscription = subscribeTeamEvents(event => {
      // 撤下实时步骤前先交接最终记录，避免等待快照期间退回旧分工。
      if ('run' in event && event.type !== 'run-started'
        && runtime.store.getState().get(event.groupId)?.runs.some(run => run.runId === event.runId)) {
        client.setQueryData<TeamSnapshot>(TEAM_KEY, snapshot => {
          const index = snapshot?.runs.findIndex(run => run.id === event.runId && run.groupId === event.groupId) ?? -1;
          if (!snapshot || index < 0) return;
          const runs = snapshot.runs.slice();
          runs[index] = event.run;
          return { ...snapshot, runs };
        });
      }
      runtime.receive(event);
      if (event.type === 'run-started' && event.run.origin !== 'automation') started.current(event.groupId, event.runId);
      switch (event.type) {
        case 'run-started': case 'run-paused': case 'run-completed': case 'run-partial':
        case 'run-canceled': case 'run-failed': case 'agent-message-started':
        case 'agent-message-completed': case 'agent-message-failed':
          void client.invalidateQueries({ queryKey: TEAM_KEY });
      }
    });
    events.current = subscription;
    return subscription.unsubscribe;
  }, [client, runtime]);

  useEffect(() => { events.current?.setVisible(visible); }, [visible]);
  return runtime;
}

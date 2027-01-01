'use strict';

const { resolveContextBudget } = require('../services/context-budget');

const path = require('node:path');
const { parseUsage } = require('../services/usage-store');
const { createToolRound, prepareNextToolContext, summarizeCompletedRound } = require('../services/tool-context');
const { actionKey, fingerprint } = require('../services/craft-checkpoint');
const { recoverToolContext } = require('../services/context-recovery');
const { planToolBatch } = require('../services/tool-round-budget');
const { TOOL_LABELS } = require('../services/project-run-trace');
const { traceText } = require('../services/trace-redaction');

const {
  READ_ONLY_ACTIONS,
  extractToolAction,
  formatToolObservation
} = require('./agent-tool-runner');

function visibleToolChatContent(text) {
 const value = String(text || '');
 const raw = value.trimStart();
 const marker = '<<<MA_TOOL_CALL';
 //仅隐藏正在生成的独立调用，保留正文中的代码和协议示例。
 return raw && (raw.startsWith(marker) || marker.startsWith(raw)) ? '' : value;
}

function describeToolAction(action) {
  const args = action?.args || {};
  let detail = '';
  if (action?.action === 'mcp.call') detail = `${args.server}/${args.tool}`;
  else if (args.path) detail = String(args.path).split(/[\\/]/).pop() || args.path;
  detail = traceText(detail, 120);
  return `${TOOL_LABELS[action?.action] || action?.action || '工具操作'}${detail ? `：${detail}` : ''}`;
}

function toolLoopError(code, message) {
 return Object.assign(new Error(message), { code });
}

function checkCancellation(signal) {
 if (signal?.aborted) throw toolLoopError('CHAT_ABORTED', '任务已取消。');
}

function requireModelContent(result, signal) {
 checkCancellation(signal);
 if (['cancelled', 'canceled'].includes(result?.status)) {
 throw toolLoopError('CHAT_ABORTED', '模型请求已取消。');
 }
 if (result?.complete === false || (result?.status && result.status !== 'completed')) {
 throw toolLoopError('MODEL_RESULT_INCOMPLETE', '模型回答未完整生成，禁止执行工具。');
 }
 if (typeof result?.content !== 'string' || !result.content.trim()) {
 throw toolLoopError('EMPTY_STREAM', '模型未返回有效正文，已停止工具循环。');
 }
 return result.content;
}

function missingTargetKey(tool) {
 const args = tool.args || {};
 if (tool.action.startsWith('fs.') && args.path) {
 return JSON.stringify([tool.action, path.normalize(args.path)]);
 }
 if (tool.action === 'shell.exec') {
 return JSON.stringify([tool.action, path.normalize(args.cwd || '.'), args.command]);
 }
 return null;
}

function addUsage(total, { usage, cacheReported, writeReported }) {
  const previous = total?.input_tokens_details;
  const details = {};
  // 缺失轮次不能补零。部分上报的样本由逐次计量账本独立统计。
  if (cacheReported && (!total || previous?.cached_tokens != null)) {
    details.cached_tokens = (previous?.cached_tokens ?? 0) + usage.cacheReadTokens;
  }
  if (writeReported && (!total || previous?.cache_write_tokens != null)) {
    details.cache_write_tokens = (previous?.cache_write_tokens ?? 0) + usage.cacheWriteTokens;
  }
  return {
    input_tokens: (total?.input_tokens ?? 0) + usage.inputTokens,
    output_tokens: (total?.output_tokens ?? 0) + usage.outputTokens,
    total_tokens: (total?.total_tokens ?? 0) + usage.totalTokens,
    ...(Object.keys(details).length && { input_tokens_details: details }),
    output_tokens_details: {
      reasoning_tokens: (total?.output_tokens_details?.reasoning_tokens ?? 0) + usage.reasoningTokens
    }
  };
}

async function runToolChat(options = {}) {
  const {
    callModel,
    messages,
    toolRunner = null,
    executeContext = {},
    maxToolRounds = 32,
    toolBatchSize = maxToolRounds,
    signal = null,
    onModelActivity = null,
    onToolStart = null,
    onToolComplete = null,
    onCheckpoint = null,
    resume = null
  } = options;

  if (typeof callModel !== 'function') throw new Error('缺少模型调用函数。');
  if (!Array.isArray(messages)) throw new Error('模型消息必须是数组。');

  const baseMessages = messages.slice();
  const restored = resume?.entries || [];
  const priorEntries = restored.map(item => item.summary);
  const rounds = restored.map(({ summary, key }) => ({
    record: summary.status === 'invalid' ? null : summary, requestKey: key
  }));
  const batchPolicy = { rounds, maxToolRounds, batchSize: toolBatchSize, signal };
  let limit = Math.min(toolBatchSize, maxToolRounds);
  if (rounds.length) {
    limit = Math.min(Math.ceil(rounds.length / toolBatchSize) * toolBatchSize, maxToolRounds);
  }
  const toolCalls = [];
  const missingTargets = new Set(restored.map(item => item.missingKey).filter(Boolean));
  const completedChanges = new Set(restored.filter(item => !READ_ONLY_ACTIONS.has(item.summary.action)
    && item.summary.status === 'completed').map(item => item.key));
  let previousRequest = null;
  let totalUsage = null;
  let unknownUsageRounds =0;
  let content = '';
  let toolRounds = rounds.length;
  let activeBudget = options.contextBudget ?? resolveContextBudget(options.config, { maxTokens: options.maxTokens });
  // 本地窗口每次启动重新计算。只有上游拒绝后成功缩减的限制跨运行保留。
  let upstreamInputTokens = resume?.upstreamInputTokens;
  if (upstreamInputTokens && upstreamInputTokens < activeBudget.inputTokens) {
    activeBudget = { ...activeBudget, inputTokens: upstreamInputTokens };
  }

  function finishRound(round, key, missingKey, blocked) {
    if (key) round.requestKey = key;
    rounds.push(round);
    toolRounds += 1;
    if (!onCheckpoint) return;
    const summary = summarizeCompletedRound(round, toolRounds - 1);
    delete summary.error;
    if (summary.status === 'completed' && ['fs.write', 'fs.mkdir'].includes(summary.action)) {
      completedChanges.add(key);
    }
    onCheckpoint({ finished: { key, summary, missingKey }, blocked, upstreamInputTokens });
  }

  // 原生 RPC 和文本协议共用工具执行、批次预算、检查点及运行轨迹。
  async function invokeTool(action, toolSignal = signal) {
    checkCancellation(signal);
    const batch = planToolBatch({ ...batchPolicy, limit });
    limit = batch.limit;
    if (!batch.remaining) throw toolLoopError('TOOL_ROUND_LIMIT', '已达到本次执行的工具预算。');
    checkCancellation(toolSignal);
    return executeTool(action, toolRounds, toolSignal);
  }

  for (let modelRound = toolRounds; modelRound <= maxToolRounds || modelRound === 0; modelRound += 1) {
    const batch = planToolBatch({ ...batchPolicy, limit });
    limit = batch.limit;
    const finalInstruction = toolRounds > 0 && batch.remaining === 0
      ? { role: 'user', content: '工具调用轮数已达上限。不要再调用工具，请立即基于已有结果输出最终答复。' }
      : options.nativeTools && restored.length
        ? { role: 'user', content: '从已核实的检查点继续原任务。沿用用户已给出的回答，跳过已完成的改动和命令。' }
        : null;
    const contextInput = {
      baseMessages,
      rounds: rounds.slice(restored.length),
      priorEntries,
      requiredTurn: options.requiredTurn,
      requiredTexts: options.requiredTexts,
      attachmentTextCosts: options.attachmentTextCosts,
      finalInstruction,
      budget: activeBudget,
      config: options.config,
      maxTokens: options.maxTokens,
      signal
    };
    let prepared;
    try {
      prepared = prepareNextToolContext(contextInput, previousRequest);
    } catch (error) {
      // 普通历史先按原预算筛选。仅在必要内容放不下时让出部分输出空间。
      const expanded = activeBudget.maxRequiredInput;
      if (error?.code !== 'CONTEXT_BUDGET_EXCEEDED' || upstreamInputTokens || !(expanded > activeBudget.inputTokens)) throw error;
      activeBudget = { ...activeBudget, inputTokens: expanded,
        outputReserve: activeBudget.contextWindow - activeBudget.safetyReserve - expanded };
      contextInput.budget = activeBudget;
      prepared = prepareNextToolContext(contextInput, null);
    }
    onModelActivity?.({
      phase: 'start', round: modelRound, toolRounds,
      context: { ...prepared.diagnostics, batch }
    });
    checkCancellation(signal);

    const request = ({ messages, diagnostics }, reduced = false) => callModel({
      ...(options.nativeTools && { invokeTool }),
      messages, signal, toolRounds, modelRound, maxTokens: activeBudget.outputReserve,
      estimatedTokens: diagnostics.estimatedTokens, reduced: reduced || Boolean(upstreamInputTokens)
    });
    let result;
    try {
      result = await request(prepared);
      previousRequest = prepared;
    } catch (error) {
      checkCancellation(signal);
      if (options.nativeTools) throw error;
      const reduced = recoverToolContext(contextInput, prepared, error);
      if (!reduced) throw error;
      onModelActivity?.({
        phase: 'retry', round: modelRound, toolRounds,
        context: { ...reduced.diagnostics, batch, retry: true }
      });
      checkCancellation(signal);
      result = await request(reduced, true);
      previousRequest = reduced;
      upstreamInputTokens = reduced.diagnostics.inputTokens;
      activeBudget = { ...activeBudget, inputTokens: upstreamInputTokens };
    }
    content = requireModelContent(result, signal);
    if (result.usage && Object.keys(result.usage).length) {
      const parsed = parseUsage(result.usage);
      totalUsage = addUsage(totalUsage, parsed);
      if (!parsed.usage.totalTokens || parsed.usage.incompleteInput) unknownUsageRounds++;
    } else unknownUsageRounds++;
    onModelActivity?.({ phase: 'complete', round: modelRound, toolRounds, result });

    const parsed = toolRunner && !options.nativeTools
      ? options.parseDocument?.(content) ?? extractToolAction(content, toolRunner) : null;
    const toolAction = parsed && options.resolveToolAction ? options.resolveToolAction(parsed) : parsed;

    checkCancellation(signal);
    if (toolAction && toolRounds >= limit) {
      const reason = {
        failure_streak: '批次末尾连续失败，已停止续接。',
        repeated_request: '批次末尾连续重复请求，已停止续接。',
        no_success: '本批没有成功操作，已停止续接。'
      }[batch.reason] || '已达到工具调用轮数上限。';
      throw toolLoopError('TOOL_ROUND_LIMIT', reason + '未获得最终答复。');
    }
    if (toolAction?.action === 'team.delegate' || toolAction?.action === 'team.depend') {
      // 协议解析失败消耗轮数，但没有执行工具。只有本轮从未执行、也未恢复工具时允许纠正后再申请。
      const rejectedOnly = !restored.length && !toolCalls.length;
      if (toolAction.invalid || !options.allowPlanChange || (!rejectedOnly && toolRounds !== toolCalls.length)) {
        throw toolLoopError('DELEGATION_BLOCKED', toolAction.invalid || '当前步骤不能再拆解或补充依赖。');
      }
      return { planChange: toolAction, toolRounds: toolRounds + 1 };
    }
    if (toolAction?.invalid) {
      onModelActivity?.({ phase: 'invalid-tool', round: modelRound, toolRounds, reason: toolAction.invalid });
      finishRound(createToolRound({
        assistantContent: content,
        observationContent: `工具调用参数无效：${toolAction.invalid}。请修正后重试，或直接输出最终答复。`
      }), onCheckpoint || resume ? fingerprint(content) : null);
      continue;
    }

    if (!toolAction) {
      if (unknownUsageRounds && totalUsage) delete totalUsage.input_tokens_details;
      return {
        content, toolCalls, toolRounds, modelRounds: modelRound + 1,
        model: result.model || null, usage: result.usage || null,
        totalUsage, unknownUsageRounds
      };
    }

    await executeTool(toolAction, modelRound, signal);
  }
  throw toolLoopError('TOOL_ROUND_LIMIT', '工具循环结束，未获得有效交付结果。');

  async function executeTool(toolAction, modelRound, toolSignal) {
    const key = onCheckpoint || resume || options.nativeTools ? actionKey(toolAction, toolRunner.workspace?.path) : null;
    if (completedChanges.has(key)) {
      throw toolLoopError('CHECKPOINT_REPLAY', '检查点已记录相同的成功操作，已阻止重复执行。请先核实当前状态。');
    }
    const target = missingTargetKey(toolAction);
    const targetKey = target && fingerprint(target);
    if (targetKey && missingTargets.has(targetKey)) {
     throw toolLoopError('REPEATED_TOOL_FAILURE', '相同的无效路径或命令已失败，已阻止重复访问。');
    }

    const outputPreview = visibleToolChatContent(content).slice(0, 2000);
    const toolRecord = {
      id: `tool-${modelRound + 1}-${toolRounds + 1}`,
      action: toolAction.action,
      path: toolAction.args.path,
      outputPreview,
      status: 'running',
      startedAt: new Date().toISOString()
    };
    toolCalls.push(toolRecord);
    onToolStart?.(toolAction, toolRecord);

    checkCancellation(signal);
    let context = executeContext;
    if (onCheckpoint) {
      const pending = {
        key, round: toolRounds + 1, action: toolAction.action, path: toolRecord.path,
        ...(toolAction.action === 'fs.write' ? { contentHash: fingerprint(toolAction.args.content) } : {})
      };
      onCheckpoint({ pending, upstreamInputTokens });
      if (options.nativeTools) {
        context = { ...executeContext, onApprovalState(waiting) {
          try {
            onCheckpoint({ pending: waiting ? { ...pending, awaitingApproval: true } : pending, upstreamInputTokens });
          } catch {
            throw toolLoopError('CHECKPOINT_WRITE_FAILED', '无法保存审批状态，已停止操作。请检查本地存储。');
          }
        } };
      }
    }
    let observation;
    try {
      observation = await toolRunner.execute(toolAction, context, toolSignal);
    } catch (error) {
      observation = {
        ok: false,
        code: error?.code || 'tool_execution_failed',
        error: error?.message || '工具执行失败。',
        terminal: true
      };
    }

    toolRecord.status = observation.ok ? 'completed' : 'failed';
    toolRecord.code = observation.code || null;
    toolRecord.endedAt = new Date().toISOString();
    toolRecord.observation = observation;

    const missingKey = observation.code === 'ENOENT' ? targetKey : null;
    const uncertain = onCheckpoint && (observation.timedOut || observation.signal
      || (options.nativeTools && toolSignal?.aborted && !READ_ONLY_ACTIONS.has(toolAction.action))
      || toolAction.action === 'mcp.call'
      || (observation.code === 'tool_execution_failed' && ['fs.write', 'fs.mkdir', 'shell.exec'].includes(toolAction.action)));
    const blocked = !observation.ok && (observation.terminal || uncertain
      || ['CHAT_ABORTED', 'ENOTDIR'].includes(observation.code));
    finishRound(createToolRound({
      assistantContent: content,
      observationContent: formatToolObservation(toolAction.action, observation),
      record: toolRecord
    }), key, missingKey, blocked);
    onToolComplete?.(toolAction, observation, toolRecord);
    checkCancellation(toolSignal);
    if (!observation.ok) {
      const code = observation.timedOut ? 'COMMAND_TIMEOUT' : observation.code || 'tool_execution_failed';
      if (blocked) {
        throw toolLoopError(code, traceText(observation.error) || '工具操作已被终止，请核实执行结果。');
      }
      if (missingKey) missingTargets.add(missingKey);
    }
    return observation;
  }
}

module.exports = {
  runToolChat,
  requireModelContent,
  visibleToolChatContent,
  describeToolAction
};

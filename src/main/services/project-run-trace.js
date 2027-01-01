'use strict';

const { createHash } = require('node:crypto');
const { traceText, CREDENTIAL_PATH, HIDDEN } = require('./trace-redaction');

const MAX_REASONING_CHARS = 12000;
const MAX_CONTEXT_CHARS = 6000;
const MAX_OBSERVATION_CHARS = 1600;
const MAX_MEMORY_CHARS = 600;

const TOOL_LABELS = {
  'fs.list': '列出目录',
  'fs.search': '搜索项目文件',
  'user.ask': '向你提问',
  'skill.list': '查看技能目录',
  'skill.read': '读取技能资料',
  'fs.read': '读取文件',
  'fs.write': '写入文件',
  'fs.mkdir': '创建目录',
  'shell.exec': '执行命令',
  'mcp.call': '调用 MCP 工具'
};

function stepSummary({ id, type, action, round, label, status, durationMs }) {
  return { id, type, action, round, status, durationMs,
    label: type === 'tool' ? TOOL_LABELS[action] || '工具操作' : label };
}

function messageSummary(message, conversationId) {
  if (!message.run) return message;
  const { steps, ...run } = message.run;
  return { ...message, run: { ...run, conversationId, assistantMessageId: message.id,
    stepCount: steps?.length ?? 0, steps: [] } };
}

function readTrace(run, stepId) {
  if (!run) throw new Error('执行记录不存在或已删除。');
  const steps = run.steps ?? [];
  if (stepId === undefined) return steps.map(stepSummary);
  const step = steps.find(item => item.id === stepId && item.type === 'tool');
  if (!step || typeof stepId !== 'string' || !stepId) throw new Error('工具步骤不存在。');
  // 历史版本可能保存过原始参数和输出，只投影允许展示的字段。
  return {
    ...stepSummary(step),
    args: summarizeToolArgs(step.action, step.args),
    error: traceText(step.error) || null,
    outputPreview: traceText(step.outputPreview, 2000),
    observation: observationPreview(step.observation, step.args?.path)
  };
}

// 串行工具循环只会结束上一条模型步骤并追加当前步骤，重试和工具返回则更新末项。
function tracePatch(run, type, artifact) {
  const offset = Math.max(0, run.steps.length - (type === 'tool-completed' ? 1 : 2));
  const modelFinished = type !== 'tool-completed' && run.steps.at(-2)?.type === 'model';
  return {
    offset, steps: run.steps.slice(offset).map(stepSummary),
    modelRounds: run.modelRounds, toolRounds: run.toolRounds, completedRounds: run.completedRounds,
    ...(type === 'run-updated' ? { diagnostics: run.context.diagnostics } : {}),
    ...(modelFinished ? { lastUsage: run.lastUsage, taskUsage: run.taskUsage } : {}),
    ...(artifact ? { artifact } : {})
  };
}

function clipText(value, max = MAX_OBSERVATION_CHARS) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function nowIso() {
  return new Date().toISOString();
}

function durationMs(startedAt, endedAt = Date.now()) {
  const start = new Date(startedAt).getTime();
  if (!Number.isFinite(start)) return null;
  return Math.max(0, endedAt - start);
}

function contentLength(content) {
  if (typeof content === 'string') return content.length;
  if (content == null) return 0;
  try {
    return JSON.stringify(content).length;
  } catch {
    return 0;
  }
}

function summarizeToolArgs(action, args = {}) {
  const safeArgs = args && typeof args === 'object' ? args : {};
  if (action === 'fs.write') {
    return {
      path: traceText(safeArgs.path),
      bytes: typeof safeArgs.content === 'string' ? Buffer.byteLength(safeArgs.content, 'utf8')
        : Number.isSafeInteger(safeArgs.bytes) ? safeArgs.bytes : null
    };
  }
  if (action === 'fs.read' || action === 'fs.list' || action === 'fs.search' || action === 'fs.mkdir') {
    return { path: traceText(safeArgs.path) };
  }
  if (action === 'shell.exec') {
    return {
      command: traceText(safeArgs.command),
      cwd: traceText(safeArgs.cwd) || null,
      timeoutMs: Number.isFinite(safeArgs.timeoutMs) ? safeArgs.timeoutMs : null
    };
  }
  if (action === 'mcp.call') {
    return {
      server: traceText(safeArgs.server || safeArgs.serverId),
      tool: traceText(safeArgs.tool || safeArgs.toolName)
    };
  }
  return {};
}

function observationPreview(observation, requestedPath) {
  if (!observation || typeof observation !== 'object') return null;
  const preview = {};
  if (observation.timedOut) preview.timedOut = true;
  if (typeof observation.cleanupConfirmed === 'boolean') preview.cleanupConfirmed = observation.cleanupConfirmed;
  for (const key of ['code', 'error', 'path', 'command', 'cwd', 'exitCode', 'signal', 'size', 'updatedAt']) {
    const value = observation[key];
    if (typeof value === 'string' && value) preview[key] = traceText(value);
    else if (Number.isFinite(value)) preview[key] = value;
  }
  const sensitive = [requestedPath, observation.path].some(path => typeof path === 'string' && CREDENTIAL_PATH.test(path));
  for (const key of ['stdout', 'stderr', 'content', 'text']) {
    if (typeof observation[key] === 'string' && observation[key].trim()) {
      preview[key] = sensitive ? HIDDEN : traceText(observation[key], MAX_OBSERVATION_CHARS);
      break;
    }
  }
  if (Array.isArray(observation.items)) {
    preview.itemCount = Number.isSafeInteger(observation.itemCount) ? observation.itemCount : observation.items.length;
    preview.items = observation.items.slice(0, 20).map(item => ({
      name: traceText(item?.name),
      path: traceText(item?.path),
      type: traceText(item?.type),
      size: Number.isFinite(item?.size) ? item.size : null
    }));
  }
  return Object.keys(preview).length ? preview : null;
}

function artifactFromTool(action, observation = {}, args = {}) {
  if (!observation || observation.ok === false) return null;
  const path = observation.path || args.path;
  if (!path || typeof path !== 'string') return null;

  if (action === 'fs.write') {
    return {
      id: `artifact-file-${createHash('sha256').update(path).digest('base64url')}`,
      type: 'file',
      action,
      name: path.split(/[\\/]/).pop() || path,
      path,
      size: Number.isFinite(observation.size) ? observation.size : null,
      updatedAt: observation.updatedAt || nowIso()
    };
  }
  if (action === 'fs.mkdir') {
    return {
      id: `artifact-dir-${createHash('sha256').update(path).digest('base64url')}`,
      type: 'directory',
      action,
      name: path.split(/[\\/]/).filter(Boolean).pop() || path,
      path,
      size: null,
      updatedAt: nowIso()
    };
  }
  return null;
}

function createContextSnapshot(options = {}) {
  const {
    mode = 'ask',
    history = [],
    userMessage = null,
    attachments = [],
    memories = [],
    toolsEnabled = false,
    toolActions = [],
    systemPrompt = ''
  } = options;

  const sourceAttachments = userMessage?.attachments?.length ? userMessage.attachments : attachments;
  return {
    mode,
    historyCount: Array.isArray(history) ? history.length : 0,
    history: (Array.isArray(history) ? history : []).slice(-20).map((message, index) => ({
      index,
      role: message?.role || 'unknown',
      contentLength: contentLength(message?.content)
    })),
    attachmentCount: Array.isArray(sourceAttachments) ? sourceAttachments.length : 0,
    attachments: (Array.isArray(sourceAttachments) ? sourceAttachments : []).slice(0, 12).map(item => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      size: item.size,
      mimeType: item.mimeType,
      ...(item.part ? { part: item.part, partCount: item.partCount } : {}),
      relativePath: item.relativePath || null
    })),
    memoryCount: Array.isArray(memories) ? memories.length : 0,
    memories: (Array.isArray(memories) ? memories : []).slice(0, 8).map(item => ({
      id: item.id,
      content: clipText(item.content, MAX_MEMORY_CHARS)
    })),
    toolsEnabled: Boolean(toolsEnabled),
    toolActions: Array.isArray(toolActions) ? toolActions.map(String) : [],
    systemPromptPreview: clipText(systemPrompt, MAX_CONTEXT_CHARS),
    systemPromptTruncated: String(systemPrompt || '').length > MAX_CONTEXT_CHARS,
    capturedAt: nowIso()
  };
}

function createProjectRun(options = {}) {
  const {
    requestId,
    conversationId,
    assistantMessageId,
    mode = 'ask',
    providerId = null,
    model = null,
    reasoningEffort = null,
    context = null
  } = options;

  return {
    id: requestId,
    requestId,
    conversationId,
    assistantMessageId,
    status: 'running',
    mode,
    providerId,
    model,
    reasoningEffort,
    startedAt: nowIso(),
    endedAt: null,
    durationMs: null,
    modelRounds: 0,
    toolRounds: 0,
    reasoning: '',
    usage: null,
    error: null,
    context,
    steps: [],
    artifacts: []
  };
}

function finishOpenModelSteps(run, status = 'completed') {
  if (!run || !Array.isArray(run.steps)) return;
  for (const step of run.steps) {
    if (step.type === 'model' && step.status === 'running') {
      step.status = status;
      step.endedAt = nowIso();
      step.durationMs = durationMs(step.startedAt);
    }
  }
}

function startModelStep(run) {
  if (!run) return null;
  finishOpenModelSteps(run, 'completed');
  run.modelRounds += 1;
  const step = {
    id: `model-${run.modelRounds}`,
    type: 'model',
    round: run.modelRounds,
    label: `第 ${run.modelRounds} 轮模型请求`,
    status: 'running',
    startedAt: nowIso(),
    endedAt: null,
    durationMs: null
  };
  run.steps.push(step);
  return step;
}

function appendReasoning(run, reasoning) {
  if (!run) return;
  run.reasoning = clipText(reasoning || '', MAX_REASONING_CHARS);
}

function startToolStep(run, action, toolCall = {}) {
  if (!run || !action) return null;
  finishOpenModelSteps(run, 'completed');
  run.toolRounds += 1;
  const step = {
    id: toolCall.id || `tool-${run.toolRounds}`,
    type: 'tool',
    round: run.toolRounds,
    action: action.action,
    label: TOOL_LABELS[action.action] || '工具操作',
    args: summarizeToolArgs(action.action, action.args),
    status: 'running',
    startedAt: toolCall.startedAt || nowIso(),
    endedAt: null,
    durationMs: null,
    code: null,
    error: null,
    outputPreview: traceText(toolCall.outputPreview, 2000),
    observation: null
  };
  run.steps.push(step);
  return step;
}

function completeToolStep(run, action, observation = {}, toolCall = {}) {
  if (!run || !action) return null;
  let step = null;
  if (toolCall.id) step = run.steps.find(item => item.id === toolCall.id);
  if (!step) {
    step = [...run.steps].reverse().find(item =>
      item.type === 'tool' && item.action === action.action && item.status === 'running'
    );
  }
  if (!step) {
    step = startToolStep(run, action, toolCall);
  }
  if (!step) return null;

  const ok = observation?.ok !== false;
  step.status = ok ? 'completed' : 'failed';
  step.endedAt = toolCall.endedAt || nowIso();
  step.durationMs = durationMs(step.startedAt);
  step.observation = observationPreview(observation, action.args?.path);
  step.code = step.observation?.code ?? null;
  step.error = step.observation?.error ?? null;

  const artifact = artifactFromTool(action.action, observation, action.args);
  if (artifact) {
    const existingIndex = run.artifacts.findIndex(item =>
      item.path === artifact.path && item.type === artifact.type
    );
    if (existingIndex >= 0) run.artifacts[existingIndex] = artifact;
    else run.artifacts.push(artifact);
  }
  return { step, artifact };
}

function finishProjectRun(run, options = {}) {
  if (!run) return null;
  const status = options.status || 'completed';
  finishOpenModelSteps(run, status === 'completed' ? 'completed' : status);
  for (const step of run.steps) {
    if (step.type === 'tool' && step.status === 'running') {
      step.status = status === 'canceled' ? 'canceled' : 'failed';
      step.endedAt = nowIso();
      step.durationMs = durationMs(step.startedAt);
    }
  }
  run.status = status;
  run.endedAt = nowIso();
  run.durationMs = durationMs(run.startedAt);
  if (options.usage !== undefined) run.usage = options.usage || null;
  if (options.model) run.model = options.model;
  if (options.error !== undefined) run.error = options.error || null;
  return run;
}

module.exports = {
  TOOL_LABELS,
  messageSummary,
  readTrace,
  tracePatch,
  clipText,
  createContextSnapshot,
  createProjectRun,
  startModelStep,
  appendReasoning,
  startToolStep,
  completeToolStep,
  finishProjectRun,
  artifactFromTool,
  summarizeToolArgs
};

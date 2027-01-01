'use strict';

const { ipcMain, shell, app, dialog, BrowserWindow, net, Notification } = require('electron');
const { applyDesktopSettings, notifyCompletion } = require('../services/desktop-settings');
const { listExtensions } = require('../services/extension-catalog');
const fs = require('node:fs');
const path = require('node:path');
const { probe, recheckTarget } = require('../services/project-workspace');
const { getMetaBotStatus } = require('../adapters/metabot-client');
const { directChat, streamChat, listModels } = require('../adapters/model-direct');
const codex = require('../adapters/codex-native');
const { actions: codexActions } = require('../adapters/codex-tools');
const { createMeteredModelClient } = require('../services/model-meter');
const { modelWaitHandlers } = require('../adapters/model-retry');
const { createId, normalizeMode, conversationSummary } = require('../services/project-store');
const { buildProjectMessages, getModeRequestOptions } = require('../services/project-prompts');
const { prepareProjectHistory } = require('../services/project-history');
const {
  CRAFT_POLICY, CraftCheckpointStore, createCheckpoint, advanceCheckpoint,
  reconcilePending, recoveryMode, fingerprint
} = require('../services/craft-checkpoint');
const { AttachmentStore } = require('../services/attachment-store');
const { registerAttachmentImports } = require('./attachment-imports');
const { registerTeamIpc } = require('./team-ipc');
const { planAutomation } = require('../automation/automation-planner');
const { extractConversationFacts } = require('../memory/memory-intelligence');
const { AgentToolRunner, READ_ONLY_ACTIONS, SUPPORTED_ACTIONS } = require('../permissions/agent-tool-runner');
const { runToolChat, visibleToolChatContent } = require('../permissions/tool-chat-loop');
const {
  createContextSnapshot,
  readTrace,
  messageSummary,
  tracePatch,
  createProjectRun,
  startModelStep,
  appendReasoning,
  startToolStep,
  completeToolStep,
  artifactFromTool,
  finishProjectRun
} = require('../services/project-run-trace');

// 每次模型调用独立追踪两类可见文本。模型修正前文时直接替换。
async function streamProjectModel(client, config, payload, run, send, setWait) {
  const { signal } = payload;
  let open = true;
  const previous = new Map();
  function update(type, text) {
    if (!open || signal.aborted) return;
    const last = previous.get(type);
    if (last === text) return;
    const replace = last === undefined || !text.startsWith(last);
    previous.set(type, text);
    if (type === 'reasoning') appendReasoning(run, text);
    send({ type, replace, delta: replace ? text : text.slice(last.length) });
  }
  try {
    return await client(config, payload, {
      signal,
      ...modelWaitHandlers(signal, wait => { if (open) setWait(wait); }),
      onDelta: (_delta, text) => update('delta', visibleToolChatContent(text)),
      onReasoning: (_delta, text) => update('reasoning', text)
    });
  } finally {
    open = false;
    setWait(null);
  }
}

function registerIpc({
  store,
  usageStore,
  modelClient,
  codexClient = codex,
  projectStore,
  teamStore,
  memoryStore,
  skillStore,
  automationStore,
  automationEngine,
  permissionStore,
  permissionService,
  fileTools,
  commandTools,
  mcpStore,
  mcpManager,
  orchestrator,
  metabotSupervisor,
  paths
}) {
  const activeChatRequests = new Map();
  const checkpoints = new CraftCheckpointStore(paths.userData());
  const isBusy = id => [...activeChatRequests.values()].some(item => item.run.conversationId === id);
  const attachmentStore = new AttachmentStore(paths.userData());
  const meteredDirectChat = modelClient?.directChat || directChat;
  const meteredStreamChat = modelClient?.streamChat || streamChat;
  const nativeChat = createMeteredModelClient({ usageStore, streamImpl: codexClient.streamChat }).streamChat;
  ipcMain.handle('project-chat:codex-models', () => codexClient.listModels());
  const createProjectToolRunner = (mode, workspace) => {
    if (!fileTools && !commandTools && !mcpManager) return null;
    return new AgentToolRunner({
      workspace,
      fileTools,
      commandTools,
      mcpManager,
      allowedActions: mode === 'craft' ? null : READ_ONLY_ACTIONS
    });
  };

  const sendEvent = (channel, event, payload) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send(channel, { at: Date.now(), ...payload });
      if (store?.data?.ui?.notifyCompletion === true &&
          ((channel === 'project-chat:event' && payload.type === 'done') ||
           (channel === 'team:event' && payload.type === 'run-completed'))) {
        notifyCompletion(BrowserWindow.fromWebContents(event.sender), payload.type, Notification);
      }
    }
  };

  const emitProjectEvent = (event, payload) => sendEvent('project-chat:event', event, payload);
  async function openPath(target) {
    if (!target || typeof target !== 'string') return { ok: false, error: '路径无效。' };
    try {
      const error = await shell.openPath(target);
      return error ? { ok: false, error } : { ok: true };
    } catch (error) {
      return { ok: false, error: error.message || '打开路径失败。' };
    }
  }

  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    platform: process.platform,
    packaged: app.isPackaged,
    userData: paths.userData(),
    resourcesPath: paths.resourcesDir()
  }));

  ipcMain.handle('settings:get', () => store.getPublic());
  ipcMain.handle('settings:update', async ({ sender }, patch) => {
    const settings = await store.update(patch || {});
    if (patch?.ui && !sender.isDestroyed()) applyDesktopSettings(sender, settings.ui);
    return settings;
  });
  ipcMain.handle('catalog:list', (_event, kind) => listExtensions(kind, (url, init) => net.fetch(url, init)));

  ipcMain.handle('usage:summary', () => usageStore?.summary() || null);
  ipcMain.handle('usage:budget-update', (_event, patch) => {
    if (!usageStore) throw new Error('用量统计服务未初始化。');
    return usageStore.updateBudget(patch || {});
  });

  ipcMain.handle('providers:save', (_event, input) => store.saveProvider(input || {}));
  ipcMain.handle('providers:setPricing', (_event, input) => store.setModelPricing(input));
  ipcMain.handle('providers:activate', (_event, payload) => store.setActiveProvider(payload?.providerId));
  ipcMain.handle('providers:updateRuntime', (_event, payload) => {
    return store.updateProviderRuntime(payload?.providerId, payload?.patch || {});
  });
  ipcMain.handle('providers:fetchModels', async (_event, payload) => {
    const providerId = String(payload?.providerId || store.getPublic().activeProviderId);
    const config = store.resolveRequestConfig({ providerId });
    const entries = await listModels(config);
    const provider = store.setProviderFetchedModels(providerId, entries);
    return { ok: true, models: provider.availableModelIds, provider };
  });

  ipcMain.handle('model:test', async (_event, payload = {}) => {
    const config = store.resolveRequestConfig(payload);
    const started = Date.now();
    const result = await meteredDirectChat(config, {
      messages: [{ role: 'user', content: '只回复 OK' }],
      maxTokens: 64,
      timeoutMs: 90000,
      __usageMeta: { source: 'connection-test' }
    });
    return {
      ok: true,
      latencyMs: Date.now() - started,
      providerId: config.providerId,
      protocol: config.protocol,
      model: result.model,
      content: result.content.slice(0, 80)
    };
  });

  ipcMain.handle('chat:direct', async (_event, payload) => {
    const config = store.resolveRequestConfig(payload || {});
    return meteredDirectChat(config, payload || {});
  });

  const cancelImports = registerAttachmentImports(ipcMain, attachmentStore, (sender, kind) =>
    dialog.showOpenDialog(BrowserWindow.fromWebContents(sender), {
      title: kind === 'image' ? '选择图片' : '选择要附加的文件',
      properties: ['openFile', 'multiSelections'],
      ...(kind === 'image'
        ? { filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }] }
        : {})
    }));

  ipcMain.handle('attachments:open', async (_event, payload = {}) => {
    try {
      const target = await attachmentStore.resolveSaved(payload.relativePath);
      return openPath(target);
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('project-chat:list', (_event, projectId) => projectStore.listConversations(projectId).map(conversation => ({
    ...conversationSummary(conversation),
    checkpoint: isBusy(conversation.id) ? null : checkpoints.describe(conversation)
  })));
  ipcMain.handle('project-chat:messages', (_event, payload) => projectStore.readMessages(payload?.id, payload?.options));
  ipcMain.handle('project-chat:trace', (_event, { conversationId, assistantMessageId, runId, stepId } = {}) => {
    if (![conversationId, assistantMessageId, runId].every(id => typeof id === 'string' && id)) {
      throw new Error('执行记录标识无效。');
    }
    const live = activeChatRequests.get(runId)?.run;
    const run = live?.conversationId === conversationId && live.assistantMessageId === assistantMessageId
      ? live : projectStore.getConversation(conversationId)?.messages.find(item =>
        item.role === 'assistant' && item.id === assistantMessageId && item.run?.id === runId)?.run;
    return readTrace(run, stepId);
  });
  ipcMain.handle('project-chat:search', (_event, text, projectId) => projectStore.searchConversations(text, projectId));
  ipcMain.handle('project-chat:artifacts', (_event, text, projectId, offset) => projectStore.searchArtifacts(text, projectId, offset));
  const workspaceFor = (id, signal) => id && id !== 'default' ? projectStore.workspace(id, permissionService, signal) : null;
  ipcMain.handle('workspaces:list', () => projectStore.listProjects());
  function findArtifact(input) {
    let projectId;
    let target;
    if (input.conversationId) {
      const conversation = projectStore.getConversation(input.conversationId);
      const live = [...activeChatRequests.values()].find(item => item.run.conversationId === input.conversationId);
      const runs = [live?.run, ...(conversation?.messages || []).map(message => message.run)];
      projectId = conversation?.projectId;
      // 旧版长路径可能共用 ID，必须同时匹配用户实际点击的记录。
      target = runs.flatMap(run => run?.artifacts || [])
        .find(item => item.id === input.artifactId && item.path === input.expectedPath)?.path;
    } else {
      const run = teamStore.data.runs.find(item => item.id === input.runId);
      const step = run?.steps.find(item => item.index === input.stepIndex);
      projectId = run?.projectId;
      if (step?.verification?.status === 'passed' && Number.isInteger(input.fileIndex)) {
        target = step.verification.verifiedFiles?.[input.fileIndex];
      }
    }
    return { projectId, target };
  }
  ipcMain.handle('workspaces:artifact', async (_event, input) => {
    const { projectId, target } = findArtifact(input);
    const workspace = await workspaceFor(projectId);
    const real = target && await probe(() => fs.promises.realpath(target).catch(() => null));
    if (!real) throw new Error('找不到产物，文件可能已被移动。');
    await recheckTarget(workspace, permissionService, target);
    const current = findArtifact(input);
    if (current.target !== target || current.projectId !== projectId || real !== target ||
        !permissionService.checkResolved({ targetPath: real, operation: 'read', context: { workspace } }).allowed) {
      throw new Error('产物路径或读取权限已变化，请重新核实。');
    }
    if (input.conversationId && input.open === true) {
      const error = await shell.openPath(target);
      if (error) throw new Error(error);
    } else {
      shell.showItemInFolder(target);
    }
  });
  ipcMain.handle('workspaces:pick', async event => {
    const { canceled, filePaths } = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
      title: '选择可信项目目录', properties: ['openDirectory']
    });
    if (canceled || !filePaths.length) return null;
    const { id, name, path } = await projectStore.registerProject(filePaths[0], permissionService);
    return { id, name, path };
  });
  function validateCodexEffort(value) {
    if (value != null && !codex.validEffort(value)) throw new Error('codex 推理强度无效，请重新选择。');
  }
  ipcMain.handle('project-chat:create', async (_event, input) => {
    validateCodexEffort(input?.codexEffort);
    await workspaceFor(input?.projectId);
    return conversationSummary(projectStore.createConversation(input || {}));
  });
  ipcMain.handle('project-chat:bind', async (_event, { id, projectId }) => {
    const conversation = projectStore.getConversation(id);
    const previous = conversation?.projectId;
    if (conversation && projectId && !isBusy(id)) await workspaceFor(projectId);
    if (!conversation || !projectId || isBusy(id) || projectStore.getConversation(id) !== conversation ||
        previous !== conversation.projectId || checkpoints.describe(conversation)) {
      throw new Error('无法更改当前任务的目录，请新建任务。');
    }
    return conversationSummary(projectStore.bindProject(id, projectId));
  });
  ipcMain.handle('project-chat:rename', (_event, payload) => conversationSummary(projectStore.renameConversation(payload?.id, payload?.title)));
  ipcMain.handle('project-chat:update', (_event, payload) => {
    validateCodexEffort(payload?.patch?.codexEffort);
    return conversationSummary(projectStore.updateConversation(payload?.id, payload?.patch || {}));
  });
  ipcMain.handle('project-chat:delete', (_event, payload) => {
    if (isBusy(payload?.id)) throw new Error('请先停止正在执行的任务。');
    const result = projectStore.deleteConversation(payload?.id);
    cancelImports(payload.id);
    checkpoints.clear(payload.id);
    return result;
  });

  ipcMain.handle('project-chat:cancel', (_event, payload) => {
    const activeRequest = activeChatRequests.get(payload?.requestId);
    if (!activeRequest?.controller) return { ok: false, error: '请求不存在或已结束。' };
    activeRequest.controller.abort();
    permissionService?.cancelRun?.(activeRequest.scopeId || payload.requestId, '项目任务已停止');
    return { ok: true };
  });

  ipcMain.handle('project-chat:send', async (event, payload) => {
    const conversationId = String(payload?.conversationId || '');
    const requestId = String(payload?.requestId || createId('run'));
    let text = String(payload?.text || '').trim();
    let attachments = Array.isArray(payload?.attachments)
      ? payload.attachments.map(item => attachmentStore.sanitizeAttachment(item)).filter(Boolean)
      : [];

    if (!conversationId) throw new Error('缺少会话 ID。');
    if (activeChatRequests.has(requestId) || isBusy(conversationId)) throw new Error('该请求正在处理中，请勿重复提交。');

    const existing = projectStore.getConversation(conversationId);
    if (!existing) throw new Error('会话不存在或已被删除。');

    const controller = new AbortController();
    let workspace = null;
    if (existing.projectId && existing.projectId !== 'default') {
      activeChatRequests.set(requestId, { controller, run: { conversationId } });
      try {
        workspace = await workspaceFor(existing.projectId, controller.signal);
        controller.signal.throwIfAborted();
      } finally {
        activeChatRequests.delete(requestId);
      }
    }
    const mode = normalizeMode(payload?.mode || existing.mode);
    const resume = payload?.resumeId ? checkpoints.load(existing) : null;
    const original = resume && existing.messages.find(item => item.id === resume.userMessageId);
    if (payload?.resumeId) {
      if (!resume || resume.id !== payload.resumeId || recoveryMode(resume) === 'blocked') {
        throw new Error('检查点已过期或操作结果需要人工核实，无法直接恢复。');
      }
      if (mode !== 'craft' || existing.mode !== 'craft' || text || attachments.length) {
        throw new Error('请在 Craft 模式下单独恢复原任务。');
      }
      text = original.content;
      attachments = original.attachments || [];
    }
    if (attachments.length > 12) throw new Error('每条消息最多添加 12 份附件。');
    if (!text && attachments.length === 0) throw new Error('消息不能为空。');
    const providerId = String(payload?.providerId || existing.providerId || '');
    const model = String(payload?.model || existing.model || '');
    const reasoningEffort = String(payload?.reasoningEffort || existing.reasoningEffort || '');
    const native = providerId === codex.PROVIDER;
    // 旧会话的 reasoningEffort 是 API 偏好，不代表用户选择过 codex 档位。
    const sameModel = providerId === existing.providerId && model === existing.model;
    const codexEffort = payload.codexEffort !== undefined ? payload.codexEffort : sameModel ? existing.codexEffort : null;
    if (native) validateCodexEffort(codexEffort);
    const nativeCraft = native && mode === 'craft';
    if (nativeCraft && !workspace) throw new Error('请先绑定项目目录，再用 codex 执行。');
    if (nativeCraft && workspace.access !== 'write') throw new Error('项目目录只读，请先核实写入授权。');
    if (nativeCraft && (!fileTools || !commandTools || !permissionService
        || fileTools.permissions !== permissionService || commandTools.permissions !== permissionService)) {
      throw new Error('项目工具或审批服务不可用，已停止执行。');
    }
    if (resume && (nativeCraft !== Boolean(resume.nativeExecution) || (nativeCraft && resume.model !== model))) {
      throw new Error('恢复需要使用原执行方式和原 codex 模型。');
    }
    if (native && attachments.length) throw new Error('codex 暂不支持附件，请移除后再发送。');
    const persistent = native && !nativeCraft && payload?.codexResume === true;
    let nextThread;
    const config = native ? {
      providerId, providerLabel: 'codex', protocol: 'codex-native', model,
      ...(codexEffort && { requestedReasoningEffort: codexEffort })
    } : store.resolveRequestConfig({ providerId, model, reasoningEffort });
    if (!native && config.apiKeyUnavailable) throw new Error('无法读取已保存的 API Key。请检查系统安全存储或在“模型连接”重新输入密钥。');
    if (!native && !config.apiKey) throw new Error('当前供应商尚未配置 API Key。');
    if (!config.model) throw new Error('尚未选择模型。');
    usageStore?.assertCanCall?.();

    const selectionPatch = {
      ...(mode !== existing.mode ? { mode } : {}),
      ...(providerId && providerId !== existing.providerId ? { providerId } : {}),
      ...(model && model !== existing.model ? { model } : {}),
      ...(native && codexEffort !== existing.codexEffort ? { codexEffort } : {}),
      ...(!native && reasoningEffort && reasoningEffort !== existing.reasoningEffort ? { reasoningEffort } : {})
    };
    if (Object.keys(selectionPatch).length) projectStore.updateConversation(conversationId, selectionPatch);
    if (persistent) {
      const saved = existing.codexThread;
      if (saved && (!saved.threadId || !saved.turnId || saved.messageId !== existing.messages.findLast(m => !m.unsent)?.id)) {
        throw new Error('本地会话与 codex 记录不同步，请核实后新建任务或关闭原生会话续接。');
      }
      config.session = {
        scope: fingerprint([conversationId, existing.projectId, workspace?.identity, workspace?.access, model, mode]),
        previous: saved,
        onComplete: value => { nextThread = value; }
      };
    }

    const userResult = resume ? {
      conversation: existing, message: original
    } : projectStore.appendMessage(conversationId, {
      role: 'user',
      content: text,
      mode,
      attachments
    });
    const assistantMessageId = createId('pmsg-a');
    const run = createProjectRun({
      requestId,
      conversationId,
      assistantMessageId,
      mode,
      providerId: config.providerId,
      model: config.model,
      reasoningEffort: config.requestedReasoningEffort
    });
    // 恢复会更换执行与授权标识，原始用户消息在同一会话内保持稳定。
    const taskId = userResult.message.id;
    const refreshTaskUsage = () => {
      const totals = usageStore?.taskTotals?.(conversationId, taskId);
      if (totals?.calls) run.taskUsage = totals;
    };
    if (resume) refreshTaskUsage();
    const identity = { requestId, conversationId, assistantMessageId };
    const activeRequest = { controller, run, wait: null, setWait };
    function setWait(wait) {
      if (controller.signal.aborted || activeRequest.wait === wait || activeChatRequests.get(requestId) !== activeRequest) return;
      activeRequest.wait = wait;
      emitProjectEvent(event, { ...identity, type: 'wait-changed', wait });
    }
    activeChatRequests.set(requestId, activeRequest);
    let checkpoint = null;

    try {
      if (!resume) checkpoints.clear(conversationId);
      emitProjectEvent(event, {
        type: 'started',
        requestId,
        conversationId,
        userMessage: userResult.message,
        assistantMessageId
      });

      const relevantMemories = !native && memoryStore
        ? memoryStore.search(text, { limit: 8 })
        : [];
      if (relevantMemories.length) memoryStore?.touch(relevantMemories.map(item => item.id));
      const memoryContext = relevantMemories.length
        ? relevantMemories.map((item, index) => `${index + 1}. ${item.content}`).join('\n')
        : '';

      const projectToolRunner = nativeCraft
        ? new AgentToolRunner({ workspace, fileTools, commandTools, allowedActions: codexActions })
        : native ? null : createProjectToolRunner(mode, workspace);
      const toolsEnabled = Boolean(projectToolRunner);
      const systemMessages = buildProjectMessages({
        mode,
        memoryContext,
        nativeCraft,
        toolContext: toolsEnabled && !nativeCraft ? projectToolRunner.describeContext() : ''
      });
      const modeOptions = getModeRequestOptions(mode, config.protocol);
      const craft = mode === 'craft' && toolsEnabled;
      if (resume && !craft) throw new Error('工具服务不可用，已停止恢复。');
      let sourceMessages = userResult.conversation.messages;
      if (native) {
        sourceMessages = config.session?.previous ? [userResult.message]
          : sourceMessages.map(m => m.attachments?.length ? { ...m, attachments: [] } : m);
      }
      const { history, historyAttachments, diagnostics, budget: contextBudget, requiredTexts, attachmentTextCosts } = await prepareProjectHistory({
        messages: sourceMessages,
        currentMessage: userResult.message,
        systemMessages,
        preserveUserText: craft,
        previousAttachments: resume ? resume.historyAttachments ?? [] : undefined,
        attachmentStore,
        config,
        maxTokens: modeOptions.maxTokens,
        signal: controller.signal
      });
      controller.signal.throwIfAborted();
      const messages = [...systemMessages, ...history];
      const systemPrompt = messages.find(item => item.role === 'system')?.content || '';
      const contextSnapshot = createContextSnapshot({
        mode,
        history,
        userMessage: userResult.message,
        attachments,
        memories: relevantMemories,
        toolsEnabled,
        toolActions: toolsEnabled
          ? (projectToolRunner.allowedActions ? [...projectToolRunner.allowedActions] : [...SUPPORTED_ACTIONS])
          : [],
        systemPrompt: typeof systemPrompt === 'string' ? systemPrompt : ''
      });
      run.context = { ...contextSnapshot, diagnostics };
      // 恢复使用独立的授权会话。旧检查点只携带证据，不能授予工具权限。
      const scopeId = resume ? createId('resume') : requestId;
      activeRequest.scopeId = scopeId;
      const executeContext = { taskId: scopeId, runId: scopeId, conversationId, source: 'project-chat' };
      if (nativeCraft) Object.assign(executeContext, { codex: true, fileVersions: new Map(),
        previewWrites: payload.previewWrites === true || resume?.previewWrites === true
          || (resume?.pending?.action === 'fs.write' && resume.pending.awaitingApproval === true) });
      if (craft) {
        const scope = fingerprint([
          config.providerId, config.baseUrl, config.protocol, existing.projectId,
          workspace ? [workspace.path, workspace.identity, workspace.access] : fileTools?.permissions?.roots?.().map(root => [root.path, root.access]),
          existing.messages.filter(m => m.role === 'user').map(m => [m.id, m.content]),
          history.at(-1)
        ]);
        if (resume && resume.scope !== scope) {
          throw new Error('供应商、授权目录、任务要求或当前附件已变化，请核实后再恢复。');
        }
        projectStore.persistNow();
        const initial = resume
          ? await reconcilePending(resume, projectToolRunner, executeContext, controller.signal)
          : createCheckpoint(conversationId, userResult.message.id, scope);
        checkpoint = checkpoints.save({
          ...initial, status: 'running', reason: null, model: config.model,
          ...(nativeCraft && { nativeExecution: true, previewWrites: executeContext.previewWrites }),
          historyAttachments: initial.historyAttachments ?? historyAttachments,
          upstreamInputTokens: initial.model === config.model ? initial.upstreamInputTokens : undefined
        });
        if (nativeCraft) {
          config.bindAccount = account => {
            const nativeAccount = fingerprint([checkpoint.id, account]);
            if (checkpoint.nativeAccount && checkpoint.nativeAccount !== nativeAccount) {
              throw new Error('codex 登录账号或工作区已变化，未发送任务。请切回原账号。');
            }
            if (!checkpoint.nativeAccount) checkpoint = checkpoints.save({ ...checkpoint, nativeAccount });
          };
        }
        run.toolRounds = checkpoint.entries.filter(item => item.summary.status !== 'invalid' && item.summary.executed !== false).length;
        run.completedRounds = checkpoint.progress.completedRounds;
        run.modelRounds = nativeCraft ? 0 : checkpoint.progress.completedRounds;
        if (resume) {
          // 崩溃时上一段执行可能尚未写入会话。保留其证据，避免交付后清理检查点时丢失。
          run.context.restored = checkpoint.entries.map(item => item.summary);
          const artifacts = new Map();
          for (const item of run.context.restored) {
            if (item.status !== 'completed') continue;
            const artifact = artifactFromTool(item.action, item);
            if (artifact) artifacts.set(artifact.path, { ...artifact, updatedAt: item.updatedAt || null });
          }
          run.artifacts = [...artifacts.values()];
        }
      }

      emitProjectEvent(event, { ...identity, type: 'run-ready', run });
      const emitTrace = (type, artifact) => emitProjectEvent(event, {
        ...identity, type, patch: tracePatch(run, type, artifact)
      });

      const result = await runToolChat({
        messages,
        nativeTools: nativeCraft,
        toolRunner: toolsEnabled ? projectToolRunner : null,
        contextBudget,
        // Craft 仅在批次检查通过后续跑，复用同一请求、审批范围和取消信号。
        ...(craft ? CRAFT_POLICY : { maxToolRounds: 32 }),
        requiredTexts,
        attachmentTextCosts,
        resume: checkpoint,
        onCheckpoint: craft ? update => {
          const next = advanceCheckpoint(checkpoint, update);
          if (update.blocked) next.status = 'blocked';
          checkpoint = checkpoints.save(next);
          run.completedRounds = checkpoint.progress.completedRounds;
        } : null,
        signal: controller.signal,
        executeContext,
        onModelActivity: ({ phase, context, result } = {}) => {
          if (phase === 'complete') {
            if (native && result.reasoningEffort) run.reasoningEffort = result.reasoningEffort;
            run.lastUsage = result.usage || null;
            refreshTaskUsage();
          } else if (phase === 'start' || phase === 'retry') {
            if (context) run.context.diagnostics = { ...diagnostics, toolContext: context };
            if (phase === 'start') startModelStep(run);
            else run.steps.at(-1).label = '缩减上下文后重试';
            emitTrace('run-updated');
          }
        },
        onToolStart: (action, toolCall) => {
          startToolStep(run, action, toolCall);
          emitTrace('tool-started');
        },
        onToolComplete: (action, observation, toolCall) => {
          const { artifact } = completeToolStep(run, action, observation, toolCall);
          emitTrace('tool-completed', artifact);
        },
        callModel: ({ messages: requestMessages, signal, maxTokens, invokeTool }) => streamProjectModel(
          native ? nativeChat : meteredStreamChat, config,
          {
            messages: requestMessages,
            ...(nativeCraft && { invokeTool }),
            signal,
            ...modeOptions,
            maxTokens,
            __usageMeta: { source: 'project-chat', conversationId, taskId, runId: requestId }
          },
          run, patch => emitProjectEvent(event, { ...identity, ...patch }), setWait
        )
      });

      finishProjectRun(run, {
        status: 'completed',
        usage: result.totalUsage || result.usage,
        model: result.model || config.model
      });

      const saved = projectStore.appendMessage(conversationId, {
        id: assistantMessageId,
        role: 'assistant',
        content: result.content,
        usage: result.totalUsage || result.usage,
        run,
        providerId: config.providerId,
        model: result.model || config.model,
        reasoningEffort: run.reasoningEffort
      });
      if (native) {
        const conversation = saved.conversation;
        if (nextThread && conversation.mode === mode && conversation.model === model && conversation.providerId === providerId) {
          conversation.codexThread = { ...nextThread, messageId: assistantMessageId };
        } else delete conversation.codexThread;
      }
      if (checkpoint) {
        projectStore.persistNow();
        checkpoint = null;
        try { checkpoints.clear(conversationId); } catch (error) {
          // 已持久化的成功答复也会使旧检查点失效。
          console.warn('[checkpoint] 完成后清理失败', error.code);
        }
      }

      emitProjectEvent(event, {
        type: 'done',
        requestId,
        conversationId,
        conversation: conversationSummary(saved.conversation)
      });

      if (!native && memoryStore && memoryStore.data.autoExtract !== false) {
        extractConversationFacts({
          chat: meteredDirectChat,
          config,
          source: 'project-chat',
          userText: text,
          assistantText: result.content
        }).then(facts => {
          const created = memoryStore.addMany(facts, {
            scope: 'global',
            source: 'auto-project',
            groupId: null,
            runId: requestId
          });
          if (created.length && !event.sender.isDestroyed()) {
            event.sender.send('memory:event', {
              type: 'created',
              source: 'project-chat',
              count: created.length
            });
          }
        }).catch(() => {
          // 记忆提取失败不影响主对话结果。
        });
      }

      return { ok: true, requestId, conversation: conversationSummary(saved.conversation),
        message: messageSummary(saved.message, conversationId) };
    } catch (error) {
      const aborted = error?.code === 'CHAT_ABORTED' || controller.signal.aborted;
      // 目录在用户选择后可能变化。文字请求在创建轮次前被拒绝时，原线程仍可继续。
      const rejectedEffort = native && !nativeCraft && error.code === 'CODEX_EFFORT_UNAVAILABLE';
      const unsent = rejectedEffort || (!resume && !run.context && (aborted ? attachments.length > 0
        : ['CONTEXT_BUDGET_EXCEEDED', 'ATTACHMENT_TIMEOUT', 'ATTACHMENT_CHANGED'].includes(error.code)));
      if (unsent) projectStore.updateMessage(conversationId, taskId, { unsent: true });
      if (checkpoint) {
        const blocked = checkpoint.status === 'blocked'
          || ['TOOL_ROUND_LIMIT', 'CHECKPOINT_REPLAY', 'REPEATED_TOOL_FAILURE'].includes(error.code);
        checkpoints.save({
          ...checkpoint, status: blocked ? 'blocked' : aborted ? 'paused' : 'interrupted',
          reason: aborted ? 'CHAT_ABORTED' : error.code || 'request_failed'
        });
      }
      const partial = visibleToolChatContent(error?.partialContent).trim();
      const content = partial
        ? `${partial}${aborted ? '\n\n_已停止生成_' : ''}`
        : aborted
          ? '已停止生成。'
          : `请求失败：${error.message || '未知错误'}`;
      const errorMessage = aborted ? null : (error.message || '模型请求失败');

      refreshTaskUsage();
      finishProjectRun(run, {
        status: aborted ? 'canceled' : 'failed',
        error: errorMessage,
        usage: error?.usage || null
      });

      const saved = projectStore.appendMessage(conversationId, {
        id: assistantMessageId,
        role: 'assistant',
        content,
        canceled: aborted,
        unsent: rejectedEffort,
        error: !aborted,
        run
      });

      emitProjectEvent(event, {
        type: aborted ? 'canceled' : 'error',
        requestId,
        conversationId,
        error: errorMessage || undefined
      });

      return {
        ok: false,
        canceled: aborted,
        ...(unsent && { unsent, inputTooLarge: error.code === 'CONTEXT_BUDGET_EXCEEDED' }),
        requestId,
        conversation: conversationSummary(projectStore.getConversation(conversationId)),
        message: messageSummary(saved.message, conversationId),
        error: aborted ? undefined : (error.message || '模型请求失败')
      };
    } finally {
      activeChatRequests.delete(requestId);
      permissionService?.cancelRun?.(activeRequest.scopeId || requestId, '项目任务已结束');
      projectStore.schedulePersist();
    }
  });

  registerTeamIpc({ ipcMain, teamStore, orchestrator, automationEngine, workspaceFor, sendEvent });

  ipcMain.handle('skills:list', () => skillStore.list());
  ipcMain.handle('skills:create', (_event, input) => skillStore.create(input || {}));
  ipcMain.handle('skills:save', (_event, payload) => skillStore.saveMarkdown(payload?.id, payload?.markdown));
  ipcMain.handle('skills:toggle', (_event, payload) => skillStore.setEnabled(payload?.id, Boolean(payload?.enabled)));
  ipcMain.handle('skills:delete', (_event, payload) =>
    skillStore.delete(payload?.id, id => teamStore.detachSkill(id)));
  ipcMain.handle('skills:openDir', () => openPath(paths.skillsDir()));
  ipcMain.handle('skills:import', async (_event, source) => {
    const parent = BrowserWindow.getFocusedWindow();
    const result = await dialog.showOpenDialog(parent, {
      title: '选择包含 SKILL.md 的技能文件夹',
      ...(source === 'codex' && {
        defaultPath: path.join(process.env.CODEX_HOME || path.join(app.getPath('home'), '.codex'), 'skills')
      }),
      properties: ['openDirectory']
    });
    if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
    const skill = await skillStore.importDirectory(result.filePaths[0]);
    return { ok: true, skill };
  });

  ipcMain.handle('memories:settings', () => ({ autoExtract: memoryStore.data.autoExtract !== false }));
  ipcMain.handle('memories:list', (_event, payload) => memoryStore.list(payload || {}));
  ipcMain.handle('memories:save', (_event, input) => memoryStore.add(input || {}));
  ipcMain.handle('memories:delete', (_event, payload) => memoryStore.remove(payload?.id));
  ipcMain.handle('memories:auto', (_event, payload) => memoryStore.setAutoExtract(Boolean(payload?.enabled)));

  ipcMain.handle('automations:list', () => ({
    rules: automationStore.listRules(),
    runs: automationStore.listRuns(),
    active: automationEngine.activeSnapshot()
  }));
  ipcMain.handle('automations:plan', async (_event, payload = {}) => {
    const snapshot = teamStore.snapshot();
    const plannerConfig = store.resolveRequestConfig({
      providerId: payload.plannerProviderId || '',
      model: payload.plannerModel || '',
      reasoningEffort: payload.plannerReasoningEffort || ''
    });
    if (!plannerConfig.apiKey) throw new Error('计划解析模型尚未配置 API Key，请先在“模型连接”完成配置。');
    if (!plannerConfig.model) throw new Error('请选择或输入计划解析模型。');
    usageStore?.assertCanCall?.();

    return planAutomation({
      text: payload.text,
      groups: snapshot.groups,
      agents: snapshot.agents,
      defaultGroupId: payload.groupId,
      defaultAgentId: payload.agentId,
      chat: request => meteredDirectChat(plannerConfig, {
        ...request,
        __usageMeta: {
          source: 'automation-plan',
          providerId: plannerConfig.providerId,
          model: plannerConfig.model
        }
      })
    });
  });
  ipcMain.handle('automations:save', (_event, input) => automationStore.saveRule(input || {}));
  ipcMain.handle('automations:delete', (_event, payload) => automationStore.deleteRule(payload?.id));
  ipcMain.handle('automations:run', async (_event, payload) => {
    return automationEngine.runRule(payload?.id, { triggerType: 'manual' });
  });

  const broadcastPermissionEvent = (channel, payload) => {
   for (const window of BrowserWindow.getAllWindows()) {
   try {
   if (window.isDestroyed() || window.webContents.isDestroyed()) continue;
   window.webContents.send(channel, payload);
   } catch (error) {
   console.warn('[permissions] 审批状态发送失败', channel, error?.code || 'send_failed');
   }
   }
  };
  const broadcastPermissionRequest = request => broadcastPermissionEvent('permissions:request', request);
  const broadcastPending = snapshot => {
    broadcastPermissionEvent('permissions:pending-changed', snapshot);
    const waiting = new Map(snapshot.requests.map(request => [
      request.context.runId, request.kind === 'question' ? 'question' : 'approval'
    ]));
    for (const active of activeChatRequests.values()) {
      if (!active.scopeId) continue;
      if (waiting.has(active.scopeId)) active.setWait(waiting.get(active.scopeId));
      else if (active.wait === 'approval' || active.wait === 'question') active.setWait(null);
    }
  };
  permissionService?.on('request', broadcastPermissionRequest);
  permissionService?.on('pending-changed', broadcastPending);
  ipcMain.handle('permissions:pending', () => permissionService.pendingSnapshot());

  ipcMain.handle('permissions:get', () => ({
    ...permissionStore.get(),
    sandboxDir: paths.workspaceDir(),
    homeDir: app.getPath('home')
  }));
  ipcMain.handle('permissions:setLevel', (_event, payload) => permissionStore.setLevel(payload?.level));
  ipcMain.handle('permissions:setToolPolicies', (_event, payload) => permissionStore.setToolPolicies(payload || {}));
  ipcMain.handle('permissions:addFolder', async (_event, input = {}) => {
    try {
      let folderPath = String(input.path || '').trim();
      if (!folderPath) {
        const parent = BrowserWindow.getFocusedWindow();
        const result = await dialog.showOpenDialog(parent, {
          title: '选择允许 MiracleAgents 访问的文件夹或磁盘',
          properties: ['openDirectory']
        });
        if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
        folderPath = result.filePaths[0];
      }
      const folder = permissionStore.addFolder({
        ...input,
        path: folderPath,
        access: input.access === 'read' ? 'read' : 'write'
      });
      return { ok: true, folder };
    } catch (error) {
      return {
        ok: false,
        error: error.message || '添加授权文件夹失败。',
        code: error.code || 'add_folder_failed',
        path: error.path || null
      };
    }
  });
  ipcMain.handle('permissions:updateFolder', (_event, payload) => {
    return permissionStore.updateFolder(payload?.id, payload?.patch || {});
  });
  ipcMain.handle('permissions:removeFolder', (_event, payload) => permissionStore.removeFolder(payload?.id));
  ipcMain.handle('permissions:openSandbox', () => openPath(paths.workspaceDir()));
  // 项目绑定和运行标识只能来自主进程，不能由直接工具调用自行声明。
  const directContext = payload => ({ nonInteractive: payload?.context?.nonInteractive === true });
  ipcMain.handle('permissions:check', (_event, payload) => permissionService.check({ ...payload, context: directContext(payload) }));
  ipcMain.handle('permissions:resolve', (_event, payload) => {
    return permissionService.resolveHead(payload?.id, payload || {});
  });

  ipcMain.handle('files:list', (_event, payload) => {
    return fileTools.listDirectory(payload?.path, directContext(payload));
  });
  ipcMain.handle('files:readText', (_event, payload) => {
    return fileTools.readText(payload?.path, directContext(payload));
  });
  ipcMain.handle('files:writeText', (_event, payload) => {
    return fileTools.writeText(payload?.path, payload?.content || '', directContext(payload));
  });
  ipcMain.handle('files:mkdir', (_event, payload) => {
    return fileTools.createDirectory(payload?.path, directContext(payload));
  });

  ipcMain.handle('shell:execute', (_event, payload) => {
    return commandTools.execute(
      {
        command: payload?.command,
        cwd: payload?.cwd,
        timeoutMs: payload?.timeoutMs
      },
      directContext(payload)
    );
  });

  ipcMain.handle('mcp:list', () => ({
    loadError: mcpStore.loadError,
    servers: mcpStore.list(),
    statuses: mcpManager.statuses(),
    tools: mcpManager.tools()
  }));
  ipcMain.handle('mcp:save', (_event, payload) => mcpStore.save(payload?.server || payload || {}));
  ipcMain.handle('mcp:delete', (_event, payload) => mcpStore.remove(payload?.id));
  ipcMain.handle('mcp:start', (_event, payload) => mcpManager.start(payload?.id));
  ipcMain.handle('mcp:stop', (_event, payload) => mcpManager.stop(payload?.id));
  ipcMain.handle('mcp:test', (_event, payload) => mcpManager.test(payload?.id));
  ipcMain.handle('mcp:call', (_event, payload) => {
    return mcpManager.callTool(
      payload?.serverId || payload?.server,
      payload?.toolName || payload?.tool,
      payload?.arguments || {},
      directContext(payload)
    );
  });

  ipcMain.handle('metabot:status', async () => {
    if (metabotSupervisor) return metabotSupervisor.status();
    return getMetaBotStatus(paths);
  });
  async function controlMetaBot(action, fallback) {
    if (!metabotSupervisor) return { ok: false, error: '内置 MetaBot 运行时未初始化。' };
    try {
      return { ok: true, status: await metabotSupervisor[action]() };
    } catch (error) {
      const result = { ok: false, error: error?.message || fallback };
      if (action === 'start') result.status = await metabotSupervisor.status().catch(() => null);
      return result;
    }
  }
  ipcMain.handle('metabot:start', () => controlMetaBot('start', 'MetaBot 启动失败。'));
  ipcMain.handle('metabot:stop', () => controlMetaBot('stopAll', 'MetaBot 停止失败。'));
  ipcMain.handle('metabot:restartBridge', () => controlMetaBot('restartBridge', 'MetaBot Bridge 重启失败。'));

  ipcMain.handle('shell:openPath', (_event, target) => openPath(target));

  ipcMain.handle('shell:openExternal', async (_event, url) => {
    if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false };
    await shell.openExternal(url);
    return { ok: true };
  });

  app.on('before-quit', () => {
    cancelImports();
    for (const activeRequest of activeChatRequests.values()) activeRequest.controller.abort();
    activeChatRequests.clear();
    permissionService?.cancelAll?.('应用退出');
    projectStore.finalize();
    for (const runId of orchestrator.activeRuns.keys()) orchestrator.cancel(runId);
    teamStore.finalize();
  });
}

module.exports = { registerIpc };

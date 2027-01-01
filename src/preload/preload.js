'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, listener) {
  const handler = (_event, data) => listener(data);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api = {
  app: {
    info: () => ipcRenderer.invoke('app:info')
  },
  catalog: {
    list: kind => ipcRenderer.invoke('catalog:list', kind)
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: patch => ipcRenderer.invoke('settings:update', patch)
  },
  providers: {
    save: input => ipcRenderer.invoke('providers:save', input),
    setPricing: input => ipcRenderer.invoke('providers:setPricing', input),
    activate: providerId => ipcRenderer.invoke('providers:activate', { providerId }),
    updateRuntime: (providerId, patch) => ipcRenderer.invoke('providers:updateRuntime', { providerId, patch }),
    fetchModels: providerId => ipcRenderer.invoke('providers:fetchModels', { providerId })
  },
  model: {
    test: payload => ipcRenderer.invoke('model:test', payload)
  },
  usage: {
    summary: () => ipcRenderer.invoke('usage:summary'),
    updateBudget: patch => ipcRenderer.invoke('usage:budget-update', patch)
  },
  chat: {
    direct: payload => ipcRenderer.invoke('chat:direct', payload)
  },
  attachments: {
    pick: (kind, options) => ipcRenderer.invoke('attachments:pick', { ...options, kind }),
    cancel: requestId => ipcRenderer.invoke('attachments:cancel', requestId),
    onProgress: listener => subscribe('attachments:progress', listener),
    open: relativePath => ipcRenderer.invoke('attachments:open', { relativePath })
  },
  workspaces: {
    artifact: input => ipcRenderer.invoke('workspaces:artifact', input),
    list: () => ipcRenderer.invoke('workspaces:list'),
    pick: () => ipcRenderer.invoke('workspaces:pick')
  },
  projectChat: {
    codexModels: () => ipcRenderer.invoke('project-chat:codex-models'),
    bind: (id, projectId) => ipcRenderer.invoke('project-chat:bind', { id, projectId }),
    list: projectId => ipcRenderer.invoke('project-chat:list', projectId),
    messages: (id, options) => ipcRenderer.invoke('project-chat:messages', { id, options }),
    steps: ref => ipcRenderer.invoke('project-chat:trace', ref),
    step: (ref, stepId) => ipcRenderer.invoke('project-chat:trace', { ...ref, stepId }),
    search: (text, projectId) => ipcRenderer.invoke('project-chat:search', text, projectId),
    artifacts: (text, projectId, offset) => ipcRenderer.invoke('project-chat:artifacts', text, projectId, offset),
    create: input => ipcRenderer.invoke('project-chat:create', input),
    rename: (id, title) => ipcRenderer.invoke('project-chat:rename', { id, title }),
    update: (id, patch) => ipcRenderer.invoke('project-chat:update', { id, patch }),
    remove: id => ipcRenderer.invoke('project-chat:delete', { id }),
    send: payload => ipcRenderer.invoke('project-chat:send', payload),
    cancel: requestId => ipcRenderer.invoke('project-chat:cancel', { requestId }),
    onEvent: listener => subscribe('project-chat:event', listener)
  },
  team: {
    snapshot: () => ipcRenderer.invoke('team:snapshot'),
    delivery: (groupId, runId) => ipcRenderer.invoke('team:delivery', { groupId, runId }),
    messages: (groupId, threadKey, options) => ipcRenderer.invoke('team:messages', { groupId, threadKey, options }),
    saveAgent: agent => ipcRenderer.invoke('team:agent-save', agent),
    deleteAgent: id => ipcRenderer.invoke('team:agent-delete', { id }),
    saveGroup: group => ipcRenderer.invoke('team:group-save', group),
    deleteGroup: id => ipcRenderer.invoke('team:group-delete', { id }),
    send: payload => ipcRenderer.invoke('team:send', payload),
    agentSend: payload => ipcRenderer.invoke('team:agent-send', payload),
    cancel: runId => ipcRenderer.invoke('team:cancel', { runId }),
    cancelStep: (runId, stepIndex, attemptId) => ipcRenderer.invoke('team:cancel-step', { runId, stepIndex, attemptId }),
    pause: runId => ipcRenderer.invoke('team:pause', { runId }),
    previewDecision: (runId, id) => ipcRenderer.invoke('team:decision-preview', { runId, id }),
    reviseDecision: payload => ipcRenderer.invoke('team:decision-revise', payload),
    resume: runId => ipcRenderer.invoke('team:resume', { runId }),
    deleteRun: runId => ipcRenderer.invoke('team:run-delete', { runId }),
    clearMessages: payload => ipcRenderer.invoke('team:messages-clear', payload),
    deleteMessages: payload => ipcRenderer.invoke('team:messages-delete', payload),
    onEvent: listener => subscribe('team:event', listener)
  },
  skills: {
    list: () => ipcRenderer.invoke('skills:list'),
    create: input => ipcRenderer.invoke('skills:create', input),
    save: (id, markdown) => ipcRenderer.invoke('skills:save', { id, markdown }),
    toggle: (id, enabled) => ipcRenderer.invoke('skills:toggle', { id, enabled }),
    remove: id => ipcRenderer.invoke('skills:delete', { id }),
    importDir: source => ipcRenderer.invoke('skills:import', source),
    openDir: () => ipcRenderer.invoke('skills:openDir')
  },
  memories: {
    settings: () => ipcRenderer.invoke('memories:settings'),
    list: params => ipcRenderer.invoke('memories:list', params),
    save: input => ipcRenderer.invoke('memories:save', input),
    remove: id => ipcRenderer.invoke('memories:delete', { id }),
    setAutoExtract: enabled => ipcRenderer.invoke('memories:auto', { enabled }),
    onEvent: listener => subscribe('memory:event', listener)
  },
  automations: {
    list: () => ipcRenderer.invoke('automations:list'),
    plan: input => ipcRenderer.invoke('automations:plan', input),
    save: rule => ipcRenderer.invoke('automations:save', rule),
    remove: id => ipcRenderer.invoke('automations:delete', { id }),
    run: id => ipcRenderer.invoke('automations:run', { id }),
    onEvent: listener => subscribe('automation:event', listener)
  },
  permissions: {
    get: () => ipcRenderer.invoke('permissions:get'),
    setLevel: level => ipcRenderer.invoke('permissions:setLevel', { level }),
    setToolPolicies: patch => ipcRenderer.invoke('permissions:setToolPolicies', patch),
    addFolder: input => ipcRenderer.invoke('permissions:addFolder', input),
    updateFolder: (id, patch) => ipcRenderer.invoke('permissions:updateFolder', { id, patch }),
    removeFolder: id => ipcRenderer.invoke('permissions:removeFolder', { id }),
    openSandbox: () => ipcRenderer.invoke('permissions:openSandbox'),
    check: payload => ipcRenderer.invoke('permissions:check', payload),
    resolve: (id, result) => ipcRenderer.invoke('permissions:resolve', { ...result, id }),
    pending: () => ipcRenderer.invoke('permissions:pending'),
    onPendingChanged: listener => subscribe('permissions:pending-changed', listener),
    onRequest: listener => subscribe('permissions:request', listener)
  },
  files: {
    list: (targetPath, context) => ipcRenderer.invoke('files:list', { path: targetPath, context }),
    readText: (targetPath, context) => ipcRenderer.invoke('files:readText', { path: targetPath, context }),
    writeText: (targetPath, content, context) => ipcRenderer.invoke('files:writeText', { path: targetPath, content, context }),
    mkdir: (targetPath, context) => ipcRenderer.invoke('files:mkdir', { path: targetPath, context })
  },
  shellTools: {
    execute: payload => ipcRenderer.invoke('shell:execute', payload)
  },
  mcp: {
    list: () => ipcRenderer.invoke('mcp:list'),
    save: server => ipcRenderer.invoke('mcp:save', { server }),
    remove: id => ipcRenderer.invoke('mcp:delete', { id }),
    start: id => ipcRenderer.invoke('mcp:start', { id }),
    stop: id => ipcRenderer.invoke('mcp:stop', { id }),
    test: id => ipcRenderer.invoke('mcp:test', { id }),
    call: payload => ipcRenderer.invoke('mcp:call', payload),
    onEvent: listener => subscribe('mcp:event', listener)
  },
  metabot: {
    status: () => ipcRenderer.invoke('metabot:status'),
    start: () => ipcRenderer.invoke('metabot:start'),
    stop: () => ipcRenderer.invoke('metabot:stop'),
    restartBridge: () => ipcRenderer.invoke('metabot:restartBridge')
  },
  shell: {
    openPath: target => ipcRenderer.invoke('shell:openPath', target),
    openExternal: url => ipcRenderer.invoke('shell:openExternal', url)
  }
};

contextBridge.exposeInMainWorld('ma', api);

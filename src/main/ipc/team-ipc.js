'use strict';

// 三类输出均为累计正文。序列化之前只保留本轮最新版本，包括缩短和改写。
function createTeamEventSink(send) {
  const pending = new Map();
  let timer;
  function flush(boundary) {
    for (const [key, { type, data }] of pending) {
      if (boundary && (boundary.groupId !== data.groupId || boundary.runId !== data.runId
        || boundary.threadKey !== data.threadKey
        || (boundary.stepIndex != null && boundary.stepIndex !== data.stepIndex))) continue;
      pending.delete(key);
      // 定时回调可能发生在窗口关闭之后，失败不应中断其他运行的输出。
      try { send(type, data); } catch (error) {
        console.warn('[team-ipc] 流式正文未送达', error?.code || error?.name);
      }
    }
    if (!pending.size && timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  }
  return (type, data) => {
    if (type !== 'agent-delta' && type !== 'agent-message-delta' && type !== 'synthesis-delta') {
      if (pending.size && type !== 'run-usage' && !type.startsWith('automation-')) flush(data);
      send(type, data);
      return;
    }
    const key = JSON.stringify([type, data.groupId, data.runId, data.stepIndex, data.threadKey, data.attemptId]);
    pending.set(key, { type, data });
    timer ??= setTimeout(() => {
      timer = undefined;
      flush();
    }, 16);
  };
}

function registerTeamIpc({ ipcMain, teamStore, orchestrator, automationEngine, workspaceFor, sendEvent }) {
  const emitTeamEvent = event => createTeamEventSink((type, payload) => sendEvent('team:event', event, { type, ...payload }));

  ipcMain.handle('team:snapshot', () => teamStore.snapshot());
  ipcMain.handle('team:delivery', (_event, payload) => teamStore.readDelivery(payload?.groupId, payload?.runId));
  ipcMain.handle('team:messages', (_event, payload) =>
    teamStore.readMessages(payload?.groupId, payload?.threadKey, payload?.options));
  ipcMain.handle('team:agent-save', (_event, input) => teamStore.saveAgent(input || {}));
  ipcMain.handle('team:agent-delete', (_event, payload) => teamStore.deleteAgent(payload?.id));
  ipcMain.handle('team:group-save', async (_event, input = {}) => {
    const current = input.id && teamStore.getGroup(input.id);
    const projectId = String(input.projectId ?? current?.projectId ?? 'default').trim() || 'default';
    if (projectId !== current?.projectId) {
      await workspaceFor(projectId);
      if (current && teamStore.getGroup(input.id) !== current) throw new Error('工作群已变化，请重新选择。');
    }
    if (current && projectId !== current.projectId && (orchestrator?.hasActiveRunForGroup?.(current.id)
        || teamStore.listMessages(current.id).length
        || teamStore.data.runs.some(run => run.groupId === current.id))) {
      throw new Error('该群已有任务记录，请新建工作群以切换目录。');
    }
    return teamStore.saveGroup({ ...input, projectId });
  });
  ipcMain.handle('team:group-delete', (_event, payload) => {
    if (orchestrator.hasActiveRunForGroup(payload?.id)) throw new Error('请先停止团队任务再删除工作群。');
    if (orchestrator.hasActiveReply({ groupId: payload?.id })) throw new Error('请等待成员回复结束后再删除工作群。');
    return teamStore.deleteGroup(payload?.id);
  });

  ipcMain.handle('team:cancel', (_event, payload) => orchestrator.cancel(payload?.runId));
  ipcMain.handle('team:cancel-step', (_event, payload) =>
    orchestrator.cancelStep(payload?.runId, payload?.stepIndex, payload?.attemptId));
  ipcMain.handle('team:pause', (_event, payload) => orchestrator.pause(payload?.runId));
  ipcMain.handle('team:decision-preview', (_event, payload) => orchestrator.previewDecision(payload?.runId, payload?.id));
  ipcMain.handle('team:decision-revise', (_event, payload) => orchestrator.reviseDecision(payload));

  ipcMain.handle('team:run-delete', (_event, payload) => {
    const runId = payload?.runId;
    if (orchestrator.isRunActive?.(runId)) {
      return { ok: false, error: '任务仍在运行，请先停止后再删除记录。' };
    }
    if (orchestrator.hasActiveReply({ runId })) return { ok: false, error: '请等待成员回复结束后再删除记录。' };
    return teamStore.deleteRun(runId);
  });

  function checkTarget({ groupId, scope, threadKey, runId }) {
    if (!groupId || !teamStore.getGroup(groupId)) throw new Error('工作群不存在。');
    if (scope === 'main') {
      if (runId != null || threadKey != null) throw new Error('主会话范围与成员会话不匹配。');
      if (orchestrator.hasActiveRunForGroup(groupId)) throw new Error('请先停止团队任务。');
      return;
    }
    if (scope !== 'thread') throw new Error('请选择主会话或成员会话。');
    if (typeof threadKey !== 'string' || !threadKey || threadKey !== threadKey.trim()) {
      throw new Error('成员会话标识无效。');
    }
    const owner = teamStore.threadOwner(groupId, threadKey);
    if (runId != null && runId !== owner) throw new Error('成员会话与任务步骤不匹配。');
    if (orchestrator.isRunActive(owner)) throw new Error('请先停止成员任务。');
    if (orchestrator.isThreadActive(threadKey)) throw new Error('请等待成员回复结束。');
  }

  function changeMessages(input, clear) {
    try {
      const { groupId, scope, threadKey, ids } = input ?? {};
      checkTarget(input ?? {});
      if (clear && ids !== undefined) return { ok: false, error: '清空会话不能指定消息。' };
      return clear ? teamStore.clearMessages(groupId, { scope, threadKey })
        : teamStore.deleteMessages(groupId, { scope, threadKey, ids });
    } catch (error) {
      return { ok: false, error: error.message || '更新会话失败。' };
    }
  }
  ipcMain.handle('team:messages-clear', (_event, payload) => changeMessages(payload, true));
  ipcMain.handle('team:messages-delete', (_event, payload) => changeMessages(payload, false));

  const teamEvents = event => {
    const publish = emitTeamEvent(event);
    return (type, data) => {
      publish(type, data);
      automationEngine?.handleTeamEvent(type, data);
    };
  };
  ipcMain.handle('team:send', (event, payload) => orchestrator.start(
    { groupId: payload?.groupId, text: payload?.text, runCostLimit: payload?.runCostLimit,
      ...(payload?.shareReviewDocuments === true && { shareReviewDocuments: true }) }, teamEvents(event)
  ));
  ipcMain.handle('team:resume', (event, payload) => orchestrator.resume(payload?.runId, teamEvents(event)));

  ipcMain.handle('team:agent-send', (event, payload) => orchestrator.chatWithAgent(payload || {}, emitTeamEvent(event)));
}

module.exports = { registerTeamIpc, createTeamEventSink };

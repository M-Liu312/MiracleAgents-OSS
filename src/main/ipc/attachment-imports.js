'use strict';

const { randomUUID } = require('node:crypto');

function registerAttachmentImports(ipcMain, store, chooseFiles) {
  const jobs = new Map();
  ipcMain.handle('attachments:pick', async ({ sender }, input = {}) => {
    const requestId = String(input.requestId || randomUUID());
    if (jobs.has(requestId)) throw new Error('附件正在导入，请勿重复提交。');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    jobs.set(requestId, { sender, cancel, conversationId: input.conversationId });
    sender.once('destroyed', cancel);
    sender.once('render-process-gone', cancel);
    try {
      const result = await chooseFiles(sender, input.kind);
      if (result.canceled || controller.signal.aborted) return [];
      return await store.importPaths(result.filePaths, {
        remaining: Number.isInteger(input.remaining) ? Math.min(12, input.remaining) : 12,
        signal: controller.signal,
        onProgress: progress => {
          if (!controller.signal.aborted && !sender.isDestroyed()) {
            sender.send('attachments:progress', { requestId, ...progress });
          }
        }
      });
    } catch (error) {
      if (error.code === 'CHAT_ABORTED') return [];
      throw error;
    } finally {
      sender.off('destroyed', cancel);
      sender.off('render-process-gone', cancel);
      jobs.delete(requestId);
    }
  });

  ipcMain.handle('attachments:cancel', ({ sender }, requestId) => {
    const job = jobs.get(requestId);
    if (job?.sender !== sender) return false;
    job.cancel();
    return true;
  });

  return function cancelImports(conversationId) {
    for (const job of jobs.values()) {
      if (conversationId === undefined || job.conversationId === conversationId) job.cancel();
    }
  };
}

module.exports = { registerAttachmentImports };

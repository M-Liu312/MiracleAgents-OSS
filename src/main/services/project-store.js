'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { identifyDirectory, workspaceAccess, verifyWorkspace, workspaceError } = require('./project-workspace');
const { messagePage } = require('./message-page');
const { messageSummary } = require('./project-run-trace');

const PROJECT_MODES = new Set(['ask', 'plan', 'craft']);

function createId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function titleFromText(text, attachments = []) {
  const compact = String(text || '').replace(/\s+/g, ' ').trim();
  if (compact) return compact.length > 30 ? `${compact.slice(0, 30)}…` : compact;
  const firstFile = Array.isArray(attachments) ? attachments.find(item => item?.name) : null;
  if (firstFile) return `附件：${firstFile.name}`.slice(0, 34);
  return '新的项目对话';
}

function normalizeMode(mode) {
  return PROJECT_MODES.has(mode) ? mode : 'ask';
}

function conversationSummary({ messages, codexThread, ...metadata }) {
  return { ...metadata, messageCount: messages.length };
}

function conversationArtifacts(messages) {
  const artifacts = new Map();
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.run?.artifacts) continue;
    for (const item of message.run.artifacts) artifacts.set(item.type + ':' + item.path, item);
  }
  return artifacts.values();
}

class ProjectChatStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { version: 3, projects: [], conversations: [] };
    this.writeTimer = null;
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.data = {
        version: 3,
        projects: parsed.version >= 3 && Array.isArray(parsed.projects) ? parsed.projects : [],
        conversations: Array.isArray(parsed.conversations)
          ? parsed.conversations.map(conversation => ({
              mode: 'ask',
              pinned: false,
              ...conversation,
              projectId: parsed.version >= 3 ? conversation.projectId || 'default' : 'default'
            }))
          : []
      };
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(this.filePath, backup); } catch {}
      console.error('[project-store] 会话文件读取失败，已备份:', error.message);
      this.data = { version: 3, projects: [], conversations: [] };
    }
  }

  persistNow() {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  schedulePersist() {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      try { this.persistNow(); } catch (error) {
        console.error('[project-store] 延迟写入失败:', error.message);
      }
    }, 250);
  }

  listProjects() {
    return this.data.projects.map(({ id, name, path }) => ({ id, name, path }));
  }

  async registerProject(directory, permissions) {
    const info = await identifyDirectory(directory);
    workspaceAccess(info, permissions);
    const existing = this.data.projects.find(item => item.path === info.path && item.identity === info.identity);
    if (existing) return existing;
    const project = { id: createId('project'), ...info };
    this.data.projects.push(project);
    try {
      this.persistNow();
    } catch (error) {
      this.data.projects.pop();
      throw error;
    }
    return project;
  }

  async workspace(projectId, permissions, signal) {
    if (!projectId || projectId === 'default') return null;
    const project = this.data.projects.find(item => item.id === projectId);
    if (!project) throw workspaceError('项目记录已失效，请重新选择目录。');
    return { ...project, access: await verifyWorkspace(project, permissions, signal) };
  }

  bindProject(id, projectId) {
    const conversation = this.getConversation(id);
    if (!conversation) throw new Error('任务不存在。');
    if (conversation.projectId === projectId) return conversation;
    if (conversation.messages.length) {
      throw new Error('该任务已有项目历史，请新建任务以切换目录。');
    }
    const previous = conversation.projectId;
    conversation.projectId = projectId;
    try {
      this.persistNow();
    } catch (error) {
      conversation.projectId = previous;
      throw error;
    }
    return conversation;
  }

  conversationsFor(projectId) {
    if (projectId === undefined) return [...this.data.conversations];
    if (typeof projectId !== 'string' || !projectId || projectId.trim() !== projectId) {
      throw new Error('项目标识无效。');
    }
    return this.data.conversations.filter(item => item.projectId === projectId);
  }

  listConversations(projectId) {
    return this.conversationsFor(projectId).sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime();
    });
  }

  searchConversations(text, projectId) {
    if (typeof text !== 'string') throw new Error('搜索关键词无效。');
    const keyword = text.trim().toLowerCase();
    return this.conversationsFor(projectId).filter(item => item.title.toLowerCase().includes(keyword)
      || item.messages.some(message => message.content.toLowerCase().includes(keyword))).map(item => item.id);
  }

  searchArtifacts(text, projectId, offset = 0) {
    if (typeof text !== 'string') throw new Error('搜索关键词无效。');
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('产物分页位置无效。');
    const keyword = text.trim().toLowerCase().replaceAll('\\', '/');
    const items = [];
    let skipped = 0;
    for (const conversation of this.listConversations(projectId)) {
      for (const { name, path, type } of conversationArtifacts(conversation.messages)) {
        if (keyword && !path.toLowerCase().replaceAll('\\', '/').includes(keyword)
          && !name.toLowerCase().includes(keyword)) continue;
        if (skipped < offset) {
          skipped++;
          continue;
        }
        if (items.length === 50) return { items, nextOffset: offset + items.length };
        items.push({ conversationId: conversation.id, name, path, type });
      }
    }
    return { items, nextOffset: null };
  }

  readMessages(id, options = {}) {
    const conversation = this.getConversation(id);
    if (!conversation) throw new Error('会话不存在或已被删除。');
    const { messages } = conversation;
    const page = messagePage(messages, options);
    page.messages = page.messages.map(message => messageSummary(message, id));
    if (options.beforeId) return page;

    return { ...page, artifacts: [...conversationArtifacts(messages)] };
  }

  getConversation(id) {
    return this.data.conversations.find(item => item.id === id) || null;
  }

  createConversation(input = {}) {
    const now = new Date().toISOString();
    const conversation = {
      id: createId('pconv'),
      projectId: input.projectId || 'default',
      title: input.title || '新的任务',
      mode: normalizeMode(input.mode),
      providerId: input.providerId || null,
      model: input.model || null,
      reasoningEffort: input.reasoningEffort || null,
      ...(input.codexEffort && { codexEffort: input.codexEffort }),
      pinned: false,
      createdAt: now,
      updatedAt: now,
      messages: []
    };
    this.data.conversations.unshift(conversation);
    this.persistNow();
    return conversation;
  }

  updateConversation(id, patch = {}) {
    const conversation = this.getConversation(id);
    if (!conversation) throw new Error('会话不存在或已被删除。');

    if (typeof patch.title === 'string') {
      const title = patch.title.trim();
      if (!title) throw new Error('会话名称不能为空。');
      conversation.title = title.slice(0, 80);
    }
    const modelChanged = ['model', 'providerId'].some(key => patch[key] !== undefined && patch[key] !== conversation[key]);
    if (modelChanged || (patch.mode !== undefined && patch.mode !== conversation.mode)) delete conversation.codexThread;
    if (modelChanged || patch.codexEffort !== undefined) conversation.codexEffort = patch.codexEffort ?? null;
    if (patch.mode !== undefined) conversation.mode = normalizeMode(patch.mode);
    if (patch.providerId !== undefined) conversation.providerId = patch.providerId || null;
    if (patch.model !== undefined) conversation.model = patch.model || null;
    if (patch.reasoningEffort !== undefined) conversation.reasoningEffort = patch.reasoningEffort || null;
    if (patch.pinned !== undefined) conversation.pinned = Boolean(patch.pinned);

    conversation.updatedAt = new Date().toISOString();
    this.persistNow();
    return conversation;
  }

  renameConversation(id, title) {
    return this.updateConversation(id, { title });
  }

  setMode(id, mode) {
    return this.updateConversation(id, { mode });
  }

  setPinned(id, pinned) {
    return this.updateConversation(id, { pinned });
  }

  deleteConversation(id) {
    const before = this.data.conversations.length;
    this.data.conversations = this.data.conversations.filter(item => item.id !== id);
    if (this.data.conversations.length === before) {
      throw new Error('会话不存在或已被删除。');
    }
    this.persistNow();
    return { ok: true, id };
  }

  appendMessage(conversationId, message) {
    const conversation = this.getConversation(conversationId);
    if (!conversation) throw new Error('会话不存在或已被删除。');

    const now = new Date().toISOString();
    const record = {
      id: message.id || createId(message.role === 'user' ? 'pmsg-u' : 'pmsg-a'),
      role: message.role,
      content: String(message.content || ''),
      createdAt: message.createdAt || now,
      ...(message.mode && PROJECT_MODES.has(message.mode) ? { mode: message.mode } : {}),
      ...(message.error ? { error: true } : {}),
      ...(message.canceled ? { canceled: true } : {}),
      ...(message.unsent ? { unsent: true } : {}),
      ...(message.usage ? { usage: message.usage } : {}),
      ...(message.run && typeof message.run === 'object' ? { run: message.run } : {}),
      ...(message.providerId ? { providerId: message.providerId } : {}),
      ...(message.model ? { model: message.model } : {}),
      ...(message.reasoningEffort ? { reasoningEffort: message.reasoningEffort } : {}),
      ...(Array.isArray(message.attachments) && message.attachments.length
        ? { attachments: message.attachments.slice(0, 12) }
        : {})
    };

    if (record.role === 'user' && conversation.messages.length === 0) {
      conversation.title = titleFromText(record.content, record.attachments);
    }
    conversation.messages.push(record);
    conversation.updatedAt = now;
    this.schedulePersist();
    return { conversation, message: record };
  }

  updateMessage(conversationId, messageId, patch = {}) {
    const conversation = this.getConversation(conversationId);
    if (!conversation) throw new Error('会话不存在或已被删除。');
    const message = conversation.messages.find(item => item.id === messageId);
    if (!message) throw new Error('消息不存在。');
    Object.assign(message, patch);
    conversation.updatedAt = new Date().toISOString();
    this.schedulePersist();
    return { conversation, message };
  }

  finalize() {
    this.persistNow();
  }
}

module.exports = { ProjectChatStore, conversationSummary, createId, titleFromText, normalizeMode, PROJECT_MODES };

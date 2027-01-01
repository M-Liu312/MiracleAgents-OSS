'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function now() {
  return new Date().toISOString();
}

function createId() {
  return `mem-${crypto.randomUUID()}`;
}

function tokenize(text) {
  const raw = String(text || '').toLowerCase();
  const words = raw.match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fa5]{2,}/g) || [];
  const tokens = new Set(words);
  const cjk = raw.match(/[\u4e00-\u9fa5]+/g) || [];
  for (const segment of cjk) {
    for (let i = 0; i < segment.length - 1; i += 1) {
      tokens.add(segment.slice(i, i + 2));
    }
  }
  return [...tokens];
}

function scoreMemory(memory, queryTokens) {
  if (!queryTokens.length) return 0;
  const haystack = tokenize(`${memory.content} ${(memory.tags || []).join(' ')}`);
  const haystackSet = new Set(haystack);
  let score = 0;
  for (const token of queryTokens) {
    if (haystackSet.has(token)) score += token.length >= 2 ? 2 : 1;
  }
  if (memory.scope === 'global') score += 0.4;
  score += Math.min(Number(memory.useCount || 0), 10) * 0.03;
  return score;
}

function normalizeMemoryContent(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[，。；;：:！!？?“”"'‘’（）()【】\[\]{}、,.\-_/\\]/g, '');
}

function memorySimilarity(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const token of left) {
    if (right.has(token)) intersection += 1;
  }
  return intersection / (left.size + right.size - intersection);
}

class MemoryStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.writeTimer = null;
    this.data = { version: 1, autoExtract: true, memories: [] };
    this.load();
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.data = {
        version: 1,
        autoExtract: parsed.autoExtract !== false,
        memories: Array.isArray(parsed.memories) ? parsed.memories : []
      };
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(this.filePath, backup); } catch {}
      console.error('[memory-store] 读取失败，已备份:', error.message);
    }
  }

  persistNow() {
    if (this.writeTimer) clearTimeout(this.writeTimer);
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
        console.error('[memory-store] 延迟写入失败:', error.message);
      }
    }, 250);
  }

  list({ agentId, scope } = {}) {
    let items = [...this.data.memories];
    if (scope) items = items.filter(item => item.scope === scope);
    if (agentId) {
      items = items.filter(item => item.scope === 'global' || item.agentId === agentId);
    }
    return items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }

  add(input = {}) {
    const content = String(input.content || '').trim().slice(0, 4000);
    if (!content) throw new Error('记忆内容不能为空。');
    const stamp = now();
    const scope = input.scope === 'agent' ? 'agent' : 'global';
    const agentId = scope === 'agent' ? String(input.agentId || '').trim() : '';
    const normalizedContent = normalizeMemoryContent(content);
    const duplicate = this.data.memories.find(item => {
      if (item.scope !== scope || (scope === 'agent' && item.agentId !== agentId)) return false;
      if (item.content === content) return true;
      const normalizedExisting = normalizeMemoryContent(item.content);
      return normalizedExisting === normalizedContent
        || (normalizedContent.length >= 12 && memorySimilarity(content, item.content) >= 0.9);
    });
    if (duplicate) return duplicate;

    const memory = {
      id: createId(),
      scope,
      agentId,
      content,
      tags: Array.isArray(input.tags)
        ? input.tags.map(tag => String(tag).trim()).filter(Boolean).slice(0, 12)
        : [],
      source: String(input.source || 'manual').slice(0, 40),
      groupId: input.groupId || null,
      runId: input.runId || null,
      useCount: 0,
      lastUsedAt: null,
      createdAt: stamp,
      updatedAt: stamp
    };
    this.data.memories.unshift(memory);
    if (this.data.memories.length > 2000) this.data.memories = this.data.memories.slice(0, 2000);
    this.persistNow();
    return memory;
  }

  addMany(contents = [], context = {}) {
    const created = [];
    for (const content of contents) {
      try {
        if (String(content || '').trim()) created.push(this.add({ ...context, content }));
      } catch {}
    }
    return created;
  }

  remove(id) {
    this.data.memories = this.data.memories.filter(item => item.id !== id);
    this.persistNow();
    return { ok: true, id };
  }

  setAutoExtract(enabled) {
    this.data.autoExtract = Boolean(enabled);
    this.persistNow();
    return { autoExtract: this.data.autoExtract };
  }

  search(query, { agentId, limit = 6 } = {}) {
    const tokens = tokenize(query);
    return this.list({ agentId })
      .map(memory => ({ memory, score: scoreMemory(memory, tokens) }))
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(item => item.memory);
  }

  touch(ids = []) {
    if (!ids.length) return;
    const stamp = now();
    const idSet = new Set(ids);
    for (const memory of this.data.memories) {
      if (idSet.has(memory.id)) {
        memory.useCount += 1;
        memory.lastUsedAt = stamp;
      }
    }
    this.schedulePersist();
  }

  finalize() {
    this.persistNow();
  }
}

module.exports = { MemoryStore, tokenize, scoreMemory, normalizeMemoryContent, memorySimilarity };

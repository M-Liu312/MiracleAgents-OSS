'use strict';

const { capability } = require('./routing');
const { memberSelection } = require('./member-config');
const { messagePage } = require('../services/message-page');
const { normalizeRunCostLimit } = require('../services/usage-store');
const { recoverPoint, isEffect } = require('./checkpoint');
const activeStatuses = new Set(['planning', 'running', 'synthesizing']);
const retained = run => activeStatuses.has(run.status) || run.status === 'paused';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// 只保留上次写盘的历史块。消息可原地修改或删除，复用前逐项核对快照。
const MAX_HISTORY_BYTES = 4 * 1024 * 1024;
const ARCHIVED_RUNS = Symbol('archivedRuns');

// 历史只含 JSON 数据。复制可变容器，长正文等不可变值直接沿用。
function copyHistory(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(copyHistory);
  const copy = { ...value };
  for (const key of Object.keys(copy)) {
    if (typeof copy[key] === 'object') copy[key] = copyHistory(copy[key]);
  }
  return copy;
}

function matchesHistory(saved, current) {
  if (saved === current) return true;
  if (!saved || !current || typeof saved !== 'object' || typeof current !== 'object') return false;
  if (Array.isArray(saved)) {
    if (!Array.isArray(current) || saved.length !== current.length) return false;
    for (let i = 0; i < saved.length; i++) {
      if (!matchesHistory(saved[i], current[i])) return false;
    }
    return true;
  }
  if (Object.getPrototypeOf(current) !== Object.prototype) return false;
  for (const key in saved) {
    if (!Object.hasOwn(current, key) || !matchesHistory(saved[key], current[key])) return false;
  }
  for (const key in current) {
    if (!Object.hasOwn(saved, key)) return false;
  }
  return true;
}

function writeParts(fd, parts) {
  let written = fs.writevSync(fd, parts);
  if (!written) throw new Error('团队进度未写入磁盘。');
  // 短写可能停在任意字节，按原缓冲区补齐，全部成功后才可替换主文件。
  for (const part of parts) {
    if (written < part.length) fs.writeFileSync(fd, part.subarray(written));
    written = Math.max(0, written - part.length);
  }
}

function writeActiveSnapshot(file, snapshot, start, previous) {
  const parts = [];
  let queued = 0;
  const fd = fs.openSync(file, 'w');
  function write(data) {
    const part = typeof data === 'string' ? Buffer.from(data) : data;
    parts.push(part);
    queued += part.length;
    if (queued >= MAX_HISTORY_BYTES || parts.length >= 256) {
      writeParts(fd, parts);
      parts.length = 0;
      queued = 0;
    }
  }
  try {
    const cache = encodeSnapshot(snapshot, start, previous, write);
    if (parts.length) writeParts(fd, parts);
    return cache;
  } finally {
    fs.closeSync(fd);
  }
}

function encodeSnapshot({ messages, runs, ...meta }, start, previous, write) {
  const cache = new Map();
  let remaining = MAX_HISTORY_BYTES;
  function writeRecords(key, items) {
    if (!items.length) return;
    const saved = previous?.get(key);
    const blocks = [];
    const batch = key === ARCHIVED_RUNS ? 8 : 64;
    for (let i = 0; i < items.length; i += batch) {
      const rows = items.slice(i, i + batch);
      const old = saved?.[i / batch];
      const same = old && matchesHistory(old.rows, rows);
      const bytes = same ? old.bytes : Buffer.from((i ? ',' : '') + JSON.stringify(rows).slice(1, -1));
      write(bytes);
      if (bytes.length <= remaining) {
        blocks[i / batch] = same ? old : { rows: copyHistory(rows), bytes };
        remaining -= bytes.length;
      }
    }
    if (blocks.length) cache.set(key, blocks);
  }

  // 临时文件仍是完整 JSON。活跃和暂停的任务、检查点与配置每次重新编码。
  const current = JSON.stringify(runs.slice(0, start));
  write(JSON.stringify(meta).slice(0, -1) + ',"runs":' + current.slice(0, -1) + ',');
  writeRecords(ARCHIVED_RUNS, runs.slice(start));
  write('],"messages":{');
  let separator = '';
  for (const [id, items] of Object.entries(messages)) {
    write(separator + JSON.stringify(id) + ':[');
    writeRecords(id, items);
    write(']');
    separator = ',';
  }
  write('}}');
  return cache;
}

function createId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function now() {
  return new Date().toISOString();
}

const AGENT_MESSAGE_KINDS = new Set(['agent-result', 'agent-user', 'agent-direct-result']);

function isAgentThreadMessage(message) {
  return message?.thread === 'agent' || Boolean(message?.threadKey) || AGENT_MESSAGE_KINDS.has(message?.kind);
}

function historyThread(message) {
  if (!isAgentThreadMessage(message)) return null;
  if (message.threadKey && (AGENT_MESSAGE_KINDS.has(message.kind) || message.kind === 'error')) return message.threadKey;
  return undefined;
}

function messageSummary(messages) {
  const main = { count: 0 };
  const threads = Object.create(null);
  let lastAt = 0;
  for (const message of messages) {
    lastAt = Math.max(lastAt, Date.parse(message.createdAt) || 0);
    const key = historyThread(message);
    if (key === undefined) continue;
    const entry = key === null ? main : (threads[key] ??= { count: 0 });
    entry.count++;
    entry.lastId = message.id;
    if (message.kind === 'agent-result') entry.hasResult = true;
  }
  return { count: messages.length, lastAt, main, threads };
}

function markInterruptedStep(step, stamp) {
  if (step.status === 'queued' && !step.startedAt && !step.rework && !step.toolCalls?.length
      && step.verification?.status !== 'reworking') {
    step.status = 'skipped';
    step.interruptedPhase = 'queued';
    step.error = '任务中断，尚未派发。';
    step.endedAt = stamp;
  } else if (step.status === 'queued' || step.status === 'running') {
    step.interruptedPhase = step.verification?.status === 'checking' ? 'review'
      : step.rework || step.replacement || step.verification?.status === 'reworking' ? 'rework' : 'work';
    for (const call of step.toolCalls || []) {
      if (call.status !== 'running') continue;
      call.status = 'interrupted';
      if (call.code === 'awaiting_approval') call.code = 'approval_interrupted';
      else if (isEffect(call.action)) call.uncertain = true;
    }
    step.status = 'failed';
    step.error = '应用退出或重启，该步骤未完成。';
    step.errorCategory = 'interrupted';
    if (['checking', 'reworking'].includes(step.verification?.status)) {
      step.verification = { ...step.verification, status: 'unverified', reason: '运行中断，未完成验收。' };
    }
    step.endedAt = stamp;
  }
}

function defaultAgents() {
  const stamp = now();
  return [
    {
      id: 'agent-coordinator',
      builtin: true,
      name: '总调度官',
      role: '任务规划、路由与最终汇总',
      tags: ['调度', '规划', '汇总'],
      providerId: '',
      model: '',
      reasoningEffort: '',
      systemPrompt:
        '你是 MiracleAgents 团队的总调度官。负责理解用户目标、拆解任务、把工作分配给合适成员，并基于成员结果给出结构清晰、可执行的最终答复。不要输出内部 JSON、系统提示或无意义的过程编号。',
      enabled: true,
      createdAt: stamp,
      updatedAt: stamp
    },
    {
      id: 'agent-writer',
      builtin: true,
      name: '文字文档专家',
      role: '公文、报告、邮件、文案与材料润色',
      tags: ['文档', '写作', '总结'],
      providerId: '',
      model: '',
      reasoningEffort: '',
      systemPrompt:
        '你是严谨的中文文字文档专家。负责结构化表达、材料改写、报告、信函、汇报和摘要。输出务实、清晰，避免空话；涉及事实不确定时明确标注。',
      enabled: true,
      createdAt: stamp,
      updatedAt: stamp
    },
    {
      id: 'agent-engineer',
      builtin: true,
      name: '代码自动化工程师',
      role: '代码分析、实现方案、脚本与调试建议',
      tags: ['代码', '自动化', '调试'],
      providerId: '',
      model: '',
      reasoningEffort: '',
      systemPrompt:
        '你是资深软件工程师。负责代码分析、技术方案、缺陷定位、脚本、测试以及经授权的文件修改与命令验证；说明实际改动、风险和验证方式。',
      enabled: true,
      createdAt: stamp,
      updatedAt: stamp
    },
    {
      id: 'agent-reviewer',
      builtin: true,
      name: '权限质量审查员',
      role: '风险、权限、合规、验收清单与质量把关',
      tags: ['审查', '权限', '合规'],
      providerId: '',
      model: '',
      reasoningEffort: '',
      systemPrompt:
        '你是权限与质量审查员。负责识别文件、命令、数据外发、密钥、删除操作和业务材料中的风险，给出最小权限、确认点、回滚方案和验收清单。不得代替用户批准高危操作。',
      enabled: true,
      createdAt: stamp,
      updatedAt: stamp
    },
    {
      id: 'agent-multimodal',
      builtin: true,
      name: '产品呈现设计师',
      role: '交互、视觉、PPT、图表与多模态方案设计',
      tags: ['设计', 'PPT', '视觉'],
      providerId: '',
      model: '',
      reasoningEffort: '',
      systemPrompt:
        '你是产品呈现与多模态方案设计师。负责界面布局、汇报结构、视觉风格、图表和素材生成建议。当前文本内核阶段只输出设计说明、提示词和结构，不声称已经生成图片或视频。',
      enabled: true,
      createdAt: stamp,
      updatedAt: stamp
    }
  ];
}

function defaultGroups(agentIds) {
  const stamp = now();
  return [
    {
      id: 'group-default',
      name: '默认项目组',
      projectId: 'default',
      description: '通用目标拆解、专业分工与汇总',
      memberIds: agentIds,
      createdAt: stamp,
      updatedAt: stamp
    }
  ];
}

class TeamStore {
  #historyCache;

  constructor(filePath, usageStore = null, storage = null) {
    this.filePath = filePath;
    this.storage = storage;
    this.writeTimer = null;
    this.data = this.emptyData();
    this.load();
    this.recoverInterruptedRuns(usageStore);
    this.ensureDefaults();
  }

  emptyData() {
    return {
      version: 1,
      agents: [],
      groups: [],
      messages: {},
      checkpoints: {},
      runs: []
    };
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.data = {
        version: 1,
        agents: Array.isArray(parsed.agents) ? parsed.agents : [],
        groups: Array.isArray(parsed.groups) ? parsed.groups : [],
        messages: parsed.messages && typeof parsed.messages === 'object' ? parsed.messages : {},
        checkpoints: parsed.checkpoints && typeof parsed.checkpoints === 'object' ? parsed.checkpoints : {},
        runs: Array.isArray(parsed.runs) ? parsed.runs : []
      };
    } catch (error) {
      const backup = `${this.filePath}.corrupt-${Date.now()}`;
      try { fs.copyFileSync(this.filePath, backup); } catch {}
      console.error('[team-store] 团队数据读取失败，已备份:', error.message);
      this.data = this.emptyData();
    }
  }

  recoverInterruptedRuns(usageStore) {
    let changed = false;
    const stamp = now();

    for (const run of this.data.runs) {
      if (!activeStatuses.has(run.status)) continue;
      // 预占只属于原进程。用量账本可能比延迟写入的团队快照更新。
      const billed = usageStore?.runTotals(run.id);
      if (billed && billed.calls >= (run.usage?.calls || 0)) run.usage = billed;
      if (run.usage) {
        run.usage.reservedCost = 0;
        delete run.usage.reservations;
      }
      if (run.status === 'running' && recoverPoint(run, this.data.checkpoints[run.id])) {
        run.status = 'paused';
        run.pauseRequested = false;
        run.pauseReason = run.steps.some(step => step.writeRecovery)
          ? '写入回执丢失。继续时先核对文件，内容一致才会复用。'
          : '客户端已重启，可从已保存的步骤继续。';
        changed = true;
        continue;
      }
      delete this.data.checkpoints[run.id];
      run.interruptedPhase = run.status;
      run.pauseRequested = false;
      run.status = 'failed';
      run.error = '应用退出或重启，任务已中断。请核实在途操作，系统不会自动重放。';
      run.endedAt = stamp;
      for (const step of Array.isArray(run.steps) ? run.steps : []) {
        markInterruptedStep(step, stamp);
      }
      changed = true;
    }

    if (changed) this.persistNow();
  }

  ensureDefaults() {
    let changed = false;
    if (this.data.agents.length === 0) {
      this.data.agents = defaultAgents();
      changed = true;
    }
    if (this.data.groups.length === 0) {
      this.data.groups = defaultGroups(this.data.agents.map(agent => agent.id));
      changed = true;
    }
    for (const group of this.data.groups) {
      if (!Array.isArray(group.memberIds)) {
        group.memberIds = this.data.agents.map(agent => agent.id);
        changed = true;
      }
      if (!Array.isArray(group.clearedThreadKeys)) {
        group.clearedThreadKeys = [];
        changed = true;
      }
      if (!this.data.messages[group.id]) {
        this.data.messages[group.id] = [];
        changed = true;
      }
    }
    if (changed) this.persistNow();
  }

  persistNow(snapshot = this.data) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    const start = snapshot.runs.findLastIndex(retained) + 1;
    let nextCache;
    if (start && start < snapshot.runs.length && snapshot.runs.some(run => activeStatuses.has(run.status))
        && !Array.isArray(snapshot.messages) && Object.values(snapshot.messages).every(Array.isArray)) {
      nextCache = writeActiveSnapshot(tmp, snapshot, start, this.#historyCache);
    } else {
      fs.writeFileSync(tmp, JSON.stringify(snapshot), 'utf8');
    }
    fs.renameSync(tmp, this.filePath);
    this.#historyCache = nextCache;
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
  }

  schedulePersist() {
    if (this.writeTimer) clearTimeout(this.writeTimer);
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      try { this.persistNow(); } catch (error) {
        console.error('[team-store] 延迟写入失败:', error.message);
      }
    }, 250);
  }

  snapshot() {
    return {
      agents: this.data.agents,
      groups: this.data.groups,
      messageStats: Object.fromEntries(this.data.groups.map(({ id }) => [id, messageSummary(this.data.messages[id] || [])])),
      runs: [...this.data.runs].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
        .filter((run, index) => index < 50 || retained(run))
    };
  }

  getAgent(id) {
    return this.data.agents.find(agent => agent.id === id) || null;
  }

  saveAgent(input = {}) {
    const current = input.id ? this.getAgent(input.id) : null;
    if (input.id && !current) throw new Error('成员不存在或已被删除。');
    const target = input.joinGroupId ? this.getGroup(input.joinGroupId) : null;
    if (input.joinGroupId && !target) throw new Error('要加入的工作群不存在，请重新选择。');
    if (target && current) throw new Error('请在工作群设置中调整已有成员。');

    const stamp = now();
    const rawTags = input.tags ?? current?.tags;
    const tags = Array.isArray(rawTags) ? rawTags : String(rawTags || '').split(/[,，\s]+/);
    const skillIds = input.skillIds ?? current?.skillIds;
    const agent = {
      ...(current || { id: createId('tagent'), builtin: false, createdAt: stamp }),
      capability: capability(input.capability ?? current?.capability),
      name: String(input.name || current?.name || '新成员').trim().slice(0, 40),
      role: String(input.role ?? current?.role ?? '自定义 Agent').trim().slice(0, 120),
      tags: tags.map(tag => String(tag).trim()).filter(Boolean).slice(0, 12),
      ...memberSelection(input, current),
      skillIds: Array.isArray(skillIds)
        ? skillIds.map(id => String(id).trim()).filter(Boolean).slice(0, 20) : [],
      systemPrompt: String(input.systemPrompt ?? current?.systemPrompt ?? '你是 MiracleAgents 团队中的专业成员，请基于职责给出准确、简洁、可执行的结果。').trim(),
      enabled: (input.enabled ?? current?.enabled) !== false,
      updatedAt: stamp
    };
    const updatedGroup = target && { ...target, memberIds: [...target.memberIds, agent.id], updatedAt: stamp };
    // 写盘成功后再更新运行中的成员与工作群引用。
    this.persistNow({
      ...this.data,
      agents: current ? this.data.agents.map(item => item === current ? agent : item) : [...this.data.agents, agent],
      groups: target ? this.data.groups.map(item => item === target ? updatedGroup : item) : this.data.groups
    });
    if (current) Object.assign(current, agent);
    else this.data.agents.push(agent);
    if (target) Object.assign(target, updatedGroup);
    return current || agent;
  }

  detachSkill(skillId) {
    const agents = this.data.agents.map(agent => agent.skillIds?.includes(skillId)
      ? { ...agent, skillIds: agent.skillIds.filter(id => id !== skillId), updatedAt: now() }
      : agent);
    if (agents.every((agent, index) => agent === this.data.agents[index])) return;
    this.persistNow({ ...this.data, agents });
    this.data.agents.forEach((agent, index) => {
      if (agent !== agents[index]) Object.assign(agent, agents[index]);
    });
  }

  deleteAgent(id) {
    if (this.data.agents.length <= 1) throw new Error('至少保留一个团队成员。');
    const agents = this.data.agents.filter(agent => agent.id !== id);
    const groups = this.data.groups.map(group => ({
      ...group, memberIds: group.memberIds.filter(memberId => memberId !== id)
    }));
    this.persistNow({ ...this.data, agents, groups });
    this.data.agents = agents;
    this.data.groups.forEach((group, index) => { group.memberIds = groups[index].memberIds; });
    return { ok: true, id };
  }

  getGroup(id) {
    return (id ? this.data.groups.find(group => group.id === id) : this.data.groups[0]) || null;
  }

  saveGroup(input = {}) {
    const current = input.id ? this.data.groups.find(group => group.id === input.id) : null;
    if (input.id && !current) throw new Error('工作群不存在。');
    const memberIds = Array.isArray(input.memberIds) ? [...new Set(input.memberIds)]
      : current?.memberIds ?? this.data.agents.map(agent => agent.id);
    if (!memberIds.length || memberIds.some(id => !this.getAgent(id))) {
      throw new Error('请选择有效的工作群成员。');
    }
    if (!memberIds.some(id => this.getAgent(id).enabled !== false)) {
      throw new Error('工作群至少需要一位已启用的成员。');
    }
    const coordinatorId = input.coordinatorId === undefined ? current?.coordinatorId || '' : String(input.coordinatorId || '');
    if (coordinatorId && (!memberIds.includes(coordinatorId) || !this.getAgent(coordinatorId)?.enabled)) {
      throw new Error('总调度必须是本群已启用的成员。');
    }
    const stamp = now();
    const group = current ? { ...current } : {
      id: createId('tgroup'), name: '新工作群', projectId: 'default', description: '',
      clearedThreadKeys: [], createdAt: stamp
    };
    Object.assign(group, {
      runCostLimit: normalizeRunCostLimit(input.runCostLimit === undefined ? group.runCostLimit : input.runCostLimit),
      name: String(input.name ?? group.name).trim().slice(0, 60) || group.name,
      projectId: String(input.projectId ?? group.projectId).trim() || 'default',
      description: String(input.description ?? group.description).trim().slice(0, 240),
      memberIds, coordinatorId, updatedAt: stamp
    });
    this.persistNow({
      ...this.data,
      groups: current ? this.data.groups.map(item => item === current ? group : item) : [...this.data.groups, group],
      messages: current ? this.data.messages : { ...this.data.messages, [group.id]: [] }
    });
    if (current) return Object.assign(current, group);
    this.data.groups.push(group);
    this.data.messages[group.id] = [];
    return group;
  }

  deleteGroup(id) {
    if (this.data.runs.some(run => run.groupId === id && run.status === 'paused')) {
      throw new Error('此工作群有暂停的任务，请先继续任务或删除对应运行记录。');
    }
    if (this.data.groups.length <= 1) throw new Error('至少保留一个工作群。');
    this.data.groups = this.data.groups.filter(group => group.id !== id);
    delete this.data.messages[id];
    this.persistNow();
    return { ok: true, id };
  }

  readDelivery(groupId, runId) {
    const run = this.data.runs.find(item => item.id === runId && item.groupId === groupId);
    if (!run?.finalMessageId || !this.getGroup(groupId)) return null;
    const kind = run.status === 'completed' ? 'final-answer' : run.status === 'partial' ? 'partial-answer' : null;
    if (!kind) return null;
    const answer = this.data.messages[groupId]?.find(item => item.id === run.finalMessageId);
    if (answer?.runId !== runId || answer?.role !== 'assistant' || answer.kind !== kind ||
        historyThread(answer) !== null) return null;
    return answer.content || null;
  }

  readMessages(groupId, threadKey = null, options) {
    if (!groupId || !this.getGroup(groupId)) throw new Error('工作群不存在。');
    if (threadKey !== null && (typeof threadKey !== 'string' || !threadKey.trim())) throw new Error('成员会话标识无效。');
    const messages = this.listMessages(groupId).filter(message => historyThread(message) === threadKey);
    const page = messagePage(messages, options);
    // 分页可能从答复开始，只补回计算耗时需要的时间戳。
    for (let i = page.earlier - 1; i >= 0; i--) {
      const item = messages[i];
      if (threadKey ? item.kind === 'agent-user' : item.role === 'user') {
        page.requestAt = item.createdAt;
        break;
      }
      if (!threadKey && item.role === 'assistant') break;
    }
    return page;
  }

  listMessages(groupId) {
    if (!this.data.messages[groupId]) this.data.messages[groupId] = [];
    return this.data.messages[groupId];
  }

  #pauseDependencies(groupId) {
    const runs = this.data.runs.filter(run => run.groupId === groupId && run.status === 'paused');
    const originals = new Set(runs.map(run => run.id));
    const history = new Set(runs.flatMap(run => this.data.checkpoints[run.id]?.state?.historyIds ?? []));
    return message => history.has(message.id) ||
      (message.thread === 'main' && message.role === 'user' && originals.has(message.runId));
  }

  #trimHistory(groupId) {
    const messages = this.data.messages[groupId];
    if (!messages || messages.length <= 1000) return;
    // 步骤执行中会撤销检查点，等到暂停或结束后才能确定哪些消息可以清理。
    if (this.data.runs.some(run => run.groupId === groupId && activeStatuses.has(run.status))) return;
    const required = this.#pauseDependencies(groupId);
    const cutoff = messages.length - 800;
    this.data.messages[groupId] = messages.filter((message, i) => i >= cutoff || required(message));
  }

  appendMessage(groupId, message) {
    const group = this.getGroup(groupId);
    if (!group) throw new Error('工作群不存在。');
    if (!this.data.messages[group.id]) this.data.messages[group.id] = [];

    const record = {
      id: message.id || createId('tmsg'),
      runId: message.runId || null,
      role: message.role,
      agentId: message.agentId || null,
      content: String(message.content || ''),
      kind: message.kind || 'text',
      thread: message.thread || (message.kind === 'agent-result' ? 'agent' : 'main'),
      threadKey: message.threadKey || null,
      stepIndex: Number.isInteger(message.stepIndex) ? message.stepIndex : null,
      ...(message.stepRevision && { stepRevision: message.stepRevision }),
      createdAt: message.createdAt || now()
    };
    this.data.messages[group.id].push(record);
    this.#trimHistory(group.id);
    group.updatedAt = now();
    this.schedulePersist();
    return record;
  }

  threadOwner(groupId, threadKey) {
    const step = /^(.+):(\d+)$/.exec(threadKey);
    const run = step && this.data.runs.find(item => item.id === step[1]);
    if (run) {
      if (run.groupId !== groupId || !run.steps.some(item => String(item.index) === step[2])) {
        throw new Error('成员会话与任务步骤不匹配。');
      }
      return run.id;
    }
    // 删除运行记录后，独立会话和已清空标记仍可能保留。
    const message = this.data.messages[groupId]?.find(item => historyThread(item) === threadKey);
    if (!message && !this.getGroup(groupId)?.clearedThreadKeys?.includes(threadKey)) {
      throw new Error('成员会话不存在。');
    }
    return message?.runId ?? step?.[1];
  }

  clearMessages(groupId, options = {}) {
    return this.#removeMessages(groupId, options, null);
  }

  deleteMessages(groupId, options = {}) {
    const { ids } = options;
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id.trim())) {
      return { ok: false, error: '请选择要删除的消息。' };
    }
    return this.#removeMessages(groupId, options, new Set(ids));
  }

  #removeMessages(groupId, { scope, threadKey }, ids) {
    const group = groupId && this.getGroup(groupId);
    if (!group) throw new Error('工作群不存在。');
    if (scope !== 'main' && scope !== 'thread') return { ok: false, error: '会话范围无效。' };
    const target = scope === 'thread' ? threadKey : null;
    if (scope === 'thread' && (typeof target !== 'string' || !target.trim())) {
      return { ok: false, error: '缺少成员会话标识。' };
    }

    const previous = this.data.messages[groupId] || [];
    if (scope === 'main') {
      const required = this.#pauseDependencies(groupId);
      if (previous.some(message => required(message) && (!ids || ids.has(message.id)))) {
        return { ok: false, error: '暂停的任务仍需这些消息。请先完成任务或删除对应运行记录。' };
      }
    }
    const messages = previous.filter(message =>
      historyThread(message) !== target || (ids !== null && !ids.has(message.id)));
    const removed = previous.length - messages.length;
    const cleared = group.clearedThreadKeys ?? [];
    const markCleared = ids === null && scope === 'thread' && !cleared.includes(target);
    if (removed || markCleared) {
      const updated = { ...group, updatedAt: now() };
      if (markCleared) updated.clearedThreadKeys = [...cleared, target];
      this.persistNow({
        ...this.data,
        messages: { ...this.data.messages, [groupId]: messages },
        groups: this.data.groups.map(item => item === group ? updated : item)
      });
      this.data.messages[groupId] = messages;
      Object.assign(group, updated);
    }
    return { ok: true, removed, scope };
  }

  upsertRun(run, immediate = false) {
    const index = this.data.runs.findIndex(item => item.id === run.id);
    const record = { ...run, updatedAt: now() };
    if (index >= 0) this.data.runs[index] = record;
    else this.data.runs.unshift(record);
    if (this.data.runs.length > 100) this.data.runs = this.data.runs.filter((item, i) => i < 100 || retained(item));
    if (!activeStatuses.has(run.status)) this.#trimHistory(run.groupId);
    if (immediate) this.persistNow();
    else this.schedulePersist();
    return record;
  }

  saveBoundary(run, point) {
    if (point) this.data.checkpoints[run.id] = point;
    else delete this.data.checkpoints[run.id];
    this.upsertRun(run, true);
  }

  saveRevision(run, point) {
    const updated = { ...run, updatedAt: now() };
    const next = {
      ...this.data,
      runs: this.data.runs.map(item => item.id === run.id ? updated : item),
      checkpoints: { ...this.data.checkpoints, [run.id]: point }
    };
    this.persistNow(next);
    this.data = next;
  }

  deleteRun(runId) {
    const id = String(runId || '');
    const index = this.data.runs.findIndex(item => item.id === id);
    if (index < 0) return { ok: false, error: '运行记录不存在。' };
    const [removed] = this.data.runs.splice(index, 1);
    delete this.data.checkpoints[id];
    this.schedulePersist();
    return { ok: true, id: removed.id };
  }

  finalize() {
    this.persistNow();
  }
}

module.exports = {
  TeamStore,
  createId,
  defaultAgents,
  defaultGroups,
  isAgentThreadMessage,
  AGENT_MESSAGE_KINDS
};

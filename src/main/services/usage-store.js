'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DEFAULT_CONTEXT_WINDOW, estimateMessagesTokens, resolveContextBudget } = require('./context-budget');
const { createId } = require('./project-store');

const MAX_RECORDS = 10000;
const MERGE_INTERVAL = 128;
const PREPARE_THRESHOLD = 1024;
const MAX_PREPARED_BYTES = 8 * 1024 * 1024;
const WARNING_RATIOS = new Set([0.5, 0.7, 0.8, 0.9, 0.95, 1]);

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : 0;
}

function normalizeRunCostLimit(limit) {
  if (limit == null) return null;
  if (!hasRate(limit) || limit === 0 || Number(limit.toFixed(8)) !== limit) {
    throw new Error('单任务费用上限须为正数，最多保留 8 位小数。');
  }
  return limit;
}

function monthKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

function dayKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function reportedCache(raw) {
  return raw.prompt_tokens_details?.cached_tokens ?? raw.input_tokens_details?.cached_tokens
    ?? raw.prompt_cache_hit_tokens ?? raw.cachedContentTokenCount ?? raw.cache_read_input_tokens
    ?? raw.cacheReadTokens;
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function parseUsage(raw = {}) {
  const read = reportedCache(raw);
  const write = raw.prompt_tokens_details?.cache_write_tokens
    ?? raw.input_tokens_details?.cache_write_tokens ?? raw.cache_creation_input_tokens ?? raw.cacheWriteTokens;
  const input = raw.prompt_tokens ?? raw.input_tokens ?? raw.promptTokenCount ?? raw.promptTokens ?? raw.inputTokens;
  const miss = raw.prompt_cache_miss_tokens;
  // 只有完整的一对命中与未命中计数能替代输入总量。
  const split = tokenCount(raw.prompt_cache_hit_tokens) && tokenCount(miss);
  const incompleteInput = input == null && !split && (read != null || miss != null || write != null);
  const inputTokens = finiteNumber(input ?? (split ? raw.prompt_cache_hit_tokens + miss : 0));
  const reasoningTokens = finiteNumber(raw.completion_tokens_details?.reasoning_tokens
    ?? raw.output_tokens_details?.reasoning_tokens ?? raw.thoughtsTokenCount ?? raw.reasoningTokens);
  const outputTokens = finiteNumber(raw.completion_tokens ?? raw.output_tokens ?? raw.completionTokens
    ?? raw.outputTokens ?? (finiteNumber(raw.candidatesTokenCount) + finiteNumber(raw.thoughtsTokenCount)));
  const totalTokens = finiteNumber(raw.total_tokens ?? raw.totalTokenCount ?? raw.totalTokens)
    || inputTokens + outputTokens;
  const cacheReported = inputTokens > 0 && tokenCount(read) && read <= inputTokens;
  const cacheReadTokens = cacheReported ? read : 0;
  const writeReported = inputTokens > 0 && tokenCount(write) && write <= inputTokens - cacheReadTokens;
  return {
    cacheReported, writeReported,
    usage: { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens: writeReported ? write : 0,
      reasoningTokens, ...(incompleteInput && { incompleteInput: true }) }
  };
}

function normalizeUsage(raw) {
  return parseUsage(raw).usage;
}

function hasRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function calculateCost(usage, pricing = {}) {
  const { input, output, cacheRead, cacheWrite } = pricing || {};
  const known = !usage.incompleteInput && (usage.inputTokens > 0 || usage.outputTokens > 0)
    && (!usage.inputTokens || hasRate(input)) && (!usage.outputTokens || hasRate(output));
  if (!known) return { cost: 0, priced: false, currency: 'CNY' };
  const standard = usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens;
  const cost = (
    standard * (input ?? 0) + usage.outputTokens * (output ?? 0)
    + usage.cacheReadTokens * (hasRate(cacheRead) ? cacheRead : input ?? 0)
    + usage.cacheWriteTokens * (hasRate(cacheWrite) ? cacheWrite : input ?? 0)
  ) / 1_000_000;
  return { cost: Number(cost.toFixed(8)), priced: true, currency: 'CNY' };
}

function usageTotals(records) {
  const totals = {
    calls: records.length, pricedCalls: 0, unknownCalls: 0, cost: 0,
    inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, cacheReportedCalls: 0, cacheInputTokens: 0
  };
  for (const item of records) {
    totals.inputTokens += finiteNumber(item.inputTokens);
    totals.outputTokens += finiteNumber(item.outputTokens);
    totals.totalTokens += finiteNumber(item.totalTokens);
    totals.reasoningTokens += finiteNumber(item.reasoningTokens);
    totals.cacheWriteTokens += finiteNumber(item.cacheWriteTokens);
    totals.cost += finiteNumber(item.cost);
    if (item.priced) totals.pricedCalls++;
    if (item.unknownUsage) totals.unknownCalls++;
    // 旧记录没有是否上报字段，不能只挑出其中命中的请求参与计算。
    if (item.cacheReported && item.inputTokens > 0) {
      totals.cacheReadTokens += Math.min(item.inputTokens, finiteNumber(item.cacheReadTokens));
      totals.cacheReportedCalls++;
      totals.cacheInputTokens += finiteNumber(item.inputTokens);
    }
  }
  totals.cost = Number(totals.cost.toFixed(8));
  totals.cacheHitRatio = totals.cacheInputTokens
    ? Math.min(1, totals.cacheReadTokens / totals.cacheInputTokens) : null;
  return totals;
}

function usageByModel(records) {
  const groups = Map.groupBy(records, item => JSON.stringify([item.providerId, item.model]));
  return Array.from(groups.values(), items => {
    const { providerId, providerLabel, model } = items[0];
    return { providerId, providerLabel, model, ...usageTotals(items) };
  }).sort((a, b) => b.cost - a.cost || b.totalTokens - a.totalTokens);
}

function normalizeBudget(input = {}) {
  const warningRatio = Number(input.warningRatio);
  return {
    enabled: Boolean(input.enabled),
    monthlyCostLimit: input.monthlyCostLimit === null || input.monthlyCostLimit === '' || input.monthlyCostLimit === undefined
      ? null
      : finiteNumber(input.monthlyCostLimit),
    monthlyTokenLimit: input.monthlyTokenLimit === null || input.monthlyTokenLimit === '' || input.monthlyTokenLimit === undefined
      ? null
      : Math.round(finiteNumber(input.monthlyTokenLimit)),
    warningRatio: WARNING_RATIOS.has(warningRatio) ? warningRatio : 0.8,
    hardStop: input.hardStop !== false
  };
}

function evaluateBudget(totals, budget) {
  const costLimit = finiteNumber(budget.monthlyCostLimit);
  const tokenLimit = finiteNumber(budget.monthlyTokenLimit);
  const costRatio = costLimit > 0 ? totals.cost / costLimit : 0;
  const tokenRatio = tokenLimit > 0 ? totals.totalTokens / tokenLimit : 0;
  const warning = budget.enabled && (
    (costLimit > 0 && costRatio >= budget.warningRatio)
    || (tokenLimit > 0 && tokenRatio >= budget.warningRatio)
  );
  const costBlocked = budget.enabled && budget.hardStop && costLimit > 0 && totals.cost >= costLimit;
  const tokenBlocked = budget.enabled && budget.hardStop && tokenLimit > 0 && totals.totalTokens >= tokenLimit;
  const blocked = costBlocked || tokenBlocked;
  const reasons = [];
  if (costBlocked) reasons.push(`本月模型费用已达到预算上限 ¥${costLimit.toFixed(2)}`);
  if (tokenBlocked) reasons.push(`本月 Token 用量已达到上限 ${tokenLimit.toLocaleString('zh-CN')}`);

  return {
    warning,
    blocked,
    costRatio: Number(costRatio.toFixed(4)),
    tokenRatio: Number(tokenRatio.toFixed(4)),
    costBlocked,
    tokenBlocked,
    reasons
  };
}

class BudgetExceededError extends Error {
  constructor(reasons) {
    super(reasons.join('；') || '本月模型预算已用尽。');
    this.name = 'BudgetExceededError';
    this.code = 'MODEL_BUDGET_EXCEEDED';
    this.retryable = false;
    this.reasons = reasons;
  }
}

function writeLedger(file, encoded) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, encoded, 'utf8');
  fs.renameSync(tmp, file);
}

// 每次增量落盘后只预编码一小段历史。只复用字段均为原始值的只读记录。
function prepareHistory(records, offset, prepared) {
  if (prepared.complete) return;
  const start = offset + prepared.count;
  const rows = records.slice(start, start + MERGE_INTERVAL);
  if (!rows.length || !rows.every(row => Object.isFrozen(row) && Object.values(row).every(value =>
    value == null || ['string', 'number', 'boolean'].includes(typeof value)))) {
    prepared.complete = true;
    return;
  }
  // 在编码前限制单块大小，避免异常长的旧记录占用整批内存。
  const json = JSON.stringify(rows);
  if (prepared.bytes + Buffer.byteLength(json) - 1 > MAX_PREPARED_BYTES) {
    prepared.complete = true;
    return;
  }
  const bytes = Buffer.from(',' + json.slice(1, -1));
  prepared.bytes += bytes.length;
  prepared.blocks.push({ rows, bytes });
  prepared.count += rows.length;
}

function encodeSnapshot(snapshot, offset, prepared) {
  if (!offset || !prepared?.count) return JSON.stringify(snapshot);
  const { records, ...header } = snapshot;
  const parts = [Buffer.from(JSON.stringify({ ...header, records: records.slice(0, offset) }).slice(0, -2))];
  for (const { rows, bytes } of prepared.blocks) {
    // 跨月淘汰或替换时，从第一个不匹配的位置改用实际记录。
    if (!rows.every((row, i) => row === records[offset + i])) break;
    parts.push(bytes);
    offset += rows.length;
  }
  if (offset < records.length) parts.push(Buffer.from(',' + JSON.stringify(records.slice(offset)).slice(1, -1)));
  parts.push(Buffer.from(']}'));
  return Buffer.concat(parts);
}

function retainRecords(records, month, index) {
  if (records.length <= MAX_RECORDS) return;
  // 导入记录或系统时间变化可能让不同月份交错，不能从首条旧记录直接截断。
  let keep = MAX_RECORDS;
  for (let i = MAX_RECORDS; i < records.length; i++) {
    const row = records[i];
    if (row.month === month) records[keep++] = row;
    else {
      index?.runs.delete(row.runId);
      index?.tasks.delete(row.taskId);
    }
  }
  records.length = keep;
}

class UsageStore {
  #prepared;

  constructor(filePath) {
    this.filePath = filePath;
    this.pendingPath = filePath + '.pending';
    this.pendingCount = 0;
    this.pendingRevision = null;
    this.dirty = false;
    this.reservations = new Set();
    this.data = {
      version: 1,
      budget: normalizeBudget({}),
      records: []
    };
    this.load();
  }

  load() {
    this.index = null;
    this.#prepared = null;
    try {
      if (!fs.existsSync(this.filePath) && !fs.existsSync(this.pendingPath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!Array.isArray(raw.records) || raw.records.some(item => !item?.id)) throw new Error('用量记录无效');
      this.data = {
        version: 1,
        revision: raw.revision,
        budget: normalizeBudget(raw.budget || {}),
        records: raw.records.map(Object.freeze)
      };
      if (!fs.existsSync(this.pendingPath)) return;
      const pending = JSON.parse(fs.readFileSync(this.pendingPath, 'utf8'));
      // 合并后、删除增量前进程退出时，主文件已包含这批记录。
      if (pending.revision && pending.revision === raw.revision) return;
      if (!raw.revision || pending.base !== raw.revision || !pending.revision || !pending.month
          || !Array.isArray(pending.records) || !pending.records.length || pending.records.some(row => !row?.id)) {
        throw new Error('用量增量与主文件不匹配');
      }
      this.pendingRevision = pending.revision;
      this.pendingCount = pending.records.length;
      this.data.records = pending.records.map(Object.freeze).concat(this.data.records);
      retainRecords(this.data.records, pending.month);
    } catch (error) {
      this.loadError = new BudgetExceededError(['用量账本读取失败，请核对主文件与增量文件。']);
      console.error('[usage-store] 用量账本读取失败，已保留原文件:', error.message);
    }
  }

  save(budget = this.data.budget) {
    if (this.loadError) throw this.loadError;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const revision = this.pendingRevision || this.data.revision || createId('ledger');
    const snapshot = { ...this.data, revision, budget };
    writeLedger(this.filePath, encodeSnapshot(snapshot, this.pendingCount, this.#prepared));
    this.#prepared = null;
    this.data.revision = revision;
    this.data.budget = budget;
    this.pendingRevision = null;
    this.pendingCount = 0;
    this.dirty = false;
    try { fs.unlinkSync(this.pendingPath); } catch (error) {
      if (error.code !== 'ENOENT') console.warn('[usage-store] 已合并的增量文件暂未清理', error.code);
    }
  }

  finalize() {
    if (!this.loadError && this.pendingCount) this.save();
  }

  getBudget() {
    return { ...this.data.budget };
  }

  updateBudget(patch = {}) {
    this.save(normalizeBudget({ ...this.data.budget, ...patch }));
    return this.getBudget();
  }

  record(input = {}) {
    if (this.loadError) throw this.loadError;
    const { usage, cacheReported } = parseUsage(input.usage || {});
    const pricing = input.pricing || null;
    const billing = calculateCost(usage, pricing);
    const now = input.at ? new Date(input.at) : new Date();
    const record = {
      id: input.id || createId('usage'),
      at: Number.isNaN(now.getTime()) ? new Date().toISOString() : now.toISOString(),
      month: monthKey(now),
      day: dayKey(now),
      providerId: String(input.providerId || 'unknown'),
      providerLabel: String(input.providerLabel || input.providerId || '未知供应商'),
      model: String(input.model || 'unknown'),
      ...(input.reasoningEffort && { reasoningEffort: input.reasoningEffort }),
      ...(input.phase && { phase: input.phase }),
      ...(input.agentId && { agentId: input.agentId, agentName: input.agentName }),
      ...(Number.isInteger(input.stepIndex) && input.stepIndex >= 0 ? { stepIndex: input.stepIndex } : {}),
      source: String(input.source || 'unknown'),
      ...(input.conversationId ? { conversationId: String(input.conversationId) } : {}),
      ...(input.taskId ? { taskId: String(input.taskId) } : {}),
      ...(input.attemptId && { attemptId: input.attemptId, attemptNo: input.attemptNo }),
      cacheReported,
      unknownUsage: !usage.totalTokens || Boolean(usage.incompleteInput),
      ...(input.runId ? { runId: String(input.runId) } : {}),
      ...usage,
      cost: billing.cost,
      priced: billing.priced,
      currency: billing.currency
    };

    const current = monthKey();
    const index = this.index;
    this.data.records.unshift(Object.freeze(record));
    if (index) {
      if (record.source !== 'agent-chat') index.runs.get(record.runId)?.unshift(record);
      index.tasks.get(record.taskId)?.unshift(record);
      if (index.month === record.month) {
        index.totalTokens += record.totalTokens;
        index.cost = Number((index.cost + record.cost).toFixed(8));
      }
    }
    retainRecords(this.data.records, current, index);
    if (index) index.length = this.data.records.length;
    this.pendingCount++;
    this.dirty = true;
    if (!this.data.revision || this.pendingCount >= MERGE_INTERVAL) {
      this.save();
    } else {
      this.pendingRevision ??= createId('ledger');
      writeLedger(this.pendingPath, JSON.stringify({
        base: this.data.revision, revision: this.pendingRevision, month: current,
        records: this.data.records.slice(0, this.pendingCount)
      }));
      this.dirty = false;
      if (this.data.records.length >= PREPARE_THRESHOLD) {
        this.#prepared ??= { blocks: [], bytes: 0, count: 0 };
        prepareHistory(this.data.records, this.pendingCount, this.#prepared);
      }
    }
    return record;
  }

  monthRecords(month = monthKey()) {
    return this.data.records.filter(item => item.month === month);
  }

  totals(records = this.monthRecords()) {
    return usageTotals(records);
  }

  // 只为查过的运行和原始任务留索引。月度预算始终按当前月份重建，预占单独实时计算。
  lookup() {
    const month = monthKey();
    if (this.index?.length !== this.data.records.length || this.index.month !== month) {
      const { totalTokens, cost } = this.totals();
      this.index = { month, totalTokens, cost, length: this.data.records.length, runs: new Map(), tasks: new Map() };
    }
    return this.index;
  }

  taskTotals(conversationId, taskId) {
    const { tasks } = this.lookup();
    const rows = tasks.get(taskId) ?? this.data.records.filter(item => item.taskId === taskId);
    if (rows.length) tasks.set(taskId, rows);
    return usageTotals(rows.filter(item => item.conversationId === conversationId));
  }

  runRecords(runId) {
    const { runs } = this.lookup();
    const rows = runs.get(runId) ?? this.data.records.filter(item => item.runId === runId && item.source !== 'agent-chat');
    if (rows.length) runs.set(runId, rows);
    return rows.slice();
  }

  runReservedCost(runId) {
    let cost = 0;
    for (const entry of this.reservations) {
      if (entry.runId === runId) cost += entry.cost;
    }
    return Number(cost.toFixed(8));
  }

  runTotals(runId) {
    const records = this.runRecords(runId).reverse();
    const reservations = Array.from(this.reservations)
      .filter(entry => runId && entry.runId === runId)
      .map(({ detail, totalTokens, cost }) => ({ ...detail, totalTokens, cost }));
    const phases = Map.groupBy(records, item => JSON.stringify([item.phase, item.agentId, item.providerId, item.model]));
    const members = Map.groupBy(records, item => item.agentId);
    const breakdown = Array.from(phases.values(), items => {
      const { phase, agentId, agentName, providerId, model } = items[0];
      return { phase, agentId, agentName, providerId, model, ...usageTotals(items) };
    });
    const byMember = Array.from(members.values(), items => {
      const { agentId, agentName } = items[0];
      const models = [...new Set(items.map(item => item.model))];
      const rework = items.filter(item => item.phase === 'rework');
      return { agentId, agentName, models, ...usageTotals(items),
        ...(rework.length ? { rework: usageTotals(rework) } : {}) };
    });
    const steps = Map.groupBy(records.filter(item => Number.isInteger(item.stepIndex) && item.stepIndex >= 0),
      item => item.stepIndex);
    const byStep = Array.from(steps, ([stepIndex, items]) => ({ stepIndex, ...usageTotals(items) }));
    return { ...usageTotals(records), reservedCost: this.runReservedCost(runId), breakdown, byMember, byStep,
      ...(reservations.length && { reservations }),
      byModel: usageByModel(records) };
  }

  availability(totals, month = monthKey()) {
    const reserved = { calls: 0, totalTokens: 0, cost: 0 };
    for (const entry of this.reservations) {
      if (entry.month !== month) continue;
      reserved.calls++;
      reserved.totalTokens += entry.totalTokens;
      reserved.cost += entry.cost;
    }
    reserved.cost = Number(reserved.cost.toFixed(8));
    const { monthlyCostLimit, monthlyTokenLimit } = this.data.budget;
    const remaining = {
      totalTokens: monthlyTokenLimit > 0 ? Math.max(0, monthlyTokenLimit - totals.totalTokens - reserved.totalTokens) : null,
      cost: monthlyCostLimit > 0 ? Math.max(0, Number((monthlyCostLimit - totals.cost - reserved.cost).toFixed(8))) : null
    };
    return { reserved, remaining };
  }

  reserve(config, payload, pricing, { runId, runCostLimit, source, phase, agentId, agentName, stepIndex,
    taskId, attemptId, attemptNo, callId, parallelSlots = 1 } = {}) {
    if (this.loadError) throw this.loadError;
    if (this.dirty) this.save();
    const budget = this.data.budget;
    const monthly = budget.enabled && budget.hardStop && (budget.monthlyCostLimit || budget.monthlyTokenLimit);
    const limit = normalizeRunCostLimit(runCostLimit);
    if (!monthly && !limit) return null;
    if (config.protocol === 'codex-native') {
      throw new BudgetExceededError(['Codex 账号不提供单次输出硬上限或 API 单价，当前硬预算下未发送请求。']);
    }
    if (limit && !runId) throw new BudgetExceededError(['缺少任务编号，无法核对单任务预算。']);
    const overrides = ['model', 'messages', 'input', 'instructions', 'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'n'];
    if (overrides.some(key => Object.hasOwn(payload.extraBody || {}, key))) {
      throw new BudgetExceededError(['启用硬上限时，扩展参数不能覆盖模型、输入、输出上限或生成数量。']);
    }
    const remaining = monthly ? this.availability(this.lookup()).remaining : { totalTokens: null, cost: null };
    const { outputReserve: requested, imageTokens, estimatedWindow } = resolveContextBudget(config, { maxTokens: payload.maxTokens });
    const inputTokens = estimateMessagesTokens(payload.messages || [], { imageTokens });
    const known = hasRate(pricing?.input) && hasRate(pricing?.output);
    // 按最高输入单价预占，实际返回后才应用缓存折扣。
    const rate = Math.max(finiteNumber(pricing?.input), finiteNumber(pricing?.cacheRead), finiteNumber(pricing?.cacheWrite));
    const estimateCost = output => known ? Number(((inputTokens * rate + output * pricing.output) / 1e6).toFixed(8)) : 0;
    const spent = limit ? usageTotals(this.runRecords(runId)) : null;
    const available = limit ? Math.max(0, Number((limit - spent.cost - this.runReservedCost(runId)).toFixed(8))) : Infinity;
    // 未声明窗口时，仅在并发请求按当前单价估算会挤占余额时收紧输出。最终按实际请求逐笔预占。
    const tight = estimatedWindow && parallelSlots > 1 && (
      (inputTokens + requested) * parallelSlots > (remaining.totalTokens ?? Infinity)
      || estimateCost(requested) * parallelSlots > Math.min(remaining.cost ?? Infinity, available)
    );
    const outputReserve = tight ? Math.min(requested, DEFAULT_CONTEXT_WINDOW / 2) : requested;
    const totalTokens = inputTokens + outputReserve;
    const reasons = [];
    if (remaining.totalTokens !== null && totalTokens > remaining.totalTokens) {
      reasons.push(`本轮预计需要 ${totalTokens} Tokens，扣除并发预占后剩余 ${remaining.totalTokens} Tokens。`);
    }
    const cost = estimateCost(outputReserve);
    if ((remaining.cost !== null || limit) && !known) {
      reasons.push('模型缺少输入或输出单价，无法核对费用硬上限。');
    }
    if (remaining.cost !== null && (remaining.cost === 0 || cost > remaining.cost)) {
      reasons.push(`本轮需预占 ¥${cost}，月度预算扣除并发预占后剩余 ¥${remaining.cost}。`);
    }
    if (limit) {
      if (spent.pricedCalls < spent.calls) {
        reasons.push('本任务已有调用缺少用量或单价，无法确认剩余预算，已停止新请求。');
      } else if (!available || cost > available) {
        reasons.push(`本次任务上限 ¥${limit}，扣除已计价费用和并发预占后剩余 ¥${available}，本轮需预占 ¥${cost}。`);
      }
    }
    if (reasons.length) throw new BudgetExceededError(reasons);
    const entry = { month: monthKey(), runId: source === 'agent-chat' ? undefined : runId, totalTokens, cost };
    if (entry.runId) {
      entry.detail = {
        ...(callId && { callId }), ...(attemptId && { taskId, attemptId, attemptNo }),
        phase, agentId, agentName, stepIndex, priced: known,
        model: config.model || 'unknown', providerId: config.providerId || 'unknown',
        providerLabel: config.providerLabel || config.providerId || '未知供应商'
      };
    }
    this.reservations.add(entry);
    return { maxTokens: outputReserve, release: () => this.reservations.delete(entry) };
  }

  summary({ month = monthKey(), days = 14, recentLimit = 30 } = {}) {
    const records = this.monthRecords(month);
    const totals = this.totals(records);
    const budget = this.getBudget();
    const budgetStatus = evaluateBudget(totals, budget);

    const byProviderMap = new Map();
    for (const item of records) {
      const providerEntry = byProviderMap.get(item.providerId) || {
        providerId: item.providerId,
        providerLabel: item.providerLabel,
        calls: 0,
        totalTokens: 0,
        cost: 0
      };
      providerEntry.calls += 1;
      providerEntry.totalTokens += item.totalTokens;
      providerEntry.cost = Number((providerEntry.cost + item.cost).toFixed(8));
      byProviderMap.set(item.providerId, providerEntry);
    }

    const dailyMap = new Map();
    const today = new Date();
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - offset);
      const key = dayKey(date);
      dailyMap.set(key, { day: key, calls: 0, totalTokens: 0, cost: 0 });
    }
    for (const item of this.data.records) {
      const bucket = dailyMap.get(item.day);
      if (!bucket) continue;
      bucket.calls += 1;
      bucket.totalTokens += item.totalTokens;
      bucket.cost = Number((bucket.cost + item.cost).toFixed(8));
    }

    return {
      month,
      budget,
      budgetStatus,
      totals,
      ...this.availability(totals, month),
      byModel: usageByModel(records),
      byProvider: [...byProviderMap.values()].sort((a, b) => b.cost - a.cost),
      daily: [...dailyMap.values()],
      recent: this.data.records.slice(0, recentLimit)
    };
  }

  assertCanCall() {
    if (this.loadError) throw this.loadError;
    const status = evaluateBudget(this.lookup(), this.getBudget());
    if (status.blocked) throw new BudgetExceededError(status.reasons);
    return status;
  }
}

module.exports = {
  UsageStore,
  BudgetExceededError,
  parseUsage,
  normalizeUsage,
  calculateCost,
  normalizeBudget,
  normalizeRunCostLimit,
  evaluateBudget,
  monthKey,
  dayKey
};

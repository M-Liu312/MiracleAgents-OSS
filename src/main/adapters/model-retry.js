'use strict';

const timers = require('node:timers/promises');
const { classifyModelError, isChromiumDisconnect } = require('../services/model-error');
const { isContextOverflowError } = require('../services/context-recovery');
const { modelRequestScheduler } = require('../services/model-request-scheduler');

// 所有物理请求共享预算，避免协议降级和网络恢复叠加重试。
const MAX_ATTEMPTS =3;
const MAX_AUTO_WAIT_MS =60000;

function cancellationError(partialContent = '') {
 return Object.assign(new Error('请求已取消'), {
 code: 'CHAT_ABORTED',
 retryable: false,
 partialContent
 });
}

function parseRetryAfter(value, now = Date.now()) {
 if (value == null) return (0);
 const text = String(value).trim();
 if (!text) return (0);
 if (/^\d+(?:\.\d+)?$/.test(text)) return Math.ceil(Number(text) *1000);
 if (!/[a-z]/i.test(text)) return (0);
 const date = Date.parse(text);
 return Number.isFinite(date) ? Math.max(0, date - now) :0;
}

function parseRetryHint(message) {
 const text = String(message || '');
 const match = text.match(/(?:try\s*again\s*(?:in|after)|retry\s*(?:in|after))\s*:?\s*(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m)\b/i);
 if (match) {
 const unit = match[2].toLowerCase();
 const factor = unit === 'ms' || unit.startsWith('millisecond') ?1 : unit.startsWith('m') ?60000 :1000;
 return Math.ceil(Number(match[1]) * factor);
 }
 const cn = text.match(/(\d+(?:\.\d+)?)\s*(毫秒|秒|分钟)\s*后(?:再试|重试|重新尝试)/);
 return cn ? Math.ceil(Number(cn[1]) * (cn[2] === '毫秒' ?1 : cn[2] === '分钟' ?60000 :1000)) :0;
}

function createHttpError(status, upstream, details = {}) {
 const message = String(upstream || `HTTP ${status}`);
 const error = new Error(`模型请求失败（${status}）：${message}`);
 error.status = Number(status);
 if (details.code) error.upstreamCode = String(details.code);
 error.retryAfterMs = Math.max(
0,
 parseRetryAfter(details.retryAfter),
 Number(details.retryAfterMs) ||0,
 parseRetryHint(message)
 );
 error.retryable = error.status ===408 || error.status ===429 || error.status >=500;
 return error;
}

async function httpResponseError(response) {
 const text = await response.text().catch(() => '');
 let data;
 try { data = JSON.parse(text); } catch { data = null; }
 const upstream = data?.error;
 const message = upstream?.message || data?.message || (typeof upstream === 'string' ? upstream : '') || text || `HTTP ${response.status}`;
 const headerDelay = parseRetryAfter(response.headers?.get?.('retry-after'));
 const fieldDelay = parseRetryAfter(upstream?.retry_after ?? data?.retry_after);
 const explicitMs = Number(upstream?.retry_after_ms ?? data?.retry_after_ms) ||0;
 return createHttpError(response.status, message, {
 code: upstream?.code || data?.code,
 retryAfterMs: Math.max(headerDelay, fieldDelay, explicitMs)
 });
}

function isRetryableModelError(error) {
 if (!error || error.code === 'CHAT_ABORTED' || error.name === 'AbortError' || isContextOverflowError(error)) return false;
 const status = Number(error.status || error.statusCode ||0);
 const summary = `${error.upstreamCode || ''} ${error.message || ''}`;
 const category = classifyModelError({ status, message: summary });
 if (category === 'quota_exhausted' || category === 'auth_error') return false;
 if (/insufficient[_\s-]?quota|billing_hard_limit|model[_\s-]?not[_\s-]?found|invalid[_\s-]?api[_\s-]?key/i.test(summary)) return false;
 if (error.retryable === false) return false;
 if (status >=400 && status <500 && status !==408 && status !==429) return false;
 if (error.retryable === true || error.code === 'STREAM_INTERRUPTED') return true;
 if (status ===408 || status ===429 || status >=500) return true;
 const text = `${error.code || ''} ${summary} ${error.cause?.code || ''} ${error.cause?.message || ''}`;
 if (isChromiumDisconnect(text)) return true;
 return /temporary capacity limit|upstream closed|before response\.completed|close\s*1006|abnormal closure|econnreset|epipe|etimedout|socket hang up|other side closed|premature close|terminated|fetch failed|network error|und_err_socket|connect timeout|request timeout|stream timeout|超时|连接(被重置|中断|关闭)|网络异常/i.test(text);
}

//仅明确的容量不足和限流触发共享冷却，普通断流仍按原策略恢复。
function capacityDelayMs(error) {
 if (!isRetryableModelError(error)) return (0);
 const status = Number(error?.status || error?.statusCode ||0);
 const message = String(error?.upstreamCode || '') + ' ' + String(error?.message || '');
 if (status !==429 && !/temporary[ _-]*capacity[ _-]*limit|rate[ _-]*limit|too many requests|no available channel|临时容量不足|请求过于频繁/i.test(message)) return (0);
 const hint = Math.max(Number(error?.retryAfterMs) ||0, parseRetryHint(message));
 return Number.isFinite(hint) && hint >0 ? hint :2000;
}

function retryDelayMs(attempt, payload, error) {
 const base = Math.max(0, Number(payload.retryBaseDelayMs) ||1000);
 const local = Number(payload.retryDelayMs) ===0 ?0 : Math.min(15000, base * (2 ** attempt));
 const upstream = Math.max(0, Number(error?.retryAfterMs) ||0, parseRetryHint(error?.message));
 const delay = Math.max(local, upstream);
 if (!delay || delay >= MAX_AUTO_WAIT_MS) return delay;
 // 随机延迟只能增加等待时间，不能提前于网关指定的恢复时刻。
 const jitter = Math.floor(Math.random() * Math.min(500, delay *0.2));
 return Math.min(MAX_AUTO_WAIT_MS, Math.ceil(delay + jitter));
}

// 仅保存在当前请求配置对象的生命周期内，不跨网关共享兼容性判断。
const noStreamUsage = new WeakSet();

function adaptRequest(config, payload, error, source) {
 if (error?.status === 400 && payload.includeUsage === true
     && /stream_options|include_usage/i.test(error.message || '')) {
   return { config, payload: { ...payload, includeUsage: false } };
 }
 const empty = error?.code === 'EMPTY_STREAM' || error?.code === 'REASONING_WITHOUT_FINAL_OUTPUT';
 const unsupportedLimit = error?.status ===400
 && /max[_\s-]?(?:output[_\s-]?|completion[_\s-]?)?tokens|maxoutputtokens|输出 token/i.test(String(error.message || ''));
 // 团队请求由成员预算统一缩减，不能移除输出参数或改变成员指定的推理档位。
 if (['team-run', 'agent-chat', 'automation'].includes(source)) return null;
 if (!empty && !unsupportedLimit) return null;

 let nextConfig = config;
 let nextPayload = payload;
 if (payload.maxTokens != null) {
 const { maxTokens, ...rest } = payload;
 nextPayload = rest;
 }
 if (empty && config?.reasoningSupported && config.reasoningEffort && config.reasoningEffort !== 'low') {
 nextConfig = { ...config, reasoningEffort: 'low' };
 } else if (empty && nextPayload === payload && config?.reasoningSupported) {
 nextConfig = { ...config, reasoningSupported: false, reasoningEffort: null };
 }
 if (nextConfig === config && nextPayload === payload) return null;
 return { config: nextConfig, payload: nextPayload };
}

function resetStreamHandlers(handlers) {
 try { handlers.onDelta?.('', ''); } catch { /* 不让界面回调阻止请求恢复。 */ }
 try { handlers.onReasoning?.('', ''); } catch { /* 同上。 */ }
}

function isOffline(network) {
 try { return network?.isOnline?.() === false; } catch { return false; }
}

// 有空位时调度器会同步从 queued 进入 running，不向界面发送瞬时排队事件。
function modelWaitHandlers(signal, notify) {
 let queued = false;
 let current = null;
 function change(wait) {
   if (signal?.aborted || current === wait) return;
   current = wait;
   notify(wait);
 }
 return {
   onSchedule({ phase }) {
     queued = phase === 'queued';
     if (queued) queueMicrotask(() => { if (queued) change('queued'); });
     if (phase === 'running') change(null);
   },
   onRetry({ delayMs, kind }) {
     if (kind === 'offline') change('network');
     else if (delayMs > 0) change('retry');
   }
 };
}

async function waitForRetry(ms, signal, partialContent, network) {
 if (signal?.aborted) throw cancellationError(partialContent);
 const options = signal ? { signal } : undefined;
 const started = performance.now();
 let slept = ms;
 try {
 if (ms) await timers.setTimeout(ms, undefined, options);
 while (isOffline(network)) {
   const remaining = MAX_AUTO_WAIT_MS - Math.max(slept, performance.now() - started);
   if (remaining <= 0) {
     throw Object.assign(new Error('网络仍未连接，已停止自动重试。'), {
       code: 'NETWORK_OFFLINE', retryable: false, partialContent
     });
   }
   const delay = Math.min(1000, Math.ceil(remaining));
   await timers.setTimeout(delay, undefined, options);
   slept += delay;
 }
 } catch (error) {
 if (signal?.aborted || error?.name === 'AbortError') throw cancellationError(partialContent);
 throw error;
 }
}

// requestOnce 接口与 directChatOnce / streamChatOnce 保持兼容。
async function requestWithRetry(config, payload = {}, handlers = {}, requestOnce, meterAttempt, network) {
 const signals = [handlers?.signal, payload?.signal].filter(Boolean);
 const signal = signals.length >1 && signals[0] !== signals[1] ? AbortSignal.any(signals) : signals[0];
 const requestHandlers = signal ? { ...handlers, signal } : handlers;
 let currentConfig = config;
 let currentPayload = signal ? { ...payload, signal } : { ...payload };
 if (currentPayload.includeUsage && noStreamUsage.has(config)) currentPayload.includeUsage = false;
 const schedulingSource = currentPayload.__schedulerSource || currentPayload.__usageMeta?.source;
 delete currentPayload.__schedulerSource;
 delete currentPayload.__usageMeta;
 delete currentPayload.onSchedule;
 let lastPartialContent = '';

 for (let attempt =0; attempt < MAX_ATTEMPTS; attempt +=1) {
 if (signal?.aborted) throw cancellationError(lastPartialContent);
 try {
 const result = await modelRequestScheduler.run({
  config: currentConfig,
  signal,
  source: schedulingSource,
  onState: handlers?.onSchedule || payload?.onSchedule,
  capacityDelayMs
 }, () => {
   const send = request => requestOnce(currentConfig, request, requestHandlers);
   return meterAttempt ? meterAttempt(currentConfig, currentPayload, send) : send(currentPayload);
 });
 if (signal?.aborted) throw cancellationError(result?.content || lastPartialContent);
 return result;
 } catch (caught) {
 const error = caught instanceof Error ? caught : new Error(String(caught));
 if (typeof error.partialContent === 'string' && error.partialContent.trim()) {
 lastPartialContent = error.partialContent;
 } else if (lastPartialContent) {
 error.partialContent = lastPartialContent;
 }
 if (signal?.aborted || error.code === 'CHAT_ABORTED') throw cancellationError(lastPartialContent);
 if (attempt +1 >= MAX_ATTEMPTS || isContextOverflowError(error)) throw error;

 const adaptation = adaptRequest(currentConfig, currentPayload, error, schedulingSource);
 if (!adaptation && !isRetryableModelError(error)) throw error;
 const delayMs = adaptation ?0 : retryDelayMs(attempt, currentPayload, error);
 // 超出自动等待上限时保留上游错误，交给上层决定是否稍后恢复，绝不提前重发。
 if (!Number.isFinite(delayMs) || delayMs > MAX_AUTO_WAIT_MS) throw error;
 if (adaptation) {
 if (currentPayload.includeUsage && adaptation.payload.includeUsage === false) noStreamUsage.add(config);
 currentConfig = adaptation.config;
 currentPayload = adaptation.payload;
 }
 const offline = !adaptation && !error.status && !error.statusCode && isOffline(network);
 const retry = {
 attempt: attempt +1,
 maxAttempts: MAX_ATTEMPTS -1,
 requestAttempt: attempt +2,
 requestLimit: MAX_ATTEMPTS,
 kind: adaptation ? 'adaptation' : offline ? 'offline' : 'transient',
 delayMs,
 error
 };
 const onRetry = handlers?.onRetry || payload?.onRetry;
 try { onRetry?.(retry); } catch { /*诊断回调不改变请求结果。 */ }
 await waitForRetry(delayMs, signal, lastPartialContent, offline ? network : null);
 if (signal?.aborted) throw cancellationError(lastPartialContent);
 resetStreamHandlers(handlers);
 }
 }
 throw new Error('模型请求重试预算已耗尽。');
}

module.exports = {
 cancellationError,
 parseRetryAfter,
 parseRetryHint,
 createHttpError,
 httpResponseError,
 isRetryableModelError,
 retryDelayMs,
 modelWaitHandlers,
 requestWithRetry
};

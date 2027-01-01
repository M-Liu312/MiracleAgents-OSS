'use strict';

// 按物理请求调度。重试等待、工具调用和权限审批均不占用模型连接名额。
const DEFAULT_LIMITS = Object.freeze({
 global:6,
 gateway:2,
 background:1,
 pending:256,
 agingMs:15000,
 maxQueueMs:300000
});

function gatewayKey(config = {}) {
 try {
 const url = new URL(String(config?.baseUrl || '').trim());
 // 同一网关的不同协议、路径、模型和供应商共享连接额度。
 if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin;
 } catch { /* 配置错误由模型适配器正式报告。 */ }
 return 'unconfigured';
}

function priorityFor(source) {
 switch (source) {
 case 'project-chat':
 case 'agent-chat':
 case 'connection-test': return 0;
 case 'automation':
 case 'automation-plan':
 case 'bot': return 2;
 case 'memory':
 case 'memory-extraction': return 3;
 default: return 1;
 }
}

function positiveInt(value, fallback) {
 return Number.isSafeInteger(value) && value >0 ? value : fallback;
}

function schedulerError(code, message) {
 return Object.assign(new Error(message), { code, retryable: false });
}

function aborted() {
 return schedulerError('CHAT_ABORTED', '请求已取消');
}

class ModelRequestScheduler {
 constructor(options = {}) {
 this.limits = {};
 for (const [key, fallback] of Object.entries(DEFAULT_LIMITS)) {
 this.limits[key] = positiveInt(options[key], fallback);
 }
 this.now = options.now || Date.now;
 this.setTimer = options.setTimer || setTimeout;
 this.clearTimer = options.clearTimer || clearTimeout;
 this.queue = [];
 this.gateways = new Map();
 this.active =0;
 this.backgroundActive =0;
 this.timer = null;
 this.draining = false;
 this.needsDrain = false;
 this.closed = false;
 this.nextId =0;
 this.stats = { started:0, succeeded:0, failed:0, cancelled:0, expired:0, cooldowns:0 };
 }

 snapshot() {
 const now = this.now();
 return {
 active: this.active,
 queued: this.queue.length,
 backgroundActive: this.backgroundActive,
 coolingGateways: [...this.gateways.values()].filter(g => g.until > now).length,
 ...this.stats
 };
 }

 run({ config, signal, source, onState, capacityDelayMs } = {}, execute) {
 if (this.closed || signal?.aborted) return Promise.reject(aborted());
 if (typeof execute !== 'function') return Promise.reject(new TypeError('缺少模型请求执行函数。'));
 if (this.queue.length >= this.limits.pending) {
 return Promise.reject(schedulerError('MODEL_QUEUE_FULL', '模型请求队列已满，请稍后重试。'));
 }
 return new Promise((resolve, reject) => {
 const priority = priorityFor(source);
 const job = {
 id: ++this.nextId,
 key: gatewayKey(config),
 priority,
 background: priority ===3,
 queuedAt: this.now(),
 signal, onState, capacityDelayMs, execute, resolve, reject
 };
 job.cancel = () => {
 const index = this.queue.indexOf(job);
 if (index <0) return;
 this.queue.splice(index,1);
 this._rejectWaiting(job, aborted());
 this._drain();
 };
 this.queue.push(job);
 signal?.addEventListener('abort', job.cancel, { once: true });
 this._notify(job, 'queued');
 this._drain();
 });
 }

 //仅取消尚未发出的请求；已发出的请求由原有 AbortController负责中止。
 close() {
 this.closed = true;
 if (this.timer !== null) this.clearTimer(this.timer);
 this.timer = null;
 const waiting = this.queue.splice(0);
 for (const job of waiting) this._rejectWaiting(job, aborted());
 }

 _notify(job, phase, extra = {}) {
 if (typeof job.onState !== 'function') return;
 const now = this.now();
 const event = {
 id: job.id, phase,
 queued: this.queue.length,
 active: this.active,
 queueMs: Math.max(0, (job.startedAt ?? now) - job.queuedAt),
 executionMs: job.startedAt == null ?0 : Math.max(0, now - job.startedAt),
 ...extra
 };
 //诊断不包含 URL、凭据、消息正文或模型推理；回调失败不得影响请求。
 try { Promise.resolve(job.onState(event)).catch(() => {}); } catch { /* 忽略 UI 回调异常。 */ }
 }

 _rejectWaiting(job, error) {
 job.signal?.removeEventListener('abort', job.cancel);
 const phase = error.code === 'CHAT_ABORTED' ? 'cancelled' : 'expired';
 this.stats[phase] +=1;
 this._notify(job, phase);
 job.reject(error);
 }

 _eligible(job, now) {
 if (job.background && this.backgroundActive >= this.limits.background) return false;
 const gateway = this.gateways.get(job.key);
 if (!gateway) return true;
 if (gateway.until > now) return false;
 // 冷却后先放行一个探测请求，防止多名专家在同一时刻重新冲击网关。
 return gateway.active < (gateway.probing ?1 : this.limits.gateway);
 }

 _select(now) {
 let best = -1;
 let bestScore = Infinity;
 for (let i =0; i < this.queue.length; i +=1) {
 const job = this.queue[i];
 if (!this._eligible(job, now)) continue;
 // 排队时间提升优先级；同分保持 FIFO，繁忙网关不阻塞其他网关。
 const score = job.priority - Math.floor(Math.max(0, now - job.queuedAt) / this.limits.agingMs);
 if (score < bestScore) {
 best = i;
 bestScore = score;
 }
 }
 return best;
 }

 _drain() {
 if (this.closed) return;
 if (this.draining) {
 this.needsDrain = true;
 return;
 }
 this.draining = true;
 try {
 do {
 this.needsDrain = false;
 if (this.timer !== null) this.clearTimer(this.timer);
 this.timer = null;
 const now = this.now();
 for (const [key, gateway] of this.gateways) {
 if (!gateway.active && gateway.until <= now && !gateway.probing) this.gateways.delete(key);
 }
 for (const job of [...this.queue]) {
 if (now - job.queuedAt < this.limits.maxQueueMs) continue;
 const index = this.queue.indexOf(job);
 if (index <0) continue;
 this.queue.splice(index,1);
 this._rejectWaiting(job, schedulerError('MODEL_QUEUE_TIMEOUT', '模型请求排队超时，尚未发起网络请求。'));
 }
 while (!this.closed && this.active < this.limits.global && this.queue.length) {
 const index = this._select(this.now());
 if (index <0) break;
 const [job] = this.queue.splice(index,1);
 this._start(job);
 }
 if (!this.closed && this.queue.length) {
 const current = this.now();
 let next = Infinity;
 for (const job of this.queue) {
 next = Math.min(next, job.queuedAt + this.limits.maxQueueMs);
 const until = this.gateways.get(job.key)?.until;
 if (until > current) next = Math.min(next, until);
 }
 this.timer = this.setTimer(() => {
 this.timer = null;
 this._drain();
 }, Math.max(1, Math.min(2147483647, next - current)));
 }
 } while (this.needsDrain && !this.closed);
 } finally {
 this.draining = false;
 }
 }

 _start(job) {
 job.signal?.removeEventListener('abort', job.cancel);
 const gateway = this.gateways.get(job.key) || { active:0, until:0, probing: false, generation:0 };
 this.gateways.set(job.key, gateway);
 const generation = gateway.generation;
 gateway.active +=1;
 this.active +=1;
 if (job.background) this.backgroundActive +=1;
 job.startedAt = this.now();
 this.stats.started +=1;
 this._notify(job, 'running');
 const finish = (ok, value) => {
 //先更新网关状态再释放连接，确保并发排队的下一项不会抢在冷却生效前发出。
 let cooldownMs =0;
 const cancelled = job.signal?.aborted || (!ok && value?.code === 'CHAT_ABORTED');
 if (!ok && !cancelled && typeof job.capacityDelayMs === 'function') {
 try {
 const delay = Number(job.capacityDelayMs(value));
 if (Number.isFinite(delay) && delay >0) cooldownMs = Math.ceil(delay);
 } catch { /* 错误分类异常不覆盖原错误。 */ }
 }
 if (cooldownMs >0) {
 gateway.until = Math.max(gateway.until, this.now() + cooldownMs);
 gateway.generation +=1;
 gateway.probing = true;
 this.stats.cooldowns +=1;
 } else if (ok && !cancelled && gateway.generation === generation) {
 // 冷却之前已经在途的请求成功，不能解除此后的容量保护。
 gateway.probing = false;
 gateway.until =0;
 }
 gateway.active -=1;
 this.active -=1;
 if (job.background) this.backgroundActive -=1;
 const phase = cancelled ? 'cancelled' : ok ? 'succeeded' : 'failed';
 this.stats[phase] +=1;
 this._notify(job, phase, { cooldownMs });
 if (!ok) job.reject(value);
 else if (cancelled) job.reject(Object.assign(aborted(), { partialContent: value?.content || '' }));
 else job.resolve(value);
 this._drain();
 };
 //兼容同步异常和异步拒绝，避免任何执行路径泄漏并发名额。
 Promise.resolve().then(() => {
 if (this.closed || job.signal?.aborted) throw aborted();
 return job.execute();
 }).then(value => finish(true, value), error => finish(false, error));
 }
}

const modelRequestScheduler = new ModelRequestScheduler();

module.exports = {
 DEFAULT_LIMITS,
 ModelRequestScheduler,
 modelRequestScheduler,
 gatewayKey,
 priorityFor
};

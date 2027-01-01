'use strict';

// 本地预算仅用于请求前的容量规划，不作为供应商实际 Token 用量或计费依据。
// 未声明窗口时使用保守的规划值，不根据模型名称猜测供应商能力。
const DEFAULT_CONTEXT_WINDOW =32768;
const DEFAULT_OUTPUT_RESERVE =4096;
const DEFAULT_IMAGE_TOKENS =1536;
const MESSAGE_OVERHEAD =12;
const TRUNCATION_MARKER = '\n\n[中间内容因上下文预算已省略]\n\n';

function positiveInteger(value, fallback) {
 const number = Number(value);
 return Number.isSafeInteger(number) && number >0 ? number : fallback;
}

function resolveContextBudget(config = {}, options = {}) {
 const declaredWindow = positiveInteger(config.contextWindow,
 positiveInteger(config.capabilities?.contextWindow, null));
 const contextWindow = positiveInteger(options.contextWindow, declaredWindow || DEFAULT_CONTEXT_WINDOW);
 const defaultOutput = Math.min(DEFAULT_OUTPUT_RESERVE, Math.max(1, Math.floor(contextWindow /4)));
 const requestedOutput = positiveInteger(options.maxTokens, defaultOutput);
 const outputLimit = positiveInteger(config.maxOutputTokens,
 positiveInteger(config.capabilities?.maxOutputTokens, null));
 const outputReserve = outputLimit ? Math.min(outputLimit, requestedOutput) : requestedOutput;
 const safetyReserve = Math.max(64, Math.ceil(contextWindow *0.08));
 const windowInput = Math.max(0, contextWindow - outputReserve - safetyReserve);
 const inputTokens = Math.min(windowInput, positiveInteger(config.maxInputTokens, windowInput));
 return {
 contextWindow,
 outputReserve,
 safetyReserve,
 inputTokens,
 estimatedWindow: !declaredWindow && !positiveInteger(options.contextWindow, null),
 imageTokens: positiveInteger(config.imageTokenEstimate, DEFAULT_IMAGE_TOKENS)
 };
}

// 使用整数权重避免逐字符浮点误差。中文、代码、标点和非 BMP 字符分别估算。
// 无需依赖模型专属分词库；服务端返回的真实 usage仍由原有计量模块处理。
function characterWeight(code) {
 if (code <=0x7f) {
 if ((code >=48 && code <=57) || (code >=65 && code <=90)
 || (code >=97 && code <=122)) return (4);
 if (code ===32 || code ===9) return (3);
 return (8);
 }
 if ((code >=0x3400 && code <=0x9fff) || (code >=0x3040 && code <=0x30ff)) return (18);
 return code >0xffff ?36 :24;
}

function textWeight(value) {
 const text = typeof value === 'string' ? value : String(value ?? '');
 let weight =0;
 for (let i = 0; i < text.length; i++) {
   const code = text.codePointAt(i);
   weight += characterWeight(code);
   if (code > 0xffff) i++;
 }
 return weight;
}

function tokensFromWeight(weight) {
 return Math.ceil(weight / 12);
}

function estimateTextTokens(value) {
 return tokensFromWeight(textWeight(value));
}

// 预算校验和费用预占共用消息对象。只复用未改变的文本，图片和工具参数仍按本次请求计算。
const textEstimates = new WeakMap();
function estimateField(owner, text) {
 if (typeof text !== 'string' || !owner || typeof owner !== 'object') return estimateTextTokens(text);
 const cached = textEstimates.get(owner);
 if (cached?.text === text) return cached.tokens;
 const tokens = estimateTextTokens(text);
 textEstimates.set(owner, { text, tokens });
 return tokens;
}

function estimateContentTokens(content, options = {}) {
 if (!Array.isArray(content)) return estimateTextTokens(content);
 let total =0;
 const imageTokens = positiveInteger(options.imageTokens, DEFAULT_IMAGE_TOKENS);
 for (const block of content) {
 if (!block) continue;
 if (typeof block === 'string') {
 total += estimateTextTokens(block);
 } else if (['image', 'image_url', 'input_image'].includes(block.type)) {
 // 图片二进制和 Base64 字符串不能按照自然语言逐字符计量。
 total += imageTokens;
 } else if (typeof block.text === 'string') {
 total += estimateField(block, block.text);
 } else {
 total += estimateTextTokens(JSON.stringify(block));
 }
 total +=4;
 }
 return total;
}

function estimateMessageTokens(message, options = {}) {
 if (!message) return (0);
 const content = message.content;
 let total = MESSAGE_OVERHEAD + (Array.isArray(content)
   ? estimateContentTokens(content, options) : estimateField(message, content));
 if (message.name) total += estimateTextTokens(message.name);
 if (message.tool_calls) total += estimateTextTokens(JSON.stringify(message.tool_calls));
 if (message.tool_call_id) total += estimateTextTokens(message.tool_call_id);
 return total;
}

function estimateMessagesTokens(messages = [], options = {}) {
 return messages.reduce((total, message) => total + estimateMessageTokens(message, options),0);
}

//仅用于可压缩的历史文本、日志和参考材料。
// 不允许调用方用此函数截断系统规则、当前用户要求或待执行工具参数。
function fitText(value, maxTokens, marker = TRUNCATION_MARKER) {
 const text = String(value ?? '');
 const limit = Math.max(0, Math.floor(Number(maxTokens) ||0));
 if (!limit) return '';
 if (estimateTextTokens(text) <= limit) return text;
 const markerCost = estimateTextTokens(marker);
 if (markerCost > limit) return '';
 const available = (limit - markerCost) *12;
 const headLimit = Math.floor(available *0.6);
 let headEnd =0;
 let headWeight =0;
 for (const character of text) {
 const weight = characterWeight(character.codePointAt(0));
 if (headWeight + weight > headLimit) break;
 headWeight += weight;
 headEnd += character.length;
 }
 let tailStart = text.length;
 let tailWeight =0;
 while (tailStart > headEnd) {
 let index = tailStart -1;
 const code = text.charCodeAt(index);
 if (code >=0xdc00 && code <=0xdfff && index > headEnd) {
 const previous = text.charCodeAt(index -1);
 if (previous >=0xd800 && previous <=0xdbff) index -=1;
 }
 const weight = characterWeight(text.codePointAt(index));
 if (tailWeight + weight > available - headWeight) break;
 tailWeight += weight;
 tailStart = index;
 }
 return text.slice(0, headEnd) + marker + text.slice(tailStart);
}

function contextBudgetError(requiredTokens, inputTokens, breakdown = {}) {
 const labels = {
 rules: '系统与开发约束', goal: '用户要求及当前附件', task: '任务要求及依赖材料', history: '之前的用户要求',
 evidence: '工具执行证据', ending: '收尾指令', attachment: '当前消息及附件'
 };
 const details = Object.entries(labels).filter(([key]) => breakdown[key] > 0)
   .map(([key, name]) => name + ' ' + breakdown[key]).join('、');
 return Object.assign(new Error(
 `必要上下文预计需要 ${requiredTokens} Tokens，当前输入预算为 ${inputTokens} Tokens。`
 + (details ? `预计占用（Tokens）：${details}。` : '')
 + (breakdown.task ? '请精简任务或依赖材料，或为该成员选择上下文窗口更大的模型。'
   : '请缩小附件或任务范围，或选择上下文窗口更大的模型。')
 ), {
 code: 'CONTEXT_BUDGET_EXCEEDED',
 retryable: false,
 requiredTokens,
 inputTokens,
 breakdown
 });
}

//以组为最小选择单位，避免拆散一次工具调用及其观察结果。
// required组必须完整保留；其余组按优先级和时间倒序选入，最终恢复原顺序。
function selectMessageGroups(groups = [], budget = {}) {
 if (!Array.isArray(groups)) throw new TypeError('上下文消息组必须为数组。');
 const inputTokens = Number(budget.inputTokens);
 if (!Number.isSafeInteger(inputTokens) || inputTokens <0) {
 throw new TypeError('上下文输入预算必须为非负整数。');
 }
 const entries = groups.map((group, index) => {
 if (!Array.isArray(group?.messages)) throw new TypeError('上下文消息组缺少 messages。');
 return {
 index,
 messages: group.messages,
 required: group.required === true || group.messages.some(message =>
 message?.role === 'system' || message?.role === 'developer'),
 priority: Number.isFinite(group.priority) ? group.priority :0,
 tokens: estimateMessagesTokens(group.messages, budget)
 };
 });
 const selected = new Set();
 let usedTokens =0;
 for (const entry of entries) {
 if (!entry.required) continue;
 selected.add(entry.index);
 usedTokens += entry.tokens;
 }
 if (usedTokens > inputTokens) throw contextBudgetError(usedTokens, inputTokens);
 const optional = entries.filter(entry => !entry.required)
 .sort((a, b) => b.priority - a.priority || b.index - a.index);
 for (const entry of optional) {
 if (usedTokens + entry.tokens > inputTokens) continue;
 selected.add(entry.index);
 usedTokens += entry.tokens;
 }
 const retained = entries.filter(entry => selected.has(entry.index));
 return {
 messages: retained.flatMap(entry => entry.messages),
 selectedIndexes: retained.map(entry => entry.index),
 omittedIndexes: entries.filter(entry => !selected.has(entry.index)).map(entry => entry.index),
 estimatedTokens: usedTokens,
 remainingTokens: inputTokens - usedTokens
 };
}

module.exports = {
 DEFAULT_CONTEXT_WINDOW,
 DEFAULT_OUTPUT_RESERVE,
 DEFAULT_IMAGE_TOKENS,
 MESSAGE_OVERHEAD,
 TRUNCATION_MARKER,
 resolveContextBudget,
 textWeight,
 tokensFromWeight,
 estimateTextTokens,
 estimateContentTokens,
 estimateMessageTokens,
 estimateMessagesTokens,
 fitText,
 contextBudgetError,
 selectMessageGroups
};

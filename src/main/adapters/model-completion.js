'use strict';

// 协议层只判定响应是否完成，不负责网络请求、重试或界面更新。
// 正文存在不等于请求成功，部分正文只能作为中断现场保留。
function completionError(code, message, content = '', options = {}) {
 const error = new Error(message);
 error.code = code;
 error.retryable = code === 'STREAM_INTERRUPTED';
 if (content) error.partialContent = content;
 if (options.finishReason) error.finishReason = options.finishReason;
 if (options.responseId) error.responseId = options.responseId;
 if (options.usage) error.usage = options.usage;
 if (options.model) error.model = options.model;
 return error;
}

function isResponsesTextDelta(data, eventType = '') {
 const type = String(eventType || data?.type || '');
 if (!type) {
 return typeof data?.delta === 'string'
 || typeof data?.delta?.text === 'string'
 || typeof data?.delta?.output_text === 'string'
 || typeof data?.delta?.content === 'string'
 || typeof data?.output_text === 'string';
 }
 return type === 'response.output_text.delta'
 || type === 'output_text.delta'
 || type === 'response.text.delta';
}

function createCompletionTracker(protocol, { streaming = true } = {}) {
 const kind = protocol === 'responses' || protocol === 'gemini' ? protocol : 'chat';
 let completed = false;
 let done = false;
 let finishReason = '';
 let failure = null;
 let responseId = null;
 let usage = null;
 let model = null;
 let finalResponse = null;

 function fail(code, message, reason = '') {
 // 一旦收到明确的异常终态，后续 DONE 或其他事件不得覆盖它。
 if (!failure) failure = { code, message, reason };
 }

 function observeResponses(data, eventType) {
 const type = String(eventType || data?.type || '');
 const response = data?.response || data || {};
 const status = String(response.status || '').toLowerCase();
 const reason = String(response.incomplete_details?.reason || '');
 if (response.id) responseId = response.id;

 if (type === 'response.incomplete' || status === 'incomplete') {
 finalResponse = response;
 if (/^(max_output_tokens|max_tokens|length)$/i.test(reason)) {
 fail('OUTPUT_EXHAUSTED', '模型输出达到 Token 上限，回答未完整生成。', reason);
 } else if (/^(content_filter|safety)$/i.test(reason)) {
 fail('OUTPUT_BLOCKED', '模型输出受到上游内容策略限制。', reason);
 } else {
 fail('RESPONSE_INCOMPLETE', '上游明确返回未完成响应。', reason || 'incomplete');
 }
 return;
 }

 if (type === 'response.failed' || status === 'failed') {
 fail('RESPONSE_FAILED', response.error?.message || '上游模型响应失败。', 'failed');
 return;
 }
 if (type === 'response.cancelled' || status === 'cancelled' || status === 'canceled') {
 fail('RESPONSE_CANCELLED', '上游模型已取消此次响应。', 'cancelled');
 return;
 }

 // 嵌套工具完成、单段文本完成和 SSE [DONE] 都不是 Responses 的正式完成事件。
 if (type === 'response.completed' || !streaming) {
 finalResponse = response;
 if (status && status !== 'completed') {
 fail('RESPONSE_INCOMPLETE', '模型响应尚未进入完成状态。', status);
 return;
 }
 completed = true;
 finishReason = 'completed';
 }
 }

 function observeChat(data) {
 const choice = data?.choices?.[0] || data?.response?.choices?.[0];
 const reason = String(choice?.finish_reason || '').toLowerCase();
 if (!reason) return;
 finishReason = reason;
 switch (reason) {
 case 'stop':
 case 'end_turn':
 completed = true;
 break;
 case 'length':
 case 'max_tokens':
 case 'max_output_tokens':
 fail('OUTPUT_EXHAUSTED', '模型输出达到 Token 上限，回答未完整生成。', reason);
 break;
 case 'content_filter':
 case 'safety':
 fail('OUTPUT_BLOCKED', '模型输出受到上游内容策略限制。', reason);
 break;
 case 'tool_calls':
 case 'function_call':
 fail('TOOL_CALL_REQUIRED', '模型返回原生工具调用，不能作为最终文本提交。', reason);
 break;
 default:
 fail('RESPONSE_INCOMPLETE', '模型返回非正常结束状态。', reason);
 }
 }

 function observeGemini(data) {
 const blockReason = data?.promptFeedback?.blockReason;
 if (blockReason && blockReason !== 'BLOCK_REASON_UNSPECIFIED') {
 fail('OUTPUT_BLOCKED', 'Gemini 请求受到上游内容策略限制。', blockReason);
 return;
 }
 const reason = String(data?.candidates?.[0]?.finishReason || '').toUpperCase();
 if (!reason || reason === 'FINISH_REASON_UNSPECIFIED') return;
 finishReason = reason;
 if (reason === 'STOP') {
 completed = true;
 } else if (reason === 'MAX_TOKENS') {
 fail('OUTPUT_EXHAUSTED', 'Gemini 输出达到 Token 上限，回答未完整生成。', reason);
 } else if (['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(reason)) {
 fail('OUTPUT_BLOCKED', 'Gemini 输出受到上游内容策略限制。', reason);
 } else {
 fail('RESPONSE_INCOMPLETE', 'Gemini 返回非正常结束状态。', reason);
 }
 }

 function observe(data, eventType = '') {
 if (!data || typeof data !== 'object') return;
 const reported = kind === 'gemini' ? data.modelVersion : data.response?.model || data.model;
 if (typeof reported === 'string' && reported.trim()) model = reported;
 usage = data.response?.usage || data.usage || data.usageMetadata || usage;
 if (kind === 'responses') observeResponses(data, eventType);
 else if (kind === 'gemini') observeGemini(data);
 else observeChat(data);
 }

 function markDone() {
 done = true;
 }

 function assertComplete(content = '', reasoning = '') {
 const text = typeof content === 'string' ? content : '';
 const details = { finishReason, responseId, usage, model };
 if (failure) {
 throw completionError(failure.code, failure.message, text, {
 ...details,
 finishReason: failure.reason || finishReason
 });
 }

 //兼容部分 Chat 网关只发 DONE 的行为，但不能覆盖 length 等异常结束原因。
 const normalEnd = completed || (kind === 'chat' && done);
 if (streaming && !normalEnd && (text.trim() || !done)) {
 throw completionError(
 'STREAM_INTERRUPTED',
 kind === 'responses'
 ? '模型连接中断：未收到 response.completed，已保留部分回答。'
 : '模型连接中断：未收到有效的响应结束标志。',
 text,
 details
 );
 }

 if (!text.trim() && String(reasoning || '').trim()) {
 throw completionError(
 'REASONING_WITHOUT_FINAL_OUTPUT',
 '模型仅返回推理事件，没有生成最终回答。',
 '',
 details
 );
 }
 if (!text.trim()) {
 throw completionError('EMPTY_STREAM', '模型返回为空，未获得有效正文。', '', details);
 }

 return { finishReason: finishReason || (done ? 'done' : null), responseId, usage };
 }

 return {
 observe,
 markDone,
 assertComplete,
 get usage() { return usage; },
 get model() { return model; },
 get finalResponse() { return finalResponse; },
 get completed() { return completed && !failure; },
 get finishReason() { return finishReason; }
 };
}

function validateJsonCompletion(protocol, data, content, reasoning = '') {
 const tracker = createCompletionTracker(protocol, { streaming: false });
 tracker.observe(data);
 return tracker.assertComplete(content, reasoning);
}

module.exports = {
 createCompletionTracker,
 validateJsonCompletion,
 isResponsesTextDelta
};

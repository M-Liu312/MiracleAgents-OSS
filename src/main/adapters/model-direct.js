'use strict';

const { createHttpError, httpResponseError, requestWithRetry } = require('./model-retry');
const { createCompletionTracker, validateJsonCompletion, isResponsesTextDelta } = require('./model-completion');

function loadElectronNet() {
  try {
    const electron = require('electron');
    return electron?.net || null;
  } catch {
    return null;
  }
}

const electronNet = loadElectronNet();

// Electron 主进程的全局 fetch 来自 Node/Undici，不会自动使用 Windows 系统代理；
// net.fetch 走 Chromium 网络栈，可复用 Clash/VPN 的系统代理设置。
function httpFetch(url, options = {}) {
  if (electronNet?.fetch) return electronNet.fetch(url, options);
  return fetch(url, options);
}

function trimBase(baseUrl) {
  return String(baseUrl || '').trim().replace(/\/+$/, '');
}

function resolveChatCompletionsUrl(baseUrl) {
  const base = trimBase(baseUrl);
  if (!base) throw new Error('请先配置模型 Base URL。');
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v\d+$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

function resolveResponsesUrl(baseUrl) {
  const base = trimBase(baseUrl);
  if (!base) throw new Error('请先配置模型 Base URL。');
  if (/\/responses$/i.test(base)) return base;
  if (/\/v\d+$/i.test(base)) return `${base}/responses`;
  return `${base}/v1/responses`;
}

function resolveModelsUrl(baseUrl) {
  const base = trimBase(baseUrl);
  if (!base) throw new Error('请先配置模型 Base URL。');
  if (/\/models$/i.test(base)) return base;
  if (/\/v\d+$/i.test(base)) return `${base}/models`;
  return `${base}/v1/models`;
}

function resolveGeminiGenerateUrl(baseUrl, model, stream = false) {
  const base = trimBase(baseUrl);
  if (!base) throw new Error('请先配置 Gemini Base URL。');
  if (!model) throw new Error('尚未配置模型 ID。');
  const encodedModel = encodeURIComponent(model);
  const action = stream ? 'streamGenerateContent' : 'generateContent';
  if (/\/v1beta$/i.test(base)) return `${base}/models/${encodedModel}:${action}${stream ? '?alt=sse' : ''}`;
  if (/\/v1$/i.test(base)) return base.replace(/\/v1$/i, '/v1beta') + `/models/${encodedModel}:${action}${stream ? '?alt=sse' : ''}`;
  return `${base}/v1beta/models/${encodedModel}:${action}${stream ? '?alt=sse' : ''}`;
}

function normalizeContentBlocks(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(block => {
      if (!block || typeof block !== 'object') return null;
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        return { type: 'text', text: block.text };
      }
      if (block.type === 'image' && typeof block.dataUrl === 'string' && block.dataUrl.startsWith('data:image/')) {
        return { type: 'image', dataUrl: block.dataUrl, mimeType: block.mimeType || 'image/png' };
      }
      return null;
    })
    .filter(Boolean);
}

function hasMessageContent(content) {
  if (typeof content === 'string') return Boolean(content.trim());
  return Array.isArray(content) && content.length > 0;
}

function normalizeMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new Error('消息不能为空。');
  }
  const normalized = messages
    .map(item => {
      if (!item) return null;
      const role = item.role === 'developer' ? 'system'
        : ['system', 'user', 'assistant'].includes(item.role) ? item.role : 'user';
      const content = role === 'system'
        ? String(item.content || '')
        : normalizeContentBlocks(item.content);
      return { role, content };
    })
    .filter(item => item && hasMessageContent(item.content));

  // 上层按预算选择完整轮次。按条数截尾会丢掉任务目标或拆散工具调用与结果。
  const systemMessages = normalized.filter(item => item.role === 'system');
  const conversationMessages = normalized.filter(item => item.role !== 'system');
  return [...systemMessages, ...conversationMessages];
}

function toChatContent(content) {
  if (typeof content === 'string') return content;
  return content.map(block => {
    if (block.type === 'text') return { type: 'text', text: block.text };
    if (block.type === 'image') return { type: 'image_url', image_url: { url: block.dataUrl } };
    return block;
  });
}

function toResponsesContent(content) {
  if (typeof content === 'string') return content;
  return content.map(block => {
    if (block.type === 'text') return { type: 'input_text', text: block.text };
    if (block.type === 'image') return { type: 'input_image', image_url: block.dataUrl };
    return block;
  });
}

function toGeminiParts(content) {
  if (typeof content === 'string') return [{ text: content }];
  return content.map(block => {
    if (block.type === 'text') return { text: block.text };
    if (block.type === 'image') {
      const base64 = block.dataUrl.includes(',') ? block.dataUrl.split(',').slice(1).join(',') : block.dataUrl;
      return { inlineData: { mimeType: block.mimeType || 'image/png', data: base64 } };
    }
    return null;
  }).filter(Boolean);
}

function splitSystemMessages(messages) {
  const normalized = normalizeMessages(messages);
  const instructions = normalized
    .filter(item => item.role === 'system')
    .map(item => typeof item.content === 'string' ? item.content : '')
    .filter(Boolean)
    .join('\n\n');
  const input = normalized
    .filter(item => item.role !== 'system')
    .map(item => ({ role: item.role, content: toResponsesContent(item.content) }));
  return { instructions, input: input.length ? input : [{ role: 'user', content: '请继续。' }] };
}

function buildChatRequestBody(config, payload = {}, stream) {
  return {
    model: config.model,
    messages: normalizeMessages(payload.messages).map(message => ({
      ...message,
      content: toChatContent(message.content)
    })),
    temperature: payload.temperature ?? 0.2,
    stream,
    ...(stream && payload.includeUsage !== false ? { stream_options: { include_usage: true } } : {}),
    ...(config.reasoningSupported && config.reasoningEffort
      ? { reasoning_effort: config.reasoningEffort }
      : {}),
    ...(payload.maxTokens ? { max_tokens: payload.maxTokens } : {}),
    ...(payload.extraBody && typeof payload.extraBody === 'object' ? payload.extraBody : {})
  };
}

function buildResponsesRequestBody(config, payload = {}, stream) {
  const { instructions, input } = splitSystemMessages(payload.messages);
  return {
    model: config.model,
    input,
    ...(instructions ? { instructions } : {}),
    // Responses 兼容网关对推理模型的采样参数支持不一致；当前统一不发送 temperature。
    ...(payload.maxTokens ? { max_output_tokens: payload.maxTokens } : {}),
    ...(config.reasoningSupported && config.reasoningEffort
      ? { reasoning: { effort: config.reasoningEffort } }
      : {}),
    stream,
    ...(payload.extraBody && typeof payload.extraBody === 'object' ? payload.extraBody : {})
  };
}

function buildGeminiRequestBody(config, payload = {}) {
  const normalized = normalizeMessages(payload.messages);
  const instructions = normalized.filter(item => item.role === 'system').map(item => item.content).join('\n\n');
  const input = normalized.filter(item => item.role !== 'system');
  return {
    ...(instructions ? { systemInstruction: { parts: [{ text: instructions }] } } : {}),
    contents: input.map(item => ({
      role: item.role === 'assistant' ? 'model' : 'user',
      parts: toGeminiParts(item.content)
    })),
    generationConfig: {
      temperature: payload.temperature ?? 0.2,
      ...(payload.maxTokens ? { maxOutputTokens: payload.maxTokens } : {})
    }
  };
}

function asText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(asText).join('');
  if (!value || typeof value !== 'object') return '';
  if (typeof value.text === 'string') return value.text;
  if (typeof value.output_text === 'string') return value.output_text;
  if (typeof value.content === 'string') return value.content;
  if (Array.isArray(value.content)) return asText(value.content);
  return '';
}

function firstNonEmpty(...values) {
  for (const value of values) {
    const text = asText(value);
    if (text && text.trim()) return text;
  }
  return '';
}

// 流式增量中的空格和换行可能是代码缩进，不可按空白正文丢弃。
function firstDeltaText(...values) {
 for (const value of values) {
 const text = asText(value);
 if (text.length >0) return text;
 }
 return '';
}

function extractChatCompletionText(data) {
  if (!data || typeof data !== 'object') return '';
  const choice = data.choices?.[0] || data.response?.choices?.[0] || null;
  const delta = choice?.delta || choice?.message || {};
  return firstDeltaText(
    delta.content,
    delta.text,
    delta.output_text,
    choice?.text,
    choice?.message?.content,
    data.output_text,
    data.response?.output_text,
    data.response?.output,
    data.output
  );
}

function extractChatCompletionReasoning(data) {
  if (!data || typeof data !== 'object') return '';
  const choice = data.choices?.[0] || data.response?.choices?.[0] || null;
  const delta = choice?.delta || choice?.message || {};
  return firstNonEmpty(
    delta.reasoning_content,
    delta.reasoning,
    delta.reasoning_text,
    delta.thinking,
    choice?.reasoning_content,
    choice?.reasoning,
    data.reasoning_content,
    data.reasoning,
    data.response?.reasoning
  );
}

function extractResponsesText(data) {
  if (!data || typeof data !== 'object') return '';
  const direct = firstNonEmpty(
    data.output_text,
    data.delta,
    data.text,
    data.content,
    data.response?.output_text,
    data.response?.delta,
    data.response?.text
  );
  if (direct.trim()) return direct;

  const outputs = [
    ...(Array.isArray(data.output) ? data.output : []),
    ...(Array.isArray(data.response?.output) ? data.response.output : [])
  ];
  const texts = [];
  for (const item of outputs) {
    if (item?.type === 'reasoning' || item?.type === 'reasoning_summary') continue;
    if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if ((part?.type === 'output_text' || part?.type === 'text') && typeof part.text === 'string') {
          texts.push(part.text);
        }
      }
      continue;
    }
    const text = asText(item?.content || item?.text || item);
    if (text.trim()) texts.push(text);
  }
  if (texts.join('').trim()) return texts.join('');

  return extractChatCompletionText(data.response || data);
}

function extractResponsesDeltaText(data, eventType = '') {
  if (!data || typeof data !== 'object') return '';
  const type = String(eventType || data.type || '');
 if (!isResponsesTextDelta(data, type)) return '';
  return firstDeltaText(
    typeof data.delta === 'string' ? data.delta : '',
    data.delta?.text,
    data.delta?.output_text,
    data.delta?.content,
    data.output_text,
    data.text,
    data.content,
    data.response?.output_text
  );
}

function extractResponsesReasoningText(data, eventType = '') {
  if (!data || typeof data !== 'object') return '';
  const type = String(eventType || data.type || '');
  if (!type.includes('reasoning') && !data.delta?.reasoning && !data.delta?.reasoning_content && !data.reasoning) return '';
  return firstNonEmpty(
    typeof data.delta === 'string' ? data.delta : '',
    data.delta?.text,
    data.delta?.reasoning,
    data.delta?.reasoning_content,
    data.reasoning,
    data.reasoning_summary_text,
    data.response?.reasoning
  );
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter(part => !part.thought && typeof part.text === 'string')
    .map(part => part.text)
    .join('');
}

function emptyStreamError(message) {
  const error = new Error(message);
  error.code = 'EMPTY_STREAM';
  return error;
}

const DEFAULT_STREAM_TIMEOUT_MS = 600000;

function createStreamSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('MODEL_STREAM_TIMEOUT'));
  }, Math.max(1000, Number(timeoutMs) || DEFAULT_STREAM_TIMEOUT_MS));

  const onExternalAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup() {
      clearTimeout(timeout);
      externalSignal?.removeEventListener?.('abort', onExternalAbort);
    }
  };
}

function attachPartialContent(error, content, reasoning = '') {
  if (error && typeof error === 'object') {
    if (content && !error.partialContent) error.partialContent = content;
    if (reasoning && !error.partialReasoning) error.partialReasoning = reasoning;
  }
  return error;
}

function ensureConfig(config) {
  if (config?.apiKeyUnavailable) throw new Error('无法读取已保存的 API Key。请检查系统安全存储或重新输入密钥。');
  if (!config?.apiKey) throw new Error('尚未配置 API Key。');
  if (!config?.model) throw new Error('尚未配置模型 ID。');
}

async function listModels(config) {
  ensureConfig(config);
  const response = await httpFetch(resolveModelsUrl(config.baseUrl), {
    method: 'GET',
    headers: { Authorization: `Bearer ${config.apiKey}` },
    signal: AbortSignal.timeout(30000)
  });
  if (!response.ok) throw await httpResponseError(response);
  const data = await response.json();
  const entries = data.data || data.models;
  if (!Array.isArray(entries)) throw new Error('供应商没有返回可识别的模型列表。');
  return entries;
}

async function directChatOnce(config, payload = {}) {
  ensureConfig(config);
  if (config.protocol === 'responses') return directResponses(config, payload);
  if (config.protocol === 'gemini') return directGemini(config, payload);
  return directChatCompletions(config, payload);
}

async function directChat(config, payload = {}, meterAttempt) {
 return requestWithRetry(config, payload, {}, directChatOnce, meterAttempt, electronNet);
}

async function directChatCompletions(config, payload = {}) {
 const controller = createStreamSignal(payload.signal, Number(payload.timeoutMs) ||180000);
  try {
    const response = await httpFetch(resolveChatCompletionsUrl(config.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(buildChatRequestBody(config, payload, false)),
      signal: controller.signal
    });
    if (!response.ok) throw await httpResponseError(response);
    const data = await response.json();
 const content = extractChatCompletionText(data);
 validateJsonCompletion('chat', data, content, extractChatCompletionReasoning(data));
    return { content, model: data.model || config.model, usage: data.usage || null };
  } catch (error) {
 if (payload.signal?.aborted) throw abortError('');
 if (controller.timedOut()) throw Object.assign(new Error('模型请求超时。'), { status:504, code: 'REQUEST_TIMEOUT', retryable: true });
    throw error;
  } finally {
 controller.cleanup();
  }
}

async function directResponses(config, payload = {}) {
 const controller = createStreamSignal(payload.signal, Number(payload.timeoutMs) ||180000);
  try {
    const response = await httpFetch(resolveResponsesUrl(config.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(buildResponsesRequestBody(config, payload, false)),
      signal: controller.signal
    });
    if (!response.ok) throw await httpResponseError(response);
    const data = await response.json();
 const content = extractResponsesText(data);
 validateJsonCompletion('responses', data, content, extractResponsesReasoningText(data));
    return { content, model: data.model || config.model, usage: data.usage || null };
  } catch (error) {
 if (payload.signal?.aborted) throw abortError('');
 if (controller.timedOut()) throw Object.assign(new Error('模型请求超时。'), { status:504, code: 'REQUEST_TIMEOUT', retryable: true });
    throw error;
  } finally {
 controller.cleanup();
  }
}

async function directGemini(config, payload = {}) {
 const controller = createStreamSignal(payload.signal, Number(payload.timeoutMs) ||180000);
  try {
    const response = await httpFetch(resolveGeminiGenerateUrl(config.baseUrl, config.model, false), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(buildGeminiRequestBody(config, payload)),
      signal: controller.signal
    });
    if (!response.ok) throw await httpResponseError(response);
    const data = await response.json();
    const content = extractGeminiText(data);
 validateJsonCompletion('gemini', data, content);
    return { content, model: data.modelVersion || config.model, usage: data.usageMetadata || null };
  } catch (error) {
 if (payload.signal?.aborted) throw abortError('');
 if (controller.timedOut()) throw Object.assign(new Error('模型请求超时。'), { status:504, code: 'REQUEST_TIMEOUT', retryable: true });
    throw error;
  } finally {
 controller.cleanup();
  }
}

async function streamChatOnce(config, payload = {}, handlers = {}) {
  ensureConfig(config);
  if (config.protocol === 'responses') return streamResponses(config, payload, handlers);
  if (config.protocol === 'gemini') return streamGemini(config, payload, handlers);
  return streamChatCompletions(config, payload, handlers);
}

async function streamChat(config, payload = {}, handlers = {}, meterAttempt) {
 const chat = config.protocol !== 'gemini' && config.protocol !== 'responses';
 const request = chat ? { includeUsage: true, ...payload } : payload;
 return requestWithRetry(config, request, handlers, streamChatOnce, meterAttempt, electronNet);
}

function createSseReader(response, { onEvent, onDone, signal } = {}) {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const consumeBlock = block => {
    const lines = block.split(/\r?\n/);
    const eventLine = lines.find(line => line.trim().startsWith('event:'));
    const event = eventLine ? eventLine.trim().slice(6).trim() : '';
    const dataLines = lines
      .filter(line => line.trim().startsWith('data:'))
      .map(line => line.trim().slice(5).trim());
    if (!dataLines.length) return;
    const data = dataLines.join('\n');
 if (!data) return;
 if (data === '[DONE]') { onDone?.(); return; }
    let json;
    try {
      json = JSON.parse(data);
    } catch {
 const error = new Error('模型 SSE 数据解析失败，未接收到有效的 JSON事件。');
      error.status = 502;
      throw error;
    }
    onEvent?.(json, data, { event });
  };

  return (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() || '';
        for (const block of blocks) consumeBlock(block);
      }
 buffer += decoder.decode();
 if (signal?.aborted) throw signal.reason || abortError('');
 if (buffer.trim()) consumeBlock(buffer);
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  })();
}

function abortError(content) {
  const error = new Error('请求已取消');
  error.code = 'CHAT_ABORTED';
  error.partialContent = content;
  return error;
}

function streamFailure(error, streamSignal, externalSignal, tracker, content, reasoning) {
  let failure = error;
  if (externalSignal?.aborted || error?.code === 'CHAT_ABORTED') {
    failure = abortError(content);
  } else if (streamSignal.timedOut()) {
    failure = Object.assign(new Error('模型流式请求超时。'), {
      status: 504, retryable: true, code: 'STREAM_TIMEOUT'
    });
  }
  if (tracker.usage) failure.usage = tracker.usage;
  if (tracker.model) failure.model = tracker.model;
  return attachPartialContent(failure, content, reasoning);
}

async function streamChatCompletions(config, payload = {}, handlers = {}) {
 const tracker = createCompletionTracker('chat');
  const { onDelta, onReasoning, signal: externalSignal } = handlers;
  const streamSignal = createStreamSignal(externalSignal, payload.timeoutMs);
  let content = '';
  let reasoning = '';

  try {
    const response = await httpFetch(resolveChatCompletionsUrl(config.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}`, Accept: 'text/event-stream' },
      body: JSON.stringify(buildChatRequestBody(config, payload, true)),
      signal: streamSignal.signal
    });
    if (!response.ok) throw await httpResponseError(response);

 if (!response.body || (response.headers?.get?.('content-type') || '').toLowerCase().includes('application/json')) {
      const fallback = await response.json();
      reasoning = extractChatCompletionReasoning(fallback);
 content = extractChatCompletionText(fallback);
 validateJsonCompletion('chat', fallback, content, reasoning);
      if (content) onDelta?.(content, content);
      return { content, reasoning, model: fallback.model || config.model, usage: fallback.usage || null };
    }

    try {
      await createSseReader(response, {
        signal: streamSignal.signal,
 onDone: tracker.markDone,
        onEvent(json) {
 tracker.observe(json);
          if (json.error?.message) throw createHttpError(502, json.error.message);

          const reasoningText = extractChatCompletionReasoning(json);
          if (reasoningText) {
            reasoning += reasoningText;
            onReasoning?.(reasoningText, reasoning);
          }
          const text = extractChatCompletionText(json);
          if (text) {
            content += text;
            onDelta?.(text, content);
          }
        }
      });
    } catch (error) {
      throw streamFailure(error, streamSignal, externalSignal, tracker, content, reasoning);
    }

 tracker.assertComplete(content, reasoning);
    return { content, reasoning, model: tracker.model || config.model, usage: tracker.usage };
  } finally {
    streamSignal.cleanup();
  }
}

async function streamResponses(config, payload = {}, handlers = {}) {
 const tracker = createCompletionTracker('responses');
  const { onDelta, onReasoning, signal: externalSignal } = handlers;
  const streamSignal = createStreamSignal(externalSignal, payload.timeoutMs);
  let content = '';
  let reasoning = '';

  try {
    const response = await httpFetch(resolveResponsesUrl(config.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}`, Accept: 'text/event-stream' },
      body: JSON.stringify(buildResponsesRequestBody(config, payload, true)),
      signal: streamSignal.signal
    });
    if (!response.ok) throw await httpResponseError(response);

 if (!response.body || (response.headers?.get?.('content-type') || '').toLowerCase().includes('application/json')) {
      const data = await response.json();
      reasoning = extractResponsesReasoningText(data);
 content = extractResponsesText(data);
 validateJsonCompletion('responses', data, content, reasoning);
      if (content) onDelta?.(content, content);
      return { content, reasoning, model: data.model || config.model, usage: data.usage || null };
    }

    try {
      await createSseReader(response, {
        signal: streamSignal.signal,
 onDone: tracker.markDone,
        onEvent(json, _raw, meta) {
          const eventType = String(meta?.event || json.type || '');
          tracker.observe(json, eventType);
          const upstreamError = json.error?.message || json.response?.error?.message;
          if (upstreamError) throw createHttpError(502, upstreamError);
          if (eventType.includes('failed') || eventType.includes('error')) {
            throw createHttpError(502, json.message || json.response?.error?.message || 'Responses 流式事件失败');
          }

          const reasoningText = extractResponsesReasoningText(json, eventType);
          if (reasoningText) {
            reasoning += reasoningText;
            onReasoning?.(reasoningText, reasoning);
          }
 const text = extractResponsesDeltaText(json, eventType);
          if (text) {
            content += text;
            onDelta?.(text, content);
          }
        }
      });
    } catch (error) {
      throw streamFailure(error, streamSignal, externalSignal, tracker, content, reasoning);
    }

 if (!content.trim() && tracker.finalResponse) {
 content = extractResponsesText(tracker.finalResponse);
 if (content && tracker.completed) onDelta?.(content, content);
 }
 tracker.assertComplete(content, reasoning);
    return { content, reasoning, model: tracker.model || config.model, usage: tracker.usage };
  } finally {
    streamSignal.cleanup();
  }
}

async function streamGemini(config, payload = {}, handlers = {}) {
 const tracker = createCompletionTracker('gemini');
  const { onDelta, signal: externalSignal } = handlers;
  const streamSignal = createStreamSignal(externalSignal, payload.timeoutMs);
  let content = '';

  try {
    const response = await httpFetch(resolveGeminiGenerateUrl(config.baseUrl, config.model, true), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.apiKey}` },
      body: JSON.stringify(buildGeminiRequestBody(config, payload)),
      signal: streamSignal.signal
    });
    if (!response.ok) throw await httpResponseError(response);

 if (!response.body || (response.headers?.get?.('content-type') || '').toLowerCase().includes('application/json')) {
      const data = await response.json();
      content = extractGeminiText(data);
 validateJsonCompletion('gemini', data, content);
      if (content) onDelta?.(content, content);
      return { content, model: data.modelVersion || config.model, usage: data.usageMetadata || null };
    }

    try {
      await createSseReader(response, {
        signal: streamSignal.signal,
 onDone: tracker.markDone,
        onEvent(json) {
 tracker.observe(json);
          if (json.error?.message) throw createHttpError(502, json.error.message);
          const text = extractGeminiText(json);
          if (text) {
            content += text;
            onDelta?.(text, content);
          }
        }
      });
    } catch (error) {
      throw streamFailure(error, streamSignal, externalSignal, tracker, content);
    }

 tracker.assertComplete(content);
    return { content, model: tracker.model || config.model, usage: tracker.usage };
  } finally {
    streamSignal.cleanup();
  }
}

module.exports = {
  httpFetch,
  resolveChatCompletionsUrl,
  resolveResponsesUrl,
  resolveModelsUrl,
  resolveGeminiGenerateUrl,
  normalizeMessages,
  normalizeContentBlocks,
  toChatContent,
  toResponsesContent,
  toGeminiParts,
  splitSystemMessages,
  buildChatRequestBody,
  buildResponsesRequestBody,
  buildGeminiRequestBody,
  extractChatCompletionText,
  extractChatCompletionReasoning,
  extractResponsesText,
  extractResponsesDeltaText,
  extractResponsesReasoningText,
  extractGeminiText,
  listModels,
  directChat,
  streamChat
};

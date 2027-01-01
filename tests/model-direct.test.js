const test = require('node:test');
const assert = require('node:assert/strict');
const {
  resolveChatCompletionsUrl,
  resolveResponsesUrl,
  resolveGeminiGenerateUrl,
  buildChatRequestBody,
  buildResponsesRequestBody,
  buildGeminiRequestBody,
  extractChatCompletionText,
  extractChatCompletionReasoning,
  extractResponsesText,
  extractGeminiText,
  normalizeMessages,
  httpFetch,
  streamChat
} = require('../src/main/adapters/model-direct');

test('resolves common OpenAI-compatible base URLs', () => {
  assert.equal(
    resolveChatCompletionsUrl('https://api.example.com/v1/'),
    'https://api.example.com/v1/chat/completions'
  );
  assert.equal(
    resolveChatCompletionsUrl('https://api.example.com'),
    'https://api.example.com/v1/chat/completions'
  );
  assert.equal(
    resolveChatCompletionsUrl('https://api.example.com/v1/chat/completions'),
    'https://api.example.com/v1/chat/completions'
  );
});

test('uses global fetch when Electron net is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push([url, options]);
    return new Response('ok', { status: 200 });
  };

  try {
    const response = await httpFetch('https://example.test/v1/models', {
      method: 'GET',
      headers: { Authorization: 'Bearer test' }
    });
    assert.equal(response.status, 200);
    assert.equal(calls[0][0], 'https://example.test/v1/models');
    assert.equal(calls[0][1].method, 'GET');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('normalizes and trims messages', () => {
  const messages = normalizeMessages([
    { role: 'user', content: ' hello ' },
    { role: 'bad', content: '' },
    { role: 'assistant', content: 'ok' }
  ]);
  assert.deepEqual(messages, [
    { role: 'user', content: ' hello ' },
    { role: 'assistant', content: 'ok' }
  ]);
});

test('rejects empty messages', () => {
  assert.throws(() => normalizeMessages([]), /消息不能为空/);
});

test('resolves Responses and Gemini routes', () => {
  assert.equal(resolveResponsesUrl('https://gateway.example.invalid/v1'), 'https://gateway.example.invalid/v1/responses');
  assert.equal(
    resolveGeminiGenerateUrl('https://gateway.example.invalid', 'gemini-3.8-flash', true),
    'https://gateway.example.invalid/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse'
  );
});

test('builds Responses body with system instructions and reasoning effort', () => {
  const body = buildResponsesRequestBody(
    { model: 'kimi-k3.1-pro', reasoningSupported: true, reasoningEffort: 'high' },
    { messages: [{ role: 'system', content: '按计划执行' }, { role: 'user', content: '开始' }], temperature: 0.1 },
    true
  );
  assert.equal(body.model, 'kimi-k3.1-pro');
  assert.equal(body.instructions, '按计划执行');
  assert.equal(body.temperature, undefined);
  assert.deepEqual(body.input, [{ role: 'user', content: '开始' }]);
  assert.deepEqual(body.reasoning, { effort: 'high' });
  assert.equal(body.stream, true);
});

test('does not send reasoning parameters to unsupported chat providers', () => {
  const body = buildResponsesRequestBody(
    { model: 'hy4', reasoningSupported: false, reasoningEffort: null },
    { messages: [{ role: 'user', content: '开始' }] },
    false
  );
  assert.equal(body.reasoning, undefined);
});

test('builds Gemini native contents and extracts non-thought text', () => {
  const body = buildGeminiRequestBody(
    { model: 'gemini-3.8-flash' },
    { messages: [{ role: 'assistant', content: '上一步' }, { role: 'user', content: '继续' }] }
  );
  assert.equal(body.contents[0].role, 'model');
  assert.equal(body.contents[1].parts[0].text, '继续');

  const text = extractGeminiText({
    candidates: [{ content: { parts: [{ thought: true, text: '思考' }, { text: '答案' }] } }]
  });
  assert.equal(text, '答案');
});

test('extracts Responses text from output items when output_text is empty', () => {
  const text = extractResponsesText({
    output_text: '',
    output: [{
      type: 'message',
      content: [{ type: 'output_text', text: 'OK' }]
    }]
  });
  assert.equal(text, 'OK');
});

test('extracts Chat Completions text and reasoning from gateway variants', () => {
  assert.equal(extractChatCompletionText({ choices: [{ delta: { content: 'A' } }] }), 'A');
  assert.equal(extractChatCompletionText({ choices: [{ delta: { text: 'B' } }] }), 'B');
  assert.equal(extractChatCompletionText({ choices: [{ message: { content: 'C' } }] }), 'C');
  assert.equal(extractChatCompletionText({ output_text: 'D' }), 'D');
  assert.equal(extractChatCompletionReasoning({ choices: [{ delta: { reasoning_content: '思考' } }] }), '思考');
});

test('converts shared image blocks for Chat, Responses and Gemini protocols', () => {
  const image = { type: 'image', dataUrl: 'data:image/png;base64,QUJD', mimeType: 'image/png' };
  const messages = [{ role: 'user', content: [{ type: 'text', text: '看图' }, image] }];

  const chat = buildChatRequestBody({ model: 'vision-model' }, { messages }, true);
  assert.equal(chat.messages[0].content[1].type, 'image_url');
  assert.equal(chat.messages[0].content[1].image_url.url, image.dataUrl);

  const responses = buildResponsesRequestBody({ model: 'vision-model' }, { messages }, true);
  assert.equal(responses.input[0].content[0].type, 'input_text');
  assert.equal(responses.input[0].content[1].type, 'input_image');
  assert.equal(responses.input[0].content[1].image_url, image.dataUrl);

  const gemini = buildGeminiRequestBody({ model: 'gemini' }, { messages });
  assert.equal(gemini.contents[0].parts[0].text, '看图');
  assert.deepEqual(gemini.contents[0].parts[1].inlineData, { mimeType: 'image/png', data: 'QUJD' });
});

test('streamChat rejects reasoning-only chat SSE frames without exposing them as answers', async () => {
  const originalFetch = global.fetch;
  const sse = 'data: {"choices":[{"delta":{"reasoning_content":"思考答案"}}]}\n\ndata: [DONE]\n\n';
  global.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.stream, true);
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    const deltas = [];
 const request = streamChat(
      { apiKey: 'test', model: 'deepseek-v4-pro', protocol: 'chat', baseUrl: 'https://gateway.example.invalid/v1' },
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 12000 },
      { onDelta: text => deltas.push(text) }
    );
 await assert.rejects(request, { code: 'REASONING_WITHOUT_FINAL_OUTPUT' });
 assert.deepEqual(deltas.filter(Boolean), []);
  } finally {
    global.fetch = originalFetch;
  }
});

test('streamChat retries empty Responses stream without maxTokens and lowers reasoning', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async (_url, init) => {
    calls += 1;
    const body = JSON.parse(init.body);
    if (calls === 1) {
      assert.equal(body.max_output_tokens, 12000);
      assert.deepEqual(body.reasoning, { effort: 'high' });
      return new Response('data: {"choices":[{"delta":{}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }
    assert.equal(body.max_output_tokens, undefined);
    assert.deepEqual(body.reasoning, { effort: 'low' });
    return new Response('event: response.output_text.delta\ndata: {"delta":"最终答案"}\n\nevent: response.completed\ndata: {"response":{"status":"completed"}}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' }
    });
  };
  try {
    const result = await streamChat(
      {
        apiKey: 'test',
        model: 'kimi-k3.1-pro',
        protocol: 'responses',
        baseUrl: 'https://gateway.example.invalid/v1',
        reasoningSupported: true,
        reasoningEffort: 'high'
      },
      { messages: [{ role: 'user', content: 'hi' }], maxTokens: 12000 }
    );
    assert.equal(calls, 2);
    assert.equal(result.content, '最终答案');
  } finally {
    global.fetch = originalFetch;
  }
});

test('streamChat surfaces upstream SSE error events', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => new Response('data: {"error":{"message":"upstream rejected"}}\n\n', {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' }
  });
  try {
    await assert.rejects(
      streamChat(
        { apiKey: 'test', model: 'deepseek-v4-pro', protocol: 'chat', baseUrl: 'https://gateway.example.invalid/v1' },
        { messages: [{ role: 'user', content: 'hi' }], retryDelayMs: 0 }
      ),
      /upstream rejected/
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test('streamChat retries a Responses stream closed after partial delta and resets output', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  const deltas = [];
  const retries = [];
  global.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      const sse = [
        'event: response.output_text.delta',
        'data: {"delta":"残缺"}',
        '',
        'event: error',
        'data: {"error":{"message":"upstream closed the stream before response.completed (close 1006)"}}',
        '',
        ''
      ].join('\n');
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' }
      });
    }
    return new Response(
      'event: response.output_text.delta\ndata: {"delta":"完整答案"}\n\nevent: response.completed\ndata: {"response":{"status":"completed"}}\n\ndata: [DONE]\n\n',
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
    );
  };

  try {
    const result = await streamChat(
      {
        apiKey: 'test',
        model: 'kimi-k3.1-pro',
        protocol: 'responses',
        baseUrl: 'https://gateway.example.invalid/v1'
      },
      { messages: [{ role: 'user', content: '继续' }], retryDelayMs: 0 },
      {
        onDelta: (_delta, full) => deltas.push(full),
        onRetry: info => retries.push(info)
      }
    );

    assert.equal(calls, 2);
    assert.equal(result.content, '完整答案');
    assert.deepEqual(deltas, ['残缺', '', '完整答案']);
    assert.equal(retries.length, 1);
    assert.match(retries[0].error.message, /close 1006/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('streamChat does not retry non-transient HTTP 400 errors', async () => {
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'invalid request' } }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  };

  try {
    await assert.rejects(
      streamChat(
        { apiKey: 'test', model: 'deepseek-v4-pro', protocol: 'chat', baseUrl: 'https://gateway.example.invalid/v1' },
        { messages: [{ role: 'user', content: 'hi' }], retryDelayMs: 0 }
      ),
      /invalid request/
    );
    assert.equal(calls, 1);
  } finally {
    global.fetch = originalFetch;
  }
});

test('Responses: DONE cannot replace response.completed after a text delta', async t => {
 const body = 'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: '未完成的回答' }) + '\n\ndata: [DONE]\n\n';
 const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(body, {
 headers: { 'Content-Type': 'text/event-stream' }
 }));
 await assert.rejects(streamChat(
 { apiKey: 'offline-test', model: 'stub', protocol: 'responses', baseUrl: 'https://offline.invalid/v1' },
 { messages: [{ role: 'user', content: 'hi' }], retryDelayMs:0 }
 ), { code: 'STREAM_INTERRUPTED', partialContent: '未完成的回答' });
 assert.equal(fetchMock.mock.callCount(),3);
});

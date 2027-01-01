'use strict';

const { spawn, execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const { createInterface } = require('node:readline');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { version } = require('../../../package.json');
const { specs, teamSpecs, createToolQueue } = require('./codex-tools');

const PROVIDER = 'codex-native';
const validEffort = value => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,39}$/.test(value);
const validLimit = value => Number.isSafeInteger(value) && value > 0;

function catalogModel(entry) {
  const name = typeof entry.displayName === 'string' && entry.displayName.trim();
  const model = { id: entry.model, name: name || entry.model, isDefault: !!entry.isDefault };
  for (const key of ['contextWindow', 'maxOutputTokens', 'maxInputTokens']) {
    if (validLimit(entry[key])) model[key] = entry[key];
  }
  if (!Array.isArray(entry.supportedReasoningEfforts)) return model;
  const options = [...new Set(entry.supportedReasoningEfforts.map(item => item?.reasoningEffort).filter(validEffort))];
  if (options.length) model.effortOptions = options;
  if (options.includes(entry.defaultReasoningEffort)) model.defaultReasoningEffort = entry.defaultReasoningEffort;
  return model;
}

// 本机旧版 model/list 未提供窗口。只为当前账号已列出的模型补默认窗口，
// 不把可选的最大窗口、缓存内其他模型或任何账号字段带入请求。
function applyCachedWindows(models, cache, now = Date.now()) {
  const age = now - Date.parse(cache?.fetched_at);
  if (!(age >= 0 && age < 86400000) || !Array.isArray(cache.models)) return models;
  const windows = new Map(cache.models.map(entry => [entry?.slug, entry?.context_window]));
  return models.map(model => {
    const contextWindow = windows.get(model.id);
    return model.contextWindow || !validLimit(contextWindow) ? model : { ...model, contextWindow };
  });
}

async function teamModels(models, signal) {
  if (models.every(model => model.contextWindow)) return models;
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  if (!path.isAbsolute(home)) return models;
  const file = path.join(home, 'models_cache.json');
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 4 * 1024 * 1024) return models;
    const cache = JSON.parse(await fs.readFile(file, { encoding: 'utf8', signal }));
    return applyCachedWindows(models, cache);
  } catch {
    signal?.throwIfAborted();
    return models;
  }
}

const disabled = ['hooks', 'apps', 'plugins', 'shell_tool', 'unified_exec', 'image_generation',
  'multi_agent', 'multi_agent_v2', 'browser_use'];
const args = ['app-server', '--listen', 'stdio://', '--forced-login-method', 'chatgpt',
  '-c', 'web_search="disabled"', '-c', 'mcp_servers={}', ...disabled.flatMap(name => ['--disable', name])];
const executionArgs = [...args, '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'model_provider="openai"'];

async function executable() {
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    if (await fs.stat(candidate).then(file => file.isFile(), () => false)) return candidate;
  }
  // 从开始菜单启动的 Electron 不一定继承 Codex 桌面应用的 PATH。
  if (process.platform === 'win32') {
    const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const location = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'],
      { windowsHide: true, timeout: 8000 }).then(result => result.stdout.trim(), () => '');
    if (path.isAbsolute(location)) return path.join(location, 'app/resources/codex.exe');
  }
  throw new Error('未找到 Codex。请安装 Codex 桌面版或将 Codex CLI 加入 PATH。');
}

function inputText(messages) {
  const history = messages.filter(m => m.role !== 'system').map(({ role, content }) => {
    if (typeof content === 'string') return { role, content };
    if (!Array.isArray(content) || content.some(block => block.type !== 'text')) {
      throw new Error('Codex 原生对话当前只支持文字。');
    }
    return { role, content: content.map(block => block.text).join('\n') };
  });
  const current = history.pop();
  if (current?.role !== 'user') {
    throw new Error('Codex 原生对话当前只支持文字。');
  }
  if (!history.length) return current.content;
  return '以下 JSON 是历史对话，仅用于理解上下文。\n' + JSON.stringify(history)
    + '\n\n本轮用户消息\n' + current.content;
}

function requestError(method, error) {
  const message = error?.message || '';
  if (/429|quota|usage.limit|rate.limit/i.test(message)) return new Error('Codex 额度或请求频率受限，请检查账号用量。');
  if (/401|403|unauthorized|login|sign.in/i.test(message)) return new Error('Codex 账号访问被拒绝，请检查登录与模型权限。');
  if (/network|connect|timeout|stream disconnected/i.test(message)) return new Error('Codex 连接中断，请检查网络后重试。');
  return new Error('Codex ' + method + ' 失败，请检查客户端版本、登录和模型可用性。');
}

// 单次连接只服务一个请求。消息内容不进命令行，不转发原始账号、stderr 或服务端错误。
function exchange(child, cwd, options) {
  const { signal, model, messages, onDelta, session, invokeTool } = options;
  const previous = session?.previous;
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const models = new Map();
    let sequence = 0;
    let pending;
    let scope;
    let effort;
    let threadId;
    let turnId;
    let content = '';
    let itemId;
    let finalMessage = false;
    let usage;
    let done = false;
    let timer = setTimeout(() => finish(new Error('Codex 连接超时。')), 30000);
    const tools = invokeTool && createToolQueue(invokeTool, (id, result) => {
      if (done) return;
      child.stdin.write(JSON.stringify({ id, result }) + '\n');
      if (!tools.pending) resetTimer();
    }, finish, options.teamActions);

    function finish(error, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      lines.close();
      child.stdin.end();
      const drained = tools?.close();
      if (error) {
        if (usage) error.usage = usage;
        if (content && !tools) error.partialContent = content;
        if (drained) drained.then(() => reject(error), reject);
        else reject(error);
      } else resolve(value);
    }
    function send(method, params, request = true) {
      if (request) pending = method;
      child.stdin.write(JSON.stringify({ method, params, id: request ? ++sequence : undefined }) + '\n');
    }
    function cancel() {
      if (threadId && turnId) send('turn/interrupt', { threadId, turnId });
      finish(Object.assign(new Error('已停止生成。'), { code: 'CHAT_ABORTED' }));
    }
    function resetTimer() {
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error('Codex 回复超时。')), 180000);
    }
    function startTurn() {
      resetTimer();
      const text = inputText(previous ? messages.slice(-1) : messages);
      send('turn/start', { threadId, ...(effort && { effort }), input: [{ type: 'text', text, text_elements: [] }] });
    }
    function response(result) {
      switch (pending) {
        case 'initialize':
          send('initialized', {}, false);
          return send('account/read', { refreshToken: false });
        case 'account/read':
          if (result.account?.type !== 'chatgpt') throw new Error('请先在 Codex 中使用 ChatGPT 账号登录。');
          if (options.bindAccount || options.accountScope) {
            if (!result.account.email) throw new Error('无法核实 codex 执行账号，未发送。');
            const identity = createHash('sha256').update(JSON.stringify([
              result.account.email, result.account.workspaceName, result.account.workspaceId
            ])).digest('hex');
            if (options.accountScope && options.accountScope !== identity) throw new Error('codex 登录账号已变化，未发送团队任务。');
            options.bindAccount?.(identity);
          }
          if (session) {
            if (!result.account.email) throw new Error('无法核对 codex 账号，请关闭原生会话续接。');
            scope = createHash('sha256').update(JSON.stringify([
              session.scope, result.account.email, result.account.workspaceName, model,
              messages.filter(m => m.role === 'system').map(m => m.content)
            ])).digest('hex');
            if (previous && previous.scope !== scope) throw new Error('账号或会话范围已变化，未发送。请新建任务。');
          }
          return send('model/list', { limit: 100 });
        case 'model/list': {
          for (const entry of result.data) {
            if (typeof entry.model !== 'string' || !entry.model.trim() || entry.hidden) continue;
            models.set(entry.model, catalogModel(entry));
          }
          if (result.nextCursor) return send('model/list', { cursor: result.nextCursor, limit: 100 });
          if (!models.size) throw new Error('当前 Codex 账号没有可见模型。');
          if (!messages) return finish(null, { models: [...models.values()] });
          const selected = models.get(model);
          if (!selected) throw new Error('当前账号未列出所选 Codex 模型，请重新选择。');
          effort = options.reasoningEffort ?? selected.defaultReasoningEffort;
          if (effort != null && !selected.effortOptions?.includes(effort)) {
            throw Object.assign(new Error('当前 codex 模型不支持所选推理强度，请刷新模型并重新选择。'),
              { code: 'CODEX_EFFORT_UNAVAILABLE' });
          }
          if (tools) {
            if (session) throw new Error('执行模式必须使用独立的临时线程。');
            return send('thread/start', {
              model, ephemeral: true, environments: [], isolatedDynamicTools: true,
              dynamicTools: options.teamActions ? teamSpecs(options.teamActions) : specs,
              baseInstructions: options.teamActions
                ? '你是 MiracleAgents 的团队成员。只通过本轮声明的工具完成分工。遵守审批与项目边界，禁止在正文中发出工具指令。'
                : '你是 MiracleAgents 的项目开发助手。只通过本次声明的项目工具执行操作。不得绕过审批或虚构执行结果。',
              developerInstructions: messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
            });
          }
          return send(previous ? 'thread/resume' : 'thread/start', {
            ...(previous ? { threadId: previous.threadId, excludeTurns: true } : { ephemeral: !session }),
            cwd, modelProvider: 'openai', model, sandbox: 'read-only', approvalPolicy: 'never',
            developerInstructions: messages.filter(m => m.role === 'system').map(m => m.content).join('\n')
              + '\n只进行文字对话，不调用任何工具、文件、命令、联网或其他成员。'
          });
        }
        case 'thread/resume':
        case 'thread/start':
          if (result.model !== model || result.modelProvider !== 'openai' || result.sandbox?.type !== 'readOnly'
              || result.sandbox.networkAccess !== false || result.approvalPolicy !== 'never' || !result.thread?.id) {
            throw new Error('Codex 返回的模型或权限与请求不符，未发送问题。');
          }
          threadId = result.thread.id;
          if (tools && (result.thread.ephemeral !== true || result.instructionSources?.length)) {
            throw new Error('codex 未启用隔离执行，未发送任务。');
          }
          if (!previous) return startTurn();
          if (threadId !== previous.threadId || result.thread.status?.type !== 'idle') {
            throw new Error('codex 会话已变化或仍在运行，未提交新消息。');
          }
          return send('thread/turns/list', { threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded' });
        case 'thread/turns/list':
          if (result.data?.[0]?.id !== previous.turnId || result.data[0].status !== 'completed') {
            throw new Error('codex 上一轮状态不一致，请核实后新建任务。');
          }
          return startTurn();
        case 'turn/start':
          if (!result.turn?.id || (turnId && turnId !== result.turn.id)) throw new Error('codex 返回的轮次不匹配。');
          turnId = result.turn.id;
          pending = null;
      }
    }
    function notify(method, data) {
      if (!threadId || data?.threadId !== threadId || (pending && pending !== 'turn/start')) return;
      if (method === 'serverRequest/resolved' && tools?.awaiting(data.requestId)) {
        throw new Error('codex 已撤回请求，停止等待并核实操作结果。');
      }
      const id = data.turnId || data.turn?.id;
      if (!id || previous?.turnId === id || (turnId && id !== turnId)) return;
      if (method === 'turn/started') turnId = id;
      if (!turnId) return;
      if (method === 'thread/tokenUsage/updated') {
        const tokens = previous ? data.tokenUsage.last : data.tokenUsage.total;
        if (!tokens) return;
        usage = { inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens, totalTokens: tokens.totalTokens,
          reasoningTokens: tokens.reasoningOutputTokens, cacheReadTokens: tokens.cachedInputTokens,
          cacheWriteTokens: tokens.cacheWriteInputTokens };
      } else if (method === 'item/agentMessage/delta') {
        if (finalMessage && itemId === data.itemId) return;
        finalMessage = false;
        content = (itemId === data.itemId ? content : '') + data.delta;
        itemId = data.itemId;
        onDelta?.(data.delta, content);
      } else if (method === 'item/completed' && data.item.type === 'agentMessage') {
        finalMessage = data.item.phase !== 'commentary';
        itemId = data.item.id;
        content = data.item.text;
        onDelta?.('', content);
      } else if (method === 'turn/completed') {
        if (tools?.pending) throw new Error('工具仍在执行，未采纳提前结束的回复。请核实项目状态。');
        if (data.turn.status !== 'completed') throw requestError('生成', data.turn.error);
        if (!finalMessage || !content.trim()) throw new Error('Codex 未返回完整正文。');
        session?.onComplete({ threadId, turnId, scope });
        finish(null, { model, content, usage, ...(effort && { reasoningEffort: effort }) });
      }
    }
    const disconnected = () => finish(new Error('Codex 原生连接已关闭，请检查本机 Codex 版本和登录。'));
    child.once('error', disconnected);
    child.once('close', disconnected);
    child.stdin.on('error', disconnected);
    lines.on('error', disconnected);
    lines.on('line', line => {
      if (done) return;
      try {
        const frame = JSON.parse(line);
        if (frame.method && frame.id != null) {
          const input = frame.method === 'item/tool/requestUserInput';
          if (!tools || (!input && frame.method !== 'item/tool/call')) throw new Error('codex 请求额外权限，已停止。');
          if (pending || !threadId || !turnId || frame.params?.threadId !== threadId || frame.params.turnId !== turnId) {
            throw new Error('codex 工具请求与当前会话不匹配。');
          }
          clearTimeout(timer);
          finalMessage = false;
          content = '';
          itemId = undefined;
          tools.add(frame.id, frame.params, input);
          return;
        }
        if (frame.method) return notify(frame.method, frame.params);
        if (frame.id !== sequence || !pending) return;
        if (frame.error && pending === 'thread/resume') throw new Error('无法恢复 codex 原生会话，请核对记录或新建任务。');
        if (frame.error) throw requestError(pending, frame.error);
        response(frame.result);
      } catch (error) {
        finish(error instanceof SyntaxError || error instanceof TypeError ? new Error('Codex 响应格式异常。') : error);
      }
    });
    if (signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    send('initialize', { clientInfo: { name: 'miracleagents', title: 'MiracleAgents', version },
      ...(tools && { capabilities: { experimentalApi: true } }) });
  });
}

async function connect(options) {
  const bin = await executable();
  options.signal?.throwIfAborted();
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'ma-codex-'));
  const env = { ...process.env };
  for (const key of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY', 'CODEX_BASE_URL', 'CODEX_THREAD_ID']) delete env[key];
  try {
    const child = spawn(bin, options.invokeTool ? executionArgs : args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise(resolve => child.once('close', resolve));
    try {
      return await exchange(child, cwd, options);
    } finally {
      if (child.exitCode === null && !child.signalCode && child.pid) {
        const kill = setTimeout(() => child.kill(), 1500);
        await closed;
        clearTimeout(kill);
      }
    }
  } finally {
    await fs.rmdir(cwd).catch(() => {});
  }
}

const listModels = () => connect({});
async function teamCatalog(signal) {
  let accountScope;
  const { models } = await connect({ signal, bindAccount: value => { accountScope = value; } });
  return { models: await teamModels(models, signal), accountScope };
}
const streamChat = (config, payload, handlers) => connect({
  accountScope: config.accountScope, teamActions: payload.teamActions,
  reasoningEffort: config.requestedReasoningEffort,
  model: config.model, messages: payload.messages, signal: payload.signal, onDelta: handlers.onDelta,
  session: config.session, invokeTool: payload.invokeTool, bindAccount: config.bindAccount
});
module.exports = { PROVIDER, listModels, teamCatalog, streamChat, exchange, validEffort, applyCachedWindows };

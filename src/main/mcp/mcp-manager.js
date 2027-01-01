'use strict';

const { spawn } = require('node:child_process');
const crypto = require('node:crypto');

const DEFAULT_TIMEOUT_MS = 60000;
const DESTRUCTIVE_TOOL_PATTERN = /(delete|remove|drop|destroy|publish|send|submit|payment|pay|transfer|click|type|fill|navigate|download|upload|execute|run|write|create|update|save|post|commit|push)/i;

function encodeMessage(message) {
  return `${JSON.stringify(message)}\n`;
}

function toolRisk(tool = {}) {
  const annotations = tool.annotations || {};
  const name = String(tool.name || '');
  const readOnlyHint = annotations.readOnlyHint === true;
  const destructiveHint = annotations.destructiveHint === true;
  const destructive = destructiveHint || DESTRUCTIVE_TOOL_PATTERN.test(name);
  return { readOnlyHint, destructive };
}

function extractText(result) {
  if (!result) return '';
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(result.content)) {
    return result.content
      .map(item => {
        if (typeof item === 'string') return item;
        if (item?.type === 'text') return item.text || '';
        if (item?.text) return item.text;
        return JSON.stringify(item);
      })
      .filter(Boolean)
      .join('\n');
  }
  return JSON.stringify(result);
}

class McpManager {
  constructor({ store, permissions = null, eventSink = null, timeoutMs = DEFAULT_TIMEOUT_MS, callTimeoutMs = 120000 } = {}) {
    this.store = store;
    this.permissions = permissions;
    this.eventSink = eventSink;
    this.timeoutMs = timeoutMs;
    this.callTimeoutMs = callTimeoutMs;
    this.connections = new Map();
    store.on('changed', id => this.disconnect(this.connections.get(id)));
  }

  emit(type, data) {
    try { this.eventSink?.(type, data); } catch {}
  }

  statuses() {
    const servers = this.store.list();
    return servers.map(server => {
      const conn = this.connections.get(server.id);
      return {
        id: server.id,
        name: server.name,
        enabled: server.enabled,
        autoStart: server.autoStart,
        status: conn?.status || 'stopped',
        toolCount: conn?.tools?.length || 0,
        error: conn?.error || null,
        pid: conn?.child?.pid || null
      };
    });
  }

  tools() {
    const output = [];
    for (const server of this.store.list()) {
      const conn = this.connections.get(server.id);
      for (const tool of conn?.tools || []) {
        const risk = toolRisk(tool);
        output.push({
          serverId: server.id,
          serverName: server.name,
          name: tool.name,
          description: tool.description || '',
          inputSchema: tool.inputSchema || null,
          ...risk
        });
      }
    }
    return output;
  }

  findServer(serverRef) {
    const ref = String(serverRef || '').trim();
    return this.store.list().find(server => server.id === ref || server.name === ref) || null;
  }

  async startAutoStartServers() {
    const servers = this.store.list().filter(server => server.enabled !== false && server.autoStart === true);
    await Promise.allSettled(servers.map(server => this.start(server.id)));
  }

  async start(serverId) {
    const server = this.store.get(serverId);
    if (!server) throw new Error('MCP 服务不存在。');
    if (!server.enabled) throw new Error('MCP 服务已停用，请先启用。');
    const existing = this.connections.get(serverId);
    if (existing) return existing.readyPromise;

    const conn = { server, status: 'starting', buffer: '', nextId: 1, pending: new Map(), tools: [] };
    this.connections.set(serverId, conn);
    conn.readyPromise = this.connect(conn).catch(error => {
      this.disconnect(conn, error);
      throw error;
    });
    this.emitStatus(serverId);
    return conn.readyPromise;
  }

  assertCurrent(conn) {
    if (!conn || this.connections.get(conn.server.id) !== conn) {
      throw new Error('MCP 连接已关闭或配置已变更，请重新连接。');
    }
  }

  async connect(conn) {
    const { server } = conn;
    const env = await this.store.environment(server.id);
    this.assertCurrent(conn);
    const child = spawn(server.command, server.args, {
      cwd: process.cwd(), windowsHide: true, env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    conn.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => this.handleStdout(conn, chunk));
    // 日志可能含凭据，只消费管道。
    child.stderr.resume();
    child.stdin.on('error', error => this.disconnect(conn, error));
    child.on('error', error => this.disconnect(conn, error));
    child.on('close', (code, signal) => this.disconnect(conn,
      new Error(`MCP 进程退出：${code ?? signal ?? 'unknown'}`)));

    await this.request(conn, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'MiracleAgents-NG', version: require('../../../package.json').version }
    });
    this.write(conn, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    const result = await this.request(conn, 'tools/list', {});
    this.assertCurrent(conn);
    if (!Array.isArray(result?.tools) || result.tools.some(tool => typeof tool?.name !== 'string' || !tool.name)) {
      throw new Error('MCP 工具列表无效。');
    }
    conn.tools = result.tools;
    conn.status = 'ready';
    this.emitStatus(server.id);
    return { id: server.id, status: conn.status, tools: conn.tools, error: null };
  }

  emitStatus(serverId) {
    const status = this.statuses().find(item => item.id === serverId);
    if (status) this.emit('mcp-status', status);
  }

  handleStdout(conn, chunk) {
    if (this.connections.get(conn.server.id) !== conn) return;
    conn.buffer += chunk;
    let newline;
    while ((newline = conn.buffer.indexOf('\n')) >= 0) {
      const line = conn.buffer.slice(0, newline).trim();
      conn.buffer = conn.buffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message?.id == null) continue;
      if (message.error || message.result !== undefined) {
        const error = message.error ? new Error(message.error.message || 'MCP 请求失败。') : null;
        conn.pending.get(message.id)?.(error, message.result);
      } else if (message.method === 'ping' && conn.child.stdin.writable) {
        this.write(conn, { jsonrpc: '2.0', id: message.id, result: {} });
      }
    }
  }

  write(conn, message) {
    this.assertCurrent(conn);
    if (!conn.child?.stdin?.writable) throw new Error('MCP 进程不可写。');
    conn.child.stdin.write(encodeMessage(message));
  }

  request(conn, method, params, timeoutMs = this.timeoutMs, signal) {
    this.assertCurrent(conn);
    signal?.throwIfAborted();
    const id = `rpc-${conn.nextId++}-${crypto.randomUUID()}`;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        if (!conn.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      const cancel = error => {
        finish(error);
        if (method !== 'tools/call' || !conn.child.stdin.writable) return;
        try {
          this.write(conn, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } });
        } catch {
          // 服务可能已关闭。取消通知不能证明外部操作已撤销。
        }
      };
      const abort = () => cancel(Object.assign(new Error('MCP 调用已取消，结果待核实。'), { code: 'CHAT_ABORTED' }));
      const timer = setTimeout(() => cancel(Object.assign(new Error(`MCP 请求超时：${method}`),
        { code: 'mcp_timeout' })), timeoutMs);
      conn.pending.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
      try {
        this.write(conn, { jsonrpc: '2.0', id, method, params });
      } catch (error) {
        finish(error);
      }
    });
  }

  async test(serverId) {
    await this.stop(serverId);
    return { ok: true, ...await this.start(serverId) };
  }

  async callTool(serverRef, toolName, args = {}, context = {}, signal) {
    signal?.throwIfAborted();
    const server = this.findServer(serverRef);
    if (!server?.enabled) throw Object.assign(new Error('MCP 服务不存在或已停用。'), { code: 'mcp_server_denied' });
    const ready = this.start(server.id);
    const conn = this.connections.get(server.id);
    await ready;
    this.assertCurrent(conn);
    const tool = conn.tools.find(item => item.name === toolName);
    if (!tool) throw Object.assign(new Error('MCP 服务未声明该工具。'), { code: 'mcp_tool_denied' });
    signal?.throwIfAborted();
    const decision = await this.permissions?.authorizeMcpTool({
      serverId: server.id, serverName: server.name, toolName,
      argumentsPreview: previewArguments(args), ...toolRisk(tool), openWorld: tool.annotations?.openWorldHint === true, context, signal
    });
    if (!decision?.allowed) throw Object.assign(new Error('MCP 调用未获授权。'), { code: 'mcp_tool_denied' });
    const result = await this.request(conn, 'tools/call', { name: toolName, arguments: args || {} },
      this.callTimeoutMs, signal);
    if (typeof result?.content !== 'string' && !Array.isArray(result?.content)) {
      throw Object.assign(new Error('MCP 返回结果无效，请核实操作状态。'), { code: 'mcp_invalid_result' });
    }
    return {
      ok: result?.isError !== true,
      serverId: server.id,
      serverName: server.name,
      toolName,
      text: extractText(result),
      content: result?.content || [],
      isError: result?.isError === true
    };
  }

  disconnect(conn, error = new Error('MCP 连接已关闭。')) {
    if (!conn || this.connections.get(conn.server.id) !== conn) return;
    const serverId = conn.server.id;
    this.connections.delete(serverId);
    this.permissions?.revokeMcpServer?.(serverId);
    for (const finish of conn.pending.values()) finish(error);
    if (conn.child && conn.child.exitCode == null && !conn.child.killed) {
      try { conn.child.kill(); } catch { conn.child.stdin.end(); }
    }
    this.emitStatus(serverId);
  }

  async stop(serverId) {
    this.disconnect(this.connections.get(serverId));
    return { ok: true };
  }

  async stopAll() {
    await Promise.all([...this.connections.keys()].map(id => this.stop(id)));
  }
}

function previewArguments(args) {
  try {
    const text = JSON.stringify(args || {});
    return text.length > 1200 ? `${text.slice(0, 1200)}...` : text;
  } catch {
    return '[无法序列化的参数]';
  }
}

module.exports = { McpManager, toolRisk, extractText, encodeMessage };

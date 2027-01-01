'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

function now() {
  return new Date().toISOString();
}

function parseEnvText(text) {
  if (!text) return {};
  return Object.fromEntries(
    String(text).split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .map(line => {
        const index = line.indexOf('=');
        if (index < 0) return [line, ''];
        return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
      })
  );
}

function normalizeServer(input = {}) {
  const command = String(input.command || '').trim();
  if (!command) throw new Error('MCP 服务启动命令不能为空。');

  const args = Array.isArray(input.args)
    ? input.args.map(item => String(item)).filter(Boolean)
    : String(input.argsText || '')
      .split(/\r?\n|\s+/)
      .map(item => item.trim())
      .filter(Boolean);

  return {
    id: typeof input.id === 'string' && input.id || `mcp-${crypto.randomUUID()}`,
    name: String(input.name || command).trim().slice(0, 120),
    description: String(input.description || '').slice(0, 500),
    transport: 'stdio',
    command,
    args,
    enabled: input.enabled !== false,
    autoStart: input.autoStart === true,
    createdAt: input.createdAt || now(),
    updatedAt: now()
  };
}

function publicServer({ encryptedEnv, ...server }) {
  return { ...server, args: [...server.args], envConfigured: Boolean(encryptedEnv) };
}

function environmentInput(input) {
  if (input.env === undefined) return parseEnvText(input.envText);
  if (!input.env || typeof input.env !== 'object' || Array.isArray(input.env)) {
    throw new Error('MCP 环境变量格式错误。');
  }
  return Object.fromEntries(Object.entries(input.env).map(([key, value]) => [key, String(value ?? '')]));
}

function launchIdentity({ id, command, args }) {
  return JSON.stringify([id, command, args]);
}

class McpStore extends EventEmitter {
  constructor(filePath, safeStorage) {
    super();
    this.filePath = filePath;
    this.storage = safeStorage;
    this.servers = [];
    this.loadError = null;
  }

  static async open(filePath, safeStorage) {
    const store = new McpStore(filePath, safeStorage);
    await store.load();
    return store;
  }

  async load() {
    const { filePath } = this;
    if (!fs.existsSync(filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!Array.isArray(parsed.servers) || ![1, 2].includes(parsed.version ?? 1)) throw new Error();
      const migrate = parsed.version !== 2;
      const servers = await Promise.all(parsed.servers.map(async item => {
        const server = normalizeServer(item);
        server.updatedAt = item.updatedAt || server.updatedAt;
        if (migrate) return this.seal(server, environmentInput(item));
        if (item.env !== undefined || item.envText !== undefined || typeof item.encryptedEnv !== 'string') throw new Error();
        return { ...server, encryptedEnv: item.encryptedEnv };
      }));
      if (migrate) this.commit(servers);
      else this.servers = servers;
    } catch {
      this.loadError = 'MCP 配置读取或加密迁移失败。原文件已保留，请检查配置、文件权限与系统安全存储后重启。';
    }
  }

  async requireStorage() {
    if (!await this.storage?.isAsyncEncryptionAvailable() || (process.platform === 'linux' && this.storage.getSelectedStorageBackend?.() === 'basic_text')) {
      throw new Error('系统安全存储不可用，无法处理 MCP 环境变量。');
    }
    return this.storage;
  }

  async seal(server, env) {
    if (!Object.keys(env).length) return { ...server, encryptedEnv: '' };
    const value = JSON.stringify({ identity: launchIdentity(server), env });
    const storage = await this.requireStorage();
    const encryptedEnv = (await storage.encryptStringAsync(value)).toString('base64');
    return { ...server, encryptedEnv };
  }

  async environment(id) {
    const server = this.servers.find(item => item.id === id);
    if (!server) throw new Error('MCP 服务不存在。');
    if (!server.encryptedEnv) return {};
    const storage = await this.requireStorage();
    try {
      const { result } = await storage.decryptStringAsync(Buffer.from(server.encryptedEnv, 'base64'));
      const { identity, env } = JSON.parse(result);
      if (identity !== launchIdentity(server)) throw new Error();
      return env;
    } catch {
      throw new Error('MCP 环境变量无法解密或启动配置已变更，请重新填写后保存。');
    }
  }

  commit(servers) {
    if (this.loadError) throw new Error(this.loadError);
    const json = JSON.stringify({ version: 2, servers, updatedAt: now() }, null, 2);
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    fs.writeFileSync(tmp, json, { mode: 0o600, flush: true });
    fs.renameSync(tmp, this.filePath);
    this.servers = servers;
  }

  list() {
    return this.servers.map(publicServer);
  }

  get(id) {
    const server = this.servers.find(item => item.id === id);
    return server ? publicServer(server) : null;
  }

  async save(input = {}) {
    const server = normalizeServer(input);
    const previous = this.servers.find(item => item.id === server.id);
    if (previous) server.createdAt = previous.createdAt;
    const replace = input.env !== undefined || input.envText !== undefined;
    if (!replace && previous?.encryptedEnv && launchIdentity(previous) !== launchIdentity(server)) {
      throw new Error('启动命令或参数已变更，请重新填写环境变量或选择清空。');
    }
    const next = replace ? await this.seal(server, environmentInput(input))
      : { ...server, encryptedEnv: previous?.encryptedEnv || '' };
    const index = this.servers.findIndex(item => item.id === server.id);
    if (this.servers[index] !== previous) throw new Error('MCP 配置已变更，请重新加载。');
    const servers = [...this.servers];
    servers[index < 0 ? servers.length : index] = next;
    this.commit(servers);
    if (previous) this.emit('changed', server.id);
    return publicServer(next);
  }

  remove(id) {
    this.commit(this.servers.filter(server => server.id !== id));
    this.emit('changed', id);
    return { ok: true, id };
  }
}

module.exports = { McpStore, normalizeServer };

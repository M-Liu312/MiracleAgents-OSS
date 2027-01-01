'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const LOCAL_WEB_IDENTITY = 'local@miracleagents.local';
const DEFAULT_CORE_PORT = 9200;
const DEFAULT_BRIDGE_PORT = 9100;

function runtimeNodeBinary(platform = process.platform) {
  return platform === 'win32' ? 'node.exe' : 'node';
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function readTextIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function portIsFree(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', error => reject(error));
    server.listen(Number(port), host, () => server.close(() => resolve(true)));
  });
}

function httpGetJson(url, { timeoutMs = 2500, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, {
      timeout: timeoutMs,
      headers,
      family: 4
    }, response => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { raw += chunk.slice(0, 20000); });
      response.on('end', () => {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { body = { raw: raw.slice(0, 500) }; }
        if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) {
          resolve({ ok: true, status: response.statusCode, body });
        } else {
          resolve({ ok: false, status: response.statusCode, body, error: body.error || `HTTP ${response.statusCode}` });
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('健康检查超时')));
    request.on('error', reject);
  });
}

class MetaBotSupervisor {
  constructor(options = {}) {
    if (!options.paths && (!options.runtimeDir || !options.stateDir)) {
      throw new Error('MetaBotSupervisor requires paths or explicit runtimeDir/stateDir');
    }
    this.paths = options.paths || {};
    this.getModelConfig = options.getModelConfig || (() => ({}));
    this.chat = options.chat || null;
    this.logger = options.logger || console;

    this.runtimeDir = options.runtimeDir || this.paths.bundledMetaBotDir();
    this.stateDir = options.stateDir || this.paths.runtimeMetaBotDir();
    this.corePort = Number(options.corePort || process.env.MIRACLEAGENTS_METABOT_CORE_PORT || DEFAULT_CORE_PORT);
    this.bridgePort = Number(options.bridgePort || process.env.MIRACLEAGENTS_METABOT_BRIDGE_PORT || DEFAULT_BRIDGE_PORT);
    this.coreUrl = `http://127.0.0.1:${this.corePort}`;
    this.bridgeUrl = `http://127.0.0.1:${this.bridgePort}`;

    this.children = new Map();
    this.logStreams = new Map();
    this.starting = null;
    this.stopping = false;
    this.lastError = '';
  }

  runtimeExecutable() {
    return path.join(this.runtimeDir, runtimeNodeBinary());
  }

  getPaths() {
    const homeDir = path.join(this.stateDir, 'home');
    const appDataDir = path.join(homeDir, 'AppData', 'Roaming');
    const localAppDataDir = path.join(homeDir, 'AppData', 'Local');
    const xdgConfigDir = path.join(homeDir, '.config');
    const xdgDataDir = path.join(homeDir, '.local', 'share');
    const xdgCacheDir = path.join(homeDir, '.cache');
    const tmpDir = path.join(this.stateDir, 'tmp');
    return {
      runtimeDir: this.runtimeDir,
      stateDir: this.stateDir,
      homeDir,
      appDataDir,
      localAppDataDir,
      xdgConfigDir,
      xdgDataDir,
      xdgCacheDir,
      tmpDir,
      coreDataDir: path.join(this.stateDir, 'core-data'),
      coreLogDir: path.join(this.stateDir, 'core-logs'),
      bridgeStateDir: path.join(this.stateDir, 'bridge-state'),
      workspaceDir: path.join(this.stateDir, 'workspace'),
      codexHomeDir: path.join(this.stateDir, 'codex-home'),
      botsFile: path.join(this.stateDir, 'bots.json'),
      secretFile: path.join(this.stateDir, 'bridge-secret.txt'),
      coreTokenFile: path.join(this.stateDir, 'core-data', 'admin-bootstrap-token.txt'),
      coreLogFile: path.join(this.stateDir, 'core.log'),
      bridgeLogFile: path.join(this.stateDir, 'bridge.log')
    };
  }

  requiredFiles() {
    const p = this.getPaths();
    return [
      this.runtimeExecutable(),
      path.join(p.runtimeDir, 'embedded-entry.cjs'),
      path.join(p.runtimeDir, 'dist', 'index.js'),
      path.join(p.runtimeDir, 'packages', 'server', 'dist', 'index.js'),
      path.join(p.runtimeDir, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node')
    ];
  }

  exists() {
    return this.requiredFiles().every(file => fs.existsSync(file));
  }

  missingFiles() {
    return this.requiredFiles().filter(file => !fs.existsSync(file));
  }

  version() {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.runtimeDir, 'package.json'), 'utf8')).version || '';
    } catch {
      return '';
    }
  }

  ensureLayout() {
    const p = this.getPaths();
    for (const dir of [
      p.stateDir, p.homeDir, p.appDataDir, p.localAppDataDir, p.tmpDir,
      p.xdgConfigDir, p.xdgDataDir, p.xdgCacheDir,
      p.coreDataDir, p.coreLogDir, p.bridgeStateDir, p.workspaceDir, p.codexHomeDir
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }

    if (!fs.existsSync(p.botsFile)) {
      writeJsonAtomic(p.botsFile, {
        webBots: [{
          name: 'default-assistant',
          displayName: '默认助手',
          description: 'MiracleAgents 内置 Web 对话入口',
          engine: 'codex',
          defaultWorkingDirectory: p.workspaceDir,
          visible: true,
          maxConcurrentTasks: 4
        }]
      });
    }

    if (!fs.existsSync(p.secretFile)) {
      fs.writeFileSync(p.secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
    }
    return p;
  }

  apiSecret() {
    return readTextIfExists(this.getPaths().secretFile);
  }

  coreToken() {
    return readTextIfExists(this.getPaths().coreTokenFile);
  }

  buildEnv(kind) {
    const p = this.ensureLayout();
    const model = this.getModelConfig() || {};
    const env = {
      ...process.env,
      NODE_ENV: 'production',
      LOG_FORMAT: 'json',
      HOME: p.homeDir,
      TMPDIR: p.tmpDir,
      METABOT_CORE_HOST: '127.0.0.1',
      METABOT_CORE_PORT: String(this.corePort),
      METABOT_CORE_URL: this.coreUrl,
      METABOT_CORE_DATA_DIR: p.coreDataDir,
      METABOT_CORE_LOG_DIR: p.coreLogDir,
      METABOT_CORE_UI_ALLOWED_EMAILS: LOCAL_WEB_IDENTITY,
      API_HOST: '127.0.0.1',
      API_PORT: String(this.bridgePort),
      API_SECRET: this.apiSecret(),
      SESSION_STORE_DIR: p.bridgeStateDir,
      BOTS_CONFIG: p.botsFile,
      OUTPUTS_BASE_DIR: p.workspaceDir,
      CODEX_HOME: p.codexHomeDir,
      METABOT_RELEASE_VERSION: this.version()
    };

    if (process.platform === 'win32') {
      Object.assign(env, {
        USERPROFILE: p.homeDir,
        APPDATA: p.appDataDir,
        LOCALAPPDATA: p.localAppDataDir,
        TEMP: p.tmpDir,
        TMP: p.tmpDir
      });
    } else {
      Object.assign(env, {
        XDG_CONFIG_HOME: p.xdgConfigDir,
        XDG_DATA_HOME: p.xdgDataDir,
        XDG_CACHE_HOME: p.xdgCacheDir
      });
    }

    if (model.apiKey) {
      env.CODEX_API_KEY = model.apiKey;
      env.OPENAI_API_KEY = model.apiKey;
    }
    if (model.baseUrl) {
      env.CODEX_BASE_URL = model.baseUrl;
      env.OPENAI_BASE_URL = model.baseUrl;
    }
    if (model.model) {
      env.CODEX_MODEL = model.model;
      env.CODEX_DISPLAY_MODEL = model.model;
    }

    if (kind === 'bridge') {
      const token = this.coreToken();
      if (token) env.METABOT_CORE_TOKEN = token;
    }

    return env;
  }

  async waitForHealth(kind, child, timeoutMs = 60000) {
    const startedAt = Date.now();
    const url = kind === 'core' ? `${this.coreUrl}/health` : `${this.bridgeUrl}/api/health`;
    let lastError = '';

    while (Date.now() - startedAt < timeoutMs) {
      if (!this.children.has(kind)) {
        throw new Error(`${kind === 'core' ? 'MetaBot Core' : 'MetaBot Bridge'} 进程已退出：${this.lastError.slice(-1200) || '未知错误'}`);
      }
      try {
        const result = await httpGetJson(url, { timeoutMs: 2000 });
        if (result.ok) return result.body;
        lastError = result.error || `HTTP ${result.status}`;
      } catch (error) {
        lastError = error.message;
      }
      await sleep(500);
    }
    throw new Error(`${kind} 健康检查超时：${lastError}`);
  }

  pipeLogs(kind, child) {
    const logFile = kind === 'core' ? this.getPaths().coreLogFile : this.getPaths().bridgeLogFile;
    let stream = this.logStreams.get(kind);
    if (!stream) {
      stream = fs.createWriteStream(logFile, { flags: 'a' });
      this.logStreams.set(kind, stream);
    }

    const append = chunk => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      try { stream.write(text); } catch {}
      if (kind === 'bridge' || /error|fatal|exception|EADDRINUSE/i.test(text)) {
        this.lastError = `${this.lastError}${text}`.slice(-4000);
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('exit', () => {
      try { stream.end(); } catch {}
      this.logStreams.delete(kind);
    });
  }

  attachModelResponder(child) {
    const pending = new Map();
    child.on('message', async message => {
      if (!message || typeof message !== 'object') return;
      if (message.cancel) {
        pending.get(message.cancel)?.abort();
        return;
      }
      if (!message.id || !Array.isArray(message.messages)) return;

      const controller = new AbortController();
      pending.set(message.id, controller);
      try {
        if (!this.chat) throw new Error('MiracleAgents 模型通道未连接。');
        const config = this.getModelConfig() || {};
        if (!config.apiKey) {
          throw new Error('尚未配置默认模型 API Key；请先在 MiracleAgents 的“模型连接”或安装引导中完成配置。');
        }
        const result = await this.chat(config, {
          __usageMeta: { source: 'bot' },
          messages: message.messages,
          maxTokens: 4000,
          timeoutMs: 180000,
          signal: controller.signal
        });
        const text = String(result?.content || result?.text || '').trim();
        if (!text) throw new Error('模型返回为空。');
        if (child.connected) child.send({ id: message.id, text });
      } catch (error) {
        if (child.connected) child.send({ id: message.id, error: error?.message || '模型调用失败' });
      } finally {
        pending.delete(message.id);
      }
    });
  }

  async spawn(kind) {
    if (this.children.has(kind)) return this.waitForHealth(kind, this.children.get(kind));

    const port = kind === 'core' ? this.corePort : this.bridgePort;
    try {
      await portIsFree(port);
    } catch {
      const healthUrl = kind === 'core' ? `${this.coreUrl}/health` : `${this.bridgeUrl}/api/health`;
      throw new Error(`端口 ${port} 已被占用。若已有 MetaBot 实例运行，请先停止它，或通过 MIRACLEAGENTS_METABOT_${kind === 'core' ? 'CORE' : 'BRIDGE'}_PORT 指定隔离端口。健康检查：${healthUrl}`);
    }

    const p = this.ensureLayout();
    const entry = kind === 'core'
      ? path.join(p.runtimeDir, 'packages', 'server', 'dist', 'index.js')
      : path.join(p.runtimeDir, 'embedded-entry.cjs');
    const args = kind === 'core' ? [entry] : [entry, 'bridge'];

    const child = spawn(this.runtimeExecutable(), args, {
      cwd: p.runtimeDir,
      env: this.buildEnv(kind),
      windowsHide: true,
      silent: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc']
    });

    this.children.set(kind, child);
    this.lastError = '';
    this.pipeLogs(kind, child);
    if (kind === 'bridge') this.attachModelResponder(child);

    child.on('error', error => {
      this.lastError = error.message;
      this.children.delete(kind);
    });
    child.on('exit', (code, signal) => {
      this.children.delete(kind);
      if (!this.stopping && code !== 0 && code !== null) {
        this.logger.warn?.(`[metabot] ${kind} exited code=${code} signal=${signal}`);
      }
    });

    return this.waitForHealth(kind, child);
  }

  async start() {
    if (this.starting) return this.starting;
    if (!this.exists()) {
      const error = new Error(`内置 MetaBot 运行时不完整，缺少：${this.missingFiles().join(', ')}`);
      error.code = 'METABOT_RUNTIME_MISSING';
      throw error;
    }

    this.stopping = false;
    this.starting = (async () => {
      try {
        await this.spawn('core');
        if (!this.coreToken()) {
          await sleep(500);
          if (!this.coreToken()) throw new Error('MetaBot Core 未生成管理员 Token。');
        }
        await this.spawn('bridge');
        return this.status();
      } finally {
        this.starting = null;
      }
    })();
    return this.starting;
  }

  async stopProcess(kind) {
    const child = this.children.get(kind);
    if (!child) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => resolve());
        } else {
          try { child.kill('SIGKILL'); } catch {}
          resolve();
        }
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try { child.kill('SIGTERM'); } catch {}
    });
    this.children.delete(kind);
  }

  async stopAll() {
    this.stopping = true;
    await this.stopProcess('bridge');
    await this.stopProcess('core');
    return this.status();
  }

  async restartBridge() {
    await this.stopProcess('bridge');
    await this.spawn('bridge');
    return this.status();
  }

  async status() {
    const p = this.getPaths();
    const [core, bridge] = await Promise.allSettled([
      httpGetJson(`${this.coreUrl}/health`),
      httpGetJson(`${this.bridgeUrl}/api/health`)
    ]);

    const coreResult = core.status === 'fulfilled' ? core.value : { ok: false, error: core.reason?.message };
    const bridgeResult = bridge.status === 'fulfilled' ? bridge.value : { ok: false, error: bridge.reason?.message };

    return {
      embedded: true,
      runtimeExists: this.exists(),
      missingFiles: this.missingFiles(),
      version: this.version(),
      runtimeDir: p.runtimeDir,
      stateDir: p.stateDir,
      coreUrl: this.coreUrl,
      bridgeUrl: this.bridgeUrl,
      corePort: this.corePort,
      bridgePort: this.bridgePort,
      corePid: this.children.get('core')?.pid || null,
      bridgePid: this.children.get('bridge')?.pid || null,
      coreRunning: this.children.has('core'),
      bridgeRunning: this.children.has('bridge'),
      core,
      bridge,
      coreHealthy: Boolean(coreResult.ok),
      bridgeHealthy: Boolean(bridgeResult.ok),
      apiSecretConfigured: Boolean(this.apiSecret()),
      coreTokenConfigured: Boolean(this.coreToken()),
      botsConfigured: fs.existsSync(p.botsFile),
      workspaceDir: p.workspaceDir,
      logs: { core: p.coreLogFile, bridge: p.bridgeLogFile },
      lastError: this.lastError ? this.lastError.slice(-1200) : ''
    };
  }
}

module.exports = {
  MetaBotSupervisor,
  DEFAULT_CORE_PORT,
  DEFAULT_BRIDGE_PORT,
  portIsFree,
  httpGetJson
};

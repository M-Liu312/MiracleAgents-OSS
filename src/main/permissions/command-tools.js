'use strict';

const { recheckTarget, resolveTarget } = require('../services/project-workspace');
const { FileTools } = require('./file-tools');
const { withMutation } = require('./workspace-mutations');

const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { buildCommandEnv } = require('./command-env');

const MAX_OUTPUT_CHARS = 20000;
const DEFAULT_TIMEOUT_MS = 120000;
const MAX_TIMEOUT_MS = 30 * 60 * 1000;

function clipOutput(value) {
  const text = String(value || '');
  if (text.length <= MAX_OUTPUT_CHARS) return { text, truncated: false };
  return {
    text: `${text.slice(0, MAX_OUTPUT_CHARS)}\n\n...[输出超过 ${MAX_OUTPUT_CHARS} 字符，已截断]`,
    truncated: true
  };
}

function canceled() {
  return Object.assign(new Error('命令已取消，如已启动请先核实执行结果。'), { code: 'CHAT_ABORTED' });
}

class CommandTools {
  constructor({ permissions, sandboxDir, fileTools = new FileTools({ permissions }), spawnImpl = spawn } = {}) {
    this.permissions = permissions;
    this.fileTools = fileTools;
    this.sandboxDir = sandboxDir ? path.resolve(sandboxDir) : null;
    this.spawnImpl = spawnImpl;
    this.running = new Map();
    this.closing = false;
  }

  async shutdown() {
    this.closing = true;
    const active = [...this.running];
    for (const [, stop] of active) stop();
    await Promise.allSettled(active.map(([task]) => task));
  }

  async runQuery({ query, cwd }, context) {
    if (query.kind === 'pwd') return { text: cwd };
    if (query.kind === 'hostname') return { text: os.hostname() };
    if (query.kind === 'whoami') return { text: os.userInfo().username };
    const file = await resolveTarget(cwd, query.file, context.signal);
    const protection = this.permissions.isProtectedExecutionCwd(file);
    if (protection?.code === 'protected_app_data') {
      throw Object.assign(new Error('应用运行数据不能通过内置查询读取。'), { code: protection.code });
    }
    if (query.kind === 'list') {
      const { items } = await this.fileTools.listDirectory(file, context);
      return { text: items.map(item => item.name).join('\n'), limited: items.length >= 500 };
    }
    if (query.kind === 'search') {
      const result = await this.fileTools.search(file, query.query, context);
      const notice = [result.scope, result.skipped ? '跳过 ' + result.skipped + ' 项' : '', result.limited ? '已达检索上限' : ''];
      return { text: result.content, limited: result.limited, notice: notice.filter(Boolean).join('，') };
    }
    const { content, path: source } = await this.fileTools.readText(file, context);
    if (query.kind === 'package') {
      const manifest = JSON.parse(content);
      return { text: JSON.stringify(manifest?.[query.field] ?? {}, null, 2), source };
    }
    if (query.kind === 'lines') {
      const lines = content.replace(/\r?\n$/, '').split(/\r?\n/);
      return { text: (query.tail ? lines.slice(-query.count) : lines.slice(0, query.count)).join('\n'), source };
    }
    return { text: content, source };
  }

  async execute(input = {}, context = {}, signal) {
    if (this.closing || signal?.aborted) throw canceled();
    const command = String(input.command || '').trim();
    if (!command) {
      const error = new Error('缺少 command 参数。');
      error.code = 'invalid_command';
      throw error;
    }

    const cwd = path.resolve(String(input.cwd || this.sandboxDir || process.cwd()));
    const timeoutMs = Math.min(
      Math.max(Number(input.timeoutMs) || DEFAULT_TIMEOUT_MS, 1000),
      MAX_TIMEOUT_MS
    );
    return withMutation(this.permissions, context, context.workspace?.path || cwd, true,
      claim => this.executeChecked({ command, cwd, timeoutMs }, context, signal, claim));
  }

  async executeChecked({ command, cwd, timeoutMs }, context, signal, claim) {
    if (context.codex && context.groupId) {
      await recheckTarget(context.workspace, this.permissions, cwd, true, signal);
      context.assertMemberActive?.();
    }
    const decision = await this.permissions.authorizeCommand({ command, cwd, context, signal });
    await recheckTarget(context.workspace, this.permissions, decision.cwd || cwd, true, signal);
    if (this.closing || signal?.aborted) throw canceled();
    context.assertMemberActive?.();
    if (this.permissions.store?.get?.().commandAccess === 'deny') {
      throw Object.assign(new Error('命令执行权限已关闭。'), { code: 'commands_disabled' });
    }

    if (decision.code === 'auto_query') {
      // 不启动 shell，避免同名程序、启动脚本和命令拼接。
      const startedAt = new Date().toISOString();
      const timeout = AbortSignal.timeout(Math.trunc(timeoutMs));
      const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const output = await this.runQuery(decision, { ...context, signal: active, ...(context.codex && { fileVersions: undefined }) });
      active.throwIfAborted();
      if (signal?.aborted) throw canceled();
      const clipped = clipOutput(output.text);
      return {
        ok: true, command, cwd: decision.cwd, code: 0, signal: null, timedOut: false,
        ...(output.source && { path: output.source }),
        stdout: clipped.text, stdoutTruncated: clipped.truncated || Boolean(output.limited), stderr: output.notice || '', stderrTruncated: false,
        startedAt, endedAt: new Date().toISOString(), permissionCode: decision.code
      };
    }
    claim(context.workspace?.path || decision.cwd || cwd);
    let cancel;
    const task = new Promise((resolve, reject) => {
      const startedAt = new Date().toISOString();
      const child = this.spawnImpl(command, {
        cwd: decision.cwd || cwd,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: buildCommandEnv(),
        stdio: ['ignore', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let stopping = null;
      let cleanup;
      let closed;
      let timer;

      const append = (current, chunk) => {
        const next = current + chunk.toString('utf8');
        return next.length > MAX_OUTPUT_CHARS * 2
          ? next.slice(-MAX_OUTPUT_CHARS * 2)
          : next;
      };

      child.stdout?.on('data', chunk => { stdout = append(stdout, chunk); });
      child.stderr?.on('data', chunk => { stderr = append(stderr, chunk); });

      const finish = (code, exitSignal, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (stopping === 'canceled') return reject(Object.assign(canceled(), { cleanupConfirmed: cleanup === true }));
        if (error && !stopping) return reject(error);
        const timedOut = stopping === 'timeout';
        const stdoutClipped = clipOutput(stdout);
        const stderrClipped = clipOutput(stderr);
        resolve({
          ok: code === 0 && !timedOut,
          command,
          cwd: decision.cwd || cwd,
          code,
          signal: exitSignal,
          timedOut,
          ...(timedOut && {
            cleanupConfirmed: cleanup === true,
            error: cleanup ? '命令执行超时，已终止命令进程树。请核实已产生的改动。'
              : '命令执行超时，未能确认全部进程已退出。请检查进程及已产生的改动。'
          }),
          stdout: stdoutClipped.text,
          stderr: stderrClipped.text,
          stdoutTruncated: stdoutClipped.truncated,
          stderrTruncated: stderrClipped.truncated,
          startedAt,
          endedAt: new Date().toISOString(),
          permissionCode: decision.code
        });
      };

      // Windows 上根进程的 close 可能先于 taskkill 返回。两者都结束后才报告清理结果。
      const finishStopped = () => {
        if (closed && cleanup !== undefined) finish(...closed);
      };
      const stop = reason => {
        if (settled || stopping) return;
        stopping = reason;
        clearTimeout(timer);
        timer = setTimeout(() => {
          cleanup = false;
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref?.();
          finish(null, null);
        }, 5000);
        Promise.resolve(this.killTree(child.pid, child)).catch(() => false).then(confirmed => {
          cleanup = confirmed === true;
          finishStopped();
        });
      };
      const onAbort = () => stop('canceled');
      cancel = onAbort;
      child.once('error', error => { if (!stopping) finish(null, null, error); });
      child.once('close', (code, exitSignal) => {
        if (!stopping) return finish(code, exitSignal);
        closed = [code, exitSignal];
        finishStopped();
      });
      timer = setTimeout(() => stop('timeout'), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
    if (cancel) this.running.set(task, cancel);
    try { return await task; }
    finally { this.running.delete(task); }
  }

  async killTree(pid, child) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    const fallback = () => {
      if (child.exitCode != null || child.signalCode != null) return;
      try { child.kill('SIGKILL'); } catch {}
    };
    try {
      if (process.platform !== 'win32') return process.kill(-pid, 'SIGKILL');
      if (child.exitCode != null || child.signalCode != null) return false;
      const binary = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = this.spawnImpl(binary, ['/PID', String(pid), '/T', '/F'], {
        shell: false, windowsHide: true, stdio: 'ignore', timeout: 4000
      });
      const success = await new Promise(resolve => {
        killer.once('error', () => resolve(false));
        killer.once('exit', code => resolve(code === 0));
      });
      if (success) return true;
    } catch {
      // 清理工具不可用时仍尝试停止直接子进程。
    }
    fallback();
    return false;
  }
}

module.exports = { CommandTools, MAX_OUTPUT_CHARS, DEFAULT_TIMEOUT_MS };

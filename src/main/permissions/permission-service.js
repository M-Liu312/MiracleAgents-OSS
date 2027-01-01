'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { isInside, normalizeFolderPath } = require('./permission-store');
const { resolveTarget } = require('../services/project-workspace');
const { CREDENTIAL_PATH } = require('../services/trace-redaction');
const { writePreview } = require('./write-preview');
const { builtinQuery, classifyCommand, commandSignature } = require('./command-policy');

const OPERATION_ACCESS = {
  list: 'read',
  read: 'read',
  stat: 'read',
  write: 'write',
  create: 'write',
  mkdir: 'write',
  delete: 'delete',
  execute: 'execute'
};

const ACCESS_RANK = { none: 0, read: 1, write: 2, delete: 3, execute: 3 };

function isTeamCodex(context) {
  return Boolean(context.codex && context.groupId && context.agentId);
}

function canonicalPath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  let ancestor = resolved;
  while (true) {
    try {
      return path.resolve(fs.realpathSync(ancestor), path.relative(ancestor, resolved));
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return resolved;
      ancestor = parent;
    }
  }
}

class PermissionError extends Error {
  constructor(decision) {
    super(decision.reason || '没有该路径的访问权限。');
    this.name = 'PermissionError';
    this.code = decision.code || 'permission_denied';
    this.decision = decision;
  }
}

class PermissionService extends EventEmitter {
  constructor({ store, sandboxDir, homeDir, protectedWritePaths = [], requestTimeoutMs = 5 * 60 * 1000 }) {
    super();
    this.store = store;
    this.sandboxDir = path.resolve(sandboxDir);
    this.homeDir = homeDir ? canonicalPath(homeDir) : null;
    this.credentialRoots = this.homeDir ? ['.ssh', '.gnupg', '.aws', '.azure', '.kube']
      .map(name => canonicalPath(path.join(this.homeDir, name))) : [];
    this.protectedWritePaths = protectedWritePaths.map(item => path.resolve(item));
    this.requestTimeoutMs = requestTimeoutMs;
    this.sessionGrants = new Map();
    this.customSessionGrants = new Map();
    this.runGrants = new Map();
    this.pendingRequests = new Map();
    this.pendingRevision =0;
    fs.mkdirSync(this.sandboxDir, { recursive: true });
  }

  roots() {
    const data = this.store.get();
    return [
      {
        id: 'sandbox',
        name: '应用沙箱',
        path: this.sandboxDir,
        access: 'write',
        builtin: true
      },
      ...data.folders.map(folder => ({ ...folder, builtin: false }))
    ];
  }

  sessionKey(context = {}) {
    return [context.taskId || '', context.agentId || '', context.conversationId || ''].join('|') || 'interactive';
  }

  rememberGrant({ sessionKey, rootPath, access = 'write' }) {
    if (!rootPath) return;
    const key = `${sessionKey}:${normalizeFolderPath(rootPath)}`;
    this.sessionGrants.set(key, { access, grantedAt: new Date().toISOString() });
  }

  hasSessionGrant(target, requiredAccess, context = {}) {
    const keyPrefix = `${this.sessionKey(context)}:`;
    for (const [key, grant] of this.sessionGrants.entries()) {
      if (!key.startsWith(keyPrefix)) continue;
      const rootNormalized = key.slice(keyPrefix.length);
      const root = process.platform === 'win32' ? rootNormalized : rootNormalized;
      if (isInside(root, target) && ACCESS_RANK[grant.access] >= ACCESS_RANK[requiredAccess]) {
        return { rootPath: root, ...grant };
      }
    }
    return null;
  }

  rememberCustomGrant({ sessionKey, grantType, grantId, grant = {} }) {
    if (!grantType || !grantId) return;
    const key = `${sessionKey}:${grantType}:${String(grantId).toLowerCase()}`;
    this.customSessionGrants.set(key, { ...grant, grantedAt: new Date().toISOString() });
  }

  hasCustomGrant(sessionKey, grantType, grantId) {
    if (!grantType || !grantId) return null;
    const key = `${sessionKey}:${grantType}:${String(grantId).toLowerCase()}`;
    return this.customSessionGrants.get(key) || null;
  }

  runScopeId(context = {}) {
    return String(context.runId || context.taskId || '').trim();
  }

  runGrantKey(runId, scope) {
    return `${runId}:${scope}`;
  }

  rememberRunGrant({ runId, scope, grant = {} }) {
    if (!runId || !scope) return;
    this.runGrants.set(this.runGrantKey(runId, scope), {
      ...grant,
      runId,
      scope,
      grantedAt: new Date().toISOString()
    });
  }

  hasRunGrant(context = {}, scope) {
    const runId = this.runScopeId(context);
    if (!runId || !scope) return null;
    return this.runGrants.get(this.runGrantKey(runId, scope)) || null;
  }

  clearRunGrants(runId) {
    if (!runId) return;
    const prefix = `${runId}:`;
    for (const key of this.runGrants.keys()) {
      if (key.startsWith(prefix)) this.runGrants.delete(key);
    }
  }

  fileRunScope(operation) {
    if (['write', 'mkdir', 'create'].includes(operation)) return 'file-write';
    if (['read', 'list', 'stat'].includes(operation)) return 'file-read';
    if (operation === 'delete') return 'file-delete';
    return '';
  }

  isProtectedExecutionCwd(targetPath) {
    const resolved = path.resolve(targetPath);
    const protectedAppPath = this.protectedWritePaths.find(root =>
      isInside(root, resolved) && !isInside(this.sandboxDir, resolved)
    );
    if (protectedAppPath) {
      return {
        code: 'protected_app_data',
        reason: '不允许在应用运行数据目录中执行自动命令；请选择沙箱或已授权项目目录。'
      };
    }

    if (this.credentialRoots.some(root => isInside(root, resolved))) {
      return {
        code: 'protected_credentials',
        reason: '不允许在密钥或凭据目录中执行自动命令。'
      };
    }
    return null;
  }

  async authorizeCommand(input = {}) {
    const context = input.context || {};
    const command = String(input.command || '').trim();
    const cwd = context.workspace
      ? await resolveTarget(context.workspace.path, input.cwd || this.sandboxDir, context.signal)
      : canonicalPath(input.cwd || this.sandboxDir);
    const data = this.store.get();
    const classification = classifyCommand(command);

    if (data.commandAccess === 'deny') {
      return Promise.reject(new PermissionError({
        allowed: false,
        code: 'commands_disabled',
        reason: '当前权限策略已禁止 Agent 执行系统命令。'
      }));
    }
    if (classification.risk === 'invalid') {
      return Promise.reject(new PermissionError({
        allowed: false,
        code: 'invalid_command',
        reason: classification.reason
      }));
    }

    const protectedCwd = this.isProtectedExecutionCwd(cwd);
    if (protectedCwd) {
      return Promise.reject(new PermissionError({ allowed: false, ...protectedCwd }));
    }

    const signature = commandSignature(command, cwd);
    const automatic = data.level === 'auto';
    const query = automatic && classification.risk === 'normal' && builtinQuery(command);
    if (query) {
      const access = this.checkResolved({ targetPath: cwd, operation: 'list', context });
      if (access.allowed) return { allowed: true, code: 'auto_query', query, command, cwd, classification };
    }
    const once = context.codex || automatic || classification.highRisk || classification.network || /[\r\n;&|<>]/.test(command);
    if (!once) {
      const runGrant = this.hasRunGrant(context, 'command-normal');
      if (runGrant) {
        return Promise.resolve({
          allowed: true,
          code: 'run_command_grant',
          command,
          cwd,
          signature,
          classification
        });
      }

      const sessionGrant = this.hasCustomGrant(this.sessionKey(context), 'command', signature);
      if (sessionGrant) {
        return Promise.resolve({
          allowed: true,
          code: 'session_command_grant',
          command,
          cwd,
          signature,
          classification
        });
      }
    }

    const decision = {
      allowed: false,
      requiresConfirmation: true,
      kind: 'command',
      code: classification.highRisk ? 'high_risk_command_confirmation' : 'command_confirmation',
      reason: context.codex ? classification.reason + ' 此命令会在本机运行，可能访问项目以外的资源。' : classification.reason,
      command,
      cwd,
      signature,
      risk: classification.risk,
      highRisk: classification.highRisk,
      network: classification.network,
      allowRun: !once,
      runScope: 'command-normal',
      runLabel: '本次运行允许普通命令',
      allowSession: !once,
      sessionLabel: '记住相同命令',
      targetPath: command,
      operation: 'execute',
      requiredAccess: 'execute'
    };
    return this.requestDecision(decision, context, input.signal || context.signal);
  }

  revokeMcpServer(serverId) {
    for (const [key, grant] of this.runGrants) {
      if (grant.kind === 'mcp' && grant.serverId === serverId) this.runGrants.delete(key);
    }
    for (const [key, grant] of this.customSessionGrants) {
      if (grant.serverId === serverId) this.customSessionGrants.delete(key);
    }
    this.rejectPendingWhere(request => request.mcp?.serverId === serverId, 'MCP 服务已断开，请重新确认。');
  }

  authorizeMcpTool(input = {}) {
    const context = input.context || {};
    const data = this.store.get();
    const serverId = String(input.serverId || '');
    const serverName = String(input.serverName || serverId);
    const toolName = String(input.toolName || '');
    const readOnlyHint = input.readOnlyHint === true;
    const destructive = input.destructive === true;

    const automatic = data.level === 'auto';
    if ((automatic || data.mcpAccess === 'allow_readonly') && readOnlyHint && !destructive && !input.openWorld) {
      return Promise.resolve({ allowed: true, code: 'mcp_readonly_policy' });
    }

    const runScope = 'mcp-normal:' + serverId;
    const once = destructive || automatic;
    if (!once) {
      const runGrant = this.hasRunGrant(context, runScope);
      if (runGrant) {
        return Promise.resolve({ allowed: true, code: 'run_mcp_grant' });
      }
    }

    const toolKey = `${serverId}::${toolName}`;
    const toolGrant = this.hasCustomGrant(this.sessionKey(context), 'mcp-tool', toolKey);
    if (toolGrant?.serverId === serverId && toolGrant.toolName === toolName && !once) {
      return Promise.resolve({ allowed: true, code: 'session_mcp_tool_grant' });
    }
    const serverGrant = this.hasCustomGrant(this.sessionKey(context), 'mcp-server', serverId);
    if (serverGrant?.serverId === serverId && !once) {
      return Promise.resolve({ allowed: true, code: 'session_mcp_server_grant' });
    }

    const decision = {
      allowed: false,
      requiresConfirmation: true,
      kind: 'mcp',
      code: destructive ? 'mcp_destructive_confirmation' : 'mcp_tool_confirmation',
      reason: destructive
        ? `MCP 工具「${toolName}」可能产生写入、提交、删除或外部系统变更，需要逐次确认。`
        : `是否允许 Agent 通过 MCP 服务「${serverName}」调用工具「${toolName}」？`,
      targetPath: `${serverName} / ${toolName}`,
      operation: 'mcp_call',
      requiredAccess: 'execute',
      mcp: {
        serverId,
        serverName,
        toolName,
        argumentsPreview: input.argumentsPreview || null,
        readOnlyHint,
        destructive
      },
      allowRun: !once,
      runScope,
      runLabel: '本次运行允许此服务的普通调用',
      allowSession: !once,
      sessionLabel: '记住此 MCP 工具'
    };
    return this.requestDecision(decision, context, input.signal);
  }

  protectedMatch(targetPath, operation) {
    const target = path.resolve(targetPath);
    const isCredentialDir = this.credentialRoots.some(root => isInside(root, target));
    const protectedAppPath = this.protectedWritePaths.find(root =>
      isInside(root, target) && !isInside(this.sandboxDir, target)
    );

    if (OPERATION_ACCESS[operation] !== 'read') {
      if (protectedAppPath) {
        return {
          blocked: true,
          code: 'protected_app_data',
          reason: '应用运行数据目录受保护，Agent 不能直接改写；请通过应用内功能或沙箱目录操作文件。'
        };
      }
      if (isCredentialDir) {
        return {
          blocked: true,
          code: 'protected_credentials',
          reason: '密钥与凭据目录禁止自动写入或删除。'
        };
      }
    }

    if (isCredentialDir) {
      return {
        blocked: false,
        code: 'credential_read_confirmation',
        reason: '该位置可能包含登录密钥，需要你单次确认后才能读取。'
      };
    }

    return null;
  }

  check(input = {}) {
    const requested = input.targetPath || input.path;
    return this.checkResolved({ ...input, targetPath: requested ? canonicalPath(requested) : '' });
  }

  // 仅供主进程已解析真实路径的调用方使用。
  checkResolved(input) {
    const operation = String(input.operation || 'read');
    const requiredAccess = OPERATION_ACCESS[operation] || 'read';
    const targetPath = input.targetPath;
    const context = input.context || {};
    const data = this.store.get();

    if (!targetPath) {
      return { allowed: false, code: 'invalid_path', reason: '缺少文件路径。', targetPath, operation };
    }

    if (requiredAccess === 'execute' || requiredAccess === 'delete') {
      return {
        allowed: false,
        code: 'operation_not_enabled',
        reason: operation === 'delete' ? '当前版本尚未开放删除操作。' : '命令执行权限尚未开放。',
        targetPath,
        operation
      };
    }

    const protection = this.protectedMatch(targetPath, operation);
    if (protection?.blocked) {
      return { allowed: false, ...protection, targetPath, operation };
    }

    const sandbox = isInside(this.sandboxDir, targetPath);
    const folder = data.folders
      .filter(item => isInside(item.path, targetPath))
      .sort((a, b) => b.path.length - a.path.length)[0];
    const folderAllows = folder && ACCESS_RANK[folder.access] >= ACCESS_RANK[requiredAccess];
    if (data.level === 'sandbox' && !sandbox && !folderAllows) {
      return {
        allowed: false, code: 'outside_sandbox', targetPath, operation,
        reason: '当前为仅沙箱模式，请先添加授权文件夹或切换访问层级。'
      };
    }
    if (protection) {
      return {
        ...protection, allowed: false, requiresConfirmation: true, allowRun: false,
        allowSession: false, targetPath, operation, requiredAccess
      };
    }
    if ((data.level === 'auto' || context.codex) && folder && !folderAllows) {
      return { allowed: false, code: 'protected_readonly', reason: '此目录仅允许读取。', targetPath, operation };
    }
    if (requiredAccess === 'write' && isTeamCodex(context)) {
      return {
        allowed: false, requiresConfirmation: true, allowRun: false, allowSession: false,
        code: 'confirmation_required', targetPath, operation, requiredAccess,
        reason: operation === 'mkdir' ? '确认后创建此文件夹。' : '确认后写入此文件。'
      };
    }
    if (sandbox) {
      return { allowed: true, code: 'sandbox', rootId: 'sandbox', rootPath: this.sandboxDir, targetPath, operation };
    }
    if (folderAllows) {
      return { allowed: true, code: 'granted_folder', rootId: folder.id, rootPath: folder.path, access: folder.access, targetPath, operation };
    }

    if (data.level === 'auto') {
      const root = context.workspace?.path;
      if (root && root !== path.parse(root).root && isInside(root, targetPath)) {
        return { allowed: true, code: 'auto_workspace', targetPath, operation, rootPath: context.workspace.path };
      }
      return {
        allowed: false, requiresConfirmation: true, allowRun: false, allowSession: false,
        code: 'confirmation_required', reason: '操作超出当前项目和授权目录。', targetPath, operation, requiredAccess
      };
    }
    const runScope = this.fileRunScope(operation);
    const canReuse = !isTeamCodex(context);
    const grant = canReuse && runScope && this.hasRunGrant(context, runScope);
    if (grant && ACCESS_RANK[grant.access || requiredAccess] >= ACCESS_RANK[requiredAccess]) {
      return { allowed: true, code: 'run_file_grant', runScope, targetPath, operation };
    }
    const sessionGrant = canReuse && this.hasSessionGrant(targetPath, requiredAccess, context);
    if (sessionGrant) {
      return { allowed: true, code: 'session_grant', rootPath: sessionGrant.rootPath, targetPath, operation };
    }
    if (data.level === 'full') {
      return { allowed: true, code: 'full_access', targetPath, operation };
    }

    const runLabel = runScope === 'file-write'
      ? '本次运行允许新增/修改'
      : runScope === 'file-read'
        ? '本次运行允许读取文件'
        : '';

    return {
      allowed: false,
      requiresConfirmation: true,
      code: 'confirmation_required',
      reason: '该路径不在沙箱或已授权文件夹内，需要你确认本次访问。',
      targetPath,
      operation,
      requiredAccess,
      allowRun: canReuse && Boolean(runScope),
      allowSession: canReuse,
      runScope: runScope || null,
      runLabel
    };
  }

  async authorize(input = {}) {
    const { workspace, signal } = input.context || {};
    const decision = workspace
      ? this.checkResolved({ ...input, targetPath: await resolveTarget(workspace.path, input.targetPath, signal) })
      : this.check(input);
    const level = this.store.get().level;
    if ((level === 'auto' || input.context?.codex) && (decision.allowed || decision.requiresConfirmation)) {
      const sensitive = CREDENTIAL_PATH.test(decision.targetPath) || /^\.gitconfig$/i.test(path.basename(decision.targetPath))
        || /[\\/]\.codex[\\/]/i.test(decision.targetPath)
        || (decision.operation === 'write' && /[\\/](?:\.git|\.github[\\/]workflows|\.vscode|Startup)[\\/]/i.test(decision.targetPath));
      let reduction;
      const teamCodex = isTeamCodex(input.context || {});
      if (decision.operation === 'write' && (teamCodex || decision.allowed) && Number.isInteger(input.replacementBytes)) {
        const stat = await fs.promises.stat(decision.targetPath).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (stat && input.replacementBytes * 4 < stat.size) {
          reduction = input.replacementBytes
            ? '此次覆盖将大幅缩减原文件，原大小为 ' + stat.size + ' 字节，新内容为 ' + input.replacementBytes + ' 字节。'
            : '此次覆盖将清空原文件或仅保留空白。';
        }
        if (input.context?.codex && typeof input.proposedText === 'string') {
          if (stat && stat.nlink !== 1) {
            throw new PermissionError({ code: 'protected_link', reason: '无法覆盖具有多个硬链接的文件。' });
          }
          const original = input.context.fileVersions?.get(normalizeFolderPath(decision.targetPath));
          if (stat && original?.text == null) {
            throw new PermissionError({ code: 'read_required', reason: '目标已存在，请先用 project_read 读取原文。' });
          }
          if (Boolean(stat) !== Boolean(original)) {
            throw new PermissionError({ code: 'write_conflict', reason: '原文件已变化，已停止覆盖。' });
          }
          if (teamCodex || input.context.previewWrites || sensitive || reduction) {
            decision.preview = writePreview(decision.targetPath, original?.text ?? '', input.proposedText);
          }
        }
        if (this.store.get().level !== level) throw new PermissionError({ code: 'policy_changed', reason: '授权已变化，请重新操作。' });
      }
      if (sensitive || reduction || decision.preview) {
        Object.assign(decision, {
          allowed: false, requiresConfirmation: true, allowRun: false, allowSession: false,
          code: sensitive || reduction ? 'high_risk_file_confirmation' : 'preview_write',
          risk: sensitive || reduction ? 'high' : 'normal',
          reason: (sensitive ? '访问敏感文件需要单次确认。' : '') + (reduction || '') || '确认后写入此文件。',
          requiredAccess: OPERATION_ACCESS[decision.operation]
        });
      }
    }
    if (decision.allowed) return decision;
    if (!decision.requiresConfirmation || input.interactive === false) {
      throw new PermissionError(decision);
    }
    return this.requestConfirmation(decision, input.context || {});
  }

  requestConfirmation(decision, context = {}) {
    const request = {
      kind: 'file',
      suggestedRoot: ['write', 'mkdir', 'create'].includes(decision.operation)
        ? path.dirname(decision.targetPath)
        : decision.targetPath,
      sessionLabel: '记住此文件夹',
      allowSession: true,
      ...decision
    };
    return this.requestDecision(request, context, context.signal);
  }

  askUser({ subject, question, options }, context, signal) {
    const sharing = subject ? '团队内同一对象共享' : '回答在本次团队任务内共享';
    return this.requestDecision({
      kind: 'question', operation: 'ask', subject, reason: question, options, targetPath: '',
      teamQuestion: Boolean(context?.teamQuestion && context.runId),
      title: context?.teamQuestion ? (isTeamCodex(context) ? sharing : `${context.teamQuestion} · ${sharing}`)
        : context?.codex ? 'codex 提问' : undefined,
      ...(context?.codex && { presentation: { ...context.presentation, explicit: true } }),
      allowSession: false, allowRun: false
    }, context, signal);
  }

  headQuestions() {
    const group = [];
    for (const { request, decision } of this.pendingRequests.values()) {
      if (request.kind !== 'question' || !decision.teamQuestion) break;
      const { runId, conversationId } = request.context;
      const first = group[0]?.context;
      if (!runId || (first && (first.runId !== runId || first.conversationId !== conversationId))) break;
      group.push(request);
    }
    return group;
  }

  pendingSnapshot() {
   const questionCount = this.headQuestions().length;
   return {
   revision: this.pendingRevision,
   ...(questionCount > 1 && { questionCount }),
   requests: Array.from(this.pendingRequests.values(), ({ request }) => ({
   ...request,
   context: { ...request.context },
   mcp: request.mcp ? { ...request.mcp } : null
   }))
   };
  }

  notifyPendingChanged() {
   this.pendingRevision +=1;
   this.emit('pending-changed', this.pendingSnapshot());
  }

  takePending(id) {
   const pending = this.pendingRequests.get(id);
   if (!pending) return null;
   this.pendingRequests.delete(id);
   clearTimeout(pending.timer);
   pending.cleanup?.();
   return pending;
  }

  rejectPendingWhere(matches, reason) {
   let count =0;
   for (const [id, entry] of this.pendingRequests) {
   if (!matches(entry.request)) continue;
   const pending = this.takePending(id);
   if (!pending) continue;
   pending.reject(new PermissionError({ ...pending.decision, code: 'canceled', reason }));
   count +=1;
   }
   if (count >0) this.notifyPendingChanged();
   return count;
  }

  cancelRun(runId, reason = '任务已取消') {
   const scope = String(runId || '').trim();
   if (!scope) return (0);
   this.clearRunGrants(scope);
   return this.rejectPendingWhere(request => request.context.runId === scope, reason);
  }

  resolveHead(id, result = {}) {
   const head = this.pendingRequests.keys().next().value;
   if (!head || id !== head) {
   return { ok: false, error: '该审批已结束或不是当前待处理请求。' };
   }
   if (result?.replies !== undefined) {
     const questions = this.headQuestions();
     if (questions.length < 2 || !Array.isArray(result.replies) || questions.length !== result.replies.length
         || typeof result.approved !== 'boolean' || result.choice !== undefined || result.answer !== undefined
         || questions.some((item, i) => item.id !== result.replies[i]?.id)) {
       return { ok: false, error: '待答问题已变化，请重新核对。' };
     }
     return this.#resolveQuestions(questions, result.replies, result.approved);
   }
   return this.resolveRequest(id, result);
  }

  async requestDecision(decision, context = {}, signal) {
    signal?.throwIfAborted();
    // 仅在等待用户时能确定工具尚未放行。先落盘，再发布弹窗。
    context.onApprovalState?.(true);
    const id = `perm-${crypto.randomUUID()}`;
    const request = {
      id,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + this.requestTimeoutMs).toISOString(),
      kind: decision.kind || 'file',
      ...(decision.preview && { preview: decision.preview }),
      ...(decision.kind === 'question' && { options: decision.options }),
      ...(decision.presentation && { presentation: decision.presentation }),
      ...(decision.subject && { subject: decision.subject }),
      targetPath: decision.targetPath,
      suggestedRoot: decision.suggestedRoot,
      operation: decision.operation,
      requiredAccess: decision.requiredAccess,
      reason: decision.reason,
      title: decision.title,
      sessionLabel: decision.sessionLabel,
      allowSession: decision.allowSession !== false && decision.code !== 'credential_read_confirmation',
      runLabel: decision.runLabel || null,
      runScope: decision.runScope || null,
      allowRun: decision.allowRun === true,
      command: decision.command || null,
      cwd: decision.cwd || null,
      risk: decision.risk || null,
      mcp: decision.mcp || null,
      sessionKey: this.sessionKey(context),
      context: {
        agentId: context.agentId || null,
        ...(isTeamCodex(context) && {
          codex: true, groupId: context.groupId, groupName: context.groupName,
          agentName: context.agentName, stepIndex: context.stepIndex, attemptId: context.attemptId
        }),
        taskId: context.taskId || null,
        runId: this.runScopeId(context) || null,
        conversationId: context.conversationId || null
      }
    };

    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const expired = this.takePending(id);
        if (!expired) return;
        expired.reject(new PermissionError({ ...decision, code: 'confirmation_timeout',
          reason: decision.kind === 'question' ? '等待回答超时。' : '权限确认已超时。' }));
        this.notifyPendingChanged();
      }, this.requestTimeoutMs);
      const cancel = () => this.rejectPendingWhere(item => item.id === id, '操作已取消。');
      signal?.addEventListener('abort', cancel, { once: true });
      this.pendingRequests.set(id, { resolve, reject, timer, request, decision,
        cleanup: () => signal?.removeEventListener('abort', cancel) });
      this.notifyPendingChanged();
      if (this.pendingRequests.has(id)) this.emit('request', request);
    });
    signal?.throwIfAborted();
    // 落盘失败必须阻止授权生效，不能让已启动的操作在重启后显示为未执行。
    context.onApprovalState?.(false);
    return result;
  }

  #resolveQuestions(questions, replies, approved) {
    const answers = [];
    const now = Date.now();
    for (const [index, request] of questions.entries()) {
      if (now >= Date.parse(request.expiresAt)) {
        const expired = this.takePending(request.id);
        expired.reject(new PermissionError({ ...expired.decision, code: 'confirmation_timeout', reason: '等待回答超时。' }));
        this.notifyPendingChanged();
        return { ok: false, error: '等待回答超时。' };
      }
      if (!approved) continue;
      const { choice, answer } = replies[index];
      const value = Number.isInteger(choice) && answer === undefined ? request.options[choice]
        : typeof answer === 'string' && choice === undefined && request.presentation?.allowOther !== false ? answer.trim() : '';
      if (!value || value.length > 1600) return { ok: false, error: '请选择一项或填写 1600 字以内的回答。' };
      answers.push(value);
    }
    // 整组校验完才分发，期间不让其他窗口收到部分提交的队列。
    questions.forEach(({ id, subject, reason }, index) => {
      const pending = this.takePending(id);
      if (approved) pending.resolve({ ok: true, ...(subject && { subject }), question: reason, answer: answers[index] });
      else pending.reject(new PermissionError({ ...pending.decision, code: 'user_denied', reason: '你已取消回答。' }));
    });
    this.notifyPendingChanged();
    return approved ? { ok: true } : { ok: true, approved: false };
  }

  resolveRequest(id, result = {}) {
    const current = this.pendingRequests.get(id)?.request;
    if (current?.kind === 'question') return this.#resolveQuestions([current], [result], result?.approved === true);
    if (result?.answer !== undefined || result?.choice !== undefined || result?.replies !== undefined) {
      return { ok: false, error: '任务回答不能作为操作授权。' };
    }
    const pending = this.takePending(id);
    if (!pending) return { ok: false, error: '请求不存在或已结束。' };
    if (Date.now() >= Date.parse(pending.request.expiresAt)) {
     pending.reject(new PermissionError({ ...pending.decision, code: 'confirmation_timeout', reason: '权限确认已超时。' }));
     this.notifyPendingChanged();
     return { ok: false, error: '权限确认已超时。' };
    }

    if (result?.approved !== true) {
      pending.reject(new PermissionError({ ...pending.decision, code: 'user_denied', reason: '你已拒绝本次操作。' }));
      this.notifyPendingChanged();
      return { ok: true, approved: false };
    }

    const { request, decision } = pending;
    const rememberRun = result.remember === 'run'
      && request.allowRun === true
      && request.runScope
      && request.context.runId;
    if (rememberRun) {
      this.rememberRunGrant({
        runId: request.context.runId,
        scope: request.runScope,
        grant: {
          access: decision.requiredAccess || 'execute',
          kind: request.kind,
          ...(request.mcp && { serverId: request.mcp.serverId })
        }
      });
    }

    const rememberSession = result.remember === 'session' && pending.request.allowSession !== false;
    if (rememberSession) {
      if (request.kind === 'command') {
        this.rememberCustomGrant({
          sessionKey: request.sessionKey,
          grantType: 'command',
          grantId: decision.signature || commandSignature(decision.command, decision.cwd),
          grant: { cwd: decision.cwd, command: decision.command }
        });
      } else if (request.kind === 'mcp') {
        const scope = result.sessionScope === 'server' ? 'mcp-server' : 'mcp-tool';
        const grantId = scope === 'mcp-server'
          ? request.mcp.serverId
          : `${request.mcp.serverId}::${request.mcp.toolName}`;
        this.rememberCustomGrant({
          sessionKey: request.sessionKey,
          grantType: scope,
          grantId,
          grant: { serverId: request.mcp.serverId, toolName: request.mcp.toolName }
        });
      } else {
        const rootPath = result.rootPath || request.suggestedRoot || path.parse(decision.targetPath).root;
        this.rememberGrant({
          sessionKey: request.sessionKey,
          rootPath,
          access: decision.requiredAccess === 'write' ? 'write' : 'read'
        });
      }
    }

    pending.resolve({
      ...pending.decision,
      allowed: true,
      code: rememberRun ? 'run_grant' : rememberSession ? 'session_grant' : 'user_confirmed'
    });
    this.notifyPendingChanged();
    return { ok: true, approved: true };
  }

  cancelAll(reason = '应用退出') {
   this.runGrants.clear();
   return this.rejectPendingWhere(() => true, reason);
  }
}

module.exports = {
  PermissionService,
  PermissionError,
  canonicalPath,
  isInside,
  OPERATION_ACCESS
};

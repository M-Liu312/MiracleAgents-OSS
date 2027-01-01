'use strict';

const { verifyWorkspace, workspaceTarget } = require('../services/project-workspace');
const os = require('node:os');

const MAX_OBSERVATION_CHARS = 20000;
const FILE_ACTIONS = new Set(['fs.list', 'fs.read', 'fs.search', 'fs.write', 'fs.mkdir']);
const READ_ONLY_ACTIONS = new Set(['fs.list', 'fs.read', 'fs.search', 'user.ask']);
const SUPPORTED_ACTIONS = new Set([...FILE_ACTIONS, 'shell.exec', 'mcp.call', 'user.ask']);
const TERMINAL_ERROR_CODES = new Set([
  'outside_sandbox',
  'protected_app_data',
  'protected_credentials',
  'operation_not_enabled',
  'confirmation_timeout',
  'invalid_path',
  'invalid_command',
  'revision_text_only',
  'revision_scope',
  'revision_read_required',
  'revision_conflict',
  'commands_disabled',
  'CHECKPOINT_WRITE_FAILED',
  'policy_changed',
  'user_denied'
]);

function isRejectedAction(code) {
  return typeof code === 'string' && (TERMINAL_ERROR_CODES.has(code) || code === 'write_conflict'
    || code.startsWith('workspace_') || code.startsWith('protected_')
    || (code.startsWith('mcp_') && code.includes('denied')));
}

function clipText(text, max = MAX_OBSERVATION_CHARS) {
  const value = String(text ?? '');
  if (value.length <= max) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, max)}\n\n...[内容过长，已截断；请缩小范围]`,
    truncated: true
  };
}

function normalizeTeamQuestion(args) {
  if (typeof args?.agentId !== 'string' || !args.agentId.trim() ||
      typeof args.question !== 'string' || !args.question.trim() || args.question.length > 1600 ||
      Object.keys(args).length !== 2) return null;
  return { agentId: args.agentId.trim(), question: args.question.trim() };
}

function extractToolAction(modelOutput, { allowTeamAsk = false, allowSkillRead = false } = {}) {
 if (typeof modelOutput !== 'string') return null;
 const raw = modelOutput.trim();
 const open = '<<<MA_TOOL_CALL';
 const close = 'MA_TOOL_CALL_END>>>';
 //只接受独立的协议消息，不从示例、历史引用或 Markdown 中搜索可执行动作。
 if (!raw.startsWith(open)) return null;
 const invalid = reason => ({ action: null, args: {}, invalid: reason });
 if (!raw.endsWith(close)) return invalid('工具调用缺少结束标记，或包含多余正文。');
 const body = raw.slice(open.length, -close.length).trim();
 let parsed;
 try {
 parsed = JSON.parse(body);
 } catch {
 return invalid('每次只允许一个完整的 JSON 工具请求。');
 }
 const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
 if (!isObject(parsed) || typeof parsed.action !== 'string' || !isObject(parsed.args)) {
 return invalid('工具调用必须包含字符串 action 和对象 args。');
 }
 if (Object.keys(parsed).some(key => key !== 'action' && key !== 'args')) {
 return invalid('工具调用只允许 action 和 args 两个顶层字段。');
 }
 const { action, args } = parsed;
 if (allowSkillRead && (action === 'skill.read' || action === 'skill.list')) {
   if (!Number.isSafeInteger(args.skill) || args.skill < 1 ||
       (args.path !== undefined && (typeof args.path !== 'string' || !args.path || args.path.length > 512)) ||
       (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) ||
       Object.keys(args).some(key => !['skill', 'path', 'offset'].includes(key))) {
     return invalid('需要技能编号 skill，可选包内相对路径 path 和续读位置 offset。');
   }
   return { action, args, invalid: null };
 }
 if (action === 'team.depend' && allowTeamAsk) {
   const { steps } = args;
   if (Object.keys(args).length !== 1 || !Array.isArray(steps) || !steps.length
       || !steps.every(n => Number.isSafeInteger(n) && n > 0) || new Set(steps).size !== steps.length) {
     return { action, args: {}, invalid: '请用 steps 指定不重复的正整数步骤编号。' };
   }
   return { action, args: { steps }, invalid: null };
 }
 if (action === 'team.delegate' && allowTeamAsk) {
   const { agentId, task, review } = args;
   if (Object.keys(args).length !== 3 || ![agentId, task, review].every(value => typeof value === 'string' && value.trim())
       || task.length > 1600 || review.length > 800) {
     return { action, args: {}, invalid: '子任务需要成员 agentId、1600 字以内的任务 task 和 800 字以内的验收要求 review。' };
   }
   return { action, args: { agentId: agentId.trim(), task: task.trim(), review: review.trim() }, invalid: null };
 }
 if (action === 'team.ask' && allowTeamAsk) {
   const question = normalizeTeamQuestion(args);
   if (!question) return invalid('请提供成员 agentId 和 1600 字以内的具体问题 question。');
   return { action, args: question, invalid: null };
 }
 if (!SUPPORTED_ACTIONS.has(action)) return invalid('不支持的工具动作。');
 if (FILE_ACTIONS.has(action) && typeof args.path !== 'string') return invalid('文件操作需要字符串 path。');
 if (action === 'shell.exec') {
 if (typeof args.command !== 'string' || (args.cwd !== undefined && typeof args.cwd !== 'string')) {
 return invalid('命令和工作目录必须是字符串。');
 }
 if (args.timeoutMs !== undefined && (!Number.isSafeInteger(args.timeoutMs) || args.timeoutMs <=0)) {
 return invalid('timeoutMs 必须是正整数。');
 }
 }
 if (action === 'mcp.call' && (typeof args.server !== 'string' || typeof args.tool !== 'string' || (args.arguments !== undefined && !isObject(args.arguments)))) {
 return invalid('MCP需要字符串 server、tool 和对象 arguments。');
 }
 return normalizeToolAction({ action, args }, { allowTeamAsk });
}

function normalizeToolAction(input = {}, { allowTeamAsk = false, allowFreeText = false } = {}) {
  const action = String(input.action || '').trim();
  const args = input.args && typeof input.args === 'object' ? input.args : {};

  if (!SUPPORTED_ACTIONS.has(action)) {
    return { action: null, args, invalid: `不支持的工具动作：${action || '(空)'}` };
  }

  if (action === 'user.ask') {
    const scoped = Object.hasOwn(args, 'subject');
    const subject = typeof args.subject === 'string' ? args.subject.trim().normalize('NFC') : '';
    if (scoped && (!allowTeamAsk || !subject || subject.length > 80 ||
        /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(args.subject))) {
      return { action, args: {}, invalid: 'subject 仅用于团队提问，请填写 1 至 80 字的单行对象名称。' };
    }
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    const options = Array.isArray(args.options) ? args.options.map(value => typeof value === 'string' ? value.trim() : '') : [];
    if (!question || question.length > 400 || (options.length < 2 && !(allowFreeText && !options.length)) || options.length > 5 ||
        options.some(value => !value || value.length > 160) || new Set(options).size !== options.length ||
        Object.keys(args).length !== (scoped ? 3 : 2)) {
      return { action, args: {}, invalid: 'user.ask 需要 400 字以内的问题和 2 至 5 个不同的选项，每项最多 160 字。' };
    }
    return { action, args: { ...(scoped && { subject }), question, options }, invalid: null };
  }

  if (FILE_ACTIONS.has(action)) {
    const targetPath = String(args.path || args.targetPath || args.dir || '').trim();
    if (!targetPath) return { action, args: { ...args, path: '' }, invalid: '缺少 path 参数。' };
    if (action === 'fs.search') {
      if (Object.keys(args).some(key => !['path', 'query'].includes(key)) ||
        (args.query !== undefined && (typeof args.query !== 'string' || !args.query.trim()
          || args.query.length > 256 || /[\r\n\0]/.test(args.query)))) {
        return { action, args: {}, invalid: 'fs.search 需要 path，可选 query 为 256 字以内的单行文本。' };
      }
      return { action, args: { path: targetPath, query: args.query }, invalid: null };
    }
    if (action === 'fs.write' && typeof args.content !== 'string') {
      return { action, args: { ...args, path: targetPath }, invalid: 'fs.write 需要字符串 content 参数。' };
    }
    return { action, args: { ...args, path: targetPath }, invalid: null };
  }

  if (action === 'shell.exec') {
    const command = String(args.command || '').trim();
    if (!command) return { action, args, invalid: 'shell.exec 需要 command 参数。' };
    return {
      action,
      args: {
        command,
        cwd: args.cwd ? String(args.cwd) : '',
        timeoutMs: Number(args.timeoutMs) || undefined
      },
      invalid: null
    };
  }

  if (action === 'mcp.call') {
    const server = String(args.server || args.serverId || '').trim();
    const tool = String(args.tool || args.toolName || '').trim();
    if (!server || !tool) return { action, args, invalid: 'mcp.call 需要 server 和 tool 参数。' };
    return {
      action,
      args: {
        server,
        tool,
        arguments: args.arguments && typeof args.arguments === 'object' ? args.arguments : {}
      },
      invalid: null
    };
  }

  return { action, args, invalid: '无效工具调用。' };
}

function describeFileRoots(fileTools) {
  const roots = fileTools?.permissions?.roots?.() || [];
  if (!roots.length) return '- 当前没有可用目录。';
  return roots.slice().sort((a, b) => String(a.path).localeCompare(String(b.path))).map(root => {
    const access = root.access === 'write' ? '读写' : '只读';
    const builtin = root.builtin ? '（应用沙箱，默认可读写）' : '';
    return `- ${root.name} [${access}]${builtin}: ${root.path}`;
  }).join('\n');
}

function describeMcpTools(mcpManager) {
  const tools = mcpManager?.tools?.() || [];
  if (!tools.length) return '';
  const lines = tools.slice()
    .sort((a, b) => String(a.serverName).localeCompare(String(b.serverName)) || String(a.name).localeCompare(String(b.name)))
    .slice(0, 80)
    .map(tool => {
      const flags = [
        tool.readOnlyHint ? '只读' : null,
        tool.destructive ? '可能变更' : null
      ].filter(Boolean).join('/');
      return `- ${tool.serverName} / ${tool.name}${flags ? ` [${flags}]` : ''}: ${String(tool.description || '').slice(0, 160)}`;
    });
  return [
    'MCP 工具通过 mcp.call 调用，参数为 {"server":"服务名或ID","tool":"工具名","arguments":{...}}：',
    ...lines
  ].join('\n');
}

function describeToolContext(options = {}) {
  const normalized = options && (options.permissions || typeof options.listDirectory === 'function')
    ? { fileTools: options }
    : options;
  const {
    fileTools = null,
    commandTools = null,
    mcpManager = null,
    workspace = null,
    allowedActions = null,
    environment = null
  } = normalized;
  const enabled = action => (!allowedActions || allowedActions.has(action))
    && (workspace?.access !== 'read' || READ_ONLY_ACTIONS.has(action) || action === 'mcp.call');
  const fileToolLines = [];
  const homeDir = environment?.homeDir
    || fileTools?.permissions?.homeDir
    || os.homedir();
  const defaultCwd = workspace?.path || environment?.defaultCwd
    || commandTools?.sandboxDir
    || fileTools?.permissions?.sandboxDir
    || '';
  const platform = environment?.platform || process.platform;

  if (enabled('fs.list')) fileToolLines.push('- fs.list：列出目录。');
  if (enabled('fs.read')) fileToolLines.push('- fs.read：读取 2MB 内文本。');
  if (fileTools?.search && enabled('fs.search')) {
    fileToolLines.push('- fs.search：优先用 {"path":"目录或文件","query":"原文"} 搜索常见源码和文档，区分大小写。省略 query 列文件。跳过隐藏项、依赖和构建目录，结果有限时缩小范围。');
  }
  if (enabled('fs.write')) fileToolLines.push('- fs.write：写入文本（单次不超过 2MB）。');
  if (enabled('fs.mkdir')) fileToolLines.push('- fs.mkdir：创建目录。');

  const sections = [
    '调用工具时只输出一个完整调用块，块外禁止任何文字或 Markdown。普通 JSON 和代码示例不会执行：',
    '<<<MA_TOOL_CALL',
    '{"action":"fs.read","args":{"path":"绝对路径"}}',
    'MA_TOOL_CALL_END>>>'
  ];

  if (enabled('user.ask') && fileTools?.permissions?.askUser) {
    sections.push('- user.ask：仅当关键偏好无法查明且影响下一步时，用弹窗提问，避免在正文要求选择。参数 {"question":"问题","options":["推荐方案","另一个方案"]}，提供 2–5 项，首项推荐。不要索取密码、密钥或操作授权，回答不能代替权限审批。');
  }
  if (fileToolLines.length) {
    sections.push('', '文件工具：', ...fileToolLines);
  }

  if (commandTools && enabled('shell.exec')) {
    sections.push(
      '',
      '本机命令：',
      '- shell.exec：{"command":"命令","cwd":"授权工作目录，可省略","timeoutMs":120000}。',
      ...(commandTools.permissions?.store?.get?.()?.level === 'auto'
        ? ['- 自动模式下可用内置只读查询，例如 ls src、head -n 40 README.md、tail -n 20 logs/app.txt、npm pkg get scripts。仅支持当前目录内的相对路径。']
        : []),
      '- 命令以当前用户权限运行；删除、发布、强制推送、远程脚本等高风险命令必须由用户逐次确认，不能要求用户绕过确认。'
    );
  }

  sections.push(
    '',
    '工具可用性以当前模式和用户授权为准，仍须通过权限确认。未获工具结果不得声称已完成。',
    '禁止删除文件、执行未列出的系统管理操作或读取密钥目录。根据工具结果继续，最终答复不含调用块。',
    '',
    '运行环境（路径以此为准，禁止猜测用户名）：',
    `- 平台：${platform}`
  );
  if (!workspace) sections.push(`- 当前用户主目录：${homeDir}`);
  if (defaultCwd && (!workspace || enabled('shell.exec'))) {
    sections.push(`- shell.exec 默认工作目录：${defaultCwd}`);
  }
  if (fileToolLines.length) {
    sections.push(
      '- 有明确的文件短路径时优先使用短路径，否则使用下列绝对路径。目录不存在时先列出已知父目录，不要猜测用户名。',
      workspace
        ? `- 可访问根目录：${workspace.path}（${workspace.access === 'write' ? '可读写' : '只读'}）。相对路径以此目录为基准，所有操作限定在项目内。`
        : `- 可访问根目录：\n${describeFileRoots(fileTools)}`
    );
  }
  const mcpDescription = enabled('mcp.call') ? describeMcpTools(mcpManager) : '';
  if (mcpDescription) sections.push('', 'MCP / 浏览器工具：', mcpDescription);
  return sections.join('\n');
}

function formatToolObservation(action, result) {
  const payload = { ok: Boolean(result?.ok), action, ...result };
  if (action === 'team.ask' && !payload.ok && !payload.terminal && payload.code === 'OUTPUT_EXHAUSTED') {
    return ['【工具执行结果】', JSON.stringify(payload),
      '不要重复提问或声称已获确认。依据已有材料继续，缺少关键依据时明确列为待确认事项。'].join('\n');
  }
  for (const key of ['content', 'stdout', 'stderr', 'text']) {
    if (typeof payload[key] === 'string') {
      const clipped = clipText(payload[key]);
      payload[key] = clipped.text;
      payload[`${key}Truncated`] = clipped.truncated;
    }
  }
  return [
    '【工具执行结果】',
    JSON.stringify(payload, null, 2),
    payload.ok
      ? '请基于结果继续；如果已经完成，直接输出最终答复。'
      : `工具未成功执行（${payload.code || 'error'}）。${payload.terminal ? '不要重复请求同一被拒绝或受保护操作；请向用户说明需要调整授权或任务。' : '可以修正参数后重试一次；若仍失败，请说明阻碍。'}`
  ].join('\n');
}

class AgentToolRunner {
  constructor({
    fileTools = null,
    commandTools = null,
    mcpManager = null,
    workspace = null,
    allowedActions = null,
    environment = null
  } = {}) {
    this.workspace = workspace;
    this.fileTools = fileTools;
    this.commandTools = commandTools;
    this.mcpManager = mcpManager;
    this.allowedActions = allowedActions ? new Set(allowedActions) : null;
    this.environment = environment;
  }

  describeContext() {
    return describeToolContext({
      workspace: this.workspace,
      fileTools: this.fileTools,
      commandTools: this.commandTools,
      mcpManager: this.mcpManager,
      allowedActions: this.allowedActions,
      environment: this.environment
    });
  }

  async execute(actionInput, context = {}, signal) {
    const toolAction = normalizeToolAction(actionInput, { allowTeamAsk: Boolean(context.teamQuestion),
      allowFreeText: !!(context.codex && actionInput.presentation) });
    const { action, args, invalid } = toolAction;
    if (invalid) {
      return { ok: false, code: 'invalid_tool_call', error: invalid, terminal: true };
    }
    if (this.allowedActions && !this.allowedActions.has(action)) {
      return {
        ok: false,
        code: 'operation_not_enabled',
        error: '当前对话模式未开放该工具；写入、命令和 MCP 操作请切换到 Craft 模式。',
        terminal: true
      };
    }

    try {
      if (action === 'user.ask') {
        if (!this.fileTools?.permissions?.askUser) return unavailable('提问功能未启用。');
        return await this.fileTools.permissions.askUser(args, context.codex
          ? { ...context, presentation: actionInput.presentation } : context, signal);
      }
      if (this.workspace) {
        const permissions = this.fileTools?.permissions || this.commandTools?.permissions;
        context = { ...context, workspace: this.workspace, signal };
        if (FILE_ACTIONS.has(action)) {
          args.path = await workspaceTarget(this.workspace, permissions, args.path, !READ_ONLY_ACTIONS.has(action), signal);
        } else if (action === 'shell.exec') {
          args.cwd = await workspaceTarget(this.workspace, permissions, args.cwd || '.', true, signal);
        } else {
          await verifyWorkspace(this.workspace, permissions, signal);
        }
      }
      if (context.allowResolved && !context.allowResolved(action, args)) {
        return { ok: false, terminal: true, code: 'operation_not_enabled', error: '恢复时只能执行未完成的验收操作。' };
      }
      let result;

      if (FILE_ACTIONS.has(action)) {
        if (!this.fileTools) return unavailable('文件工具未启用。');
        if (action === 'fs.list') {
          result = await this.fileTools.listDirectory(args.path, context);
          result = {
            ...result,
            items: (result.items || []).slice(0, 200).map(item => ({
              name: item.name,
              path: item.path,
              type: item.isDirectory ? 'directory' : 'file',
              size: item.size,
              updatedAt: item.updatedAt
            }))
          };
        } else if (action === 'fs.search') {
          if (!this.fileTools.search) return unavailable('文件搜索未启用。');
          result = await this.fileTools.search(args.path, args.query, { ...context, signal });
        } else if (action === 'fs.read') {
          result = await this.fileTools.readText(args.path, context);
        } else if (action === 'fs.write') {
          result = await this.fileTools.writeText(args.path, args.content, context);
        } else if (action === 'fs.mkdir') {
          result = await this.fileTools.createDirectory(args.path, context);
        }
      } else if (action === 'shell.exec') {
        if (!this.commandTools) return unavailable('命令执行工具未启用。');
        result = await this.commandTools.execute(args, context, signal);
      } else if (action === 'mcp.call') {
        if (!this.mcpManager) return unavailable('MCP 工具未启用。');
        result = await this.mcpManager.callTool(args.server, args.tool, args.arguments, context, signal);
      }

      return { ...result, ok: result?.ok !== false };
    } catch (error) {
      const code = error?.code || error?.decision?.code || 'tool_execution_failed';
      let message = error?.message || '工具执行失败。';
      if (code === 'ENOENT') {
        if (FILE_ACTIONS.has(action)) {
          message = `路径不存在或无法访问：${args.path || '(未提供路径)'}。请从已授权根目录或已知父目录列出真实条目，不要猜测用户名、随机目录名或盘符路径。原始错误：${message}`;
        } else if (action === 'shell.exec') {
          message = `命令进程启动失败（ENOENT），通常是命令不存在、shell 不可用或工作目录不存在。请先使用绝对路径或简单命令确认环境；当前 cwd=${args.cwd || this.commandTools?.sandboxDir || process.cwd()}。原始错误：${message}`;
        }
      }
      return {
        ok: false,
        code,
        error: message,
        ...(typeof error.cleanupConfirmed === 'boolean' && { cleanupConfirmed: error.cleanupConfirmed }),
        path: FILE_ACTIONS.has(action) ? args.path : undefined,
        terminal: isRejectedAction(code)
      };
    }
  }
}

function unavailable(error) {
  return { ok: false, code: 'tools_unavailable', error, terminal: true };
}

module.exports = {
  AgentToolRunner,
  isRejectedAction,
  MAX_OBSERVATION_CHARS,
  SUPPORTED_ACTIONS,
  FILE_ACTIONS,
  READ_ONLY_ACTIONS,
  describeToolContext,
  describeMcpTools,
  extractToolAction,
  formatToolObservation,
  normalizeTeamQuestion,
  normalizeToolAction
};

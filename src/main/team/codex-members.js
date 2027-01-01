'use strict';

const path = require('node:path');
const { normalizeFolderPath } = require('../permissions/permission-store');
const codex = require('../adapters/codex-native');
const { createMeteredModelClient } = require('../services/model-meter');
const { extractToolAction } = require('../permissions/agent-tool-runner');

const isCodex = config => config.providerId === codex.PROVIDER;

function memberError(name, message, code = 'CODEX_MEMBER_UNAVAILABLE') {
  return Object.assign(new Error(`成员「${name}」的 codex 请求未完成。${message}`), { code });
}

// 每项任务只读取一次目录。各次物理请求仍由适配器在发送正文前核对账号、模型和档位。
function createCodexMembers(client, usageStore) {
  const metered = createMeteredModelClient({ usageStore, streamImpl: client.streamChat }).streamChat;
  async function prepare(agents, configs, runCostLimit, signal) {
    const native = agents.filter(agent => isCodex(configs.get(agent.id)));
    if (!native.length) return;
    const budget = usageStore?.getBudget?.();
    if (runCostLimit || (budget?.enabled && budget.hardStop && (budget.monthlyCostLimit || budget.monthlyTokenLimit))) {
      throw memberError(native[0].name, '原生账号未定价，无法保证费用或 Token 硬上限，未派发任务。', 'MODEL_BUDGET_EXCEEDED');
    }
    let catalog;
    try {
      catalog = await client.teamCatalog(signal);
    } catch (error) {
      signal?.throwIfAborted();
      throw memberError(native[0].name, error.message);
    }
    signal?.throwIfAborted();
    if (!catalog?.accountScope) throw memberError(native[0].name, '无法核实登录账号。');
    for (const agent of native) {
      const config = configs.get(agent.id);
      const model = catalog.models.find(item => item.id === config.model);
      if (!model) throw memberError(agent.name, `账号未列出模型「${config.model}」，请在成员设置中重选。`);
      if (config.requestedReasoningEffort && !model.effortOptions?.includes(config.requestedReasoningEffort)) {
        throw memberError(agent.name, '所选推理强度已不可用，请重新选择。');
      }
      if (model.effortOptions?.includes(model.defaultReasoningEffort)) {
        config.requestedReasoningEffort ??= model.defaultReasoningEffort;
      }
      for (const key of ['contextWindow', 'maxOutputTokens', 'maxInputTokens']) {
        if (Number.isSafeInteger(model[key]) && model[key] > 0) config[key] = model[key];
      }
      config.accountScope = catalog.accountScope;
      config.memberName = agent.name;
    }
  }

  async function chat(config, payload, handlers = {}) {
    if (!config.accountScope) throw memberError(config.memberName, '未确认执行账号。');
    const timeout = AbortSignal.timeout(payload.timeoutMs);
    const signal = payload.signal ? AbortSignal.any([payload.signal, timeout]) : timeout;
    try {
      signal.throwIfAborted();
      const result = await metered(config, { ...payload, signal }, handlers);
      signal.throwIfAborted();
      if (extractToolAction(result.content, { allowTeamAsk: true })) {
        throw new Error('正文中的工具请求未执行。');
      }
      return result;
    } catch (error) {
      payload.signal?.throwIfAborted();
      if (timeout.aborted) throw memberError(config.memberName, '请求超时，已停止。');
      throw memberError(config.memberName, error.message, error.code);
    }
  }
  return { prepare, chat };
}

// 规划和执行共用项目能力。未绑定项目时不能继承 API 成员的全局目录。
function projectAccess(runner, permissions, manual) {
  const writable = manual && runner?.workspace?.access === 'write' && Boolean(permissions);
  return {
    write: writable && runner.fileTools?.permissions === permissions,
    command: writable && permissions.store?.get?.().commandAccess !== 'deny'
      && runner.commandTools?.permissions === permissions
      && (!runner.fileTools || runner.fileTools.permissions === permissions)
  };
}

function memberTools(runner, { workspace, askUser, consult, access, revision, rework, spec, recovered = [] } = {}) {
  const actions = [];
  const project = runner && workspace;
  const remaining = new Set(spec?.files.map(normalizeFolderPath));
  for (const file of recovered) remaining.delete(normalizeFolderPath(file.path));
  const write = project && access?.write && (!(revision || rework || recovered.length) || remaining.size);
  const command = project && access?.command && !revision && (!(rework || recovered.length) || spec?.checks.length);
  if (project) actions.push(...(revision ? ['fs.read'] : ['fs.list', 'fs.search', 'fs.read']));
  if (write) actions.push('fs.write');
  if (write && !revision && !rework && !recovered.length) actions.push('fs.mkdir');
  if (command) actions.push('shell.exec');
  if (runner && askUser) actions.push('user.ask');
  if (runner && consult) actions.push('team.ask');
  return {
    actions,
    // 再次核对已解析的真实目标，不能借助项目内部的链接覆盖已复用文件。
    allowResolved: !recovered.length ? undefined : (action, args) => {
      if (action === 'fs.write') return remaining.has(normalizeFolderPath(args.path));
      if (action === 'shell.exec') return spec?.checks.some(check =>
        check.command === args.command && normalizeFolderPath(check.cwd) === normalizeFolderPath(args.cwd));
      return actions.includes(action);
    },
    context: [
      '只使用已声明的工具。请勿在正文中输出工具请求或虚构执行结果。',
      project && '路径相对于已绑定项目根目录。使用 project_read 读取文件。',
      !write && !command && (recovered.length ? '本次只读核对，不得写入文件或执行命令。'
        : '本次只能交付文字，不得运行命令、写入文件或声称已经修改项目。'),
      write && '修改已有文件前必须完整读取。使用 project_write 提交完整内容，审批通过并写入后用 project_read 回读核对。',
      command && '使用 project_command 在指定目录执行验收命令，根目录填 .。不得用命令绕过文件审批。',
      revision?.instructions?.replaceAll('fs.read', 'project_read').replaceAll('fs.write', 'project_write'),
      runner && askUser && '关键业务偏好缺失时可使用 project_ask 询问用户。'
    ].filter(Boolean).join('\n'),
    payload(invokeTool) {
      if (!actions.length) return {};
      return { teamActions: actions, invokeTool(action, signal) {
        if (!actions.includes(action.action)) throw new Error('当前 codex 成员不能调用此工具。');
        // 在验收和返工前统一路径表示。执行时仍由 workspaceTarget 复核目录及链接。
        const field = action.action === 'shell.exec' ? 'cwd' : action.action.startsWith('fs.') ? 'path' : null;
        if (field && action.args[field]) {
          const target = path.resolve(workspace.path, action.args[field]);
          return invokeTool({ ...action, args: { ...action.args, [field]: target } }, signal);
        }
        return invokeTool(action, signal);
      } };
    }
  };
}

module.exports = { isCodex, createCodexMembers, projectAccess, memberTools };

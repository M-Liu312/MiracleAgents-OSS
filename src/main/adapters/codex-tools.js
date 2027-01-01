'use strict';

const { normalizeToolAction, normalizeTeamQuestion, formatToolObservation } = require('../permissions/agent-tool-runner');
const { LONG_TASK_POLICY } = require('../services/tool-round-budget');

const definitions = [
  ['project_list', 'fs.list', '列出项目目录，根目录用 .', ['path']],
  ['project_search', 'fs.search', '在指定目录中查找匹配文件或文本', ['path', 'query']],
  ['project_read', 'fs.read', '读取项目文本文件。覆盖已有文件前必须完整读取。', ['path']],
  ['project_write', 'fs.write', '新建或更新 UTF-8 文件。content 必须是修改后的完整内容。', ['path', 'content']],
  ['project_mkdir', 'fs.mkdir', '新建项目目录', ['path']],
  ['project_command', 'shell.exec', '在项目目录运行一条系统命令。cwd 为项目相对路径，根目录用 .', ['command', 'cwd']]
];
const actions = [...definitions.map(([, action]) => action), 'user.ask'];
const specs = definitions.map(([name, , description, fields]) => ({
  type: 'function', name, description,
  inputSchema: { type: 'object', additionalProperties: false, required: fields,
    properties: Object.fromEntries(fields.map(field => [field, { type: 'string' }])) }
}));
specs.push({
  type: 'function', name: 'project_ask',
  description: '需要用户决定关键偏好时提问。首选项放在第一项。不得询问密码、令牌或索取操作授权。',
  inputSchema: { type: 'object', additionalProperties: false, required: ['question', 'options'],
    properties: { question: { type: 'string', maxLength: 400 },
      options: { type: 'array', minItems: 2, maxItems: 5, items: { type: 'string', maxLength: 160 } } } }
});

const teamAsk = {
  type: 'function', name: 'team_ask', description: '向本群其他成员咨询一个专业问题，只发送必要信息。',
  inputSchema: { type: 'object', additionalProperties: false, required: ['agentId', 'question'],
    properties: { agentId: { type: 'string' }, question: { type: 'string', maxLength: 1600 } } }
};

function teamSpecs(allowed) {
  const tools = specs.filter((_, index) => allowed.includes(actions[index]));
  if (allowed.includes('team.ask')) tools.push(teamAsk);
  return tools;
}

const singleLine = value => typeof value === 'string' && value.trim()
  && !/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(value);

function questionAction(args, presentation) {
  if (!singleLine(args?.question) || !Array.isArray(args.options) || !args.options.every(singleLine)
      || /(?:密码|口令|验证码|密钥|私钥|助记词|password|passphrase|api[ _-]?key|access[ _-]?token)/i.test(args.question)) {
    throw new Error('codex 提问内容无效或涉及敏感凭据，已停止。');
  }
  const parsed = normalizeToolAction({ action: 'user.ask', args }, { allowFreeText: !!presentation });
  if (parsed.invalid) throw new Error(parsed.invalid);
  return { ...parsed, presentation };
}

function inputQuestions(data) {
  const items = data.questions;
  if (data.isBlocking === false || !Array.isArray(items) || !items.length || items.length > 3
      || new Set(items.map(q => q?.id)).size !== items.length) throw new Error('codex 提问请求不符合约束。');
  return items.map(q => {
    if (!singleLine(q?.id) || q.id.length > 128 || q.isSecret !== false
        || !(q.options === null || Array.isArray(q.options))) throw new Error('codex 提问格式无效或要求秘密输入。');
    const options = q.options || [];
    const tool = questionAction({ question: q.question, options: options.map(item => item.label) }, {
      descriptions: options.map(item => singleLine(item.description) ? item.description.slice(0, 240) : ''),
      allowOther: !options.length || q.isOther === true
    });
    return { id: q.id, tool };
  });
}

function parseCall(data, team) {
  if (team && data.tool === teamAsk.name && data.namespace == null) {
    const args = normalizeTeamQuestion(data.arguments);
    if (!args) {
      const input = data.arguments;
      if (typeof input?.question === 'string' && input.question.length > 1600
          && typeof input.agentId === 'string' && input.agentId.trim() && Object.keys(input).length === 2) {
        return { action: 'team.ask', invalid: '咨询未发送。请将问题精简到 1600 字符以内。已安排的复核会在交付后自动进行。' };
      }
      throw new Error('codex 成员咨询参数无效。');
    }
    return { action: 'team.ask', args };
  }
  if (data.tool === 'project_ask' && data.namespace == null) return questionAction(data.arguments);
  const definition = definitions.find(([name]) => name === data.tool);
  if (!definition || data.namespace != null) throw new Error('codex 请求了未开放的工具。');
  const [, action, , fields] = definition;
  const args = data.arguments;
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length !== fields.length
      || fields.some(key => typeof args[key] !== 'string' || args[key].includes('\0')
        || (key !== 'content' && !singleLine(args[key])))) {
    throw new Error('codex 工具参数不符合当前项目的约束。');
  }
  const parsed = normalizeToolAction({ action, args });
  if (parsed.invalid) throw new Error(parsed.invalid);
  return parsed;
}

// 模型可以同时派发多个调用。按接收顺序执行，确保一次拒绝或中断会取消尚未开始的操作。
function createToolQueue(invoke, respond, stop, teamActions) {
  const controller = new AbortController();
  const seen = new Set();
  const requests = new Map();
  let queue = Promise.resolve();
  let pending = 0;
  return {
    get pending() { return pending; },
    awaiting(id) { return requests.get(id) === true; },
    close() {
      controller.abort();
      return queue;
    },
    add(id, params, input = false) {
      const callId = input ? params.itemId : params.callId;
      if (!(Number.isSafeInteger(id) || (typeof id === 'string' && id.trim()))
          || typeof callId !== 'string' || !callId.trim() || seen.has(callId) || requests.has(id)) {
        throw new Error('codex 工具调用标识缺失或重复，已停止执行。');
      }
      if (seen.size >= LONG_TASK_POLICY.maxToolRounds) {
        throw Object.assign(new Error('工具执行已达到任务上限。'), { code: 'TOOL_ROUND_LIMIT' });
      }
      const questions = input ? inputQuestions(params) : null;
      const tool = input ? null : parseCall(params, teamActions);
      if (teamActions && !teamActions.includes(input ? 'user.ask' : tool.action)) {
        throw new Error('codex 请求了本步骤未开放的团队工具。');
      }
      seen.add(callId);
      requests.set(id, true);
      pending++;
      queue = queue.then(async () => {
        if (controller.signal.aborted) return;
        let reply;
        if (questions) {
          const answers = Object.create(null);
          for (const item of questions) {
            controller.signal.throwIfAborted();
            const result = await invoke(item.tool, controller.signal);
            if (!result.ok || !result.answer) throw new Error('未收到用户回答，已停止。');
            answers[item.id] = { answers: [result.answer] };
          }
          reply = { answers };
        } else {
          const result = tool.invalid ? { ok: false, code: 'invalid_question', error: tool.invalid }
            : await invoke(tool, controller.signal);
          reply = { success: result.ok === true,
            contentItems: [{ type: 'inputText', text: formatToolObservation(tool.action, result) }] };
        }
        if (controller.signal.aborted) return;
        pending--;
        requests.set(id, false);
        respond(id, reply);
      }).catch(stop);
    }
  };
}

module.exports = { actions, specs, teamSpecs, createToolQueue };

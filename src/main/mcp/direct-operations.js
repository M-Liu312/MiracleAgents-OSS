'use strict';

function fault(code, message) {
 return Object.assign(new Error(message), { code, terminal: true });
}

function invalid(message) {
 throw fault('mcp_invalid_arguments', message);
}

function record(value) {
 return value !== null && typeof value === 'object' && !Array.isArray(value)
 && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function stringField(key, value, max) {
 if (typeof value !== 'string' || !value.trim() || value.length > max ||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)) {
 invalid(`${key} 必须是非空字符串，最多 ${max} 个字符。`);
 }
 return value;
}

function id(key, value) {
 if (!/^[A-Za-z0-9_@.:-]+$/.test(stringField(key, value,160)) || ['.', '..'].includes(value)) invalid(`${key}不是有效的服务对象 ID。`);
 return value;
}

const text = (key, value) => stringField(key, value,900);
function pageSize(key, value) {
 if (!Number.isInteger(value) || value <1 || value >100) invalid(`${key} 必须是1 至100 的整数。`);
 return value;
}

function pageUrl(key, value) {
 stringField(key, value,1000);
 let url;
 try { url = new URL(value); } catch { invalid('浏览器地址不是有效 URL。'); }
 if (!/^https?:$/.test(url.protocol) || url.username || url.password ||/[\r\n\t]/.test(value)) {
 invalid('仅支持不含账号密码的 HTTP/HTTPS 地址。');
 }
 for (const name of url.searchParams.keys()) {
 if (/token|secret|passw|authorization|api[_-]?key|signature|cookie/i.test(name)) invalid('浏览器 URL 不得包含凭证参数。');
 }
 return url.href;
}

// Server-specific names are resolved against tools/list, never by fuzzy matching.
const profiles = {
 feishu: {
 listChats: {
 tools: ['im_v1_chat_list', 'feishu_list_chats'], required: {}, optional: { pageSize },
 build: (a, name) => name === 'im_v1_chat_list' ? { params: { page_size: a.pageSize ??20 } } : { pageSize: a.pageSize ??20 }
 },
 sendText: {
 tools: ['im_v1_message_create', 'feishu_send_text'], required: { chatId: id, text }, changes: true,
 build: (a, name) => name === 'im_v1_message_create' ? {
 params: { receive_id_type: 'chat_id' },
 data: { receive_id: a.chatId, msg_type: 'text', content: JSON.stringify({ text: a.text }) }
 } : a
 }
 },
 wechat: {
 listContacts: { tools: ['wechat_list_contacts', 'list_contacts'], required: {}, optional: { pageSize } },
 sendText: { tools: ['wechat_send_text', 'send_text'], required: { contactId: id, text }, changes: true }
 },
 browser: {
 snapshot: { tools: ['browser_snapshot'], required: {} },
 navigate: { tools: ['browser_navigate'], required: { url: pageUrl }, changes: true }
 },
 wps: {
 readDocument: { tools: ['wps_read_document', 'read_document'], required: { documentId: id } },
 appendText: { tools: ['wps_append_text', 'append_text'], required: { documentId: id, text }, changes: true }
 }
};

const PROVIDERS = Object.freeze(Object.keys(profiles));
const labels = { feishu: '飞书', wechat: '微信', browser: '浏览器', wps: 'WPS' };

function profile(provider) {
 if (!PROVIDERS.includes(provider)) throw fault('mcp_invalid_provider', '直连类型必须是 feishu、wechat、browser 或 wps。');
 return profiles[provider];
}

function normalizeDirect(input) {
 const provider = input.provider;
 if (provider == null || provider === '') {
 if (input.toolMap && Object.keys(input.toolMap).length) throw fault('mcp_invalid_config', '配置工具映射前请先选择直连类型。');
 return {};
 }
 const operations = profile(provider);
 const map = input.toolMap ?? {};
 if (!record(map)) throw fault('mcp_invalid_config', 'toolMap 必须是操作名到工具名的映射。');
 const toolMap = {};
 for (const [key, value] of Object.entries(map)) {
 if (!Object.hasOwn(operations, key) || typeof value !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(value)) {
 throw fault('mcp_invalid_config', '工具映射包含不支持的操作或无效工具名。');
 }
 toolMap[key] = value;
 }
 const timeoutMs = input.timeoutMs ??30000;
 if (!Number.isInteger(timeoutMs) || timeoutMs <1000 || timeoutMs >120000) {
 throw fault('mcp_invalid_config', '直连超时必须为1000 至120000 毫秒的整数。');
 }
 return { provider, toolMap, timeoutMs };
}

function catalog() {
 return PROVIDERS.map(provider => ({
 provider, label: labels[provider],
 operations: Object.entries(profile(provider)).map(([operation, spec]) => ({
 operation, tools: [...spec.tools], required: Object.keys(spec.required),
 optional: Object.keys(spec.optional || {}), changes: spec.changes === true
 }))
 }));
}

function resolveServer(servers, provider, serverId) {
 profile(provider);
 const matches = servers.filter(s => s.provider === provider && (serverId === undefined || s.id === serverId));
 if (!matches.length) throw fault('mcp_server_not_found', `未找到绑定「${labels[provider]}」的 MCP 服务，请先配置直连类型。`);
 if (matches.length >1) throw fault('mcp_server_ambiguous', `已配置多个「${labels[provider]}」服务，请指定 serverId。`);
 if (matches[0].enabled === false) throw fault('mcp_server_disabled', 'MCP 服务已停用，请先启用。');
 return matches[0];
}

function prepareOperation(server, operation, args = {}) {
 const operations = profile(server.provider);
 if (typeof operation !== 'string' || !Object.hasOwn(operations, operation)) {
 throw fault('mcp_operation_not_found', `该直连服务仅支持：${Object.keys(operations).join('、')}。`);
 }
 const spec = operations[operation];
 if (!record(args)) invalid('直连参数必须是 JSON 对象。');
 const fields = { ...spec.required, ...spec.optional };
 const normalized = {};
 for (const key of Object.keys(args)) {
 if (!Object.hasOwn(fields, key)) invalid(`不支持额外参数；可用字段：${Object.keys(fields).join('、') || '无'}。`);
 normalized[key] = fields[key](key, args[key]);
 }
 for (const key of Object.keys(spec.required)) {
 if (!Object.hasOwn(normalized, key)) invalid(`缺少必要参数：${key}。`);
 }
 const mapped = server.toolMap?.[operation];
 const candidates = mapped ? [mapped] : spec.tools;
 return {
 bind(tools) {
 const name = candidates.find(candidate => tools.some(t => t.name === candidate));
 if (!name) throw fault('mcp_tool_not_found', `服务未公布 ${operation} 对应工具（${candidates.join('/ ')}），请核对服务权限和映射。`);
 const tool = tools.find(t => t.name === name);
 const wireArgs = spec.build ? spec.build(normalized, name) : normalized;
 const schema = tool.inputSchema;
 if (schema && ((schema.type && schema.type !== 'object') ||
 (Array.isArray(schema.required) && schema.required.some(k => !Object.hasOwn(wireArgs, k))) ||
 (schema.additionalProperties === false && schema.properties && Object.keys(wireArgs).some(k => !Object.hasOwn(schema.properties, k))))) {
 throw fault('mcp_schema_mismatch', '工具参数契约与直连操作不兼容，请检查 MCP 服务版本和映射。');
 }
 return { tool, args: wireArgs, changes: spec.changes === true || Boolean(mapped), preview: JSON.stringify(normalized) };
 }
 };
}

function failure(error) {
 const code = error?.code || error?.decision?.code;
 if (typeof code === 'string' && (code.startsWith('mcp_') || ['user_denied', 'confirmation_timeout', 'commands_disabled'].includes(code))) {
 return { ok: false, code, error: error.message, terminal: true, isError: true, text: '' };
 }
 return { ok: false, code: 'mcp_connection_failed', error: 'MCP连接或调用失败，请检查本地服务命令、权限和连接状态。', terminal: true, isError: true, text: '' };
}

module.exports = { PROVIDERS, catalog, normalizeDirect, resolveServer, prepareOperation, fault, failure };

'use strict';

const path = require('node:path');

// 默认工作区没有项目相对路径解析器。仅为当前验收清单和已验证的上游产物提供短路径。
function workingFiles(root, files, writable = [], reviewOnly = false) {
  if (!root || !path.isAbsolute(root) || !Array.isArray(files)) return null;
  const aliases = new Map();
  const names = new Set();
  for (const file of files) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) continue;
    const relative = path.relative(root, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) continue;
    const alias = relative.split(path.sep).join('/');
    aliases.set(alias, file);
    names.add(path.basename(file).toLowerCase());
  }
  if (!aliases.size) return null;
  const list = JSON.stringify([...aliases.keys()].map(name => './' + name));
  const absoluteKey = value => process.platform === 'win32'
    ? value.replaceAll('/', '\\').replace(/^[a-z]:/, drive => drive.toUpperCase())
    : value;
  const paths = new Set([...aliases.values()].map(absoluteKey));
  const documents = new Map([...aliases].filter(([name, file]) => /\.md$/i.test(name) && writable.includes(file)));
  const instructions = ['本步骤文件短路径为 ' + list + '。fs.read、fs.write 的 path 优先直接使用这些相对路径，不要手写用户目录。权限和只读限制仍然适用。'];
  if (documents.size) {
    instructions.push('写入本步 Markdown 时优先使用以下独立调用块。路径必须是本步交付目标。正文按原文换行，不用 JSON 转义。写后仍须单独回读。未约定篇幅时建议每份约 3000 至 5000 字，优先覆盖所有验收项，避免大段重复。只交付文档时用回读验证，无需执行命令。',
      '<<<MA_TOOL_CALL',
      JSON.stringify({ action: 'fs.write', args: { path: './' + documents.keys().next().value } }),
      '<<<MA_DOCUMENT', '在此放入完整正文', 'MA_DOCUMENT_END>>>', 'MA_TOOL_CALL_END>>>',
      '回读后在交付摘要中按验收条件列出对应章节、编号和核实结果，便于复核。仅缺摘要证据时不重写已正确的文件。');
  }
  let remind = reviewOnly && documents.size === writable.length && documents.size > 0;
  if (remind) instructions.push('本次文档返工没有命令验收项。仅用 fs.read 核实文档，禁止调用 shell.exec。');
  return {
    instructions: instructions.join('\n'),
    parseDocument(text) {
      const raw = text.trim();
      if (!raw.startsWith('<<<MA_TOOL_CALL') || !raw.includes('\n<<<MA_DOCUMENT')) return null;
      const invalid = { action: null, args: {}, invalid: '文档块无效。只允许一个完整块和本步 Markdown 目标短路径。' };
      const block = /^<<<MA_TOOL_CALL\r?\n([^\r\n]+)\r?\n<<<MA_DOCUMENT\r?\n([\s\S]*)\r?\nMA_DOCUMENT_END>>>\r?\nMA_TOOL_CALL_END>>>$/.exec(raw);
      if (!block || !block[2].trim() || /<<<MA_(?:TOOL_CALL|DOCUMENT)|MA_(?:TOOL_CALL|DOCUMENT)_END>>>/.test(block[2])) return invalid;
      // 只接受一个路径字段，拒绝重复键、多动作或正文内嵌工具块。
      const header = /^\s*\{\s*"action"\s*:\s*"fs\.write"\s*,\s*"args"\s*:\s*\{\s*"path"\s*:\s*"\.\/([^"\\]+)"\s*\}\s*\}\s*$/.exec(block[1]);
      const file = header && documents.get(header[1]);
      if (!file) return invalid;
      return { action: 'fs.write', args: { path: file, content: block[2].replace(/\r$/, '') }, invalid: null };
    },
    resolve(tool) {
      if (remind && tool.action === 'shell.exec') {
        remind = false;
        return { action: null, args: {}, invalid: '本次返工不允许执行命令，未执行。请阅读文件核对并提交摘要。' };
      }
      if (!['fs.read', 'fs.write'].includes(tool.action) || tool.invalid) return tool;
      const target = tool.args.path;
      if (path.isAbsolute(target)) {
        if (!names.has(path.basename(target).toLowerCase()) || paths.has(absoluteKey(target))) return tool;
      } else {
        const alias = target.split(path.sep).join('/').replace(/^\.\//, '');
        const file = aliases.get(alias);
        if (file) return { action: tool.action, args: { ...tool.args, path: file } };
      }
      return { action: null, args: {}, invalid: '路径与本步骤文件不匹配，未访问。请核对短路径 ' + list };
    }
  };
}

module.exports = { workingFiles };

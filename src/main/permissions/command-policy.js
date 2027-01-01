'use strict';

const path = require('node:path');

const HIGH_RISK_PATTERNS = [
  /\b(rm|rmdir|del|erase|Remove-Item|Clear-Content)\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdiskpart\b/i,
  /\bmkfs\./i,
  /\breg\s+(delete|add)\b/i,
  /\bshutdown\b/i,
  /\btaskkill\b.*\/f/i,
  /\bgit\s+(push|clean|reset\s+--hard)\b/i,
  /\bpnpm\s+publish\b/i,
  /\bnpm\s+publish\b/i,
  /\byarn\s+publish\b/i,
  /\bcargo\s+publish\b/i,
  /\bcurl\b[^|]*\|\s*(sh|bash|pwsh|powershell)/i,
  /\bwget\b[^|]*\|\s*(sh|bash|pwsh|powershell)/i,
  /\bInvoke-Expression\b.*DownloadString/i,
  /\biex\s*\(\s*iwr/i
];

const NETWORK_MUTATION_PATTERNS = [
  /\b(npm|yarn|pnpm|pip|pip3|cargo|go)\s+(install|add|publish|download)\b/i,
  /\bgit\s+(clone|pull|push|fetch)\b/i,
  /\bcurl\b/i,
  /\bwget\b/i,
  /\bInvoke-WebRequest\b/i,
  /\bdocker\b/i
];

function normalizeCommand(command) {
  return String(command || '').trim().replace(/\s+/g, ' ');
}

function commandSignature(command, cwd) {
  return `${path.resolve(String(cwd || '.'))}::${normalizeCommand(command).toLowerCase()}`;
}

// 只识别能由主进程完整处理的形式。无法识别时保留原命令，交给正常审批。
function builtinQuery(command) {
  if (!command || command.length > 1024 || /[\x00-\x1f;&|<>$`%!*?^()[\]{}]/.test(command)) return null;
  const words = command.match(/"[^"]*"|'[^']*'|[^ "'\s]+/gu);
  if (!words || words.join(' ') !== command.replace(/ +/g, ' ')) return null;
  const [name, ...args] = words;
  const unquote = word => /^["']/.test(word) ? word.slice(1, -1) : word;
  const target = word => {
    const value = unquote(word);
    if (!value || value.startsWith('-') || /^[\\/]|:/.test(value) || value.split(/[\\/]/).includes('..')) return null;
    return value;
  };
  if (args.length === 0 && ['pwd', 'whoami', 'hostname', 'Get-Location'].includes(name)) {
    return { kind: name === 'Get-Location' ? 'pwd' : name };
  }
  if (['dir', 'ls', 'Get-ChildItem'].includes(name) && args.length <= 1) {
    const file = target(args[0] ?? '.');
    return file && { kind: 'list', file };
  }
  if (name === 'npm' && args.length === 3 && args[0] === 'pkg' && args[1] === 'get'
    && ['name', 'version', 'scripts', 'dependencies', 'devDependencies'].includes(args[2])) {
    return { kind: 'package', file: 'package.json', field: args[2] };
  }
  if (args.length === 1 && ['cat', 'type', 'Get-Content'].includes(name)) {
    const file = target(args[0]);
    return file && { kind: 'text', file };
  }
  if (args.length === 3) {
    const ps = name === 'Get-Content' && ['-TotalCount', '-Tail'].includes(args[1]);
    if (ps || (['head', 'tail'].includes(name) && args[0] === '-n')) {
      const count = ps ? args[2] : args[1];
      const file = target(ps ? args[0] : args[2]);
      if (file && /^[1-9]\d{0,2}$/.test(count)) {
        return { kind: 'lines', file, count: Number(count), tail: ps ? args[1] === '-Tail' : name === 'tail' };
      }
    }
  }
  if (name === 'rg' && args[0] === '--files' && args.length <= 2) {
    const file = target(args[1] ?? '.');
    return file && { kind: 'search', file };
  }
  if (name === 'rg' && args[0] === '-n' && args[1] === '-F' && [3, 4].includes(args.length)) {
    const file = target(args[3] ?? '.');
    const query = unquote(args[2]);
    if (file && query.trim() && !query.startsWith('-') && query.length <= 256) return { kind: 'search', file, query };
  }
  return null;
}

function classifyCommand(command) {
  const normalized = normalizeCommand(command);
  if (!normalized) {
    return { risk: 'invalid', highRisk: false, network: false, reason: '命令为空。' };
  }

  const highRiskPattern = HIGH_RISK_PATTERNS.find(pattern => pattern.test(normalized));
  if (highRiskPattern) {
    return {
      risk: 'high',
      highRisk: true,
      network: NETWORK_MUTATION_PATTERNS.some(pattern => pattern.test(normalized)),
      reason: '该命令可能删除文件、修改系统配置、强制推送、发布包或执行远程脚本，需要逐次确认。'
    };
  }

  const network = NETWORK_MUTATION_PATTERNS.some(pattern => pattern.test(normalized));
  if (network) {
    return {
      risk: 'network',
      highRisk: false,
      network: true,
      reason: '该命令可能访问网络、安装依赖或产生外部副作用，请确认参数和来源。'
    };
  }

  return {
    risk: 'normal',
    highRisk: false,
    network: false,
    reason: '命令将以当前用户权限在指定工作目录执行。'
  };
}

module.exports = {
  builtinQuery,
  classifyCommand,
  commandSignature,
  normalizeCommand
};

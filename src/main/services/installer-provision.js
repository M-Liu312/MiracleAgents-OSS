'use strict';

const fs = require('node:fs');

function camelCaseKey(key) {
  return String(key).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
}

function parseCliArgs(argv = []) {
  const args = {};
  for (const token of argv.slice(1)) {
    if (typeof token !== 'string' || !token.startsWith('--ma-')) continue;
    const body = token.slice(5);
    const equalIndex = body.indexOf('=');
    const rawKey = equalIndex >= 0 ? body.slice(0, equalIndex) : body;
    const rawValue = equalIndex >= 0 ? body.slice(equalIndex + 1) : true;
    if (!rawKey) continue;
    args[camelCaseKey(rawKey)] = rawValue;
  }
  return args;
}

function parseIni(text) {
  const result = {};
  let section = '';

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';') || line.startsWith('#')) continue;

    const sectionMatch = /^\[(.+)]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      if (section && !result[section]) result[section] = {};
      continue;
    }

    const equalIndex = line.indexOf('=');
    if (equalIndex < 0) continue;

    const key = line.slice(0, equalIndex).trim();
    let value = line.slice(equalIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }

    if (!key) continue;
    const targetSection = section || '_root';
    if (!result[targetSection]) result[targetSection] = {};
    result[targetSection][key] = value;
  }

  return result;
}

function normalizeBaseUrl(value) {
  return String(value || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '');
}

function validateBootstrap(input = {}) {
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const model = String(input.model || '').trim();
  const apiKey = String(input.apiKey || '').trim();

  if (!apiKey) {
    return { skipped: true, baseUrl, model, apiKey: '' };
  }
  if (!baseUrl) throw new Error('缺少 API Base URL。');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('API Base URL 必须以 http:// 或 https:// 开头。');
  if (!model) throw new Error('缺少模型 ID。');

  return {
    skipped: false,
    providerId: 'installer-custom',
    label: '安装向导配置',
    protocol: 'chat',
    baseUrl,
    model,
    apiKey
  };
}

function serializeIni(section, data = {}) {
  const safeValue = value => String(value ?? '')
    .replace(/\s*[\r\n]+\s*/g, ' ')
    .replace(/\[/g, '（')
    .replace(/]/g, '）')
    .trim();

  const lines = [`[${section}]`];
  for (const [key, value] of Object.entries(data)) {
    lines.push(`${key}=${safeValue(value)}`);
  }
  return `${lines.join('\r\n')}\r\n`;
}

function writeProvisionResult(resultPath, result) {
  if (!resultPath) return;
  fs.mkdirSync(require('node:path').dirname(resultPath), { recursive: true });
  const status = result.skipped ? 'skipped' : (result.ok ? 'success' : 'error');
  fs.writeFileSync(
    resultPath,
    serializeIni('result', {
      status,
      message: result.message || '',
      model: result.model || '',
      providerId: result.providerId || '',
      latencyMs: result.latencyMs || ''
    }),
    'utf8'
  );
}

async function runProvisioning(options = {}) {
  const {
    inputPath,
    resultPath,
    store,
    testChat,
    fsImpl = fs,
    timeoutMs = 30000
  } = options;

  let raw = '';
  try {
    if (!inputPath) throw new Error('缺少引导配置路径。');
    raw = fsImpl.readFileSync(inputPath, 'utf8');
  } catch (error) {
    const result = { ok: false, message: `无法读取安装引导配置：${error.message}` };
    writeProvisionResult(resultPath, result);
    return result;
  } finally {
    if (inputPath) {
      try { fsImpl.unlinkSync(inputPath); } catch {}
    }
  }

  let config;
  try {
    const ini = parseIni(raw);
    config = validateBootstrap(ini.provider || {});
  } catch (error) {
    const result = { ok: false, message: error.message };
    writeProvisionResult(resultPath, result);
    return result;
  }

  if (config.skipped) {
    const result = { skipped: true, ok: true, message: '已跳过 API 配置。' };
    writeProvisionResult(resultPath, result);
    return result;
  }

  const startedAt = Date.now();
  try {
    const response = await testChat(
      {
        protocol: config.protocol,
        baseUrl: config.baseUrl,
        model: config.model,
        apiKey: config.apiKey,
        reasoningSupported: false
      },
      {
        messages: [{ role: 'user', content: '只回复 OK' }],
        maxTokens: 64,
        timeoutMs
      }
    );

    await store.saveProvider({
      id: config.providerId,
      label: config.label,
      kind: 'custom',
      protocol: config.protocol,
      baseUrl: config.baseUrl,
      selectedModel: config.model,
      models: [config.model],
      apiKey: config.apiKey,
      makeActive: true
    });

    await store.update({
      model: {
        providerLabel: config.label,
        baseUrl: config.baseUrl,
        model: config.model
      }
    });

    const result = {
      ok: true,
      providerId: config.providerId,
      model: response?.model || config.model,
      latencyMs: Date.now() - startedAt,
      message: `模型 ${response?.model || config.model} 已验证并保存为默认模型。`
    };
    writeProvisionResult(resultPath, result);
    return result;
  } catch (error) {
    const result = {
      ok: false,
      providerId: config.providerId,
      model: config.model,
      latencyMs: Date.now() - startedAt,
      message: error?.message || '模型连接或鉴权失败。'
    };
    writeProvisionResult(resultPath, result);
    return result;
  }
}

module.exports = {
  parseCliArgs,
  parseIni,
  normalizeBaseUrl,
  validateBootstrap,
  serializeIni,
  writeProvisionResult,
  runProvisioning
};

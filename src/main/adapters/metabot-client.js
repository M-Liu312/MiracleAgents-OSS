'use strict';

const fs = require('node:fs');
const path = require('node:path');

async function fetchHealth(baseUrl, timeoutMs = 2500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}/api/health`, { signal: controller.signal });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
    return { ok: response.ok, status: response.status, body };
  } catch (error) {
    return { ok: false, error: error.name === 'AbortError' ? '健康检查超时' : error.message };
  } finally {
    clearTimeout(timer);
  }
}

function readEnvValue(filePath, key) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return '';
    const line = fs.readFileSync(filePath, 'utf8')
      .split(/\r?\n/)
      .find(item => item.trim().startsWith(`${key}=`));
    if (!line) return '';
    return line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '');
  } catch {
    return '';
  }
}

function resolveSourcePath(paths) {
  const candidates = paths?.metaBotCandidates?.() || [];
  return candidates.find(candidate => candidate && fs.existsSync(candidate)) || candidates[0] || '';
}

function detectMetaBot(paths) {
  const sourcePath = resolveSourcePath(paths);
  const envPath = sourcePath ? path.join(sourcePath, '.env') : '';
  const pkgPath = sourcePath ? path.join(sourcePath, 'package.json') : '';
  let pkg = null;
  try {
    pkg = pkgPath && fs.existsSync(pkgPath) ? JSON.parse(fs.readFileSync(pkgPath, 'utf8')) : null;
  } catch {
    pkg = null;
  }

  return {
    sourcePath,
    sourceExists: Boolean(sourcePath && fs.existsSync(sourcePath)),
    bundled: Boolean(paths && sourcePath === paths.bundledMetaBotDir?.()),
    version: pkg?.version || '',
    envExists: Boolean(envPath && fs.existsSync(envPath)),
    adminTokenConfigured: Boolean(readEnvValue(envPath, 'ADMIN_TOKEN') || readEnvValue(envPath, 'METABOT_ADMIN_TOKEN')),
    bridgeSecretConfigured: Boolean(readEnvValue(envPath, 'API_SECRET')),
    bridgeUrl: process.env.METABOT_BRIDGE_URL || 'http://127.0.0.1:9100',
    coreUrl: process.env.METABOT_CORE_URL || 'http://127.0.0.1:9200'
  };
}

async function getMetaBotStatus(paths) {
  const info = detectMetaBot(paths);
  const [bridge, core] = await Promise.all([
    fetchHealth(info.bridgeUrl),
    fetchHealth(info.coreUrl)
  ]);
  return { ...info, bridge, core };
}

module.exports = { getMetaBotStatus, detectMetaBot };

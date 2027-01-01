'use strict';

const sources = {
  skills: 'https://api.github.com/repos/openai/skills/contents/skills/.curated',
  plugins: 'https://api.github.com/repos/anthropics/claude-plugins-official/contents/plugins',
  mcp: 'https://registry.modelcontextprotocol.io/v0.1/servers?limit=100&version=latest',
  cli: 'https://api.github.com/search/repositories?q=topic%3Acli%20is%3Apublic%20archived%3Afalse%20stars%3A%3E5000&sort=stars&per_page=40'
};

const maxBytes = 2 * 1024 * 1024;
const slug = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
const description = value => typeof value === 'string' ? value.slice(0, 240) : '';

function entries(kind, data) {
  const rows = kind === 'mcp' ? data?.servers : kind === 'cli' ? data?.items : data;
  if (!Array.isArray(rows)) throw new Error('目录格式已变化。');
  const results = [];
  for (const row of rows) {
    if (kind === 'mcp') {
      const server = row?.server;
      const name = server?.name;
      if (typeof name !== 'string' || !name || name.length > 200 || !Array.isArray(server.packages)
          || !server.packages.some(pkg => pkg?.transport?.type === 'stdio')) continue;
      results.push({ name, description: description(server.description),
        url: 'https://registry.modelcontextprotocol.io/v0.1/servers/' + encodeURIComponent(name) + '/versions/latest' });
    } else if (kind === 'cli') {
      const name = row?.full_name;
      if (typeof name !== 'string' || name.split('/').length !== 2 || !name.split('/').every(part => slug.test(part))) continue;
      results.push({ name, description: description(row.description), url: 'https://github.com/' + name });
    } else {
      if (row?.type !== 'dir' || typeof row.name !== 'string' || !slug.test(row.name)) continue;
      const repo = kind === 'skills' ? 'openai/skills/tree/main/skills/.curated/' : 'anthropics/claude-plugins-official/tree/main/plugins/';
      results.push({ name: row.name, description: '', url: 'https://github.com/' + repo + row.name });
    }
  }
  return results;
}

async function listExtensions(kind, fetch) {
  if (typeof kind !== 'string' || !Object.hasOwn(sources, kind)) throw new Error('未知的扩展目录。');
  const response = await fetch(sources[kind], {
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(12000),
    headers: { Accept: 'application/json', 'User-Agent': 'MiracleAgents-Catalog' }
  });
  if (!response.ok) throw new Error('目录请求失败，HTTP ' + response.status);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('目录数据过大。');
    chunks.push(chunk);
  }
  return entries(kind, JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

module.exports = { listExtensions };

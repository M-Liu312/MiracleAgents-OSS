'use strict';

const fs = require('node:fs');
const { win32: path } = require('node:path');

function isFile(filename) {
  try {
    return fs.statSync(filename).isFile();
  } catch {
    return false;
  }
}

function normalizeDirectory(value) {
  const directory = String(value || '').trim().replace(/^"(.*)"$/, '$1');
  return path.normalize(directory).replace(/[\\/]+$/, '').toLowerCase();
}

// Windows processes inherit a snapshot of PATH. An Electron instance started
// before Node.js was installed may therefore lack the system Node.js directory.
// Only amend the child environment; never rewrite the registry or process.env.
function buildCommandEnv(source = process.env, { platform = process.platform, fileExists = isFile } = {}) {
  const env = { ...source };
  if (platform !== 'win32') return env;

  const keys = Object.keys(env).sort();
  const lookup = name => env[keys.find(key => key.toLowerCase() === name.toLowerCase())];
  const pathKeys = keys.filter(key => key.toLowerCase() === 'path');
  const pathKey = pathKeys[0] || 'Path';
  // Node uses the first lexicographically sorted spelling on Windows.
  for (const key of pathKeys.slice(1)) delete env[key];

  const original = String(env[pathKey] || '');
  const directories = new Set(original.split(';').filter(Boolean).map(normalizeDirectory));
  const checked = new Set();

  for (const root of [lookup('ProgramW6432'), lookup('ProgramFiles')]) {
    // Do not probe relative paths, network shares or injected PATH lists.
    if (typeof root !== 'string' || !/^[a-z]:[\\/]/i.test(root) || /[;"\x00]/.test(root)) continue;
    const directory = path.join(root, 'nodejs');
    const normalized = normalizeDirectory(directory);
    if (checked.has(normalized)) continue;
    checked.add(normalized);
    if (directories.has(normalized)) return env;
    if (!fileExists(path.join(directory, 'node.exe'))) continue;

    // Append rather than prepend so existing nvm/fnm/Volta and custom Node
    // installations keep their original resolution priority.
    const separator = original && !original.endsWith(';') ? ';' : '';
    env[pathKey] = `${original}${separator}${directory}`;
    break;
  }
  return env;
}

module.exports = { buildCommandEnv };

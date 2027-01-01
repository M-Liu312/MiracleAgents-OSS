'use strict';

const os = require('node:os');
const path = require('node:path');

function createRuntimePaths(app) {
  const userData = () => app.getPath('userData');
  const dataFile = name => path.join(userData(), name);
  const runArtifactsDir = () => path.join(userData(), 'run-artifacts');
  const searchIndexDir = () => path.join(userData(), 'search');
  const backupsDir = () => path.join(userData(), 'backups');
  const skillsDir = () => path.join(userData(), 'skills');
  const workspaceDir = () => path.join(userData(), 'workspace');

  const resourcesDir = () => {
    if (app.isPackaged && process.resourcesPath) return process.resourcesPath;
    return path.resolve(__dirname, '../../..');
  };

  const bundledMetaBotDir = () => app.isPackaged
    ? path.join(process.resourcesPath, 'metabot-runtime')
    : path.join(resourcesDir(), 'build', 'metabot-runtime');
  const runtimeMetaBotDir = () => path.join(userData(), 'runtime', 'metabot');

  // 仅用于可选的 MetaBot Runtime 适配；不扫描、不迁移旧 MultiAgentHub 数据。
  const metaBotCandidates = () => {
    const candidates = [];
    if (process.env.METABOT_SOURCE_DIR) candidates.push(process.env.METABOT_SOURCE_DIR);
    if (app.isPackaged) {
      candidates.push(bundledMetaBotDir(), runtimeMetaBotDir());
    } else {
      candidates.push(path.join(os.homedir(), 'metabot'));
    }
    return [...new Set(candidates.filter(Boolean))];
  };

  return {
    userData,
    dataFile,
    runArtifactsDir,
    searchIndexDir,
    backupsDir,
    skillsDir,
    workspaceDir,
    resourcesDir,
    bundledMetaBotDir,
    runtimeMetaBotDir,
    metaBotCandidates
  };
}

module.exports = { createRuntimePaths };

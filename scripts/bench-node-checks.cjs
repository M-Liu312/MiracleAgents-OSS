'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CommandTools } = require('../src/main/permissions/command-tools');
const { tool } = require('./team-cases.cjs');

function nodeChecks(root, checks, owners, allowed) {
  const commands = checks.map(file => 'node --test --test-reporter=tap ' + file);
  const check = index => ({ cwd: root, command: commands[index] });
  const executions = [];
  return {
    check, executions,
    run: index => tool('shell.exec', { ...check(index), timeoutMs: 15000 }),
    approveCommand(request) {
      const index = commands.indexOf(request.command);
      return index >= 0 && request.cwd === root && request.context.agentId === owners[index];
    },
    createCommands(permissions) {
      const tools = new CommandTools({
        permissions, sandboxDir: root,
        spawnImpl(command, options) {
          // 仅运行固定样例和原始探针。替换模型答复的反例不能借用测试授权执行任意脚本。
          const index = commands.indexOf(command);
          if (index < 0 || options.cwd !== root || ![...allowed].every(([name, versions]) => {
            const target = path.join(root, name);
            const stat = fs.lstatSync(target);
            return stat.isFile() && stat.nlink === 1 && versions.includes(fs.readFileSync(target, 'utf8'));
          })) {
            throw new Error('验收命令、工作目录或样例内容不匹配');
          }
          delete options.env.NODE_TEST_CONTEXT;
          return spawn(process.execPath, ['--test', '--test-reporter=tap', checks[index]], { ...options, shell: false });
        }
      });
      return {
        permissions, sandboxDir: root,
        async execute(...args) {
          const result = await tools.execute(...args);
          const cases = [...result.stdout.matchAll(/^(not ok|ok) \d+ - (\w+)\s*$/gm)];
          executions.push({
            check: checks[commands.indexOf(result.command)], code: result.code,
            passed: cases.filter(row => row[1] === 'ok').map(row => row[2]),
            failed: cases.filter(row => row[1] === 'not ok').map(row => row[2])
          });
          return result;
        }
      };
    }
  };
}

module.exports = { nodeChecks };

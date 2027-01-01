import { spawn } from 'node:child_process';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 5179;

const vite = await createServer({
  root: path.join(root, 'src/renderer'),
  configFile: path.join(root, 'vite.config.ts'),
  server: { port, strictPort: true }
});
await vite.listen();
vite.printUrls();

const electronBin = process.platform === 'win32'
  ? path.join(root, 'node_modules', '.bin', 'electron.cmd')
  : path.join(root, 'node_modules', '.bin', 'electron');

const electron = spawn(electronBin, ['.'], {
  cwd: root,
  env: { ...process.env, VITE_DEV_SERVER_URL: `http://127.0.0.1:${port}` },
  stdio: 'inherit',
  shell: process.platform === 'win32'
});

electron.on('exit', code => {
  vite.close().finally(() => process.exit(code ?? 0));
});

const shutdown = () => {
  electron.kill();
  vite.close().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

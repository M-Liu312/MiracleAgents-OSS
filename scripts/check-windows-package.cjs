'use strict';

// 对本地生成的 x64 NSIS 包核对版本、渲染层构建输入和内嵌归档。无需运行安装器。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { crc32 } = require('node:zlib');
const asar = require('@electron/asar');

const root = path.resolve(__dirname, '..');
const { version } = require('../package.json');
const output = path.resolve(process.argv[2] || path.join(root, 'release'));
const unpacked = path.join(output, 'win-unpacked');
const archive = path.join(unpacked, 'resources', 'app.asar');
const installer = path.join(output, 'MiracleAgents-NG-' + version + '-setup.exe');

function files(dir) {
  return fs.readdirSync(dir, { recursive: true }).filter(name => fs.lstatSync(path.join(dir, name)).isFile());
}

const lock = require('../package-lock.json');
assert.equal(lock.version, version);
assert.equal(lock.packages[''].version, version);
assert.equal(JSON.parse(asar.extractFile(archive, 'package.json')).version, version);
const sources = ['src', 'dist'].flatMap(dir => files(path.join(root, dir)).map(file => path.join(dir, file)))
  .filter(file => !file.endsWith('.d.ts')).sort();
const packed = asar.listPackage(archive).map(file => file.slice(1))
  .filter(file => /^(src|dist)[\\/]/.test(file) && !asar.statFile(archive, file).files).sort();
assert.deepEqual(packed, sources);
for (const file of sources) {
  assert.ok(fs.readFileSync(path.join(root, file)).equals(asar.extractFile(archive, file)), file);
}
console.log('ASAR version and source files matched', version, packed.length);

const bytes = fs.readFileSync(installer);
const start = bytes.indexOf(Buffer.from('efbeadde4e756c6c736f6674496e7374', 'hex')) - 4;
assert.ok(start >= 512);
assert.equal(start + bytes.readUInt32LE(start + 24), bytes.length, 'NSIS length');
assert.equal(crc32(bytes.subarray(512, -4)), bytes.readUInt32LE(bytes.length - 4), 'NSIS CRC');
console.log('NSIS length and CRC matched', bytes.length);

function sevenZip(...args) {
  const result = spawnSync(process.env.ELECTRON_BUILDER_7ZIP_PATH || '7za.exe',
    [...args, '-t7z', '-sccUTF-8', installer], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  // NSIS 在内嵌 7z 之后还有卸载器数据，7-Zip 可因此返回警告。
  const tailWarning = result.status === 1 && result.stdout.includes('There are data after the end of archive');
  if (result.status !== 0 && !tailWarning) throw Error(result.stderr || result.stdout.slice(-1500));
  return result.stdout;
}

const test = sevenZip('t');
assert.match(test, /Everything is Ok/);
if (test.includes('There are data after the end of archive')) console.log('7-Zip reports data following the embedded archive.');
const index = sevenZip('l', '-slt', '-ba');
const payload = new Map();
for (const block of index.split(/\r?\n\r?\n/)) {
  const item = Object.fromEntries([...block.matchAll(/^([\w ]+?) = (.*)$/gm)].map(match => [match[1], match[2].trim()]));
  if (!item.Path || item.Attributes?.startsWith('D')) continue;
  assert.ok(!payload.has(item.Path), item.Path);
  payload.set(item.Path, item);
}
const disk = files(unpacked);
assert.equal(payload.size, disk.length);
for (const file of disk) {
  const item = payload.get(file);
  assert.ok(item, file);
  const data = fs.readFileSync(path.join(unpacked, file));
  assert.equal(data.length, Number(item.Size), file);
  if (data.length) assert.equal(crc32(data), parseInt(item.CRC, 16), file);
}
console.log('Embedded payload file sizes and CRCs matched', disk.length);

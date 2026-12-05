#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { localApiPaths } from '../lib/bot-api-config.js';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const paths = localApiPaths(project);
// Official source and its pinned TDLib submodule. No source or build trees enter this repo.
const sourceRevision = 'e3e9dd8e5b3d7ab8537cd5a10dc31d5ffa8f82d1';
const buildRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-notifier-bot-api-'));
const source = path.join(buildRoot, 'source');
const build = path.join(buildRoot, 'build');
const env = { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH}` };
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { env, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed with exit ${result.status}`);
}
let success = false;
try {
  run('cmake', ['--version']);
  run('gperf', ['--version']);
  run('git', ['init', source]);
  run('git', ['-C', source, 'remote', 'add', 'origin', 'https://github.com/tdlib/telegram-bot-api.git']);
  run('git', ['-C', source, 'fetch', '--depth', '1', 'origin', sourceRevision]);
  run('git', ['-C', source, 'checkout', '--detach', 'FETCH_HEAD']);
  run('git', ['-C', source, 'submodule', 'update', '--init', '--recursive', '--depth', '1']);
  const flags = ['-S', source, '-B', build, '-DCMAKE_BUILD_TYPE=Release'];
  if (process.platform === 'darwin') {
    const openssl = spawnSync('brew', ['--prefix', 'openssl@3'], { env, encoding: 'utf8' });
    if (openssl.status !== 0) throw new Error('Install OpenSSL first: brew install openssl@3');
    flags.push(`-DOPENSSL_ROOT_DIR=${openssl.stdout.trim()}`);
  }
  run('cmake', flags);
  run('cmake', ['--build', build, '--target', 'telegram-bot-api', '-j', String(Math.min((os.availableParallelism?.() || os.cpus().length), 6))]);
  fs.mkdirSync(path.dirname(paths.binary), { recursive: true, mode: 0o700 });
  const staged = `${paths.binary}.new`;
  fs.copyFileSync(path.join(build, 'telegram-bot-api'), staged);
  fs.chmodSync(staged, 0o700);
  fs.renameSync(staged, paths.binary);
  const tdRevision = spawnSync('git', ['-C', path.join(source, 'td'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(paths.root, 'build.json'), JSON.stringify({ sourceRevision, tdRevision,
    platform: process.platform, arch: process.arch, builtAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  success = true;
  console.log(`Installed: ${paths.binary}`);
} catch (error) {
  console.error(error.message);
  console.error(`Build retained for diagnosis: ${buildRoot}`);
  process.exitCode = 1;
} finally {
  // Only our newly created build directory; never a user-supplied path.
  if (success) fs.rmSync(buildRoot, { recursive: true, force: true });
}

import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const CLOUD_UPLOAD_LIMIT = 50 * 1024 * 1024;
export const LOCAL_UPLOAD_LIMIT = 2_000_000_000;

/** Local mode means the official server is running with --local on this machine. */
export function botApiConfig(env = process.env) {
  const mode = env.TELEGRAM_BOT_API_MODE?.trim() || 'cloud';
  if (!['cloud', 'local'].includes(mode)) throw new Error('TELEGRAM_BOT_API_MODE must be cloud or local');
  const port = Number(env.TELEGRAM_BOT_API_PORT ?? '18082');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('TELEGRAM_BOT_API_PORT must be an integer from 1 to 65535');
  const family = env.TELEGRAM_CLOUD_IP_FAMILY?.trim();
  if (family && !['4', '6'].includes(family)) throw new Error('TELEGRAM_CLOUD_IP_FAMILY must be 4 or 6');
  return {
    mode, port,
    baseApiUrl: mode === 'local' ? `http://127.0.0.1:${port}` : 'https://api.telegram.org',
    uploadLimit: mode === 'local' ? LOCAL_UPLOAD_LIMIT : CLOUD_UPLOAD_LIMIT,
    request: mode === 'cloud' && family ? { family: Number(family) } : {},
  };
}

export function localApiPaths(projectRoot) {
  const root = path.join(projectRoot, '.local-bot-api');
  return { root, binary: path.join(root, 'bin', 'telegram-bot-api'), data: path.join(root, 'data'),
    temp: path.join(root, 'temp'), logs: path.join(root, 'logs'), pid: path.join(root, 'process.json') };
}

const projectRoot = fileURLToPath(new URL('../', import.meta.url));

function commandOutput(program, args) {
  const result = spawnSync(program, args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error('Cannot verify local Bot API process; check status and ensure lsof is installed');
  return result.stdout.trim();
}

function verifyLocalSocket(port, clientPort) {
  const paths = localApiPaths(projectRoot);
  let record;
  try { record = JSON.parse(fs.readFileSync(paths.pid, 'utf8')); } catch { /* fail closed */ }
  if (record?.port !== port || !Number.isSafeInteger(record.serverPid) || record.serverPid <= 0 ||
      !Number.isSafeInteger(record.runnerPid) || record.runnerPid <= 0) throw new Error('Local Bot API process record is missing or stale');
  const runner = commandOutput('ps', ['-ww', '-p', String(record.runnerPid), '-o', 'command=']);
  const parent = commandOutput('ps', ['-p', String(record.serverPid), '-o', 'ppid=']);
  if (!runner.endsWith(' ' + path.join(projectRoot, 'scripts/local-bot-api.mjs') + ' run') || Number(parent) !== record.runnerPid) {
    throw new Error('Local Bot API process identity does not match');
  }
  const sockets = commandOutput('lsof', ['-nP', '-a', '-p', String(record.serverPid), '-i4TCP:' + port,
    '-sTCP:' + (clientPort ? 'ESTABLISHED' : 'LISTEN'), '-Fn']).split('\n');
  const endpoint = 'n127.0.0.1:' + port + (clientPort ? '->127.0.0.1:' + clientPort : '');
  if (!sockets.includes(endpoint)) throw new Error('Local socket does not belong to the configured Bot API process');
}

export function verifyLocalListener(port) { verifyLocalSocket(port); }

export function localBotRequest(port) {
  verifyLocalListener(port);
  const agent = new http.Agent();
  // Verify the accepted connection before the HTTP client can write its token.
  agent.createConnection = (options, connected) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const failed = error => connected(error);
    socket.once('error', failed);
    socket.once('connect', () => {
      socket.removeListener('error', failed);
      try { verifyLocalSocket(port, socket.localPort); }
      catch (error) { socket.destroy(); connected(error); return; }
      connected(null, socket);
    });
  };
  return { agent, proxy: null, followRedirect: false, followAllRedirects: false };
}

export function redactSecrets(text, env = process.env) {
  let result = String(text);
  for (const name of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_API_HASH']) {
    const value = env[name];
    if (value) result = result.replaceAll(value, `[${name}]`);
  }
  return result.replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g, '[BOT_TOKEN]');
}

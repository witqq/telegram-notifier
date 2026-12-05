#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import dotenv from 'dotenv';
import TelegramBot from 'node-telegram-bot-api';
import { botApiConfig, localApiPaths, localBotRequest, verifyLocalListener, redactSecrets } from '../lib/bot-api-config.js';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(project, '.env');
const callerToken = process.env.TELEGRAM_BOT_TOKEN;
const fileSettings = dotenv.config({ path: envFile, override: true }).parsed || {};
const config = botApiConfig();
const paths = localApiPaths(project);
const label = 'com.telegram-notifier.bot-api';
const domain = `gui/${process.getuid?.()}`;
const launchAgents = process.env.TELEGRAM_BOT_API_LAUNCH_AGENTS || path.join(os.homedir(), 'Library', 'LaunchAgents');
const plist = path.join(launchAgents, `${label}.plist`);
const script = fileURLToPath(import.meta.url);
const url = `http://127.0.0.1:${config.port}`;
function run(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) throw new Error(redactSecrets(result.stderr || `${command} exit ${result.status}`));
  return result;
}
function prepare() {
  for (const dir of [paths.root, paths.data, paths.temp, paths.logs]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  for (const name of ['stdout.log', 'stderr.log']) {
    const file = path.join(paths.logs, name);
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    fs.chmodSync(file, 0o600);
  }
}
async function listening() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: config.port });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(2000, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}
async function waitForListener(expected) {
  const deadline = Date.now() + 10000;
  while (await listening() !== expected) {
    if (Date.now() >= deadline) throw new Error('Server did not reach the requested port state; inspect status and private logs');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function processInfo() {
  try { return JSON.parse(fs.readFileSync(paths.pid, 'utf8')); }
  catch { return null; }
}
function bot(local = true) {
  if (!process.env.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN is missing');
  return new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, { baseApiUrl: local ? url : 'https://api.telegram.org',
    request: local ? localBotRequest(config.port) : { ...(process.env.TELEGRAM_CLOUD_IP_FAMILY ? { family: Number(process.env.TELEGRAM_CLOUD_IP_FAMILY) } : {}), timeout: 20000 } });
}
function updateMode(mode) {
  const old = fs.readFileSync(envFile, 'utf8');
  const field = 'TELEGRAM_BOT_API_MODE';
  const line = `${field}=${mode}`;
  const next = new RegExp(`^${field}=.*$`, 'm').test(old) ? old.replace(new RegExp(`^${field}=.*$`, 'm'), line) : old.trimEnd() + '\n' + line + '\n';
  const temporary = path.join(paths.root, `env-${randomUUID()}.tmp`);
  fs.writeFileSync(temporary, next, { mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temporary, envFile); }
  finally { fs.rmSync(temporary, { force: true }); }
  console.log(`${field}=${mode}`);
}
function xml(s) { return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'); }
try {
  const command = process.argv[2] || 'status';
  if ((['migrate', 'cloud'].includes(command) && !fileSettings.TELEGRAM_BOT_TOKEN) ||
      (['migrate', 'cloud', 'check', 'download'].includes(command) && fileSettings.TELEGRAM_BOT_TOKEN &&
       callerToken !== undefined && callerToken !== fileSettings.TELEGRAM_BOT_TOKEN)) {
    throw new Error('Administrative command requires the project bot token; resolve the token configuration before continuing');
  }
  if (command === 'run') {
    for (const key of ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH']) if (!process.env[key]?.trim()) throw new Error(`${key} is missing in .env`);
    if (!fs.existsSync(paths.binary)) throw new Error('Server binary is missing; run npm run bot-api:install');
    prepare();
    const child = spawn(paths.binary, ['--local', '--http-ip-address=127.0.0.1', `--http-port=${config.port}`,
      `--dir=${paths.data}`, `--temp-dir=${paths.temp}`, '--verbosity=1'], {
      cwd: project, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: os.homedir(),
        TELEGRAM_API_ID: process.env.TELEGRAM_API_ID, TELEGRAM_API_HASH: process.env.TELEGRAM_API_HASH },
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    fs.writeFileSync(paths.pid, JSON.stringify({ runnerPid: process.pid, serverPid: child.pid, port: config.port }) + '\n', { mode: 0o600 });
    const forward = (signal) => { if (child.exitCode === null) child.kill(signal); };
    process.on('SIGTERM', () => forward('SIGTERM'));
    process.on('SIGINT', () => forward('SIGINT'));
    const code = await new Promise((resolve) => child.once('exit', (code) => resolve(code ?? 0)));
    if (processInfo()?.runnerPid === process.pid) fs.rmSync(paths.pid, { force: true });
    process.exitCode = code;
  } else if (command === 'status') {
    console.log(JSON.stringify({ mode: config.mode, url, listening: await listening(), process: processInfo(),
      serviceInstalled: process.platform === 'darwin' && fs.existsSync(plist), binaryInstalled: fs.existsSync(paths.binary) }, null, 2));
  } else if (command === 'check') {
    const me = await bot().getMe();
    console.log(JSON.stringify({ ok: true, username: me.username, url }));
  } else if (command === 'start') {
    if (await listening()) throw new Error('Port already in use; inspect npm run bot-api:status');
    prepare();
    if (process.platform === 'darwin' && fs.existsSync(plist)) {
      const registered = run('launchctl', ['print', `${domain}/${label}`], { allowFailure: true });
      if (registered.status !== 0) run('launchctl', ['bootstrap', domain, plist]);
      else run('launchctl', ['kickstart', `${domain}/${label}`]);
    } else {
      const out = fs.openSync(path.join(paths.logs, 'stdout.log'), 'a');
      const err = fs.openSync(path.join(paths.logs, 'stderr.log'), 'a');
      const runner = spawn(process.execPath, [script, 'run'], { cwd: project, detached: true, stdio: ['ignore', out, err] });
      await new Promise((resolve, reject) => { runner.once('spawn', resolve); runner.once('error', reject); });
      runner.unref(); fs.closeSync(out); fs.closeSync(err);
    }
    await waitForListener(true);
    console.log(`Server listening: ${url}`);
  } else if (command === 'stop') {
    const managed = process.platform === 'darwin' && fs.existsSync(plist) && run('launchctl', ['print', `${domain}/${label}`], { allowFailure: true }).status === 0;
    if (managed) run('launchctl', ['bootout', `${domain}/${label}`]);
    else {
      const info = processInfo();
      if (info) {
        const args = run('ps', ['-p', String(info.runnerPid), '-o', 'args='], { allowFailure: true }).stdout;
        if (!args.includes(script)) throw new Error('Stale PID; refusing to stop another process');
        process.kill(info.runnerPid, 'SIGTERM');
      }
    }
    await waitForListener(false);
    console.log('Server stopped; data retained');
  } else if (command === 'service-install' || command === 'service-uninstall') {
    if (process.platform !== 'darwin') throw new Error('launchd service commands require macOS; use start/stop on other systems');
    const registered = run('launchctl', ['print', `${domain}/${label}`], { allowFailure: true }).status === 0;
    if (command === 'service-uninstall') {
      if (registered) run('launchctl', ['bootout', `${domain}/${label}`]);
      if (fs.existsSync(plist)) fs.unlinkSync(plist);
      console.log('Autostart removed; binary, data and logs retained');
    } else {
      if (await listening() && !registered) throw new Error('Stop the manually started server before installing autostart');
      if (!fs.existsSync(paths.binary)) throw new Error('Install the server first: npm run bot-api:install');
      for (const key of ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH']) if (!process.env[key]?.trim()) throw new Error(`${key} is missing in .env`);
      prepare(); fs.mkdirSync(path.dirname(plist), { recursive: true });
      const content = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict>\n<key>Label</key><string>${label}</string>\n<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(script)}</string><string>run</string></array>\n<key>WorkingDirectory</key><string>${xml(project)}</string>\n<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>\n<key>StandardOutPath</key><string>${xml(path.join(paths.logs, 'stdout.log'))}</string>\n<key>StandardErrorPath</key><string>${xml(path.join(paths.logs, 'stderr.log'))}</string>\n</dict></plist>\n`;
      fs.writeFileSync(plist, content, { mode: 0o600 });
      run('plutil', ['-lint', plist]);
      if (registered) run('launchctl', ['bootout', `${domain}/${label}`]);
      run('launchctl', ['bootstrap', domain, plist]);
      await waitForListener(true);
      console.log(`Autostart installed and server listening: ${plist}`);
    }
  } else if (command === 'migrate') {
    if (config.mode === 'local') throw new Error('Already configured for local mode; use check instead of migrating again');
    verifyLocalListener(config.port);
    console.log('Logging out cloud Bot API. Cloud login is unavailable for 10 minutes after success. Do not retry an unknown result.');
    await bot(false).logOut();
    updateMode('local');
    const me = await bot().getMe();
    console.log(`Local bot confirmed: @${me.username}`);
  } else if (command === 'cloud') {
    if (config.mode === 'cloud') throw new Error('Already configured for cloud mode');
    console.log('Logging out local Bot API; cloud login can still be locked for 10 minutes after the earlier migration. Do not retry an unknown result.');
    await bot().logOut();
    updateMode('cloud');
    console.log('Cloud mode configured');
  } else if (command === 'download') {
    const [, , , fileId, destination] = process.argv;
    if (!fileId || !destination) throw new Error('Usage: npm run bot-api -- download <file_id> <destination>');
    const file = await bot().getFile(fileId);
    if (!file.file_path || !fs.realpathSync(file.file_path).startsWith(fs.realpathSync(paths.data) + path.sep)) throw new Error('Unexpected local getFile path');
    await pipeline(fs.createReadStream(file.file_path), fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
    console.log(JSON.stringify({ downloaded: path.resolve(destination), bytes: fs.statSync(destination).size }));
  } else throw new Error('Commands: status, check, start, stop, service-install, service-uninstall, migrate, cloud, download, run');
} catch (error) {
  console.error(redactSecrets(error.message));
  process.exitCode = 1;
}

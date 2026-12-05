import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function until(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Expected lifecycle state not reached');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
test('manual lifecycle binds loopback, excludes the bot token and retains data after stop', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'notifier-lifecycle-test-'));
  fs.mkdirSync(path.join(project, 'scripts'));
  fs.mkdirSync(path.join(project, 'lib'));
  fs.writeFileSync(path.join(project, 'package.json'), '{"type":"module"}\n');
  for (const file of ['scripts/local-bot-api.mjs', 'lib/bot-api-config.js']) {
    fs.copyFileSync(fileURLToPath(new URL('../' + file, import.meta.url)), path.join(project, file));
  }
  fs.symlinkSync(fs.realpathSync(fileURLToPath(new URL('../node_modules', import.meta.url))), path.join(project, 'node_modules'));
  const port = await freePort();
  fs.writeFileSync(path.join(project, '.env'), 'TELEGRAM_API_ID=1\nTELEGRAM_API_HASH=fake_hash\nTELEGRAM_BOT_TOKEN=123456:fake_token_not_used\nTELEGRAM_BOT_API_MODE=local\nTELEGRAM_BOT_API_PORT=' + port + '\nTELEGRAM_BOT_API_LAUNCH_AGENTS=' + path.join(project, 'isolated-launch-agents') + '\n', { mode: 0o600 });
  const runtime = path.join(project, '.local-bot-api');
  fs.mkdirSync(path.join(runtime, 'bin'), { recursive: true });
  const binary = path.join(runtime, 'bin', 'telegram-bot-api');
  const receipt = path.join(project, 'fake-server.json');
  const fakeSource = [
    '#!' + process.execPath,
    "import fs from 'node:fs'; import http from 'node:http';",
    "const args=process.argv.slice(2); const port=Number(args.find(x=>x.startsWith('--http-port=')).split('=')[1]); const host=args.find(x=>x.startsWith('--http-ip-address=')).split('=')[1];",
    'fs.writeFileSync(' + JSON.stringify(receipt) + ', JSON.stringify({host, port, local:args.includes("--local"), hasApiId:!!process.env.TELEGRAM_API_ID, hasApiHash:!!process.env.TELEGRAM_API_HASH, hasBotToken:!!process.env.TELEGRAM_BOT_TOKEN}));',
    "const s=http.createServer((req,res)=>res.end(JSON.stringify({ok:true,result:{username:'test_only'}}))); s.listen(port,host); process.on('SIGTERM',()=>s.close(()=>process.exit(0)));",
  ].join('\n');
  fs.writeFileSync(binary, fakeSource, { mode: 0o700 });
  const script = path.join(project, 'scripts/local-bot-api.mjs');
  const testEnv = { ...process.env, TELEGRAM_BOT_TOKEN: '123456:fake_token_not_used' };
  const call = (command) => spawnSync(process.execPath, [script, command], { cwd: project, encoding: 'utf8', timeout: 5000, env: testEnv });
  t.after(() => { call('stop'); fs.rmSync(project, { recursive: true, force: true }); });
  const started = call('start');
  assert.equal(started.status, 0, started.stderr);
  await until(() => fs.existsSync(receipt));
  assert.equal(JSON.parse(call('status').stdout).listening, true, 'start must wait until the server is listening');
  const checked = call('check');
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).username, 'test_only');
  // Keep the genuine runner and server PIDs but point the copied config at a different listener.
  const unrelated = net.createServer();
  await new Promise(resolve => unrelated.listen(0, '127.0.0.1', resolve));
  const envFile = path.join(project, '.env');
  const pidFile = path.join(runtime, 'process.json');
  const originalEnv = fs.readFileSync(envFile, 'utf8');
  const originalRecord = fs.readFileSync(pidFile, 'utf8');
  try {
    const otherPort = unrelated.address().port;
    fs.writeFileSync(envFile, originalEnv.replace('PORT=' + port, 'PORT=' + otherPort).replace('MODE=local', 'MODE=cloud'));
    fs.writeFileSync(pidFile, JSON.stringify({ ...JSON.parse(originalRecord), port: otherPort }));
    const migration = call('migrate');
    assert.equal(migration.status, 1, migration.stderr);
    assert.match(migration.stderr, /verify local Bot API process|does not belong/);
    assert.doesNotMatch(migration.stdout, /Logging out/);
  } finally {
    fs.writeFileSync(envFile, originalEnv);
    fs.writeFileSync(pidFile, originalRecord);
    await new Promise(resolve => unrelated.close(resolve));
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt)), { host: '127.0.0.1', port, local: true, hasApiId: true, hasApiHash: true, hasBotToken: false });
  fs.writeFileSync(path.join(runtime, 'data', 'keep.txt'), 'keep me');
  const stopped = call('stop');
  assert.equal(stopped.status, 0, stopped.stderr);
  await until(() => !fs.existsSync(path.join(runtime, 'process.json')));
  const status = call('status');
  assert.equal(JSON.parse(status.stdout).listening, false);
  assert.equal(fs.readFileSync(path.join(runtime, 'data', 'keep.txt'), 'utf8'), 'keep me');
  const foreign = net.createServer();
  await new Promise(resolve => foreign.listen(port, '127.0.0.1', resolve));
  t.after(() => foreign.close());
  const refused = call('check');
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /process record/);
  const mismatch = spawnSync(process.execPath, [script, 'cloud'], { cwd: project, encoding: 'utf8',
    env: { ...process.env, TELEGRAM_BOT_TOKEN: 'different-test-bot' } });
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /resolve the token configuration/);
});

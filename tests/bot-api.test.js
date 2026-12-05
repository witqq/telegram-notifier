import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import { botApiConfig, CLOUD_UPLOAD_LIMIT, LOCAL_UPLOAD_LIMIT, redactSecrets } from '../lib/bot-api-config.js';
import { playableVideo } from '../notify-telegram.js';

test('local mode uses loopback and permits an original above the cloud limit', () => {
  const config = botApiConfig({ TELEGRAM_BOT_API_MODE: 'local', TELEGRAM_CLOUD_IP_FAMILY: '6' });
  assert.equal(config.baseApiUrl, 'http://127.0.0.1:18082');
  assert.equal(config.uploadLimit, 2_000_000_000);
  assert.deepEqual(config.request, {}, 'cloud IPv6 must not break the IPv4 loopback endpoint');
});

test('cloud mode retains its upload limit and configurable address family', () => {
  assert.equal(botApiConfig({}).baseApiUrl, 'https://api.telegram.org');
  assert.equal(botApiConfig({}).uploadLimit, CLOUD_UPLOAD_LIMIT);
  assert.deepEqual(botApiConfig({ TELEGRAM_CLOUD_IP_FAMILY: '6' }).request, { family: 6 });
});

test('invalid modes and ports fail instead of silently selecting a different server', () => {
  for (const value of ['LOCAL', 'typo', 'remote']) assert.throws(() => botApiConfig({ TELEGRAM_BOT_API_MODE: value }));
  for (const value of ['0', '-1', '65536', 'abc', '1.5', '']) assert.throws(() => botApiConfig({ TELEGRAM_BOT_API_PORT: value }));
  assert.throws(() => botApiConfig({ TELEGRAM_CLOUD_IP_FAMILY: '5' }));
});

test('errors redact both credential values and bot-token directory names', () => {
  const token = '123456:abcdefghijklmnopqrstuv';
  assert.equal(redactSecrets(`url/${token}/videos/file; HASH`, { TELEGRAM_BOT_TOKEN: token, TELEGRAM_API_HASH: 'HASH' }), 'url/[TELEGRAM_BOT_TOKEN]/videos/file; [TELEGRAM_API_HASH]');
  assert.equal(redactSecrets(`directory/${token}`, {}), 'directory/[BOT_TOKEN]');
});

test('a valid MP4 above 50 MB keeps the original path in local mode', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notifier-video-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'original.mp4');
  const result = spawnSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=16x16:d=1', '-c:v', 'libx264', file]);
  assert.equal(result.status, 0, result.stderr?.toString());
  // MP4 remains decodable with padding; sparse padding makes the file exceed the cloud limit.
  fs.truncateSync(file, 60 * 1024 * 1024);
  const info = { duration: 1492, width: 16, height: 16 };
  const prepared = playableVideo(file, info, { mode: 'local', uploadLimit: LOCAL_UPLOAD_LIMIT });
  assert.equal(prepared.file, file, 'the sent object must be the original, not an encoded copy');
  assert.equal(prepared.info, info);
  assert.equal(prepared.temp, undefined);
  assert.equal(fs.statSync(file).size, 60 * 1024 * 1024);
});

test('local video over 2000 MB is rejected before re-encoding', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notifier-video-limit-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'too-large.mp4');
  fs.closeSync(fs.openSync(file, 'w'));
  fs.truncateSync(file, LOCAL_UPLOAD_LIMIT + 1);
  assert.throws(() => playableVideo(file, { duration: 1492, width: 1920, height: 1080 }, { mode: 'local', uploadLimit: LOCAL_UPLOAD_LIMIT }), /2000/);
});

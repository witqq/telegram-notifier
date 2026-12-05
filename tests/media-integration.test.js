import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import ffmpeg from 'ffmpeg-static';
import { prepareOperation, parseArgs, runCli, sendFile } from '../notify-telegram.js';

function directory(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'notifier-integration-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  return temp;
}

test('group preview and delivery use the selected channel and local endpoint', async t => {
  const dir = directory(t);
  const files = ['photo.jpg', 'clip.mp4'].map(name => path.join(dir, name));
  files.forEach(file => fs.writeFileSync(file, 'fixture'));
  const env = { TELEGRAM_BOT_TOKEN: 'fake', TELEGRAM_OWNER_CHAT_ID: 'owner',
    TELEGRAM_CHANNEL_CHAT_ID: 'channel', TELEGRAM_BOT_API_MODE: 'local' };
  const args = ['-t', 'channel', '-g', ...files, '-m', '-c', '*Album*'];
  const output = [];
  let clients = 0;
  const dependencies = { env, output: value => output.push(value), errorOutput: assert.fail,
    botFactory(token, config) {
      clients++;
      assert.equal(config.baseApiUrl, 'http://127.0.0.1:18082');
      return { async sendMediaGroup(chatId, media) {
        assert.equal(chatId, 'channel');
        assert.deepEqual(media, [
          { type: 'photo', media: files[0], caption: '*Album*', parse_mode: 'Markdown' },
          { type: 'video', media: files[1], supports_streaming: true }
        ]);
        return [{ message_id: 20 }, { message_id: 21 }];
      } };
    } };
  assert.equal(await runCli([...args, '--preview'], dependencies), 0);
  assert.equal(clients, 0);
  assert.deepEqual(JSON.parse(output.pop()).files, [
    { fileName: 'photo.jpg', mediaType: 'photo' }, { fileName: 'clip.mp4', mediaType: 'video' }
  ]);
  assert.equal(await runCli(args, dependencies), 0);
  assert.equal(clients, 1);
  assert.deepEqual(output, ['message_id=20', 'message_id=21']);
  const document = path.join(dir, 'report.pdf');
  fs.writeFileSync(document, 'fixture');
  assert.throws(() => prepareOperation(parseArgs(['-g', files[0], document])), { code: 'group_type' });
});

test('direct document preserves original bytes and sendFile returns the Bot API receipt', async t => {
  const file = path.join(directory(t), 'original.mov');
  fs.writeFileSync(file, 'original');
  const env = { TELEGRAM_CHAT_ID: 'owner', TELEGRAM_BOT_TOKEN: 'fake' };
  const receipt = { message_id: 2, document: { file_size: 8, file_id: 'downloadable' } };
  const botFactory = () => ({ async sendDocument(chat, sent) {
    assert.equal(chat, 'owner'); assert.equal(sent, file); return receipt;
  } });
  assert.equal(await sendFile(file, { document: true, env, botFactory }), receipt);
  for (const flags of [['-d', '-f'], ['--document']]) {
    const output = [];
    assert.equal(await runCli([...flags, file], { env, botFactory, output: v => output.push(v), errorOutput: assert.fail }), 0);
    assert.deepEqual(output, ['bytes=8', 'message_id=2']);
  }
});

test('cloud CLI converts oversized video before sending, then removes only its encoded copy', async t => {
  const file = path.join(directory(t), 'original.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1', '-c:v', 'libx264', file]);
  fs.truncateSync(file, 51 * 1024 * 1024);
  let uploaded;
  const code = await runCli(['-f', file], { env: { TELEGRAM_CHAT_ID: 'owner', TELEGRAM_BOT_TOKEN: 'fake' },
    output() {}, errorOutput: assert.fail, botFactory: () => ({ async sendVideo(chat, sent, options, fileOptions) {
      uploaded = sent;
      assert.notEqual(sent, file);
      assert.ok(fs.statSync(sent).size < 48 * 1024 * 1024);
      assert.equal(options.supports_streaming, true);
      assert.equal(fileOptions.filename, 'original.mp4');
      return { message_id: 3 };
    } }) });
  assert.equal(code, 0);
  assert.equal(fs.existsSync(uploaded), false);
  assert.equal(fs.statSync(file).size, 51 * 1024 * 1024);
});

test('cloud documents accept the original through 50 MiB inclusive', async t => {
  const file = path.join(directory(t), 'original.bin');
  fs.writeFileSync(file, '');
  const limit = 50 * 1024 * 1024;
  fs.truncateSync(file, limit);
  const env = { TELEGRAM_CHAT_ID: 'owner', TELEGRAM_BOT_TOKEN: 'fake' };
  let sends = 0;
  const botFactory = () => ({ async sendDocument(chat, sent) {
    sends++;
    assert.equal(sent, file);
    return { message_id: 1 };
  } });
  assert.equal((await sendFile(file, { document: true, env, botFactory })).message_id, 1);
  fs.truncateSync(file, limit + 1);
  await assert.rejects(sendFile(file, { document: true, env, botFactory }), { code: 'file_too_large' });
  assert.equal(sends, 1);
});

test('albums deliver converted MP4 files and remove them after success, upload failure or conversion failure', async t => {
  const dir = directory(t);
  t.mock.method(os, 'tmpdir', () => dir);
  const video = path.join(dir, 'clip.mov');
  const photo = path.join(dir, 'photo.jpg');
  const broken = path.join(dir, 'broken.webm');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x64:d=1', '-c:v', 'libx264', video]);
  fs.truncateSync(video, 51 * 1024 * 1024);
  fs.writeFileSync(photo, 'fixture');
  fs.writeFileSync(broken, 'invalid');
  const originals = fs.readdirSync(dir).sort();
  for (const outcome of ['success', 'upload failure', 'conversion failure']) {
    let uploads = 0;
    const errors = [];
    const second = outcome === 'conversion failure' ? broken : photo;
    const code = await runCli(['-g', video, second], {
      env: { TELEGRAM_CHAT_ID: 'owner', TELEGRAM_BOT_TOKEN: 'fake' },
      output() {}, errorOutput: value => errors.push(value),
      botFactory: () => ({ async sendMediaGroup(chatId, [clip, image]) {
        uploads++;
        assert.equal(image.media, photo);
        assert.notEqual(clip.media, video);
        assert.equal(clip.fileOptions.filename, 'clip.mp4');
        assert.equal(clip.supports_streaming, true);
        assert.equal(fs.readFileSync(clip.media).toString('ascii', 4, 8), 'ftyp');
        if (outcome === 'upload failure') throw new Error('upload interrupted');
        return [{ message_id: 1 }, { message_id: 2 }];
      } })
    });
    assert.equal(code, outcome === 'success' ? 0 : 1, errors.join('\n'));
    assert.equal(uploads, outcome === 'conversion failure' ? 0 : 1);
    if (outcome === 'conversion failure') assert.match(errors[0], /video_conversion_failed/);
    assert.deepEqual(fs.readdirSync(dir).sort(), originals, outcome);
  }
});

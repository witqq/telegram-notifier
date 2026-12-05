import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import ffmpegPath from 'ffmpeg-static';
import { botApiConfig } from './bot-api-config.js';

const CLOUD_ENCODING_TARGET = 48 * 1024 * 1024;

/** Длительность и размер кадра из вывода ffmpeg: Telegram без них рисует превью квадратом. */
export function probeVideo(filePath) {
  const r = spawnSync(ffmpegPath, ['-hide_banner', '-i', filePath], { encoding: 'utf8' });
  const text = r.stderr || '';
  const d = text.match(/Duration: (\d+):(\d+):(\d+\.?\d*)/);
  const s = text.match(/Video: .*?, (\d{2,5})x(\d{2,5})/);
  if (!d || !s) throw new Error(`ffmpeg не распознал видео: ${filePath}`);
  return { duration: +d[1] * 3600 + +d[2] * 60 + +d[3], width: +s[1], height: +s[2] };
}

/**
 * Файл, который Telegram проиграет в чате: H.264 + AAC в MP4 с индексом в начале.
 * Исходник крупнее лимита загрузки или в другом контейнере пережимается в битрейт,
 * который укладывается в лимит; иначе уходит как есть.
 */
export function playableVideo(filePath, info, { uploadLimit, mode } = botApiConfig()) {
  const ext = path.extname(filePath).toLowerCase();
  const size = fs.statSync(filePath).size;
  if (mode === 'local' && size > uploadLimit) throw new Error('Видео превышает лимит локального Bot API (2000 МБ)');
  if (size <= uploadLimit && ['.mp4', '.m4v'].includes(ext)) return { file: filePath, info };

  info ??= probeVideo(filePath);
  const audioKbps = 128;
  const targetBytes = mode === 'cloud' ? Math.min(uploadLimit, CLOUD_ENCODING_TARGET) : uploadLimit;
  const totalKbps = Math.floor((targetBytes * 8) / 1000 / info.duration * 0.95);
  const videoKbps = Math.min(8000, totalKbps - audioKbps);
  if (videoKbps < 300) throw new Error(`Видео ${info.duration.toFixed(0)} с не уложить в 50 МБ с приемлемым качеством; отправьте частями`);
  // Кадр больше 1080p на таком битрейте только теряет резкость.
  const scale = Math.max(info.width, info.height) > 1920
    ? ['-vf', "scale='if(gt(iw,ih),1920,-2)':'if(gt(iw,ih),-2,1920)'"] : [];
  const out = path.join(os.tmpdir(), `notify-telegram-${process.pid}-${randomUUID()}.mp4`);
  const r = spawnSync(ffmpegPath, [
    '-hide_banner', '-v', 'error', '-y', '-i', filePath, ...scale,
    '-c:v', 'libx264', '-preset', 'medium', '-b:v', `${videoKbps}k`, '-maxrate', `${Math.round(videoKbps * 1.5)}k`,
    '-bufsize', `${videoKbps * 2}k`, '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', `${audioKbps}k`, '-movflags', '+faststart', out,
  ], { stdio: ['ignore', 'ignore', 'ignore'] });
  if (r.status !== 0) {
    fs.rmSync(out, { force: true });
    throw new Error('ffmpeg не смог пережать видео');
  }
  if (fs.statSync(out).size > uploadLimit) {
    fs.rmSync(out, { force: true });
    throw new Error('Пережатое видео всё ещё больше 50 МБ; отправьте частями');
  }
  try { return { file: out, info: probeVideo(out), temp: true }; }
  catch (error) { fs.rmSync(out, { force: true }); throw error; }
}

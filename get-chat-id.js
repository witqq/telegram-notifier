#!/usr/bin/env node

import TelegramBot from 'node-telegram-bot-api';
import { botApiConfig, localBotRequest, redactSecrets } from './lib/bot-api-config.js';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '.env') });

const token = process.env.TELEGRAM_BOT_TOKEN;

if (!token) {
  console.error('❌ TELEGRAM_BOT_TOKEN not found in .env');
  process.exit(1);
}

const config = botApiConfig();
const bot = new TelegramBot(token, { polling: true, baseApiUrl: config.baseApiUrl,
  request: config.mode === 'local' ? localBotRequest(config.port) : config.request });

console.log('🤖 Bot started. Send any message to the bot to get your chat_id...');

bot.on('polling_error', (error) => { console.error(redactSecrets(error.message)); });

bot.on('message', async (msg) => {
  const chatId = msg.chat.id;
  const username = msg.from.username || msg.from.first_name;

  console.log(`\n✅ Chat ID found: ${chatId}`);
  console.log(`   User: ${username}`);
  console.log(`\nAdd this to your .env file:`);
  console.log(`TELEGRAM_OWNER_CHAT_ID=${chatId}`);

  await bot.sendMessage(chatId, '✅ Chat ID detected! Check your terminal.');
  await bot.stopPolling();

  process.exit(0);
});

const selections = require('../../lib/selections');

/**
 * Sticker Command
 * Image/video → WhatsApp sticker (auto-compressed) with pack metadata.
 *
 * Uses the shared ffmpeg resolver, preferring a system binary and falling back
 * to the packaged binary when it runs on this host.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const crypto = require('crypto');
const webp = require('node-webpmux');
const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const config = require('../../config');
const getFfmpeg = require('../../lib/ffmpeg');
const { getTempDir, deleteTempFile, holdTemp } = require('../../lib/tempManager');

// Streaming input cap prevents huge replied documents from consuming worker RAM/disk.
const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_ANIMATED_STICKER = 1000 * 1024; // WhatsApp rejects animated stickers over ~1 MB

const runFfmpeg = (args) => new Promise((resolve, reject) => {
  execFile(getFfmpeg(), args, { maxBuffer: 8 * 1024 * 1024, timeout: 180000 }, (err, _stdout, stderr) => {
    if (err) {
      err.message = `${err.message}${stderr ? ` — ${String(stderr).trim().split('\n').pop()}` : ''}`;
      return reject(err);
    }
    resolve();
  });
});

module.exports = {
  worker: true,
  name: 'sticker',
  aliases: ['s', 'stiker', 'stc'],
  description: 'Convert image or video to sticker (auto compression)',
  usage: '.sticker (reply to media)',
  category: 'general',

  async execute(sock, msg, args, extra) {
    const chatId = extra.from;
    let targetMessage = msg;

    const ctxInfo = msg.message?.extendedTextMessage?.contextInfo
      || msg.message?.imageMessage?.contextInfo
      || msg.message?.videoMessage?.contextInfo;
    if (ctxInfo?.quotedMessage) {
      targetMessage = {
        key: {
          remoteJid: chatId,
          id: ctxInfo.stanzaId,
          participant: ctxInfo.participant,
        },
        message: ctxInfo.quotedMessage,
      };
    }

    const mediaMessage =
      targetMessage.message?.imageMessage ||
      targetMessage.message?.videoMessage ||
      targetMessage.message?.documentMessage ||
      targetMessage.message?.stickerMessage;

    if (!mediaMessage) {
      return extra.reply('📎 Reply to an image or video with .sticker');
    }
    const mediaKind = targetMessage.message?.imageMessage ? 'image'
      : targetMessage.message?.videoMessage ? 'video'
        : targetMessage.message?.documentMessage ? 'document' : 'sticker';
    const declaredBytes = Number(mediaMessage.fileLength) || 0;
    if (declaredBytes > MAX_INPUT_BYTES) return extra.reply('❌ Sticker source files must be 50 MB or smaller.');

    const tempDir = getTempDir();
    const timestamp = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tempInput = path.join(tempDir, `sticker_${timestamp}_in`);
    const tempOutput = path.join(tempDir, `sticker_${timestamp}_out.webp`);
    const tempOutput2 = path.join(tempDir, `sticker_${timestamp}_fallback.webp`);
    const tempFiles = [tempInput, tempOutput, tempOutput2];
    const releaseHolds = tempFiles.map(holdTemp);

    try {
      let inputBytes = 0;
      const source = await downloadContentFromMessage(mediaMessage, mediaKind);
      const cap = new Transform({
        transform(chunk, _encoding, callback) {
          inputBytes += chunk.length;
          if (inputBytes > MAX_INPUT_BYTES) {
            callback(Object.assign(new Error('sticker source exceeds 50 MB'), { code: 'STICKER_INPUT_TOO_BIG' }));
            return;
          }
          callback(null, chunk);
        },
      });
      await pipeline(source, cap, fs.createWriteStream(tempInput, { flags: 'wx', mode: 0o600 }));
      if (!inputBytes) return extra.reply('❌ Failed to download media. Please try again.');

      const isAnimated =
        mediaMessage.mimetype?.includes('gif') ||
        mediaMessage.mimetype?.includes('video') ||
        (mediaMessage.seconds || 0) > 0;

      const scale = 'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000';
      const baseArgs = isAnimated
        ? ['-i', tempInput, '-vf', `${scale},fps=15`, '-c:v', 'libwebp', '-preset', 'default', '-loop', '0', '-vsync', '0', '-pix_fmt', 'yuva420p', '-quality', '75', '-compression_level', '6', tempOutput]
        : ['-i', tempInput, '-vf', `${scale},format=rgba`, '-c:v', 'libwebp', '-preset', 'default', '-loop', '0', '-vsync', '0', '-pix_fmt', 'yuva420p', '-quality', '75', '-compression_level', '6', tempOutput];

      await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', ...baseArgs]);

      let webpBuffer = fs.readFileSync(tempOutput);

      if (isAnimated && webpBuffer.length > MAX_ANIMATED_STICKER) {
        const isLargeFile = inputBytes / 1024 > 5000;
        const fallbackArgs = isLargeFile
          ? ['-y', '-hide_banner', '-loglevel', 'error', '-i', tempInput, '-t', '2', '-vf', `${scale},fps=8`, '-c:v', 'libwebp', '-preset', 'default', '-loop', '0', '-vsync', '0', '-pix_fmt', 'yuva420p', '-quality', '30', '-compression_level', '6', '-b:v', '100k', tempOutput2]
          : ['-y', '-hide_banner', '-loglevel', 'error', '-i', tempInput, '-t', '3', '-vf', `${scale},fps=12`, '-c:v', 'libwebp', '-preset', 'default', '-loop', '0', '-vsync', '0', '-pix_fmt', 'yuva420p', '-quality', '45', '-compression_level', '6', '-b:v', '150k', tempOutput2];

        await runFfmpeg(fallbackArgs);
        if (fs.existsSync(tempOutput2) && fs.statSync(tempOutput2).size > 0) {
          webpBuffer = fs.readFileSync(tempOutput2);
        }
      }

      // Embed pack metadata so WhatsApp shows the pack name
      const img = new webp.Image();
      await img.load(webpBuffer);

      const json = {
        'sticker-pack-id': crypto.randomBytes(32).toString('hex'),
        'sticker-pack-name': config.packname || 'Made by',
        emojis: ['📖'],
      };

      const exifAttr = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
      ]);

      const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
      const exif = Buffer.concat([exifAttr, jsonBuffer]);
      exif.writeUIntLE(jsonBuffer.length, 14, 4);

      img.exif = exif;
      const finalBuffer = await img.save(null);

      await sock.sendMessage(extra.from, { sticker: finalBuffer }, selections.quoteOpts(msg));
    } catch (error) {
      console.error('Sticker command error:', error);
      await extra.reply(
        error.code === 'STICKER_INPUT_TOO_BIG'
          ? '❌ Sticker source files must be 50 MB or smaller.'
          : error.code === 'NO_FFMPEG' || /ENOENT/.test(error.message || '')
            ? '❌ ffmpeg is not installed on this host — run `npm install` or install ffmpeg (Termux: `pkg install ffmpeg`).'
            : '❌ Failed to create sticker. Make sure the media is valid.'
      );
    } finally {
      tempFiles.forEach(file => deleteTempFile(file));
      releaseHolds.forEach(release => release());
    }
  },
};

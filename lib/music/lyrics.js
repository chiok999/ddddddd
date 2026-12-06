'use strict';

/**
 * Best-effort lyric tags from LRCLIB only. We intentionally do not scrape
 * catalog sites or decrypt their lyric payloads; absence of a licensed/public
 * result simply leaves lyrics out of the ID3 tags.
 */
const C = require('./constants');
const http = require('./http');
const { clean } = require('./model');

/** LRC timestamps are not useful inside an ID3 USLT frame. */
function stripTimestamps(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/\[\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?\]/g, '').trimEnd())
    .filter((line, i, all) => line.trim() || (i > 0 && i < all.length - 1))
    .join('\n')
    .trim();
}

async function viaLrclib(track, signal) {
  const artist = track.artists?.[0] || '';
  const duration = Math.round((track.durationMs || 0) / 1000);
  const base = { artist_name: artist, track_name: track.title, album_name: track.album || '' };
  const headers = { 'User-Agent': C.LYRICS_UA, Accept: 'application/json' };
  const opts = { headers, signal };

  const exact = await http.getJson(`${C.LRCLIB_API}/get`, {
    ...opts, params: { ...base, ...(duration ? { duration } : {}) },
  }).catch(() => null);
  if (exact?.plainLyrics || exact?.syncedLyrics) {
    return {
      plain: clean(exact.plainLyrics) || stripTimestamps(exact.syncedLyrics),
      synced: clean(exact.syncedLyrics), source: 'lrclib-get',
    };
  }
  if (signal?.aborted) return null;

  const rows = await http.getJson(`${C.LRCLIB_API}/search`, {
    ...opts, params: { ...base, q: `${artist} ${track.title}`.trim() },
  }).catch(() => []);
  const usable = Array.isArray(rows) ? rows : [];
  const wanted = duration || 0;
  const pick = (wanted
    ? usable.find((r) => Math.abs(Number(r.duration) - wanted) <= C.MAX_DURATION_DRIFT)
    : null) || usable[0];
  if (!pick) return null;
  const plain = clean(pick.plainLyrics) || stripTimestamps(pick.syncedLyrics);
  if (!plain) return null;
  return { plain, synced: clean(pick.syncedLyrics), source: 'lrclib-search' };
}

/** @returns {Promise<{plain:string,synced:string,source:string}|null>} */
async function getLyrics(track) {
  if (!track?.title) return null;
  return http.withTimeout((signal) => viaLrclib(track, signal), C.TAG_TIMEOUT_MS, null);
}

/** Best-effort artwork bytes for an ID3 APIC frame. */
async function fetchCover(url) {
  if (!clean(url)) return null;
  try {
    const buf = await http.withTimeout(
      (signal) => http.getBuffer(url, { maxBytes: C.MAX_COVER_BYTES, headers: { Accept: 'image/*' }, signal }),
      C.TAG_TIMEOUT_MS, null,
    );
    if (!buf || buf.length < 16) return null;
    const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    const png = buf[0] === 0x89 && buf.toString('ascii', 1, 4) === 'PNG';
    return jpeg || png ? buf : null;
  } catch { return null; }
}

module.exports = { stripTimestamps, getLyrics, fetchCover };

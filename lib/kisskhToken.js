'use strict';

// KissKh's current client computes its episode token from the site's common.js
// bundle. Run that untrusted bundle inside QuickJS's WebAssembly sandbox, never
// in Node's VM or the bot process. The sandbox has no network, filesystem, or
// Node globals and is bounded by memory and execution-time limits.
const { getQuickJS, shouldInterruptAfterDeadline } = require('quickjs-emscripten');
const { publicFetch } = require('./publicFetch');

const MAX_HTML_BYTES = 1024 * 1024;
const MAX_SCRIPT_BYTES = 4 * 1024 * 1024;
const TOKEN_MEMORY_BYTES = 32 * 1024 * 1024;
const TOKEN_DEADLINE_MS = 3000;
const TOKEN_SCRIPT_TTL_MS = 6 * 60 * 60 * 1000;
const APP_VERSION = '2.8.10';
const PLATFORM_VERSION = 4830201;
const APP_NAME = 'kisskh';

let cachedScript = null;
let cachedAt = 0;
let loadingScript = null;
let quickJsPromise = null;

const fail = (message, code) => Object.assign(new Error(message), { code });

async function readTextBounded(response, limit, label) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > limit) {
    try { await response.body?.cancel(); } catch { /* best effort */ }
    throw fail(`${label} is too large`, 'KISSKH_TOO_BIG');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw fail(`${label} is too large`, 'KISSKH_TOO_BIG');
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, size).toString('utf8');
  } finally {
    try { await reader.cancel(); } catch { /* best effort */ }
    try { reader.releaseLock(); } catch { /* best effort */ }
  }
}

function decodeHtmlAttr(value) {
  return String(value).replace(/&amp;/gi, '&').replace(/&#x([\da-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));
}

function commonScriptUrl(html, baseUrl) {
  const tags = String(html).match(/<script\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const src = /\bsrc\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2];
    if (!src || !/common/i.test(src)) continue;
    let url;
    try { url = new URL(decodeHtmlAttr(src), new URL('index.html', baseUrl)); }
    catch { throw fail('KissKh token script URL is invalid', 'KISSKH_BAD_RESPONSE'); }
    const base = new URL(baseUrl);
    // The upstream client uses the same site's common bundle. Don't let HTML
    // point this fetch at an unrelated host, even though publicFetch also
    // blocks private addresses and unsafe redirects.
    if (url.protocol !== 'https:' || url.origin !== base.origin || url.username || url.password) {
      throw fail('KissKh token script URL is unsafe', 'KISSKH_UNSAFE_SOURCE');
    }
    return url.href;
  }
  throw fail('KissKh token script was not found', 'KISSKH_BAD_RESPONSE');
}

async function getTokenScript(baseUrl) {
  const now = Date.now();
  if (cachedScript && now - cachedAt < TOKEN_SCRIPT_TTL_MS) return cachedScript;
  if (loadingScript) return loadingScript;
  loadingScript = (async () => {
    const base = new URL(baseUrl);
    const landingUrl = new URL('index.html', base).href;
    const landing = await publicFetch(landingUrl, { signal: AbortSignal.timeout(15000) });
    if (!landing.ok) throw fail(`KissKh landing page HTTP ${landing.status}`, 'KISSKH_HTTP');
    const html = await readTextBounded(landing, MAX_HTML_BYTES, 'KissKh landing page');
    const scriptUrl = commonScriptUrl(html, base.href);
    const response = await publicFetch(scriptUrl, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw fail(`KissKh token script HTTP ${response.status}`, 'KISSKH_HTTP');
    const code = await readTextBounded(response, MAX_SCRIPT_BYTES, 'KissKh token script');
    if (!code.includes('_0x54b991')) throw fail('KissKh token function was not present', 'KISSKH_BAD_RESPONSE');
    cachedScript = code;
    cachedAt = Date.now();
    return code;
  })();
  try { return await loadingScript; }
  finally { loadingScript = null; }
}

async function generateKissKhToken(episodeId, guid, { baseUrl } = {}) {
  const id = Number(episodeId);
  if (!Number.isSafeInteger(id) || id < 1) throw fail('Invalid KissKh episode identifier', 'KISSKH_BAD_ID');
  if (typeof guid !== 'string' || !/^[a-z\d]{32}$/i.test(guid)) throw fail('Invalid KissKh token scope', 'KISSKH_BAD_ID');

  const code = await getTokenScript(baseUrl);
  if (!quickJsPromise) quickJsPromise = getQuickJS();
  const QuickJS = await quickJsPromise;
  const args = [id, null, APP_VERSION, guid, PLATFORM_VERSION, APP_NAME, APP_NAME, APP_NAME, APP_NAME, APP_NAME, APP_NAME]
    .map((value) => JSON.stringify(value)).join(',');
  const source = `${code}\n;_0x54b991(${args})`;
  let token;
  try {
    token = QuickJS.evalCode(source, {
      memoryLimitBytes: TOKEN_MEMORY_BYTES,
      shouldInterrupt: shouldInterruptAfterDeadline(Date.now() + TOKEN_DEADLINE_MS),
    });
  } catch {
    throw fail('KissKh token generation failed in the isolated runtime', 'KISSKH_TOKEN_FAILED');
  }
  if ((typeof token !== 'string' && typeof token !== 'number') || String(token).length < 1 || String(token).length > 2048) {
    throw fail('KissKh returned an invalid token', 'KISSKH_TOKEN_FAILED');
  }
  return String(token);
}

function _resetForTests() {
  cachedScript = null;
  cachedAt = 0;
  loadingScript = null;
  quickJsPromise = null;
}

module.exports = { generateKissKhToken, _resetForTests, _commonScriptUrl: commonScriptUrl };

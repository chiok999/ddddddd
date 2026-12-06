'use strict';

// Fetch an untrusted provider URL without following redirects into private
// networks. Every URL/hop is HTTPS-only and every fresh DNS lookup is pinned to
// a public answer set. Never forward credentials across origins.
const { Agent } = require('undici');
const { safeUrl, publicLookup } = require('./publicMediaDownload');

const dispatcher = new Agent({ connect: { lookup: publicLookup() } });
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

async function publicFetch(initialUrl, options = {}) {
  let current = safeUrl(initialUrl);
  const maxRedirects = Math.max(0, Math.min(5, Number(options.maxRedirects ?? 5)));
  const headers = new Headers(options.headers || {});
  const method = String(options.method || 'GET').toUpperCase();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await fetch(current.href, {
      ...options,
      method,
      headers,
      redirect: 'manual',
      dispatcher,
      maxRedirects: undefined,
    });
    if (!REDIRECTS.has(response.status)) return response;
    const location = response.headers.get('location');
    try { await response.body?.cancel(); } catch { /* best effort */ }
    if (!location || hop === maxRedirects) {
      throw Object.assign(new Error('Public media redirect limit reached'), { code: 'UNSAFE_SOURCE' });
    }
    const next = safeUrl(new URL(location, current).href);
    if (next.origin !== current.origin) {
      for (const name of ['authorization', 'cookie', 'proxy-authorization']) headers.delete(name);
    }
    current = next;
  }
  throw Object.assign(new Error('Public media redirect limit reached'), { code: 'UNSAFE_SOURCE' });
}

module.exports = { publicFetch };

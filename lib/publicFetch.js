'use strict';

// Fetch an untrusted provider URL without following redirects into private
// networks. Every URL/hop is HTTPS-only and every fresh DNS lookup is pinned to
// a public answer set. Never forward credentials across origins.
const { Agent, fetch: undiciFetch } = require('undici');
const { safeUrl, publicLookup } = require('./publicMediaDownload');

const dispatcher = new Agent({ connect: { lookup: publicLookup() } });
const initialGlobalFetch = globalThis.fetch;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

async function publicFetch(initialUrl, options = {}, fetchImpl) {
  const { allowPrivateHosts = false, ...fetchOptions } = options;
  // Pair the injected Agent with fetch from the same Undici package. If a test
  // or host intentionally replaces global fetch, continue honoring that hook.
  const requestFetch = fetchImpl || (globalThis.fetch !== initialGlobalFetch ? globalThis.fetch : undiciFetch);
  // `allowPrivateHosts` is reserved for isolated loopback fixtures. Production
  // callers never enable it; normal requests always use the strict public URL
  // and DNS-pinning checks below.
  const validate = (value) => {
    if (!allowPrivateHosts) return safeUrl(value);
    const parsed = new URL(String(value));
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw Object.assign(new Error('Unsafe media URL'), { code: 'UNSAFE_SOURCE' });
    }
    return parsed;
  };
  let current = validate(initialUrl);
  const maxRedirects = Math.max(0, Math.min(5, Number(fetchOptions.maxRedirects ?? 5)));
  const headers = new Headers(fetchOptions.headers || {});
  const method = String(fetchOptions.method || 'GET').toUpperCase();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const response = await requestFetch(current.href, {
      ...fetchOptions,
      method,
      headers,
      redirect: 'manual',
      ...(allowPrivateHosts ? {} : { dispatcher }),
      maxRedirects: undefined,
    });
    if (!REDIRECTS.has(response.status)) return response;
    const location = response.headers.get('location');
    try { await response.body?.cancel(); } catch { /* best effort */ }
    if (!location || hop === maxRedirects) {
      throw Object.assign(new Error('Public media redirect limit reached'), { code: 'UNSAFE_SOURCE' });
    }
    const next = validate(new URL(location, current).href);
    if (next.origin !== current.origin) {
      for (const name of ['authorization', 'cookie', 'proxy-authorization']) headers.delete(name);
    }
    current = next;
  }
  throw Object.assign(new Error('Public media redirect limit reached'), { code: 'UNSAFE_SOURCE' });
}

module.exports = { publicFetch };

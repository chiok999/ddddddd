'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createBotFixture, clearHostConfig } = require('./test-sandbox');

clearHostConfig();
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kk-subtitles-'));
const root = createBotFixture(temp);
process.chdir(root);
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
const ffmpeg = require('@ffmpeg-installer/ffmpeg').path;
const config = require(path.join(root, 'config'));
const kisskh = require(path.join(root, 'lib/kisskh'));
const engine = require(path.join(root, 'lib/movies/adapter'));
const host = require(path.join(root, 'lib/movies/host'));
const disk = require(path.join(root, 'lib/diskSpace'));
const command = require(path.join(root, 'commands/kisskh'));

const srt = '1\n00:00:00,100 --> 00:00:01,900\nSubtitle fixture\n';

test('KissKh follows UDB token inputs inside a restricted QuickJS sandbox', async () => {
  const tokenSandbox = require(path.join(root, 'lib/kisskhToken'));
  tokenSandbox._resetForTests();
  const originalFetch = global.fetch;
  const calls = [];
  const source = `function _0x54b991(id, _unused, version, guid, platform, app) {
    if (typeof process !== 'undefined' || typeof require !== 'undefined' || typeof fetch !== 'undefined') throw new Error('host globals leaked');
    return 'fixture-' + id + '-' + guid + '-' + version + '-' + platform + '-' + app;
  }`;
  global.fetch = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.endsWith('/index.html')) return new Response('<script src="/assets/common.js"></script>', { status: 200 });
    if (target.endsWith('/assets/common.js')) return new Response(source, { status: 200 });
    if (target.includes('/api/DramaList/Episode/123.png?')) return new Response(JSON.stringify({ Video: 'https://cdn.example.test/video.m3u8' }), { status: 200 });
    if (target.includes('/api/Sub/123?')) return new Response('[]', { status: 200 });
    throw new Error(`unexpected KissKh request: ${target}`);
  };
  try {
    const result = await kisskh.stream(123);
    assert.equal(result.url, 'https://cdn.example.test/video.m3u8');
    assert.equal(result.kind, 'hls');
    assert.match(calls[2], /kkey=fixture-123-62f176f3bb1b5b8e70e39932ad34a0c7-2\.8\.10-4830201-kisskh/);
    assert.equal(await kisskh.subtitle(123), null);
    assert.ok(calls.some((url) => url.includes('/api/Sub/123?kkey=fixture-123-VgV52sWhwvBSf8BsM3BRY9weWiiCbtGp-2.8.10-4830201-kisskh')));
    assert.equal(calls.filter((url) => url.endsWith('/assets/common.js')).length, 1);
  } finally {
    global.fetch = originalFetch;
    tokenSandbox._resetForTests();
  }
});

test('KissKh token scripts are interrupted after the sandbox deadline', async () => {
  const tokenSandbox = require(path.join(root, 'lib/kisskhToken'));
  tokenSandbox._resetForTests();
  const originalFetch = global.fetch;
  global.fetch = async (url) => String(url).endsWith('/index.html')
    ? new Response('<script src="/assets/common.js"></script>', { status: 200 })
    : new Response('function _0x54b991(){ while(true) {} }', { status: 200 });
  try {
    await assert.rejects(kisskh.stream(123), { code: 'KISSKH_TOKEN_FAILED' });
  } finally {
    global.fetch = originalFetch;
    tokenSandbox._resetForTests();
  }
});

test('KissKh embeds the right subtitle for episodes and movies and falls back safely', async () => {
  const sample = path.join(temp, 'sample.mp4');
  execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', sample]);
  const originals = [];
  const replace = (obj, name, value) => { originals.push([obj, name, obj[name]]); obj[name] = value; };
  let delivered = [], sidecars = [], requested = [], reservations = 0, releases = 0, mode = 'embedded';
  replace(kisskh, 'stream', async () => ({ url: 'fixture', kind: 'http' }));
  replace(kisskh, 'subtitle', async id => { requested.push(id); return mode === 'absent' ? null : { text: srt, language: 'en' }; });
  replace(engine, 'targetFile', async () => path.join(root, 'temp', 'movie_test.mp4'));
  replace(engine, 'download', async (_source, dest) => { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(sample, dest); return { file: dest }; });
  replace(host, 'defaultQuality', () => 720);
  replace(host, 'maxDownloadMB', () => 2000);
  replace(host, 'ffmpegPath', () => mode === 'no-ffmpeg' ? null : mode === 'broken' ? '/nonexistent-ffmpeg' : ffmpeg);
  replace(host, 'release', async () => true);
  const reserve = () => { reservations++; let done = false; return { release() { if (!done) { done = true; releases++; } } }; };
  replace(disk, 'reserveMovieSpace', reserve);
  replace(disk, 'reserveSpace', (...args) => { if (mode === 'no-space') throw Object.assign(new Error('disk full'), { code: 'NOT_ENOUGH_DISK' }); return reserve(...args); });
  replace(host, 'deliver', async (_sock, _chat, _msg, { file }) => {
    if (mode === 'send-failure') throw new Error('send failed');
    const probe = execFileSync(ffmpeg, ['-hide_banner', '-i', file, '-f', 'null', '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    // FFmpeg writes stream inspection to stderr; extract the subtitle directly instead.
    if (mode === 'embedded') {
      const extracted = path.join(temp, 'extracted.srt');
      execFileSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-i', file, '-map', '0:s:0', extracted]);
      assert.match(fs.readFileSync(extracted, 'utf8'), /Subtitle fixture/);
      fs.rmSync(extracted);
    }
    delivered.push(file);
    void probe;
  });
  replace(host, 'sendSubtitle', async (_sock, _chat, _msg, { file }) => { sidecars.push(fs.readFileSync(file, 'utf8')); });
  try {
    config.movies.subtitles = true;
    for (const isMovie of [false, true]) {
      await command._fetchEpisode({}, {}, 'chat', { title: 'Fixture', isMovie }, { id: isMovie ? 22 : 11, number: 1, subs: 0 });
    }
    assert.deepEqual(requested, [11, 22], 'each episode checks its own subtitle even with an absent count');
    assert.equal(delivered.length, 2);
    assert.equal(sidecars.length, 0, 'no separate subtitle when mux succeeds');
    for (const file of delivered) assert.equal(fs.existsSync(file), false, 'muxed files cleaned');
    for (mode of ['no-ffmpeg', 'broken', 'no-space']) {
      await command._fetchEpisode({}, {}, 'chat', { title: 'Fixture', isMovie: false }, { id: 33, number: 1, subs: 1 });
    }
    assert.deepEqual(sidecars, [srt, srt, srt]);
    mode = 'absent';
    await command._fetchEpisode({}, {}, 'chat', { title: 'Fixture', isMovie: false }, { id: 44, number: 1 });
    assert.equal(sidecars.length, 3);
    config.movies.subtitles = false;
    await command._fetchEpisode({}, {}, 'chat', { title: 'Fixture', isMovie: false }, { id: 55, number: 1 });
    assert.equal(requested.includes(55), false);
    config.movies.subtitles = true;
    mode = 'send-failure';
    await assert.rejects(command._fetchEpisode({}, {}, 'chat', { title: 'Fixture', isMovie: false }, { id: 66, number: 1 }), /send failed/);
    assert.equal(reservations, releases, 'all disk reservations released');
    assert.deepEqual(fs.readdirSync(path.join(root, 'temp')), [], 'all temporary files are cleaned');
  } finally {
    for (const [obj, name, value] of originals.reverse()) obj[name] = value;
  }
});

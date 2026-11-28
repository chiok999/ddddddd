#!/usr/bin/env node
'use strict';
// Self-contained transcoder benchmark harness (no server, login, or provider).
// Generates a synthetic 1080p fast-start MP4, runs the real transcoder against
// it, and prints time-to-first-segment, realtime speed factor, and output
// bitrate (data bundle usage in kbps and MB/hour).

const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const config = require('./config');
const { createTranscoder, chooseFfmpeg, ffmpegCandidates } = require('./transcode');

async function main() {
  const durationSec = Number(process.argv[2]) || 60;
  const bin = await chooseFfmpeg(ffmpegCandidates());
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'troy-bench-'));
  const sourceFile = path.join(dir, 'source.mp4');
  let server = null;
  let transcoder = null;

  try {
    console.log(`FFmpeg:   ${bin}`);
    console.log(`CPUs:     ${os.cpus().length}`);
    console.log(`Ladder:   ${config.ladder().join(', ')}`);
    console.log(`HLS time: ${config.hlsTime()} s`);
    console.log(`Lead cap: ${config.leadCapSeconds() || 'uncapped'}`);
    console.log(`Generating ${durationSec}s 1080p synthetic MP4...`);

    const gen = spawnSync(bin, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', String(durationSec),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart',
      sourceFile,
    ], { timeout: 120000 });
    if (gen.status !== 0) throw Error(`Failed to generate fixture: ${String(gen.stderr)}`);

    const stat = await fsp.stat(sourceFile);
    server = http.createServer((req, res) => {
      res.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': String(stat.size),
        'accept-ranges': 'bytes',
      });
      fs.createReadStream(sourceFile).pipe(res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    transcoder = createTranscoder({
      executable: bin,
      tmpdir: dir,
      open: async (_entry, signal) => {
        const res = await fetch(`http://127.0.0.1:${port}/source.mp4`, { signal });
        return res;
      },
    });

    const t0 = Date.now();
    const job = await transcoder.start({ url: `http://127.0.0.1:${port}/source.mp4` }, 'bench');
    const firstSegMs = Date.now() - t0;

    // Wait for full encode completion
    let finished = false;
    while (!finished) {
      const st = await transcoder.status(job.id, 'bench');
      if (!st || !st.active) throw Error(st?.error || 'Transcode stopped unexpectedly');
      if (st.finished) { finished = true; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    const totalMs = Date.now() - t0;
    const realtimeFactor = durationSec / (totalMs / 1000);

    // Measure output bytes per rung for data-bundle accounting
    const rung = job.rungs[0];
    const playlist = await transcoder.read(job.id, 'bench', `${rung}/index.m3u8`);
    const segNames = playlist.data.toString().match(/index\d+\.ts/g) || [];
    let totalBytes = 0;
    for (const seg of segNames) {
      const s = await transcoder.read(job.id, 'bench', `${rung}/${seg}`);
      if (s?.size) totalBytes += s.size;
    }
    const kbps = (totalBytes * 8) / (durationSec * 1000);
    const mbPerHour = (totalBytes / durationSec) * 3600 / (1024 * 1024);

    console.log('\n--- Benchmark Results ---');
    console.log(`First segment:    ${firstSegMs} ms`);
    console.log(`Total encode:     ${(totalMs / 1000).toFixed(2)} s for ${durationSec} s video`);
    console.log(`Realtime factor:  ${realtimeFactor.toFixed(2)}x`);
    console.log(`Output (${rung}p):     ${kbps.toFixed(1)} kbps (~${mbPerHour.toFixed(1)} MB/hour)`);
  } finally {
    await transcoder?.close().catch(() => {});
    if (server) await new Promise((r) => server.close(r));
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => { console.error(err.message || err); process.exit(1); });

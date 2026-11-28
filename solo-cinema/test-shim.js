'use strict';
/**
 * The root index.js exists because a hosting panel will not run anything else.
 *
 * This test is deliberately about the failure mode rather than the happy path
 * alone: a shim that silently exits is worse than no shim at all, because the
 * panel reports "exit code 0" and restarts the container forever, which is
 * exactly what happened before it existed.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const SHIM = path.join(ROOT, 'index.js');

test('the shim points at the engine, not at itself', () => {
  const source = fs.readFileSync(SHIM, 'utf8');
  const engine = path.join(ROOT, 'solo-cinema', 'server.js');
  assert.ok(fs.existsSync(engine), 'solo-cinema/server.js must exist for the shim to reach');
  assert.match(source, /'solo-cinema', 'server\.js'/, 'the shim names the engine explicitly');
  // It must not be a copy: two entry points that both boot a server drift apart.
  assert.doesNotMatch(source, /createServer\s*\(/, 'the shim must not start a server itself');
  assert.match(source, /require\(engine\)/, 'it loads the engine rather than reimplementing it');
});

test('the shim says why it cannot start instead of exiting quietly', () => {
  // A panel reports exit code 0 as a crash and restarts; a shim that exits 0 with
  // no output is indistinguishable from a working boot that died later. So the
  // missing-engine case is run for real, from a directory that lacks the engine.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'troy-shim-'));
  try {
    fs.copyFileSync(SHIM, path.join(dir, 'index.js'));
    const result = spawnSync(process.execPath, [path.join(dir, 'index.js')], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, 1, 'a missing engine is a failure, not a silent success');
    assert.match(result.stderr, /Troy is not in this checkout/);
    // The message must name the path it looked for, or the operator cannot tell
    // a missing clone from a wrong working directory.
    assert.match(result.stderr, /solo-cinema[\\/]server\.js/);
    assert.match(result.stderr, /node solo-cinema\/server\.js/, 'and the way out');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the shim runs the engine from the engine directory, so one .env serves both', () => {
  // Troy loads .env from its working directory. The panel writes .env to the
  // container root, so without a chdir the shim would boot Troy with no password.
  const source = fs.readFileSync(SHIM, 'utf8');
  assert.match(source, /process\.chdir\(/, 'the shim changes into the engine directory');
  const chdirAt = source.indexOf('process.chdir(');
  const requireAt = source.indexOf('require(engine)');
  assert.ok(chdirAt > 0 && chdirAt < requireAt, 'and does so before loading the engine');
});

test('the repository root package.json does not claim to be the engine', () => {
  // The panel runs `npm install` when it sees a package.json here. That install
  // must not pretend this directory is Troy: its start script would then point at
  // the bot's entry, which is the whole problem this shim works around.
  const root = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const engine = JSON.parse(fs.readFileSync(path.join(ROOT, 'solo-cinema', 'package.json'), 'utf8'));
  assert.notEqual(root.name, engine.name, 'the two packages are distinct');
  assert.ok(fs.existsSync(path.join(ROOT, 'Procfile')), 'the root Procfile still belongs to the bot');
});

'use strict';
/**
 * `solo-cinema/index.js` exists because some hosting panels will not run anything
 * else: they hardcode that filename and ignore their own MAIN_FILE setting.
 *
 * These tests are about the failure mode as much as the happy path. A shim that
 * exits 0 with no output is worse than no shim, because the panel reads that as a
 * crash, restarts the container, and hides the cause -- which is exactly what the
 * CoalByte log showed before this file existed.
 *
 * Everything here stays inside solo-cinema/. The bot at the repository root has
 * its own entry point and is not involved in deploying this engine.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ENGINE_DIR = __dirname;
const SHIM = path.join(ENGINE_DIR, 'index.js');

test('the shim starts the engine rather than reimplementing it', () => {
  const source = fs.readFileSync(SHIM, 'utf8');
  assert.ok(fs.existsSync(path.join(ENGINE_DIR, 'server.js')), 'server.js must exist to be started');
  assert.match(source, /require\(engine\)/, 'it loads the engine');
  // Two entry points that both boot a server drift apart; this one must stay thin.
  assert.doesNotMatch(source, /createServer\s*\(/, 'the shim must not start a server itself');
  assert.ok(source.split('\n').length < 80, 'the shim stays small enough to read in one screen');
});

test('a missing engine exits 1 and says why, instead of exiting quietly', () => {
  // Run for real: a copy of the shim alone in a directory with no server.js.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'troy-shim-'));
  try {
    fs.copyFileSync(SHIM, path.join(dir, 'index.js'));
    const result = spawnSync(process.execPath, [path.join(dir, 'index.js')], {
      cwd: dir, encoding: 'utf8', timeout: 15000,
    });
    assert.equal(result.status, 1, 'a missing engine is a failure, not a silent success');
    assert.match(result.stderr, /Troy is not in this directory/);
    // Name the path searched, or the operator cannot tell a bad upload from a bad cwd.
    assert.match(result.stderr, /server\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the engine boots from a directory that is not its own', () => {
  // The panel's working directory is not guaranteed to be the application root,
  // and server.js loads .env from the working directory it is given. The shim
  // fixes that by changing directory first, so this is checked behaviourally:
  // run it from elsewhere with no .env in sight and it must still find the config.
  const anywhere = fs.mkdtempSync(path.join(os.tmpdir(), 'troy-cwd-'));
  try {
    const result = spawnSync(process.execPath, [SHIM], {
      cwd: anywhere, encoding: 'utf8', timeout: 25000, env: { PATH: process.env.PATH, HOME: anywhere },
    });
    const out = `${result.stdout}${result.stderr}`;
    assert.match(out, /Troy is listening/, 'it starts regardless of the caller\'s cwd');
    assert.match(out, /port:\s+\d+/, 'and reports the port it bound');
  } finally {
    fs.rmSync(anywhere, { recursive: true, force: true });
  }
});

test('the deployment docs name this file and where the .env goes', () => {
  // An operator following the notes has to end up with a working boot, so the
  // notes are pinned to the behaviour the tests above actually exercise.
  const readme = fs.readFileSync(path.join(ENGINE_DIR, 'README.md'), 'utf8');
  assert.match(readme, /index\.js/, 'the panel entry point is named');
  assert.match(readme, /MAIN_FILE/, 'why the setting does not work is stated');
  assert.match(readme, /quoted glob|never matches|literal/i, 'and why it fails, not just that it does');
  assert.match(readme, /\.env/i, 'and where the .env belongs relative to this file');
});

'use strict';

// A small synchronous lease prevents two copies sharing a data directory from
// opening the same WhatsApp credentials. Creation and stale-lock takeover use
// atomic filesystem operations; the lease is refreshed while the process lives.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const HEARTBEAT_MS = 10_000;
const STALE_MS = 60_000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function processExists(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function acquireInstanceLock({ filePath, staleMs = STALE_MS, heartbeatMs = HEARTBEAT_MS } = {}) {
  const lockPath = path.resolve(filePath || path.join(process.cwd(), 'database', '.bot-instance.lock'));
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(16).toString('hex');
  const owner = { pid: process.pid, host: os.hostname(), token, startedAt: Date.now() };
  const content = `${JSON.stringify(owner)}\n`;
  let fd = null;
  let acquired = false;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, content, 'utf8');
      fs.fsyncSync(fd);
      acquired = true;
      break;
    } catch (error) {
      if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
      if (error?.code !== 'EEXIST') throw error;
      let current;
      let stat;
      try {
        stat = fs.statSync(lockPath);
        current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {
        // An incomplete lock may be the tiny window between exclusive create
        // and write. Retry rather than deleting a possibly-live owner's lock.
        sleepSync(25);
        continue;
      }
      const age = Date.now() - stat.mtimeMs;
      const sameHostAlive = current?.host === os.hostname() && processExists(Number(current.pid));
      if (sameHostAlive || age < staleMs) {
        const err = new Error(`Another bot process holds the instance lock (pid ${Number(current?.pid) || 'unknown'}, host ${String(current?.host || 'unknown')}).`);
        err.code = 'BOT_INSTANCE_LOCKED';
        throw err;
      }
      // Rename, rather than unlink, so only one contender can claim a stale
      // lease. The unique target preserves evidence for troubleshooting.
      const stalePath = `${lockPath}.stale-${Date.now()}-${token}`;
      try { fs.renameSync(lockPath, stalePath); }
      catch (renameError) { if (renameError?.code !== 'ENOENT') throw renameError; }
    }
  }
  if (!acquired) {
    const err = new Error('Could not acquire the bot instance lock; refusing to start WhatsApp sessions.');
    err.code = 'BOT_INSTANCE_LOCKED';
    throw err;
  }

  let released = false;
  const heartbeat = setInterval(() => {
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (current?.token !== token) {
        clearInterval(heartbeat);
        return;
      }
      const now = new Date();
      fs.utimesSync(lockPath, now, now);
    } catch { /* a lost lease must never be recreated over a new owner */ }
  }, Math.max(1000, heartbeatMs));
  heartbeat.unref?.();

  function release() {
    if (released) return false;
    released = true;
    clearInterval(heartbeat);
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (current?.token !== token) return false;
      fs.unlinkSync(lockPath);
      return true;
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      return false;
    }
  }

  return { lockPath, release };
}

module.exports = { acquireInstanceLock, _processExists: processExists };

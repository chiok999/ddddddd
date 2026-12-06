/**
 * Track active media work without making commands wait for a lane.
 *
 * Downloads reserve disk independently. When memory is critically low we
 * reject immediately rather than silently queue a user behind other jobs.
 */
'use strict';

const os = require('os');
const fs = require('fs');
const config = require('../config');

function cgroupFreeBytes() {
  const pairs = [
    ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.current'],
    ['/sys/fs/cgroup/memory/memory.limit_in_bytes', '/sys/fs/cgroup/memory/memory.usage_in_bytes'],
  ];
  for (const [limitFile, currentFile] of pairs) {
    try {
      const limitText = fs.readFileSync(limitFile, 'utf8').trim();
      const currentText = fs.readFileSync(currentFile, 'utf8').trim();
      if (limitText === 'max') continue;
      const limit = Number(limitText), current = Number(currentText);
      if (Number.isFinite(limit) && Number.isFinite(current) && limit > 0 && limit < 2 ** 60 && current >= 0) {
        return Math.max(0, limit - current);
      }
    } catch { /* try the next cgroup layout */ }
  }
  return null;
}

const lanes = { light: 0, heavy: 0, search: 0 };

async function runInLane(name, fn) {
  if (!Object.hasOwn(lanes, name)) throw new Error(`unknown job lane: ${name}`);
  if (typeof fn !== 'function') throw new TypeError('job must be a function');

  const minimum = Math.max(0, Number(config.queue?.minFreeMB) || 0) * 1024 * 1024;
  let free = cgroupFreeBytes();
  if (free == null) { try { free = os.freemem(); } catch { /* no reliable measurement */ } }
  if (minimum && Number.isFinite(free) && free < minimum) {
    throw Object.assign(new Error('not enough memory to start this request'), { code: 'NOT_ENOUGH_MEMORY' });
  }

  lanes[name]++;
  try { return await fn(); }
  finally { lanes[name]--; }
}

function stats() {
  return Object.fromEntries(Object.entries(lanes).map(([name, running]) => [
    name, { running, waiting: 0, active: running, queued: 0 },
  ]));
}

module.exports = { runInLane, stats };

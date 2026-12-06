'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { acquireInstanceLock } = require('../lib/instanceLock');

test('a live process lock refuses a second owner and releases cleanly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, '.instance.lock');
  const first = acquireInstanceLock({ filePath, heartbeatMs: 1000 });
  try {
    assert.throws(() => acquireInstanceLock({ filePath, heartbeatMs: 1000 }), { code: 'BOT_INSTANCE_LOCKED' });
    assert.equal(first.release(), true);
    const second = acquireInstanceLock({ filePath, heartbeatMs: 1000 });
    assert.equal(second.release(), true);
  } finally { first.release(); }
});

test('an expired remote lock is quarantined before a new owner acquires it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zf-lock-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, '.instance.lock');
  fs.writeFileSync(filePath, JSON.stringify({ pid: 987654321, host: 'retired-host', token: 'old' }));
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(filePath, old, old);
  const lease = acquireInstanceLock({ filePath, staleMs: 1000, heartbeatMs: 1000 });
  try {
    assert.ok(fs.existsSync(filePath));
    assert.ok(fs.readdirSync(dir).some((name) => name.includes('.stale-')));
  } finally { lease.release(); }
});

'use strict';

const fs = require('node:fs');
const { parentPort, workerData } = require('node:worker_threads');

function report(result) { try { parentPort.postMessage(result); } catch { /* caller may have terminated us */ } }

let db;
try {
  const { DatabaseSync } = require('node:sqlite');
  db = new DatabaseSync(workerData.databaseFile);
  db.exec('PRAGMA busy_timeout = 8000');
  const escaped = String(workerData.tempFile).replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  const size = fs.statSync(workerData.tempFile).size;
  const check = new DatabaseSync(workerData.tempFile, { readOnly: true });
  let valid = false;
  try {
    const row = check.prepare('PRAGMA integrity_check').get();
    valid = String(row && Object.values(row)[0] || '').toLowerCase() === 'ok';
  } finally { check.close(); }
  report(valid && size > 0 ? { ok: true, bytes: size } : { ok: false, reason: 'backup-validation-failed' });
} catch (error) {
  report({ ok: false, reason: String(error?.message || error).slice(0, 500) });
} finally {
  try { db?.close(); } catch { /* process is exiting */ }
}

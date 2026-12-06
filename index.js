/**
 * WhatsApp MD Bot - Main Entry Point
 */

// Keep .env, session/ and other cwd-relative runtime files with the bot even
// when the entry point is started from the repository root or a panel script.
const path = require('node:path');
process.chdir(__dirname);

// Baileys and the built-in SQLite store need a current Node runtime.
// Give panel users an actionable message before a dependency crashes on load.
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 13)) {
  console.error(`Node.js ${process.versions.node} is too old. Use Node.js 22.13 or newer (Node 22 LTS is recommended).`);
  process.exit(1);
}

// A fresh install (or a panel reinstall) has no node_modules yet. Say that in
// one line instead of letting the first require() throw a 40-line stack.
(function checkDependencies() {
  try {
    require.resolve('@whiskeysockets/baileys');
  } catch {
    console.error('❌ Dependencies are missing — run `npm install` in this folder.');
    console.error('   Make sure the panel\'s Startup Command runs it, e.g. `npm install && node index.js`.');
    process.exit(1);
  }
})();

// There is no built-in owner. Without OWNER_NUMBER nobody could run owner
// commands, so fail with one clear line instead of starting half-configured.
(function checkOwner() {
  const { ownerNumber } = require('./config');
  if (!ownerNumber.length) {
    console.error('❌ OWNER_NUMBER is not set. Add your WhatsApp number (digits only, with country code) to .env or the panel variables.');
    console.error('   Example: OWNER_NUMBER=265XXXXXXXXX   (optional extra admins: ADMIN_NUMBERS=265AAA...,265BBB...)');
    process.exit(1);
  }
})();

// Production by default: skips the pino-pretty worker thread + dev overhead.
// Override with NODE_ENV=development when debugging locally.
process.env.NODE_ENV = process.env.NODE_ENV || 'production';

// Refuse to open WhatsApp credentials if another live process is already using
// this data directory. For multi-host deployments, keep this path on shared
// storage or configure BOT_INSTANCE_LOCK_FILE to a shared lease location.
let instanceLock = null;
try {
  const dbPath = path.resolve(String(process.env.BOT_DB || path.join(__dirname, 'database', 'bot.sqlite')));
  const lockPath = process.env.BOT_INSTANCE_LOCK_FILE || path.join(path.dirname(dbPath), '.bot-instance.lock');
  instanceLock = require('./lib/instanceLock').acquireInstanceLock({ filePath: lockPath });
} catch (error) {
  console.error(`❌ ${error?.code === 'BOT_INSTANCE_LOCKED' ? error.message : 'Could not acquire the bot instance lock; refusing to start.'}`);
  process.exit(1);
}
const releaseInstanceLock = () => {
  try { instanceLock?.release(); } catch (error) { console.warn(`Could not release bot instance lock: ${error?.message || error}`); }
  instanceLock = null;
};
process.once('exit', releaseInstanceLock);

// Database safety net, before anything else opens SQLite: if the live
// database was lost or damaged (panel reinstall, overwritten file) and a
// validated backup exists, put the backup back — logins included — instead
// of starting empty and forcing everyone to pair again.
try {
  const sqliteStore = require('./lib/sqlite');
  const restored = sqliteStore.restoreFromBackupIfNeeded();
  if (restored.restored) console.log('Database restored from the last validated backup.');
  if (!/^(0|false|no|off)$/i.test(String(process.env.DB_BACKUP || ''))) {
    sqliteStore.startBackupScheduler({ log: console });
  }
} catch (err) { console.warn(`Database backup check failed: ${err?.message || err}`); }
if (String(process.env.AUTH_MIRROR_URL || '').trim()) {
  console.log('Remote auth mirror: configured (logins are mirrored off-container and restored automatically when missing locally).');
}

const { formatArgs, safeText, installConsoleFilter } = require('./lib/safeLog');
const { initializeTempSystem } = require('./lib/tempManager');
const { startCleanup, stopCleanup } = require('./lib/cleanup');
const { startDiskGuard, stopDiskGuard } = require('./lib/diskGuard');
initializeTempSystem();
startCleanup();
startDiskGuard();

const forbiddenPatternsConsole = [
  'closing session',
  'closing open session',
  'opening session',
  'removing old closed session',
  'migrating session',
  'session already',
  'sessionentry',
  'prekey bundle',
  'pendingprekey',
  '_chains',
  'registrationid',
  'currentratchet',
  'chainkey',
  'ratchet',
  'signal protocol',
  'ephemeralkeypair',
  'indexinfo',
  'basekey'
];

// Covers console.info too: libsignal prints "Closing session: SessionEntry {...}"
// (with private keys) through it.
const { warn: originalConsoleWarn, error: originalConsoleError } = installConsoleFilter(forbiddenPatternsConsole);

// Now safe to load libraries
const pino = require('pino');
const {
  default: makeWASocket,
  DisconnectReason,
  Browsers,
  fetchLatestWaWebVersion,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  jidNormalizedUser
} = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const config = require('./config');
let handler = require('./gateway/handler');
const { onReload } = require('./lib/hotReload');
onReload((freshHandler) => { handler = freshHandler; });
const { isSystemJid } = require('./lib/jid');

// Custom Pino logger with suppression for Baileys noise
const createSuppressedLogger = (level = 'silent') => {
  const forbiddenPatterns = [
    'closing session',
    'closing open session',
    'sessionentry',
    'prekey bundle',
    'pendingprekey',
    '_chains',
    'registrationid',
    'currentratchet',
    'chainkey',
    'ratchet',
    'signal protocol',
    'ephemeralkeypair',
    'indexinfo',
    'basekey',
    'ratchetkey'
  ];

  let logger;
  try {
    logger = pino({
      level,
      // Fallback transport without pino-pretty (in case not installed)
      transport: process.env.NODE_ENV === 'production' ? undefined : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          ignore: 'pid,hostname'
        }
      },
      customLevels: {
        trace: 0,
        debug: 1,
        info: 2,
        warn: 3,
        error: 4,
        fatal: 5
      },
      // Redact sensitive fields
      redact: {
        paths: ['registrationId', 'ephemeralKeyPair', 'rootKey', 'chainKey', 'baseKey',
          '*.registrationId', '*.*.registrationId', '*.ephemeralKeyPair', '*.*.ephemeralKeyPair',
          '*.rootKey', '*.*.rootKey', '*.chainKey', '*.*.chainKey', '*.baseKey', '*.*.baseKey',
          '*.identityKey', '*.*.identityKey', '*.preKey', '*.*.preKey'],
        censor: '[REDACTED]',
      }
    });
  } catch (err) {
    // Fallback to basic pino without transport
    logger = pino({ level });
  }

  // Filter and sanitize every emitted level, not only info. Pino field
  // redaction remains a second layer for structured logs.
  for (const method of ['info', 'warn', 'error', 'fatal']) {
    if (typeof logger[method] !== 'function') continue;
    const original = logger[method].bind(logger);
    logger[method] = (...args) => {
      const msg = formatArgs(args);
      if (!forbiddenPatterns.some(pattern => msg.includes(pattern))) original(...args.map(safeText));
    };
  }
  logger.debug = () => { }; // Fully disable debug
  logger.trace = () => { }; // Fully disable trace
  return logger;
};


const { createSessionManager } = require('./gateway/sessions/manager');
let versionPromise = null;
let cachedVersion = null;
let versionValidUntil = 0;
let versionGeneration = 0;
// The session manager calls this after a storm of 408 timeouts: ten in a
// row usually means WhatsApp moved on and the cached version is the problem.
// The next connection then fetches a fresh version instead of making an
// eleventh identical attempt with a stale one.
function invalidateWebVersion() {
  versionGeneration += 1;
  cachedVersion = null;
  versionValidUntil = 0;
  versionPromise = null;
}
function getWebVersion() {
  if (cachedVersion && Date.now() < versionValidUntil) return Promise.resolve(cachedVersion);
  if (!versionPromise) {
    const generation = versionGeneration;
    const fetchVersion = typeof fetchLatestBaileysVersion === 'function' ? fetchLatestBaileysVersion : fetchLatestWaWebVersion;
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('WhatsApp web version lookup timed out'), { code: 'WA_VERSION_UNAVAILABLE' })), 8000);
      timer.unref?.();
    });
    versionPromise = Promise.race([Promise.resolve().then(() => fetchVersion()), timeout])
      .then((result) => {
        const version = result?.version;
        if (!Array.isArray(version) || version.length !== 3 || version.some((part) => !Number.isSafeInteger(Number(part)) || Number(part) < 0)) {
          throw Object.assign(new Error('WhatsApp web version lookup returned an invalid version'), { code: 'WA_VERSION_UNAVAILABLE' });
        }
        if (generation === versionGeneration) {
          cachedVersion = version.map(Number);
          versionValidUntil = Date.now() + 60 * 60_000;
        }
        return version.map(Number);
      })
      .finally(() => {
        clearTimeout(timer);
        if (generation === versionGeneration) versionPromise = null;
      });
  }
  return versionPromise;
}

// Durable home for per-account disconnect counters, so a panel restart in
// the middle of a 408/440 storm does not reset the backoff to full speed.
const disconnectStateStore = (() => {
  const keyFor = (id) => `disconnect-counters:${String(id || 'primary')}`;
  return {
    read(id) {
      try {
        const row = require('./lib/sqlite').open().prepare('SELECT value FROM kv WHERE key = ?').get(keyFor(id));
        return row ? JSON.parse(row.value) : null;
      } catch { return null; }
    },
    write(id, counters) {
      try {
        require('./lib/sqlite').open().prepare(
          'INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        ).run(keyFor(id), JSON.stringify(counters), Date.now());
      } catch { /* counters are an optimisation; losing them is safe */ }
    },
    delete(id) {
      try { require('./lib/sqlite').open().prepare('DELETE FROM kv WHERE key = ?').run(keyFor(id)); } catch { /* best effort */ }
    },
  };
})();

// Process survival guards: an HTTP health endpoint + self-ping (started
// before WhatsApp connects, so the host never sees an idle app) and a
// memory watchdog that sheds caches before the panel OOM-kills us. Both
// report counts only — never a number or session detail.
let activeSessions = null;
const { startKeepAliveServer, startMemoryWatchdog } = require('./lib/runtimeGuards');
const keepAliveServer = /^(0|false|no|off)$/i.test(String(process.env.KEEPALIVE_SERVER || ''))
  ? null
  : startKeepAliveServer({
    ports: process.env.PORT ? [Number(process.env.PORT)] : [5000, 3000, 8000, 4000],
    host: '0.0.0.0',
    status: () => (activeSessions ? activeSessions.status() : { connected: false, accounts: [] }),
    selfPingUrl: process.env.APP_URL || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '',
    selfPingIntervalMs: Number(process.env.KEEPALIVE_PING_MS || 240_000),
    log: console,
  });
const memoryWatchdog = /^(0|false|no|off)$/i.test(String(process.env.MEMORY_WATCHDOG || ''))
  ? null
  : startMemoryWatchdog({
    intervalMs: Number(process.env.MEMORY_WATCHDOG_MS || 300_000),
    log: console,
    onPressure: () => (activeSessions ? activeSessions.pruneCaches() : null),
  });

// Owner notices (a number finished linking, WhatsApp logged one out, a code
// expired) arrive in the owner's own chat. They never start with the prefix, so
// the bot does not read them as commands.
function tellOwner(text) {
  try {
    const accountSockets = require('./lib/accountSockets');
    const candidates = [accountSockets.getOnline(), ...accountSockets.list()].filter(Boolean);
    const sock = candidates.find((candidate) => typeof candidate.sendMessage === 'function');
    const ownerNumber = String(config.ownerNumber?.[0] || '').replace(/\D/g, '');
    if (!sock || !ownerNumber) { console.warn(`Owner notice not sent (no available WhatsApp connection): ${text}`); return; }
    const ownerJid = jidNormalizedUser(`${ownerNumber}@s.whatsapp.net`);
    Promise.resolve(sock.sendMessage(ownerJid, { text })).catch((err) => console.warn(`Owner notice failed: ${err?.message || err}`));
  } catch (err) { console.warn(`Owner notice failed: ${err?.message || err}`); }
}

function onSessionEvent(event) {
  const n = event?.number;
  if (event?.type === 'attention_required') {
    const account = n ? `Linked +${n}` : 'The owner account';
    tellOwner(`🛑 ${account} is parked and automatic reconnects have stopped. ${event.kind === 'conflict' ? 'Check that no other bot or deployment is using this login.' : 'WhatsApp rejected the saved session; do not restore older credentials blindly.'} After resolving the cause, run ${config.prefix}heal to reconnect.`);
    return;
  }
  if (!n) return;
  if (event.type === 'linked') {
    tellOwner(`✅ +${n} is linked. It stays connected until you send ${config.prefix}remove ${n}.`);
  } else if (event.type === 'logged_out') {
    tellOwner(`⚠️ +${n} was disconnected${event.reason ? ` (${event.reason})` : ''} and cannot reconnect by itself. Send ${config.prefix}pair ${n} to link it again, or ${config.prefix}remove ${n} to delete it.`);
  } else if (event.type === 'expired') {
    tellOwner(`⌛ The linking code for +${n} was not used in time. Send ${config.prefix}pair ${n} for a new one.`);
  }
}

async function startService() {
  const sessions = createSessionManager({
  sessionDir: config.sessionName,
  durableIndex: true, // store linked-account index with the SQLite auth state
  pairNumber: config.pairNumber,
  maxAccounts: Number(process.env.MAX_LINKED_ACCOUNTS || 20),
  loggedOutCode: DisconnectReason.loggedOut,
  disconnectStateStore,
  invalidateVersion: invalidateWebVersion,
  // Fresh/wiped deploy rescue: recovery strings supplied in the environment
  // are installed for accounts that have no local login yet (never over one).
  recoverySessions: (() => {
    try {
      return require('./lib/authStore').parseRecoveryEnv(
        process.env.SESSION_IDS || process.env.LINKED_SESSION_IDS || '',
        process.env.SESSION_ID || '',
      );
    } catch { return []; }
  })(),
  recoverySecret: process.env.SESSION_RECOVERY_SECRET || '',
  // Login keys live in database/bot.sqlite (old session files are imported once).
  loadAuthState: (dir, options) => require('./lib/authStore').useSqliteAuthState(dir, options),
  getVersion: getWebVersion,
  makeSocket: ({ auth, version, getMessage, msgRetryCounterCache }) => {
    // Cache Signal key lookups in memory: without this every encrypt/decrypt
    // waits on a synchronous SQLite read, and under media load that latency
    // is long enough for WhatsApp handshakes to time out.
    let socketAuth = auth;
    try {
      if (typeof makeCacheableSignalKeyStore === 'function' && auth?.creds && auth?.keys) {
        socketAuth = { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, createSuppressedLogger('silent')) };
      }
    } catch { socketAuth = auth; }
    return makeWASocket({
      version,
      logger: createSuppressedLogger('silent'),
      printQRInTerminal: false,
      browser: Browsers.ubuntu('Chrome'),
      auth: socketAuth,
      syncFullHistory: false,
      downloadHistory: false,
      markOnlineOnConnect: false,
      keepAliveIntervalMs: 20_000, // frequent pings keep idle panel/mobile networks from dropping the socket
      connectTimeoutMs: 60_000,
      generateHighQualityLinkPreview: false,
      // Real retry support from the per-account bounded store: a peer asking
      // WhatsApp to resend a message now actually gets it.
      getMessage: typeof getMessage === 'function' ? getMessage : async () => undefined,
      msgRetryCounterCache,
    });
  },
  // Idle = nothing downloading or queued, so a scheduled reconnect cannot cut a job off.
  isBusy: () => {
    try {
      const q = require('./lib/jobQueue').stats();
      const workers = require('./lib/workers/pool').stats();
      return ((q.light?.active || 0) + (q.light?.queued || 0) + (q.heavy?.active || 0) + (q.heavy?.queued || 0) +
        (workers.running || 0) + (workers.waiting || 0)) > 0;
    } catch { return false; }
  },
  isSystemJid,
  onMessage: (sock, msg) => handler.handleMessage(sock, msg),
  onOpen: (sock) => {
    handler.onSocketOpen?.(sock);
    // Say "ready" once per account; later reconnects are routine and stay quiet.
    const who = String(sock?.__accountNumber || sock?.__sessionId || 'primary');
    if (!globalThis.__waOpened) globalThis.__waOpened = new Set();
    if (!globalThis.__waOpened.has(who)) {
      globalThis.__waOpened.add(who);
      while (globalThis.__waOpened.size > 64) globalThis.__waOpened.delete(globalThis.__waOpened.values().next().value);
      console.log('WhatsApp connection is ready.');
    }
    else require('./lib/logger')('sessions').debug('WhatsApp reconnected.');
  },
  onEvent: onSessionEvent,
  onQr: (qr) => { console.log('Scan this QR code with WhatsApp:'); qrcode.generate(qr, { small: true }); },
  // Only the owner's first login prints a code here. Codes for numbers added
  // with .pair are sent to the owner's chat instead.
  onConsoleCode: (code) => {
    console.log(`Linking code: ${code}`);
    console.log('WhatsApp → Linked devices → Link a device → Link with phone number instead.');
  },
});

activeSessions = sessions;
const accountSockets = require('./lib/accountSockets');
accountSockets.setHealthSource(() => sessions.health());
accountSockets.setHealer((options) => sessions.heal(options));
accountSockets.setLinker({ pair: (number) => sessions.requestPair(number), remove: (number) => sessions.removeAccount(number) });
accountSockets.setRecoveryProvider((target) => sessions.recoveryString(target));
const { startSessionServices } = require('./gateway/sessions/startup');
await startSessionServices(sessions);

try { require('./lib/logger').banner([
  'WhatsApp Service',
  `prefix   ${config.prefix}`,
  `node     ${process.version}`,
]); } catch (error) { console.warn('Startup banner warning:', error.message); }

// Report the optional local media tools without installing or repairing them at boot.
(() => {
  try {
  const ffmpeg = require('./lib/ffmpeg');
  const nm3u8dl = require('./lib/nm3u8dl');
  const mediaLog = require('./lib/logger')('media');
  if (!ffmpeg.works()) mediaLog.warn('ffmpeg unavailable; some media conversions will not work.');
  else mediaLog.debug(`ffmpeg ${ffmpeg.version() || 'ready'}`);
  nm3u8dl.ensureInstalled().then((bin) => {
    mediaLog.debug(bin ? `N_m3u8DL-RE ${nm3u8dl.version() || 'ready'}` : 'N_m3u8DL-RE unavailable; using HLS fallback');
  }).catch(() => {});
  } catch (error) { console.warn('Media helper startup warning:', error.message); }
})();

return { sessions };
}

const { createServiceLifecycle, stopSessionServices } = require('./gateway/sessions/startup');
const lifecycle = createServiceLifecycle({
  start: startService,
  stop: stopSessionServices,
  onError: (err) => console.error('WhatsApp service startup failed; local session files were preserved. Check the storage and the logs above.', err?.message || err),
});

// This is a long-running service even when all sockets are disconnected and
// maintenance timers are unref'd. Stay available for retries until an explicit shutdown.
const serviceLifetime = setInterval(() => {}, 24 * 60 * 60 * 1000);

// Give accepted credential writes a chance to finish on a normal panel stop.
// The local session files are never deleted.
let shutdownRequested = false;
let shutdownExitCode = 0;
function shutdown(signal, exitCode = 0) {
  shutdownExitCode = Math.max(shutdownExitCode, Number(exitCode) || 0);
  if (shutdownRequested) return;
  shutdownRequested = true;
  console.log(`Stopping WhatsApp service (${signal}).`);
  stopCleanup();
  stopDiskGuard();
  try { keepAliveServer?.close(); } catch { /* non-fatal */ }
  try { memoryWatchdog?.stop(); } catch { /* non-fatal */ }
  try { require('./lib/workers/pool').stopAll(); } catch { /* no workers */ }
  let finished = false;
  let timer;
  const finish = async (timedOut = false) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    clearInterval(serviceLifetime);
    if (timedOut) console.warn('Shutdown timed out. Local files were preserved.');
    try { require('./lib/sqlite').stopBackupScheduler(); } catch { /* non-fatal */ }
    // Sockets have already been retired by lifecycle.shutdown(). Bound the
    // final worker-thread snapshot so clean shutdown never hangs indefinitely.
    try {
      const result = await require('./lib/sqlite').flushBackup({ timeoutMs: 5000 });
      if (!result.ok && result.reason !== 'no-database') console.warn(`Final database backup failed: ${result.reason}`);
    } catch { /* non-fatal */ }
    try { require('./lib/telemetry').flushNow(); } catch { /* non-fatal */ }
    releaseInstanceLock();
    process.exit(shutdownExitCode);
  };
  timer = setTimeout(() => { void finish(true); }, 20_000);
  void lifecycle.shutdown().catch((err) => {
    console.warn('WhatsApp shutdown was incomplete.');
    // Normal Baileys noise filtering may suppress an entire error merely because
    // it mentions a closing session. Bypass that filter only for sanitized,
    // component-labelled shutdown diagnostics; never print raw session data.
    const failures = err instanceof AggregateError && Array.isArray(err.errors) ? err.errors : [err];
    const labels = new Set(['WhatsApp sessions shutdown failed']);
    for (const failure of failures) {
      const detail = safeText(failure);
      const lower = detail.toLowerCase();
      const sensitive = forbiddenPatternsConsole.some((pattern) => pattern !== 'closing session' && pattern !== 'closing open session' && lower.includes(pattern)) ||
        /\b(?:private|public|identity|signing|encryption|backup|chain|pre|base)[\s_-]*key\b|\b(?:buffer|uint8array)\b|[A-Za-z0-9+/]{40,}={0,2}/i.test(detail);
      if (!sensitive) {
        originalConsoleWarn.call(console, 'Shutdown detail:', detail);
        continue;
      }
      const label = labels.has(failure?.message) ? failure.message : 'WhatsApp shutdown component failed';
      const reason = lower.includes('closing open session') ? 'closing open session; ' : lower.includes('closing session') ? 'closing session; ' : '';
      originalConsoleWarn.call(console, 'Shutdown detail:', `${label}; ${reason}sensitive session details omitted.`);
    }
  }).finally(() => { void finish(); });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
void lifecycle.start();
// Fatal process errors leave Node in an undefined state. Flush orderly state and
// exit so the panel supervisor can restart a clean process; never continue after
// swallowing an uncaught exception or unhandled rejection.
let fatalShutdownStarted = false;
function fatalShutdown(label, error) {
  const detail = safeText(error);
  originalConsoleError.call(console, `${label}:`, detail.slice(0, 2000));
  if (fatalShutdownStarted) return;
  fatalShutdownStarted = true;
  shutdown(label, 1);
}
process.on('uncaughtException', (err) => fatalShutdown('Uncaught exception', err));
process.on('unhandledRejection', (err) => fatalShutdown('Unhandled rejection', err));

module.exports = {};

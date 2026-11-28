/**
 * Entry point for hosting panels that will only run `index.js`.
 *
 * Some Pterodactyl-family eggs (CoalByte among them) run a fixed command and
 * ignore any setting meant to change it. The CoalByte egg runs, verbatim:
 *
 *     if [[ "${MAIN_FILE}" == "*.js" ]]; then node ".../index.js"
 *     else tsx ".../index.js"; fi
 *
 * Two things there make configuration useless: `"*.js"` is a *quoted* glob, so it
 * compares the literal string and never matches, and both branches name
 * `index.js` regardless of MAIN_FILE. On such a panel the entry point is not a
 * setting -- it is the filename.
 *
 * This file is that filename. It contains no server logic: `server.js` remains the
 * only entry point, and it stays runnable on its own (`npm start`). This exists so
 * that a panel which clones this directory as its application root, and then
 * insists on `node index.js`, finds a file that starts the server instead of
 * failing with ERR_MODULE_NOT_FOUND and restarting forever.
 *
 * Deploy this directory (the contents of `solo-cinema/`) as the panel's
 * application root, with `.env` beside it.
 */
'use strict';

const path = require('node:path');
const fs = require('node:fs');

const engine = path.join(__dirname, 'server.js');

if (!fs.existsSync(engine)) {
  // Exit 1, never 0: a panel reads a silent exit as a crash and restarts the
  // container in a loop, which hides the actual cause. Say what is missing.
  console.error('Troy is not in this directory.');
  console.error(`  expected: ${engine}`);
  console.error('  Upload the contents of solo-cinema/ as the application root,');
  console.error('  or run server.js directly: node server.js');
  process.exit(1);
}

// server.js loads .env from the working directory it is given, and this
// directory is where the operator's .env lives, whatever the panel's cwd is.
process.chdir(__dirname);

require(engine);

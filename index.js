/**
 * Entry shim for hosting panels that insist on their own filename.
 *
 * Pterodactyl-family panels run a fixed command and ignore any setting that is
 * meant to change it. The CoalByte egg runs, verbatim:
 *
 *     if [[ "${MAIN_FILE}" == "*.js" ]]; then node ".../index.js"
 *     else tsx ".../index.js"; fi
 *
 * Two things there make configuration useless: `"*.js"` is a quoted glob, so it
 * compares the literal string and never matches, and both branches name
 * `index.js` regardless of MAIN_FILE. So on such a panel the entry point is not a
 * setting -- it is the filename, and the only ways out are to put this project's
 * real entry at `index.js` or to rename the project.
 *
 * This file is the smallest version of that: it does not contain Troy, it starts
 * Troy. That keeps `solo-cinema/server.js` the one entry point, keeps the engine
 * runnable on its own (`npm start` in that directory still works), and keeps this
 * repository's Node.js bot -- whose entry really is `index.js` at the root -- one
 * `git rm` away from working again if it is ever deployed here.
 *
 * The shim resolves the engine relative to its own location, so it does not
 * depend on the working directory the panel happens to use.
 */
'use strict';

const path = require('node:path');
const fs = require('node:fs');

const engine = path.join(__dirname, 'solo-cinema', 'server.js');

if (!fs.existsSync(engine)) {
  console.error('Troy is not in this checkout.');
  console.error(`  expected: ${engine}`);
  console.error('  On a panel that clones the whole repository, the engine lives in');
  console.error('  solo-cinema/. If this box only has that directory, run its own');
  console.error('  entry instead: node solo-cinema/server.js');
  process.exit(1);
}

// The panel sets the working directory to /home/container and writes its .env
// there, but Troy loads .env from the directory it runs in. Changing directory
// first means one .env serves both, and any relative path in a variable resolves
// where the operator expects.
const panelRoot = process.cwd();
if (path.resolve(panelRoot) !== path.resolve(path.dirname(engine))) {
  process.chdir(path.dirname(engine));
}

require(engine);

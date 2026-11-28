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
 * Troy. That keeps `solo-cinema/server.js` the one entry point and keeps the
 * engine runnable on its own (`npm start` in that directory still works). The
 * repository's Node.js bot, which used to be this filename, is now `bot.js` --
 * moved rather than deleted, so both can be deployed from one checkout.
 *
 * The shim resolves the engine relative to its own location, so it does not
 * depend on the working directory the panel happens to use, and it loads the
 * panel's .env from there before the engine chdir's away from it.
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
//
// The panel's file has to be loaded *before* changing directory, because
// loadEnvFile never overwrites a variable that is already set: whichever file is
// read first wins where they disagree. On a panel the operator edits the one
// file they can see, at the container root, so that is the one that must win.
// The engine's own .env then fills in anything the panel's file leaves out,
// which is what makes a half-filled root .env usable instead of fatal.
const panelRoot = process.cwd();
const engineDir = path.dirname(engine);
const envFiles = [path.join(panelRoot, '.env'), path.join(engineDir, '.env')];
for (const file of new Set(envFiles.map((f) => path.resolve(f)))) {
  if (path.dirname(file) === path.resolve(engineDir)) continue; // Troy loads this one itself
  if (!fs.existsSync(file)) continue;
  // A malformed .env must not be reported as a crash loop with no explanation.
  try {
    process.loadEnvFile(file);
  } catch {
    console.error(`Could not read ${file}. Fix it or remove it; Troy needs a valid .env.`);
    process.exit(1);
  }
}

if (path.resolve(panelRoot) !== path.resolve(engineDir)) process.chdir(engineDir);

require(engine);

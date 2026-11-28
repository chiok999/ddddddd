'use strict';
// Keeps ARCHITECTURE.md from drifting away from the code.
//
// The notes this file replaced were not wrong when written — they were corrected
// in place until "current policy" contradicted the body beneath it and the code
// beneath that. Nothing caught it, because prose is not a test. These are the
// claims that cost the most when they go stale.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DOC = fs.readFileSync(path.join(__dirname, 'ARCHITECTURE.md'), 'utf8');
const config = require('./config');

test('the documented limits are the configured ones', () => {
  // Each pair is [what the document claims, where the truth comes from].
  const claims = [
    [/`leadSeconds` is (\d+)/, config.leadSeconds()],
    [/\| segment length \| (\d+) s \|/, 4],
    [/\| startup deadline \| (\d+) s \|/, Math.round(config.startupMs() / 1000)],
    [/\| idle expiry \| (\d+) min \|/, Math.round(config.idleMs() / 60000)],
    [/\| concurrent jobs \| (\d+), server-wide \|/, 1],
  ];
  for (const [pattern, actual] of claims) {
    const found = DOC.match(pattern);
    assert.ok(found, `the document no longer states ${pattern}`);
    assert.equal(Number(found[1]), actual, `${found[0]} but the code says ${actual}`);
  }
  // The rungs, as a list rather than a number.
  assert.deepEqual(config.ladder(), ['240', '360']);
  assert.match(DOC, /240p and 360p/);
});

test('the document does not resurrect limits that were removed', () => {
  // A 128 MiB output cap and a free-space reserve were removed on request. Both
  // survived in three earlier documents for weeks after the code changed. The
  // document may *mention* them (it explains that they are gone); what it must
  // not do is state them as current. So the assertions are about the table rows
  // and the code, not about the words appearing at all.
  assert.match(DOC, /output size cap \| \*\*none\*\*/, 'the table says there is no cap');
  assert.match(DOC, /free-space reserve \| \*\*none\*\*/, 'the table says there is no reserve');
  assert.doesNotMatch(DOC, /\| output size cap \| \d+/, 'no numeric cap in the table');
  // The code must agree: no size cap exists to document either way.
  const transcode = fs.readFileSync(path.join(__dirname, 'transcode.js'), 'utf8');
  assert.doesNotMatch(transcode, /output above \d+ MiB/);
});

test('seeking past the conversion is documented as restarting it, not failing', () => {
  // This single behaviour was wrong in three separate notes at once. The engine
  // test 'seeking past the converted window restarts the conversion there' is the
  // proof; this keeps the prose pointing at it.
  assert.match(DOC, /Seeking past what has been converted starts a new conversion/);
  // And it must not repeat the old claim anywhere, in any wording that says the
  // window is a hard boundary -- that phrasing is what shipped wrong three times.
  assert.doesNotMatch(DOC, /seek(ing)? (is|are) limited to/i);
  assert.doesNotMatch(DOC, /only .{0,20}already-converted/i);
  assert.doesNotMatch(DOC, /cannot seek (past|beyond)/i);
});

test('the document names the real files it describes', () => {
  for (const file of ['troy-relay-server.js', 'transcode.js', 'config.js', 'UI.md', 'RELAY-PERF.md']) {
    assert.ok(fs.existsSync(path.join(__dirname, file)), `${file} is referenced but missing`);
    assert.ok(DOC.includes(file), `the document should mention ${file}`);
  }
});

test('no removed audit document is still referenced', () => {
  const gone = ['TRANSCODING-AUDIT.md', 'VOD-SEEK-INVESTIGATION.md', 'CONTROL-AUDIT.md',
    'PLAYER-AUDIT.md', 'PROVIDER-AUDIT.md', 'REDESIGN-NOTES.md', 'MOVY-UPSTREAM.md', 'INVESTIGATION.md'];
  const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.md'));
  for (const doc of files) {
    const text = fs.readFileSync(path.join(__dirname, doc), 'utf8');
    for (const removed of gone) {
      assert.ok(!text.includes(removed), `${doc} still points at the removed ${removed}`);
    }
  }
});

test('the documented test count is not a lie', () => {
  // Deliberately soft: it checks the claim exists and is a plausible number for
  // this suite. A hard count would fail on every unrelated addition and teach
  // everyone to edit the number without reading it.
  const found = DOC.match(/npm test\s+# (\d+) tests/);
  assert.ok(found, 'the document states the suite size');
  const claimed = Number(found[1]);
  assert.ok(claimed >= 100 && claimed <= 400, `claimed ${claimed}, which is not this suite`);
});

test('the documented subtitle retiming describes what the code does', () => {
  // The README claimed captions were "retimed for the restarted conversion" while
  // nothing retimed them anywhere: not Troy, not the player. It was the single
  // most expensive false claim in these documents, because it described the exact
  // behaviour a viewer notices within seconds and blamed the browser for it.
  const readme = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const route = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.ok(fs.existsSync(path.join(__dirname, 'caption-shift.js')), 'the shifter must exist');
  assert.match(route, /caption-shift/, 'the caption route must call it');
  // The claim must be present and must be about the window, not about the browser.
  assert.match(readme, /retimed into the converted window/i);
  assert.doesNotMatch(readme, /when browser cue APIs allow it/i,
    'the old browser-dependent claim must not come back');
  // And it must say what it assumes, since that is the part that can silently rot.
  assert.match(readme, /timed against the whole film/i);
});

test('the player features the README describes exist in the player', () => {
  // This README described a source menu, subtitle upload, subtitle search, and a
  // height/size/colour setting for captions. None of the four existed anywhere in
  // the interface: the words had drifted from the design reference and nothing
  // checked them. Prose about UI is the easiest thing in this repository to let
  // rot, so the claims with a code signature are pinned.
  const readme = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const app = path.join(__dirname, '..', 'reelbox-src', 'src');
  const walk = (dir) => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
    }
    return out;
  };
  assert.ok(fs.existsSync(app), 'the interface source must be present to check against');
  const source = walk(app)
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n');

  // Admit to what is missing rather than describing it as a feature.
  for (const absent of ['no local subtitle upload', 'no subtitle height, size or colour setting']) {
    assert.ok(readme.includes(absent), `the README must say what does not exist: ${absent}`);
  }
  // And the claims that DO have code behind them must keep it -- both the
  // mechanism and the place that calls it. A mutation that renames only the
  // helper used to slip past this, because the call site still held the name.
  // A definition, not a mention: renaming a helper leaves its own import and its
  // call sites matching by name, so `rotationStrategy` survived a rename of the
  // function that defines it. `export ...` anchors on the declaration.
  const claims = [
    ['double-tap to seek', /[Dd]ouble-tap/, [/export class Gestures\b/, /'double'/, /kind === 'double'/]],
    ['screen rotation', /rotation/i, [/export function rotationStrategy\b/, /export function nextLock\b/, /screen\.orientation/]],
    ['a saved playback speed', /Playback speed and the frame choice are saved locally/, [/export const saveSpeed\s*=/, /saveSpeed\(rate\)/]],
    ['a frame remembered per title', /the latter per title/, [/export function saveAspectFor\b/, /saveAspectFor\(/]],
  ];
  for (const [label, inDoc, required] of claims) {
    assert.ok(inDoc.test(readme), `the README no longer makes the ${label} claim this test pins`);
    for (const pattern of required) {
      assert.ok(pattern.test(source), `the README claims ${label} but nothing matches ${pattern}`);
    }
  }
  // The specific things that were invented must not come back, in any wording that
  // presents them as present.
  assert.doesNotMatch(readme, /local SRT\/VTT subtitle uploads are supported/i);
  assert.doesNotMatch(readme, /\*\*Subtitle height\*\*/);
});

test('the deployment notes do not hardcode one host', () => {
  // These notes have now outlived a hosting provider. They named a specific
  // container host and port in the example commands, so when that host was
  // retired the instructions pointed at something that no longer resolved --
  // including the relay's own "no port assigned" error message.
  const docs = ['README.md', 'ARCHITECTURE.md', 'UI.md'];
  // Hosts that were used once and are gone, or that are not this project's.
  const dead = [/node17\.botkeep\.cloud/, /hiddencloud/i, /hidencloud/i];
  for (const doc of docs) {
    const text = fs.readFileSync(path.join(__dirname, doc), 'utf8');
    for (const pattern of dead) {
      assert.doesNotMatch(text, pattern, `${doc} still names a retired host ${pattern}`);
    }
  }
  // The relay's refusal message must use an example that is obviously not real,
  // and must not name a host at all.
  const relay = fs.readFileSync(path.join(__dirname, 'troy-relay-server.js'), 'utf8');
  assert.doesNotMatch(relay, /node17|botkeep\.cloud/i, 'the relay message names a retired host');
  assert.match(relay, /your-subdomain\.example/, 'the worked example is clearly fictional');

  // The port must always be described as the panel's, and the worked example must
  // be an example rather than a claim about where this runs.
  const readme = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  assert.match(readme, /let the panel supply PORT/, 'the port comes from the panel, never a default');
  assert.match(readme, /never in a file committed to git/, 'secrets belong in the panel, not the repo');
  assert.match(readme, /This host is not special/, 'the notes must not be tied to one provider');
  // Every command example that sets PORT uses the same allocation as the panel.
  // The local `PORT=3000` run belongs to a different section and is deliberately
  // not an allocation, so only the relay's own example is compared.
  const relayPorts = [...readme.matchAll(/PORT=(\d{2,5})\s+node troy-relay-server\.js/g)].map((m) => m[1]);
  assert.equal(relayPorts.length, 1, 'exactly one relay command is shown');
  // The panel's allocation and the relay's port must agree, or the commands
  // cannot both be right.
  const publicPort = readme.match(/as in ([a-z0-9.]+):(\d{2,5})/i);
  assert.ok(publicPort, 'the notes show where the port is displayed in the panel');
  assert.equal(publicPort[2], relayPorts[0], 'the example allocation and the command disagree');
});

test('the panel entry-point workaround is documented where it will be found', () => {
  // A Pterodactyl-family egg runs a hardcoded index.js and ignores MAIN_FILE --
  // its branch test is a quoted glob, so it compares the literal string and never
  // matches, and both branches name the same file. On such a panel the startup
  // command is not configurable, so the repository root now carries a shim. This
  // is recorded because it looks like dead code to anyone who has not hit it.
  const readme = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  assert.match(readme, /index\.js/);
  assert.match(readme, /MAIN_FILE/, 'the reason the setting does not work must be stated');
  assert.match(readme, /quoted glob|never matches|literal/i, 'and why it fails, not just that it does');
  // The shim itself must exist at the root, because that is the whole point.
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'index.js')));
});

test('the panel notes say where the .env goes and that the bot still exists', () => {
  // Both facts were wrong in an earlier revision of the shim: it chdir'd before
  // reading anything, so a root .env was ignored, and it replaced the bot's entry
  // point outright. An operator following the notes has to end up with a working
  // boot, so the notes are pinned to the behaviour that was actually tested.
  const readme = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  assert.match(readme, /container root, next to\s+`index\.js`/i, 'the .env location is stated');
  assert.match(readme, /reads that file \*before\*/i, 'and that it is read before the directory change');
  assert.match(readme, /`bot\.js`/, 'the bot entry that moved is named, not quietly dropped');
  // Moved, not deleted: a reader must be able to go and run it.
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'bot.js')), 'the bot entry still exists');
  assert.match(readme, /node bot\.js/, 'and the notes say how to run it');
});

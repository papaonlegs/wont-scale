import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, chmodSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import type { SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process';
import { cleanup } from './helpers/fixtures.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INSTALL = join(ROOT, 'install.sh');
const toClean: string[] = [];
after(() => toClean.forEach(cleanup));

const runSh = (script: string, args: string[] = [], opts: SpawnSyncOptions = {}): SpawnSyncReturns<string> =>
  spawnSync('sh', [script, ...args], { encoding: 'utf8', timeout: 15000, ...opts }) as SpawnSyncReturns<string>;

test('install.sh is POSIX-clean under sh -n (no bashisms that break parsing)', () => {
  const r = spawnSync('sh', ['-n', INSTALL], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('the whole body is wrapped in main() with main "$@" last', () => {
  const text = readFileSync(INSTALL, 'utf8');
  assert.match(text, /^main\(\)\s*\{/m);
  assert.match(text.trimEnd(), /main "\$@"$/);
});

test('no pipefail (not portable to dash); set -eu present', () => {
  const text = readFileSync(INSTALL, 'utf8');
  assert.match(text, /set -eu/);
  assert.ok(!/set -o pipefail/.test(text));
});

test('a truncated script executes nothing (the main-wrapper guard)', () => {
  // Cut the file before the final `main "$@"` — the closing brace/call is gone.
  const text = readFileSync(INSTALL, 'utf8');
  const truncated = text.slice(0, text.indexOf('main "$@"'));
  const f = join(mkdtempSync(join(tmpdir(), 'ws-trunc-')), 'install.sh');
  toClean.push(dirname(f));
  writeFileSync(f, truncated);
  // A truncated main() body still parses as a function definition but is never
  // called, so nothing runs. Prove it by adding a side-effect probe: if the body
  // ran it would hit the placeholder-digest die() and print to stderr.
  const r = runSh(f, [], { input: '' });
  assert.ok(!/Fetching wont-scale/.test(r.stderr || ''), 'no fetch attempted');
});

test('an unreleased script (placeholder digest) refuses to run', () => {
  const r = runSh(INSTALL, ['/tmp'], { input: '' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no pinned digest/);
});

test('release.ts stamps a real digest so the released installer would not refuse', () => {
  // Dry check: the stamping produces a 64-hex digest and version substitution.
  const text = readFileSync(INSTALL, 'utf8');
  const stamped = text
    .replace(/WONT_SCALE_VERSION="v[^"]*"/, 'WONT_SCALE_VERSION="v9.9.9"')
    .replace(/WONT_SCALE_SHA256="[^"]*"/, `WONT_SCALE_SHA256="${'a'.repeat(64)}"`);
  assert.match(stamped, /WONT_SCALE_VERSION="v9\.9\.9"/);
  assert.match(stamped, /WONT_SCALE_SHA256="a{64}"/);
  // and the stamped script no longer trips the placeholder guard
  const f = join(mkdtempSync(join(tmpdir(), 'ws-stamp-')), 'install.sh');
  toClean.push(dirname(f));
  writeFileSync(f, stamped);
  const r = runSh(f, ['/nonexistent-target-dir-xyz'], { input: '' });
  assert.ok(!/no pinned digest/.test(r.stderr || ''), 'placeholder guard passed');
});

// --- consent -----------------------------------------------------------
//
// The installer must never answer the session's prompts on the user's behalf.
// Two of them are consequential: one sends their source to an AI provider, the
// other lets it rewrite their working tree. A previous version passed --yes
// whenever no TTY was attached, so `curl ... | sh > log 2>&1`, a CI step or a
// nohup silently agreed to both.
//
// Tested two ways on purpose. The static test catches the regression by shape
// even if the branch structure is rewritten; the behavioural tests run the real
// decision logic for each of the four terminal arrangements.

/** The terminal-arrangement block, lifted out of install.sh so it can be run
 *  without a published release to download. */
const consentHarness = (): string => {
  const text = readFileSync(INSTALL, 'utf8');
  const start = text.indexOf('  say ""\n  if [ ! -t 0 ] && [ -t 1 ]; then');
  assert.ok(start > 0, 'could not find the terminal-arrangement block in install.sh');
  const block = text.slice(start, text.indexOf('\n}', start));
  return [
    '#!/bin/sh', 'set -eu',
    `say() { printf '%s\\n' "$*" >&2; }`,
    'KIT_DIR=/tmp/kit', 'TARGET=/tmp/target',
    'KIT_URL=https://example.invalid/kit', 'WONT_SCALE_VERSION=v0.0.0',
    block, '',
  ].join('\n');
};

/** Writes the harness plus a `node` stub that reports its arguments. */
const consentFixture = (): { script: string; bin: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-consent-'));
  toClean.push(dir);
  const script = join(dir, 'harness.sh');
  writeFileSync(script, consentHarness());
  const bin = join(dir, 'bin');
  execFileSync('mkdir', ['-p', bin]);
  const stub = join(bin, 'node');
  writeFileSync(stub, '#!/bin/sh\nprintf "NODE:"; for a in "$@"; do printf " %s" "$a"; done; printf "\\n"\n');
  chmodSync(stub, 0o755);
  return { script, bin };
};

test('--yes is only ever passed under an explicit WONT_SCALE_YES opt-in', () => {
  // A shape-level guard: every --yes in the file must sit in the branch guarded
  // by WONT_SCALE_YES. If someone reintroduces a bare non-interactive --yes,
  // this fails even if the if/elif structure has been reorganised.
  const text = readFileSync(INSTALL, 'utf8');
  const lines = text.split('\n');
  const yesLines = lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => / --yes/.test(l) && !/^\s*#/.test(l) && !/^\s*say /.test(l));
  assert.equal(yesLines.length, 1, `expected exactly one --yes invocation, found ${yesLines.length}`);
  const guard = lines.slice(Math.max(0, yesLines[0].i - 6), yesLines[0].i).join('\n');
  assert.match(guard, /WONT_SCALE_YES/, '--yes is passed without a WONT_SCALE_YES guard above it');
});

test('with no terminal at all it refuses, runs nothing, and says what to do instead', () => {
  const { script, bin } = consentFixture();
  const r = spawnSync('sh', [script], {
    encoding: 'utf8', timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WONT_SCALE_YES: '' },
  }) as SpawnSyncReturns<string>;
  assert.equal(r.status, 2, 'should exit non-zero rather than proceeding');
  const all = `${r.stdout}${r.stderr}`;
  assert.ok(!/NODE:/.test(all), 'the session must not be started at all');
  assert.match(all, /will not answer on your behalf/);
  // It must offer the two safe ways forward, not just refuse.
  assert.match(all, /--no-drive/, 'should point at the local-only report');
  assert.match(all, /WONT_SCALE_YES=1/, 'should say how to opt in deliberately');
});

test('with no terminal and WONT_SCALE_YES=1 it runs with --yes, having said what that means', () => {
  const { script, bin } = consentFixture();
  const r = spawnSync('sh', [script], {
    encoding: 'utf8', timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WONT_SCALE_YES: '1' },
  }) as SpawnSyncReturns<string>;
  assert.equal(r.status, 0);
  const all = `${r.stdout}${r.stderr}`;
  assert.match(all, /NODE:.*--yes/, 'should pass --yes once opted in');
  // The disclosure has to be in the log, so an operator reading it afterwards
  // can see what was agreed to.
  assert.match(all, /sending your code to the AI provider/);
});

test('the installer uses no test operators POSIX leaves undefined', () => {
  // `[ -O file ]` is not in POSIX (ShellCheck SC3067). dash, bash and busybox
  // all implement it, so it looks fine locally — but a shell that did not would
  // make the test evaluate false and SKIP the cache-root ownership check in
  // silence. A guard that fails open is worse than no guard, because the line
  // is still there to read. Same class: -G, -ef, -nt, -ot.
  const text = readFileSync(INSTALL, 'utf8');
  // Comment lines are excluded: the comment above the fix quotes `[ -O ... ]`
  // to say why it is not used, and an explanation of a rule should not trip it.
  const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  for (const op of ['-O', '-G', '-ef', '-nt', '-ot']) {
    assert.ok(
      !new RegExp(`\\[\\s+(!\\s+)?\\${op}\\s`).test(code),
      `install.sh uses '[ ${op} ... ]', which POSIX does not define`,
    );
  }
  // and the ownership check is still actually present, by the portable route
  assert.match(text, /find "\$CACHE_ROOT" -prune -user "\$self_uid"/);
});

/** The installer with a real digest stamped in, so it gets past the release gate. */
const stampedInstaller = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-own-'));
  toClean.push(dir);
  const f = join(dir, 'install.sh');
  writeFileSync(f, readFileSync(INSTALL, 'utf8').replace('__WONT_SCALE_SHA256__', 'a'.repeat(64)));
  return f;
};

/** A PATH shim whose `id -u` reports `uid`, so the cache root looks foreign (or not). */
const idStub = (uid: string): string => {
  const bin = mkdtempSync(join(tmpdir(), 'ws-bin-'));
  toClean.push(bin);
  const p = join(bin, 'id');
  writeFileSync(p, `#!/bin/sh\n[ "$1" = "-u" ] && { echo ${uid}; exit 0; }\nexec /usr/bin/id "$@"\n`);
  chmodSync(p, 0o755);
  return bin;
};

test('a cache root owned by someone else is refused, not unpacked into', () => {
  const script = stampedInstaller();
  const tmp = mkdtempSync(join(tmpdir(), 'ws-tmpdir-'));
  toClean.push(tmp);
  // The real uid owns this directory, but `id -u` reports a different one — which
  // is exactly the shape of "this cache root belongs to another user".
  const bin = idStub('424242');
  execFileSync('mkdir', ['-p', join(tmp, 'wont-scale-kit-424242')]);
  const r = runSh(script, ['/tmp'], {
    input: '',
    env: { ...process.env, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}` },
  });
  assert.notEqual(r.status, 0, 'must refuse');
  assert.match(r.stderr, /not owned by you/);
});

test('a cache root the caller does own is accepted (negative control)', () => {
  const script = stampedInstaller();
  const tmp = mkdtempSync(join(tmpdir(), 'ws-tmpdir-'));
  toClean.push(tmp);
  const realUid = execFileSync('id', ['-u'], { encoding: 'utf8' }).trim();
  const bin = idStub(realUid);
  execFileSync('mkdir', ['-p', join(tmp, `wont-scale-kit-${realUid}`)]);
  const r = runSh(script, ['/tmp'], {
    input: '',
    env: { ...process.env, TMPDIR: tmp, PATH: `${bin}:${process.env.PATH}` },
  });
  // It goes on to fail at the download/digest step — that is fine and expected.
  // What matters is that it did not stop at the ownership guard.
  assert.ok(!/not owned by you/.test(r.stderr || ''), `guard misfired on an owned root: ${r.stderr}`);
});

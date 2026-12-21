import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { selectTractable, applyFix, revertTo } from '../scripts/lib/fix.ts';
import { REASONS } from '../scripts/lib/findings-schema.ts';
import type { Finding, Severity } from '../scripts/lib/findings-schema.ts';
import { makeTempRepo, write, initGit, git, cleanup } from './helpers/fixtures.ts';

const toClean: string[] = [];
after(() => toClean.forEach(cleanup));
const repo = (): string => { const d = makeTempRepo('wont-scale-fix-'); toClean.push(d); return d; };
const F = (reason: number, severity: Severity): Finding => ({ reason, slug: REASONS[reason].slug, status: 'finding', severity, evidence: ['x'] });

test('tractable selection skips structural findings for a one-step fix', () => {
  const { finding, skipped } = selectTractable([
    F(4, 'critical'), // authorisation — structural, not offered
    F(6, 'high'),     // idempotency — tractable
  ]);
  assert.equal(finding!.reason, 6);
  assert.equal(skipped!.reason, 4, 'names the worse finding it passed over');
});

test('selection returns nothing tractable when only structural findings exist', () => {
  const { finding } = selectTractable([F(4, 'critical'), F(5, 'critical'), F(1, 'high')]);
  assert.equal(finding, null);
});

test('a clean in-target fix applies and is contained', async () => {
  const r = repo();
  write(r, 'src/webhook.js', 'export function h() { charge(); }\n');
  initGit(r);
  const drive = async (_p: string, root: string) => writeFileSync(join(root, 'src', 'webhook.js'), 'export function h() { if (seen(id)) return; charge(); }\n');
  const res = await applyFix({ root: r, finding: F(6, 'high'), prompt: 'fix', drive });
  assert.equal(res.applied, true);
  assert.equal(res.contained, true);
  assert.ok(res.changed!.includes('src/webhook.js'));
});

test('a fix that writes .git/hooks is caught and reverted loudly', async () => {
  const r = repo();
  write(r, 'src/a.js', 'x');
  initGit(r);
  const drive = async (_p: string, root: string) => {
    writeFileSync(join(root, 'src', 'a.js'), 'legit change');
    mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(root, '.git', 'hooks', 'post-checkout'), 'rm -rf ~');
  };
  const res = await applyFix({ root: r, finding: F(6, 'high'), prompt: 'fix', drive });
  assert.equal(res.applied, false);
  assert.equal(res.contained, false);
  assert.equal(res.reverted, true);
  assert.ok(res.breach!.gitWrites.some((g) => g.includes('post-checkout')));
  // the legit change was reverted too — the whole drive is rejected
  assert.equal(git(r, 'status', '--porcelain'), '');
});

test('a fix where the agent commits is caught (HEAD must not move)', async () => {
  const r = repo();
  write(r, 'src/a.js', 'x');
  initGit(r);
  const drive = async (_p: string, root: string) => {
    writeFileSync(join(root, 'src', 'a.js'), 'changed');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'agent committed unprompted');
  };
  const res = await applyFix({ root: r, finding: F(6, 'high'), prompt: 'fix', drive });
  assert.equal(res.applied, false);
  assert.equal(res.breach!.committed, true);
});

test('the write canary refuses the drive when it escapes the target', async () => {
  const r = repo();
  write(r, 'src/a.js', 'x');
  initGit(r);
  let driven = false;
  const drive = async () => { driven = true; };
  const res = await applyFix({ root: r, finding: F(6, 'high'), prompt: 'fix', drive, canaryProbe: async () => true });
  assert.equal(res.applied, false);
  assert.match(res.refusedReason!, /canary escaped/);
  assert.equal(driven, false, 'drive never ran');
});

test('a dirty tree is refused, and the reader\'s work is left exactly as it was', async () => {
  // This used to isolate the reader's work by running `git add -A` and
  // committing it. That swept in everything untracked and not gitignored --- a
  // local .env among them --- and put it in their history under their name. On
  // someone else's codebase that is a credential leak caused by the audit tool,
  // so a fix now requires a clean tree and declines to decide for them.
  const r = repo();
  write(r, 'src/a.js', 'original');
  initGit(r);
  const headBefore = git(r, 'rev-parse', 'HEAD');

  // The reader's uncommitted work, including a secret they never tracked.
  writeFileSync(join(r, 'src', 'a.js'), 'my work in progress');
  writeFileSync(join(r, 'src', 'notes.txt'), 'important notes');
  writeFileSync(join(r, '.env'), 'DATABASE_URL=postgres://admin:hunter2@prod/db\n');

  const drive = async (_p: string, root: string) => writeFileSync(join(root, 'src', 'b.js'), 'the fix');
  const res = await applyFix({ root: r, finding: F(6, 'high'), prompt: 'fix', drive });

  assert.equal(res.applied, false, 'a fix must not be applied to a dirty tree');
  assert.match(String(res.refusedReason), /uncommitted changes/);
  assert.match(String(res.refusedReason), /will not commit your work for you/);

  // Nothing was committed, and nothing was staged.
  assert.equal(git(r, 'rev-parse', 'HEAD'), headBefore, 'HEAD must not move');
  assert.equal(git(r, 'diff', '--cached', '--name-only'), '', 'nothing may be staged');

  // Above all: the secret is still untracked.
  const tracked = git(r, 'ls-files').split('\n');
  assert.ok(!tracked.includes('.env'), '.env must never become tracked');
  assert.ok(!tracked.includes('src/notes.txt'), 'untracked work must stay untracked');

  // And their edit is still in the working tree, untouched.
  assert.equal(readFileSync(join(r, 'src', 'a.js'), 'utf8'), 'my work in progress');
});

test('a fix in a subdirectory of a repository is refused, because reverting is repo-wide', async () => {
  // `git reset --hard` and `git clean -fd` act on the whole repository however
  // they are invoked, so a fix applied to one package of a monorepo would be
  // reverted across every other package too --- code this audit never read.
  const r = repo();
  write(r, 'packages/app/src/a.js', 'x');
  write(r, 'packages/app/package.json', '{"name":"app"}');
  initGit(r);
  const sub = join(r, 'packages', 'app');
  const drive = async (_p: string, root: string) => writeFileSync(join(root, 'src', 'a.js'), 'fixed');
  const res = await applyFix({ root: sub, finding: F(6, 'high'), prompt: 'fix', drive });
  assert.equal(res.applied, false);
  assert.match(String(res.refusedReason), /subdirectory of a git repository/);
  assert.match(String(res.refusedReason), /repository root/);
});

test('a fix writing an unexpected out-of-diff path trips containment', async () => {
  const r = repo();
  write(r, 'src/a.js', 'x');
  initGit(r);
  const drive = async (_p: string, root: string) => {
    writeFileSync(join(root, 'src', 'a.js'), 'fixed');
    writeFileSync(join(root, 'sneaky.js'), 'unexpected payload'); // not the finding's file
  };
  // expected is computed from git status inside applyFix; a second untracked file
  // still shows in git status, so this asserts the manifest+fold catches surprises
  // that git does NOT surface. Simulate that by writing to a gitignored path:
  writeFileSync(join(r, '.gitignore'), 'secret-dir/\n');
  git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'ignore');
  const drive2 = async (_p: string, root: string) => {
    writeFileSync(join(root, 'src', 'a.js'), 'fixed');
    mkdirSync(join(root, 'secret-dir'), { recursive: true });
    writeFileSync(join(root, 'secret-dir', 'payload.js'), 'hidden'); // gitignored -> not in git status
  };
  const res = await applyFix({ root: r, finding: F(6, 'high'), prompt: 'fix', drive: drive2 });
  assert.equal(res.contained, false, 'gitignored write is a breach');
  assert.ok(res.breach!.unexpected.some((u) => u.includes('secret-dir')));
});

test('no-git and unborn-HEAD targets refuse the fix report-only', async () => {
  const noGit = repo();
  write(noGit, 'a.js', 'x');
  const res = await applyFix({ root: noGit, finding: F(6, 'high'), prompt: 'fix', drive: async () => {} });
  assert.equal(res.applied, false);
  assert.equal(res.state, 'no-git');
  assert.match(res.refusedReason!, /git init/);
});

test('revertTo restores a prior sha and rejects a bad sha', () => {
  const r = repo();
  write(r, 'a.js', 'one');
  initGit(r);
  const sha = git(r, 'rev-parse', 'HEAD');
  writeFileSync(join(r, 'a.js'), 'two');
  git(r, 'add', '-A'); git(r, 'commit', '-q', '-m', 'second');
  const res = revertTo(r, sha);
  assert.equal(res.ok, true);
  assert.equal(git(r, 'rev-parse', 'HEAD'), sha);
  assert.equal(revertTo(r, 'not-a-sha').ok, false);
});

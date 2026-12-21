/**
 * End-to-end tests for the first-audit wizard (scripts/first-audit.ts).
 *
 * The wizard runs its logic at module load (top-level await), so its internals
 * (detect, score, renderPlan) can't be imported in isolation. These drive the
 * real script as a subprocess — the way a reader actually runs it — against
 * synthetic fixture repos, asserting on the scriptable `--json` config and the
 * files it writes. Covers stack detection, stakes-based tiering and priority
 * ordering, flag overrides and validation, the piped-stdin interview, and the
 * edge cases (not-a-directory, not-applicable reasons, empty project).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempRepo, write, cleanup } from './helpers/fixtures.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WIZARD = join(ROOT, 'scripts', 'first-audit.ts');

const toClean: string[] = [];
after(() => toClean.forEach(cleanup));
const repo = (): string => { const d = makeTempRepo('wont-scale-wizard-'); toClean.push(d); return d; };

interface Priority { reason: number; slug: string; priority: string; because: string }
interface Config {
  version: number; tier: 'tier1' | 'tier2'; stack: string;
  answers: Record<string, string>; priorities: Priority[];
  not_applicable: Array<{ reason: number; because: string }>;
}

/** Run the wizard; returns the raw spawn result. */
function run(args: string[], input = ''): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [WIZARD, ...args], {
    encoding: 'utf8', input, timeout: 30000, env: { ...process.env, NO_COLOR: '1' },
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

/** Run with --yes --json --no-write and parse the config. */
function configFor(target: string, extra: string[] = []): Config {
  const r = run(['--yes', '--json', '--no-write', target, ...extra]);
  assert.equal(r.status, 0, `wizard exited ${r.status}: ${r.stderr}`);
  return JSON.parse(r.stdout) as Config;
}

const pkg = (deps: Record<string, string>): string =>
  JSON.stringify({ name: 'demo', dependencies: deps }, null, 2);

test('a high-stakes repo: real users + payments + direct DB access → tier2 with the right criticals', () => {
  const r = repo();
  write(r, 'package.json', pkg({ next: '14.0.0', '@supabase/supabase-js': '2.0.0', stripe: '12.0.0', openai: '4.0.0' }));
  const cfg = configFor(r, ['--users=real', '--money=yes', '--datapath=direct', '--cost=uncapped', '--visibility=users']);
  assert.equal(cfg.tier, 'tier2');
  assert.match(cfg.stack, /payments:stripe/);
  assert.match(cfg.stack, /supabase-js/);
  const byReason = new Map(cfg.priorities.map((p) => [p.reason, p]));
  // trust boundary: browser-to-DB with real stakes is critical
  assert.equal(byReason.get(5)!.priority, 'critical');
  // unit economics: uncapped metered endpoints with real traffic is critical
  assert.equal(byReason.get(9)!.priority, 'critical');
  // observability: "a user would email me" with real users is critical
  assert.equal(byReason.get(8)!.priority, 'critical');
  // the list is sorted critical-first
  assert.equal(cfg.priorities[0].priority, 'critical');
});

test('a low-stakes beta repo with telemetry, caps, README and tests stays tier1 and advisory where sound', () => {
  const r = repo();
  write(r, 'package.json', pkg({ '@sentry/node': '7.0.0', '@upstash/ratelimit': '1.0.0', openai: '4.0.0' }));
  write(r, 'README.md', '# Demo\n\n## Setup\nnpm install\n');
  write(r, 'src/index.test.ts', 'test("ok", () => {});\n');
  const cfg = configFor(r, ['--users=beta', '--money=no', '--pii=no', '--bus=yes',
    '--datapath=api', '--authz=policy', '--retries=dedup', '--cost=capped', '--visibility=pager']);
  assert.equal(cfg.tier, 'tier1');
  const byReason = new Map(cfg.priorities.map((p) => [p.reason, p]));
  assert.equal(byReason.get(8)!.priority, 'advisory', 'telemetry present + pager');
  assert.equal(byReason.get(9)!.priority, 'advisory', 'caps exist');
  assert.equal(byReason.get(10)!.priority, 'advisory', 'bus factor fine');
  assert.ok(!cfg.priorities.some((p) => p.priority === 'critical'), 'nothing critical for a sound beta');
});

test('reasons with no exposure are marked not_applicable, not silently dropped', () => {
  const r = repo();
  write(r, 'package.json', pkg({ express: '4.0.0' })); // no webhooks, no queue, no metered API
  const cfg = configFor(r, ['--retries=na']);
  assert.ok(cfg.not_applicable.some((n) => n.reason === 6), 'idempotency not-applicable without webhooks/jobs');
  // and a not-applicable reason never appears in the ranked priorities
  assert.ok(!cfg.priorities.some((p) => p.reason === 6));
});

test('flag overrides beat detection defaults', () => {
  const r = repo();
  write(r, 'package.json', pkg({ openai: '4.0.0' })); // metered → default cost=uncapped
  const uncapped = configFor(r, ['--users=real']);
  assert.equal(new Map(uncapped.priorities.map((p) => [p.reason, p])).get(9)!.priority, 'critical');
  const capped = configFor(r, ['--users=real', '--cost=capped']);
  assert.equal(new Map(capped.priorities.map((p) => [p.reason, p])).get(9)!.priority, 'advisory');
});

test('an invalid flag value is rejected with a non-zero exit and a helpful message', () => {
  const r = repo();
  write(r, 'package.json', '{}');
  const res = run(['--users=bogus', '--yes', '--json', '--no-write', r]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /Invalid --users=bogus/);
  assert.match(res.stderr, /none\|beta\|real/);
});

test('a target that is not a directory exits non-zero', () => {
  const res = run(['--yes', '--json', join(repo(), 'does-not-exist')]);
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /not a directory/);
});

test('without --no-write the wizard writes wont-scale.config.json and FIRST-AUDIT.md into the target', () => {
  const r = repo();
  write(r, 'package.json', pkg({ next: '14.0.0' }));
  const res = run(['--yes', r]);
  assert.equal(res.status, 0, res.stderr);
  assert.ok(existsSync(join(r, 'wont-scale.config.json')), 'config written');
  assert.ok(existsSync(join(r, 'FIRST-AUDIT.md')), 'plan written');
  const plan = readFileSync(join(r, 'FIRST-AUDIT.md'), 'utf8');
  assert.match(plan, /# First audit/);
  assert.match(plan, /## Start here/);
  const cfg = JSON.parse(readFileSync(join(r, 'wont-scale.config.json'), 'utf8')) as Config;
  assert.equal(cfg.priorities.length + cfg.not_applicable.length, 10, 'every reason is accounted for');
});

test('--no-write computes a plan but writes nothing', () => {
  const r = repo();
  write(r, 'package.json', '{}');
  const res = run(['--yes', '--no-write', r]);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(join(r, 'wont-scale.config.json')), false);
  assert.equal(existsSync(join(r, 'FIRST-AUDIT.md')), false);
});

test('the piped-stdin interview consumes answers in order and falls back to defaults on blanks', () => {
  const r = repo();
  write(r, 'package.json', pkg({ stripe: '12.0.0' }));
  // Ten lines, one per question: numeric picks and blanks (blank = detected default).
  // Q1 users: 3 = real; Q2 money: blank (default 'yes' from stripe); rest blank.
  const input = ['3', '', '', '', '', '', '', '', '', ''].join('\n') + '\n';
  const res = run([r], input); // no --yes/--json → interactive path, but no TTY → piped branch
  assert.equal(res.status, 0, res.stderr);
  const cfg = JSON.parse(readFileSync(join(r, 'wont-scale.config.json'), 'utf8')) as Config;
  assert.equal(cfg.answers.users, 'real', 'numeric pick consumed');
  assert.equal(cfg.answers.money, 'yes', 'blank fell back to the stripe-derived default');
  assert.equal(cfg.tier, 'tier2', 'real users + money → tier2');
});

test('an empty project (bare package.json) still produces a full, valid plan', () => {
  const r = repo();
  write(r, 'package.json', '{}');
  const cfg = configFor(r);
  assert.ok(cfg.tier === 'tier1' || cfg.tier === 'tier2');
  assert.equal(cfg.priorities.length + cfg.not_applicable.length, 10);
  for (const p of cfg.priorities) assert.ok(['critical', 'high', 'advisory'].includes(p.priority));
});

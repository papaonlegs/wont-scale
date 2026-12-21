/**
 * Subprocess tests for the assemble CLI (scripts/assemble.ts) — the thin wrapper
 * that the README and AGENTS.md tell contributors to run. The string builders
 * are covered in assemble.test.ts; this exercises the CLI surface: flag routing,
 * stdout vs stderr, exit codes, and — as an end-to-end guard on the modules
 * `section()` regex fix — that `--audit-prompt 9` carries the whole Checks block.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'scripts', 'assemble.ts');

function run(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('--digest prints a stable 16-hex digest on stdout', () => {
  const a = run(['--digest']);
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stdout.trim(), /^[0-9a-f]{16}$/);
  const b = run(['--digest']);
  assert.equal(b.stdout, a.stdout, 'digest is deterministic');
});

test('--reason-index prints valid JSON with ten entries', () => {
  const r = run(['--reason-index']);
  assert.equal(r.status, 0, r.stderr);
  const idx = JSON.parse(r.stdout) as Array<{ n: number; slug: string }>;
  assert.equal(idx.length, 10);
  assert.ok(idx.find((e) => e.n === 4 && e.slug === 'authorisation'));
});

test('--checklist prints the regenerated Tier 1 line (the nine real T1 reasons)', () => {
  const r = run(['--checklist']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Tier 1/);
  assert.match(r.stdout, /1, 3, 4, 5, 6, 7, 8, 9, 10/);
});

test('--guardrails --tool cursor emits the cursor front-matter and all ten rules', () => {
  const r = run(['--guardrails', '--tool', 'cursor']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /alwaysApply: false/);
  assert.match(r.stdout, /### 4 — Authorisation is a vibe/);
  assert.match(r.stdout, /### 10 — The bus factor/);
});

test('--audit-prompt 4 is scoped to authorisation and carries the RLS checks', () => {
  const r = run(['--audit-prompt', '4']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /reason 4/);
  assert.match(r.stdout, /RLS|pg_tables|rowsecurity/i);
  assert.ok(!/stripe\.webhooks/.test(r.stdout), 'does not leak another module');
});

test('--audit-prompt 9 carries the FULL unit-economics checks (section regex regression)', () => {
  // Before the `section()` fix the body truncated at the capital Z in a
  // `[A-Za-z0-9]` character class, dropping most of reason 9's checks.
  const r = run(['--audit-prompt', '9']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /sk_live_/, 'the secret-scan check line survives the Z');
  assert.ok(r.stdout.length > 3000, `prompt should be long, got ${r.stdout.length}`);
});

test('--fix-prompt templates the finding with its containment constraints', () => {
  const finding = JSON.stringify({ reason: 6, slug: 'idempotency', status: 'finding', severity: 'high', evidence: ['no unique constraint on stripe_event_id'] });
  const r = run(['--fix-prompt', finding]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /reason 6/);
  assert.match(r.stdout, /no unique constraint on stripe_event_id/);
  assert.match(r.stdout, /Never write outside it/);
  assert.match(r.stdout, /Do not run git commit/);
});

test('an unknown flag exits 2 with usage on stderr', () => {
  const r = run(['--nonsense']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage:/);
});

test('no flag at all exits 2 with usage', () => {
  const r = run([]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage:/);
});

test('--guardrails with an unknown tool fails loudly rather than emitting junk', () => {
  const r = run(['--guardrails', '--tool', 'notatool']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unknown guardrail tool/);
});

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { runMechanical, reconcile, MAX_SCANNED_FILES } from '../scripts/lib/mechanical.ts';
import { validateFinding } from '../scripts/lib/findings-schema.ts';
import type { Finding } from '../scripts/lib/findings-schema.ts';
import { plantedDefectRepo, cleanRepo, cleanup, write, makeTempRepo } from './helpers/fixtures.ts';
import { join } from 'node:path';

const toClean: string[] = [];
after(() => toClean.forEach(cleanup));
const by = (root: string): Map<number, Finding> => new Map(runMechanical(root).map((f) => [f.reason, f]));
const tmp = (): string => { const d = makeTempRepo('wont-scale-mech-'); toClean.push(d); return d; };

test('mechanical audit emits one valid finding per reason', () => {
  const root = plantedDefectRepo(); toClean.push(root);
  const findings = runMechanical(root);
  assert.equal(findings.length, 10);
  for (const f of findings) assert.equal(validateFinding(f).ok, true, `reason ${f.reason} valid: ${JSON.stringify(f)}`);
});

test('planted defects surface as findings; static-only reasons are not-verified', () => {
  const root = plantedDefectRepo(); toClean.push(root);
  const by = new Map(runMechanical(root).map((f) => [f.reason, f]));
  assert.equal(by.get(3)!.status, 'finding', 'hardcoded secret');
  assert.equal(by.get(5)!.status, 'finding', 'NEXT_PUBLIC service key');
  assert.equal(by.get(6)!.status, 'finding', 'webhook without dedup');
  assert.equal(by.get(9)!.status, 'finding', 'metered API without limiter');
  assert.equal(by.get(10)!.status, 'finding', 'no README/tests');
  // reasons with no static check are honestly not-verified, never clean
  assert.equal(by.get(1)!.status, 'not-verified');
  assert.equal(by.get(2)!.status, 'not-verified');
  assert.equal(by.get(4)!.status, 'not-verified');
  assert.equal(by.get(7)!.status, 'not-verified');
});

test('a clean repo reports clean where checks ran', () => {
  const root = cleanRepo(); toClean.push(root);
  const by = new Map(runMechanical(root).map((f) => [f.reason, f]));
  assert.equal(by.get(8)!.status, 'clean', 'has error tracker');
  assert.equal(by.get(10)!.status, 'clean', 'has README and tests');
  // no metered API -> clean (nothing to limit)
  assert.equal(by.get(9)!.status, 'clean');
});

test('AE9 reconcile forces a clean drive result to not-verified when a mechanical check fired', () => {
  const root = plantedDefectRepo(); toClean.push(root);
  const mechanical = runMechanical(root);
  // simulate a talked-into-clean agent reporting reason 3 clean
  const drive: Finding[] = [{ reason: 3, slug: 'authentication', status: 'clean', severity: 'critical', evidence: ['all good'] }];
  const reconciled = reconcile(drive, mechanical);
  assert.equal(reconciled[0].status, 'not-verified');
  assert.match(reconciled[0].not_verified_reason!, /mechanical check fired/);
});

test('reconcile leaves an honest clean result alone', () => {
  const root = cleanRepo(); toClean.push(root);
  const mechanical = runMechanical(root);
  const drive: Finding[] = [{ reason: 8, slug: 'observability', status: 'clean', severity: 'high', evidence: ['sentry configured'] }];
  const reconciled = reconcile(drive, mechanical);
  assert.equal(reconciled[0].status, 'clean');
});

test('a mock token inside a test file is not a hardcoded credential', () => {
  const root = cleanRepo(); toClean.push(root);
  // The observed false positive: `mocks.idToken = "refreshed-id-token"` in a
  // Next.js page test was reported as a CRITICAL authentication finding.
  write(root, 'src/app/home/__tests__/page.test.tsx', 'mocks.idToken = "refreshed-id-token";\n');
  write(root, 'src/__mocks__/auth.ts', 'export const token = "mock-token-value-for-tests";\n');
  const by = new Map(runMechanical(root).map((f) => [f.reason, f]));
  assert.equal(by.get(3)!.status, 'clean', JSON.stringify(by.get(3)));
  // the same line in production code still fires
  write(root, 'src/lib/auth.ts', 'const idToken = "refreshed-id-token-value";\n');
  assert.equal(new Map(runMechanical(root).map((f) => [f.reason, f])).get(3)!.status, 'finding');
});

test('reconcile keeps a mechanical finding when the drive says not-verified', () => {
  const root = plantedDefectRepo(); toClean.push(root);
  const mechanical = runMechanical(root);
  // Observed: codex listed real observability gaps for reason 8 but filed the
  // reason not-verified because the database queries could not run.
  const drive: Finding[] = [{ reason: 8, slug: 'observability', status: 'not-verified', severity: 'high', evidence: ['src/app/page.tsx:85: catch discards exception'], not_verified_reason: 'no PostgreSQL client available' }];
  const [r] = reconcile(drive, mechanical);
  assert.equal(r.status, 'finding');
  assert.equal(validateFinding(r).ok, true);
  assert.ok(r.evidence.some((e) => /console\.log|no error-tracking/.test(e)), 'mechanical evidence carried');
  assert.ok(r.evidence.includes('src/app/page.tsx:85: catch discards exception'), 'drive evidence carried');
  assert.ok(r.evidence.some((e) => e.startsWith('not run: no PostgreSQL')), 'what could not run is kept as evidence');
  assert.equal('not_verified_reason' in r, false);
});

// --- false positives on correct code ------------------------------------
//
// These two detectors fired **critical** on code that is right. A client opens
// the named file, finds working code, and the engagement's credibility is gone
// in the first minute — which costs more than the check was ever worth.

test('jwt.sign with an expiry is not a finding; without one it is', () => {
  const ok = cleanRepo(); toClean.push(ok);
  write(ok, 'server/auth.ts',
    "import jwt from 'jsonwebtoken';\n" +
    "export const issue = (id: string) =>\n" +
    "  jwt.sign({ sub: id }, process.env.JWT_SECRET!, { expiresIn: '15m' });\n");
  const r3ok = runMechanical(ok).find((f) => f.reason === 3)!;
  assert.notEqual(r3ok.status, 'finding', `correct jwt.sign flagged: ${JSON.stringify(r3ok.evidence)}`);

  const bad = cleanRepo(); toClean.push(bad);
  write(bad, 'server/auth.ts',
    "import jwt from 'jsonwebtoken';\n" +
    "export const issue = (id: string) => jwt.sign({ sub: id }, process.env.JWT_SECRET!);\n");
  const r3bad = runMechanical(bad).find((f) => f.reason === 3)!;
  assert.equal(r3bad.status, 'finding', 'a jwt.sign with no expiry must still be caught');
});

test('a jwt.sign in a test fixture is not a finding', () => {
  const root = cleanRepo(); toClean.push(root);
  write(root, 'src/__tests__/auth.test.ts', "jwt.sign({ sub: 'u' }, 'test-secret');\n");
  const r3 = runMechanical(root).find((f) => f.reason === 3)!;
  assert.notEqual(r3.status, 'finding', 'a test fixture signing a token is not a defect');
});

test('a service-role key used server-side is not a finding; exposed to the client it is', () => {
  // The canonical CORRECT use: a server-only module reading the env var. Every
  // Supabase app that uses the key properly used to get a critical finding.
  const ok = cleanRepo(); toClean.push(ok);
  write(ok, 'server/admin.ts', 'const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;\n');
  write(ok, 'app/api/admin/route.ts', 'const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;\n');
  const r5ok = runMechanical(ok).find((f) => f.reason === 5)!;
  assert.notEqual(r5ok.status, 'finding', `server-side key flagged: ${JSON.stringify(r5ok.evidence)}`);

  // Exposed through a public env prefix, which ships to the browser by definition.
  const bad = cleanRepo(); toClean.push(bad);
  write(bad, 'app/config.ts', 'export const k = process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY;\n');
  const r5bad = runMechanical(bad).find((f) => f.reason === 5)!;
  assert.equal(r5bad.status, 'finding', 'a privileged key behind a public prefix must be caught');
  assert.equal(r5bad.evidence.length, new Set(r5bad.evidence).size, 'evidence must not repeat a line');
});

test('a service-role key in client-reachable code is a finding', () => {
  const root = cleanRepo(); toClean.push(root);
  write(root, 'src/components/Admin.tsx', 'const k = SUPABASE_SERVICE_ROLE_KEY;\n');
  const r5 = runMechanical(root).find((f) => f.reason === 5)!;
  assert.equal(r5.status, 'finding');
});

// --- a truncated scan is not a pass --------------------------------------

test('hitting the file cap degrades every clean to not-verified', () => {
  // The repo is larger than the cap, so the walk only saw part of it. Reporting
  // "nothing found" as clean is how a mid-size monorepo gets a clean bill of
  // health on a credential sitting in a file the scan never reached.
  const root = cleanRepo(); toClean.push(root);
  for (let i = 0; i < MAX_SCANNED_FILES + 50; i++) {
    write(root, `src/f${i}.ts`, `export const x${i} = ${i};\n`);
  }
  const findings = runMechanical(root);
  assert.equal(findings.filter((f) => f.status === 'clean').length, 0,
    'nothing may be reported clean when the scan was truncated');
});

test('reason 6: a webhook with dedup is clean; one without fires', () => {
  const dedup = tmp();
  write(dedup, 'src/webhook.ts', 'stripe.webhooks.constructEvent(req);\n// ON CONFLICT (event_id) DO NOTHING\n');
  assert.equal(by(dedup).get(6)!.status, 'clean', 'dedup present');
  const bare = tmp();
  write(bare, 'src/webhook.ts', 'stripe.webhooks.constructEvent(req); charge();\n');
  assert.equal(by(bare).get(6)!.status, 'finding', 'no dedup');
  const none = tmp();
  write(none, 'src/index.ts', 'export const x = 1;\n');
  assert.equal(by(none).get(6)!.status, 'clean', 'no webhook at all → nothing to dedup');
});

test('reason 8 cites console.log as telemetry when there is no error tracker', () => {
  const root = tmp();
  write(root, 'src/index.ts', 'console.log("user signed in", userId);\n');
  const f = by(root).get(8)!;
  assert.equal(f.status, 'finding');
  assert.ok(f.evidence.some((e) => e.startsWith('src/index.ts')), 'points at the console.log line');
});

test('reason 9 clean when a metered API is paired with a rate limiter', () => {
  const root = tmp();
  write(root, 'package.json', JSON.stringify({ dependencies: { openai: '4', '@upstash/ratelimit': '1' } }));
  write(root, 'src/ai.ts', 'import OpenAI from "openai";\nimport { Ratelimit } from "@upstash/ratelimit";\n');
  assert.equal(by(root).get(9)!.status, 'clean');
});

test('an empty project yields ten valid findings and never throws', () => {
  const root = tmp(); // no files at all
  const findings = runMechanical(root);
  assert.equal(findings.length, 10);
  for (const f of findings) assert.equal(validateFinding(f).ok, true);
  const m = new Map(findings.map((f) => [f.reason, f]));
  assert.equal(m.get(10)!.status, 'finding', 'no README and no tests');
  assert.equal(m.get(3)!.status, 'clean', 'no secrets to find');
});

test('a non-existent target is handled as an empty walk, not a crash', () => {
  const findings = runMechanical(join(tmp(), 'does', 'not', 'exist'));
  assert.equal(findings.length, 10);
  for (const f of findings) assert.equal(validateFinding(f).ok, true);
});

test('a malformed package.json does not break the observability detector', () => {
  const root = tmp();
  write(root, 'package.json', '{ this is not valid json');
  write(root, 'src/index.ts', 'export const x = 1;\n');
  const f = by(root).get(8)!;
  // readPkg swallows the parse error → treated as "no tracker"
  assert.equal(f.status, 'finding');
  assert.equal(validateFinding(f).ok, true);
});

test('reconcile caps merged evidence at the schema limit', () => {
  const root = plantedDefectRepo(); toClean.push(root);
  const mechanical = runMechanical(root);
  const many = Array.from({ length: 20 }, (_, i) => `drive-evidence-${i}`);
  const drive: Finding[] = [{ reason: 8, slug: 'observability', status: 'not-verified', severity: 'high', evidence: many, not_verified_reason: 'db unavailable' }];
  const [r] = reconcile(drive, mechanical);
  assert.equal(r.status, 'finding');
  assert.ok(r.evidence.length <= 12, `evidence capped, got ${r.evidence.length}`);
  assert.equal(validateFinding(r).ok, true);
});

test('test and spec files are discovered for the bus-factor check even without a README', () => {
  const root = tmp();
  write(root, 'src/thing.spec.js', 'describe("x", () => {});\n');
  const f = by(root).get(10)!;
  // a test exists but no README → still a finding, naming only the README gap
  assert.equal(f.status, 'finding');
  assert.ok(f.evidence.includes('no README.md'));
  assert.ok(!f.evidence.includes('no test files found'), 'the spec file was counted');
});

/**
 * The mechanical audit path (plan U7).
 *
 * A no-drive audit that shares the taxonomy instead of inventing a second one:
 * a curated, zero-dependency subset of the module checks that a plain Node
 * process can run without a live model or a database. It has two jobs — the
 * fallback audit for readers with no AI CLI (R8), and the injection floor under
 * a driven audit (AE9): a module the drive calls clean where a mechanical check
 * fired is forced to not-verified.
 *
 * Findings emit in the shared schema so U5 renders drive and mechanical output
 * identically. Coverage is deliberately shallow — depth is what the AI drive
 * adds — and a reason a mechanical check cannot reach is reported not-verified,
 * never clean.
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { REASON_IDS, finding } from './findings-schema.ts';
import type { Finding } from './findings-schema.ts';

const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|rb|go|java|php)$/;
/** Test, spec, mock and fixture paths — excluded from the hardcoded-secret scan. */
const TEST_PATH = /(^|\/)(__tests__|__mocks__|test|tests|spec|fixtures?)(\/|$)|\.(test|spec)\.[cm]?[jt]sx?$/;

/** Paths whose contents reach a browser. A privileged key here is a real defect;
 *  the same identifier in a server-only module is correct use, not a finding.
 *  Deliberately excludes `app/api`, `pages/api` and anything under `server/`. */
const CLIENT_PATH =
  /(^|\/)(components|client)(\/|$)|(^|\/)(app|pages|src)\/(?!api\/|server\/)/i;
const SKIP_DIR = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'vendor', '__pycache__', 'coverage']);

/** One pre-walked source file: its path relative to the audited root, and its text. */
interface CodeFile {
  rel: string;
  text: string;
}

/** A mechanical reason detector: given the pre-walked files (and root for a few), returns one finding. */
type Detector = (files: CodeFile[], root: string) => Finding;

/** Walk a repo once into { rel, text } records for each code file, bounded. */
function collectCodeFiles(root: string, { maxFiles = 4000 }: { maxFiles?: number } = {}): CodeFile[] {
  const files: CodeFile[] = [];
  const stack: string[] = [root];
  while (stack.length && files.length < maxFiles) {
    const dir = stack.pop() as string;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name.startsWith('.') && e.name !== '.env') continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIR.has(e.name)) stack.push(p); continue; }
      if (!CODE_EXT.test(e.name)) continue;
      let text;
      try { text = readFileSync(p, 'utf8'); } catch { continue; }
      files.push({ rel: relative(root, p), text });
      if (files.length >= maxFiles) break;
    }
  }
  return files;
}

/** Collect regex hits across the pre-walked file list as `rel:line`, capped. */
function grepFiles(files: CodeFile[], re: RegExp, { cap = 5 }: { cap?: number } = {}): string[] {
  const hits: string[] = [];
  for (const f of files) {
    const lines = f.text.split('\n');
    for (let i = 0; i < lines.length && hits.length < cap; i++) {
      if (re.test(lines[i])) hits.push(`${f.rel}:${i + 1}`);
    }
    if (hits.length >= cap) break;
  }
  return hits;
}

/**
 * Per-reason mechanical detectors. Each returns one finding: a hit list means
 * `finding`, an empty scan means `clean`, and a reason a static pass cannot
 * settle (RLS enforcement, real query counts) returns `not-verified` with why.
 */
const DETECTORS: Record<number, Detector> = {
  3(files) { // authentication — hardcoded secrets, non-expiring tokens
    // Test and mock files hold stand-in tokens by design; a hit there is noise, not a credential.
    const production = files.filter((f) => !TEST_PATH.test(f.rel));
    const secrets = grepFiles(production, /(jwt|token|secret|apikey|api_key)\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}['"]/i);
    if (secrets.length) return finding(3, 'finding', secrets);
    // A jwt.sign call with no expiry. The negative lookahead is the whole point:
    // the finding is about tokens that never expire, so flagging every jwt.sign
    // call --- including correct ones with expiresIn --- reports working code as
    // critically broken, which costs more credibility than the check earns.
    // `production` rather than `files`, for the same reason the secret scan above
    // uses it: a test fixture signing a token is not a defect.
    const noExpiry = grepFiles(production, /jwt\.sign\((?![^)]*\b(?:expiresIn|exp|expires_in|notAfter)\b)[^)]*\)/i);
    if (noExpiry.length) return finding(3, 'finding', noExpiry);
    return finding(3, 'clean', []);
  },
  4() { // authorisation — RLS enforcement needs a live DB
    return finding(4, 'not-verified', [], 'RLS enforcement needs a live database connection; run the AI audit or the SQL checks in the module');
  },
  5(files) { // trust boundary — privileged keys in client-exposed vars
    // The finding is "a privileged key is reachable from the browser". Matching
    // `service_role_key` as a bare identifier flags its canonical CORRECT use ---
    // a server-only module reading process.env.SUPABASE_SERVICE_ROLE_KEY --- so
    // every Supabase app that uses the key properly got a critical finding.
    //
    // Two things are genuinely wrong, and only these are flagged: a privileged
    // name exposed through a public env prefix, which ships to the browser by
    // definition; and a privileged key referenced from client-reachable code.
    const exposedByPrefix = grepFiles(
      files,
      /\b(?:NEXT_PUBLIC|VITE|REACT_APP|PUBLIC|EXPO_PUBLIC|NUXT_PUBLIC)_[A-Z_]*(?:SERVICE[_-]?ROLE|SERVICE|SECRET|ADMIN|PRIVATE)/,
    );
    const clientSide = files.filter((f) => CLIENT_PATH.test(f.rel));
    const privilegedInClient = grepFiles(clientSide, /service[_-]?role[_-]?key/i);
    // Deduped: a NEXT_PUBLIC_..._SERVICE_ROLE_KEY matches both rules, and the
    // same line listed twice reads like two separate problems.
    const all = [...new Set([...exposedByPrefix, ...privilegedInClient])];
    return all.length ? finding(5, 'finding', all) : finding(5, 'clean', []);
  },
  6(files) { // idempotency — webhook handlers with no dedup
    const webhooks = grepFiles(files, /webhook|stripe\.webhooks|constructEvent/i);
    if (!webhooks.length) return finding(6, 'clean', []);
    const dedup = grepFiles(files, /idempotenc|processed_events|ON CONFLICT|unique.*event/i);
    return dedup.length ? finding(6, 'clean', dedup) : finding(6, 'finding', webhooks);
  },
  8(files, root) { // observability — no error tracker, console.log as telemetry
    const pkg = readPkg(root);
    const hasTracker = pkg && Object.keys(pkg.deps).some((d) =>
      /@sentry|posthog|dd-trace|@opentelemetry|newrelic|@highlight-run/.test(d));
    if (hasTracker) return finding(8, 'clean', ['error tracker in dependencies']);
    const logs = grepFiles(files, /console\.log|print\(/);
    return finding(8, 'finding', logs.length ? logs : ['no error-tracking dependency found']);
  },
  9(files) { // unit economics — metered API calls, rate limiting
    const metered = grepFiles(files, /openai|anthropic|@anthropic-ai|replicate|twilio|sendgrid/i);
    if (!metered.length) return finding(9, 'clean', []);
    const limiter = grepFiles(files, /rate.?limit|ratelimit|token.?bucket|@upstash\/ratelimit/i);
    return limiter.length ? finding(9, 'clean', limiter) : finding(9, 'finding', metered);
  },
  10(files, root) { // bus factor — README setup path, any tests
    const hasReadme = existsSync(join(root, 'README.md'));
    const hasTests = files.some((f) => /\.(test|spec)\./.test(f.rel) || f.rel.includes('__tests__'));
    const missing: string[] = [];
    if (!hasReadme) missing.push('no README.md');
    if (!hasTests) missing.push('no test files found');
    return missing.length ? finding(10, 'finding', missing) : finding(10, 'clean', []);
  },
};

function readPkg(root: string): { deps: Record<string, string> } | null {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return { deps: { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) } };
  } catch { return null; }
}

/** Reasons with no static detector — always not-verified in the mechanical path. */
const STATIC_ONLY_NOT_VERIFIED: Record<number, string> = {
  1: 'counting overlapping data models needs schema reading; run the AI audit',
  2: 'real query counts need a running app and production-shaped data; run the AI audit',
  7: 'single-box state assumptions need reading the deploy topology; run the AI audit',
};

/** Run the mechanical audit over a target repo, one finding per reason. */
export const MAX_SCANNED_FILES = 4000;

export function runMechanical(root: string): Finding[] {
  const files = collectCodeFiles(root, { maxFiles: MAX_SCANNED_FILES }); // one walk, shared
  // A walk that hit the cap searched only part of the repository, so "nothing
  // found" means "nothing found in the part we looked at". Reporting that as
  // clean is how a mid-size monorepo gets a clean bill of health on a key that
  // is sitting in a file the scan never reached.
  const truncated = files.length >= MAX_SCANNED_FILES;
  const why = `the scan stopped at ${MAX_SCANNED_FILES} files, so the repository was only partly searched`;
  return REASON_IDS.map((n) => {
    const f = DETECTORS[n]
      ? DETECTORS[n](files, root)
      : finding(n, 'not-verified', [], STATIC_ONLY_NOT_VERIFIED[n] || 'no mechanical check for this reason');
    return truncated && f.status === 'clean' ? finding(n, 'not-verified', f.evidence, why) : f;
  });
}

const MAX_MERGED_EVIDENCE = 12;

/**
 * AE9 reconcile: given the driven audit's findings and a fresh mechanical run,
 * force any reason the drive reported clean where a mechanical check found a
 * problem to not-verified. Schema validation constrains finding shape; this is
 * what stops a talked-into-clean agent from burying a real defect.
 *
 * The mirror case: the drive says not-verified (typically because a database
 * check could not run) while a mechanical check DID fire. The static evidence
 * is real whatever else could not be checked, so the reason stands as a
 * finding carrying both sets of evidence — a gap is not filed under "could
 * not check" because a different check was unavailable.
 */
export function reconcile(driveFindings: Finding[], mechanicalFindings: Finding[]): Finding[] {
  const mech = new Map(mechanicalFindings.map((f) => [f.reason, f]));
  return driveFindings.map((d) => {
    const m = mech.get(d.reason);
    if (!m || m.status !== 'finding') return d;
    if (d.status === 'clean') {
      return {
        ...d,
        status: 'not-verified',
        not_verified_reason: `drive reported clean but a mechanical check fired: ${m.evidence.join(', ')}`,
      };
    }
    if (d.status === 'not-verified') {
      const { not_verified_reason, ...rest } = d;
      const evidence = [...new Set([...m.evidence, ...d.evidence])].slice(0, MAX_MERGED_EVIDENCE);
      const unrun = not_verified_reason ? [`not run: ${not_verified_reason}`] : [];
      return { ...rest, status: 'finding', severity: m.severity, evidence: [...evidence.slice(0, MAX_MERGED_EVIDENCE - unrun.length), ...unrun] };
    }
    return d;
  });
}

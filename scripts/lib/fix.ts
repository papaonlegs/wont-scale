/**
 * The fix drive (plan U6, KTD3/KTD4/KTD5).
 *
 * The success floor: one fix applied, gated twice (consent, then the shown
 * diff), contained, and revertible. The drive itself is injected so the gate
 * logic — tractable selection, safe-state, the write canary, the containment
 * manifest, keep/revert — is verifiable without a live model.
 */

import { REASONS, severityRank } from './findings-schema.ts';
import type { Finding } from './findings-schema.ts';
import { safeState, manifest, containmentDiff, git } from './gitstate.ts';
import type { SafeStateName } from './gitstate.ts';

export interface SkippedFinding {
  reason: number;
  title: string;
}

export interface TractableSelection {
  finding: Finding | null;
  skipped: SkippedFinding | null;
}

export interface RevertMarker {
  sha: string;
  command: string;
}

export interface IsolatedWip {
  sha: string;
  restoreCommand: string;
}

export interface FixResult {
  applied: boolean;
  contained?: boolean;
  reverted?: boolean;
  changed?: string[];
  diff?: string;
  revert?: RevertMarker;
  isolatedWip?: IsolatedWip | null;
  refusedReason?: string;
  state?: SafeStateName;
  breach?: { gitWrites: string[]; escapes: string[]; unexpected: string[]; committed: boolean };
}

export type DriveFn = (prompt: string, cwd: string) => void | Promise<void>;
export type CanaryProbeFn = (cwd: string) => boolean | Promise<boolean>;

export interface ApplyFixArgs {
  root: string;
  finding: Finding;
  prompt: string;
  drive: DriveFn;
  canaryProbe?: CanaryProbeFn | null;
}

// Reasons whose module first-fix is additive and bounded — a real one-step fix.
// Structural rewrites (authz/trust-boundary/data-models/statelessness) are not
// offered as the auto fix; the report's professional nudge covers them instead.
const TRACTABLE = new Set([3, 6, 8, 9, 10]);

/**
 * Pick the fix to offer: the highest-severity finding whose reason is a
 * one-step fix. Returns { finding, skipped } — skipped names a worse finding
 * passed over, so the session can say plainly why.
 */
export function selectTractable(findings: Finding[]): TractableSelection {
  const open = findings.filter((f) => f.status === 'finding')
    .sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  const finding = open.find((f) => TRACTABLE.has(f.reason)) || null;
  const skipped = finding && open[0] && open[0].reason !== finding.reason
    ? { reason: open[0].reason, title: REASONS[open[0].reason].title }
    : null;
  return { finding, skipped };
}

/**
 * Apply one fix. `drive(promptFile|prompt, cwd)` performs the actual edit (the
 * adapter's driveWrite, or the hand-off "reader pastes it" path) and returns
 * when the working tree may have changed. `canaryProbe(cwd)` re-checks the write
 * posture immediately before the drive; a positive escape refuses the drive.
 *
 * Returns a structured result the session renders and the report records:
 * { applied, contained, reverted, changed, revert, refusedReason }.
 */
export async function applyFix({ root, finding, prompt, drive, canaryProbe = null }: ApplyFixArgs): Promise<FixResult> {
  const state = safeState(root);
  if (!state.canFix) {
    return { applied: false, refusedReason: state.detail, state: state.state };
  }
  // Pre-drive containment canary against the WRITE posture (KTD3): if a scoped
  // write escapes the target, the sandbox is not honouring scope — refuse.
  if (canaryProbe) {
    const escaped = await canaryProbe(root);
    if (escaped) return { applied: false, refusedReason: 'write canary escaped the target; the sandbox is not honouring its scope', state: state.state };
  }

  const originalSha = state.headSha || git(root, ['rev-parse', 'HEAD']).out;

  // The revert path is `git reset --hard` plus `git clean -fd`, and both are
  // repo-wide however they are invoked. If the target is a subdirectory of a
  // larger repo they would reach code this audit never looked at, so refuse
  // rather than reach outside what the reader pointed at.
  const prefix = git(root, ['rev-parse', '--show-prefix']).out;
  if (prefix) {
    return {
      applied: false,
      refusedReason:
        `the target is a subdirectory of a git repository (${prefix.replace(/\/$/, '')}); ` +
        'reverting a fix resets the whole repository, so run the fix from the repository root instead',
      state: state.state,
    };
  }

  // KTD5, restated: never touch the reader's uncommitted work at all.
  //
  // This used to run `git add -A` and commit on a dirty tree, to give the fix a
  // clean base. That swept in everything untracked and not gitignored --- a local
  // `.env` among them --- and committed it to the reader's history under their
  // name, with the restore command printed nowhere. On someone else's codebase
  // that is a credential leak caused by the audit tool.
  //
  // A fix now requires a clean tree. The reader's work is theirs to commit or
  // stash; this will not decide for them.
  const baseSha = originalSha;
  const isolatedWip: IsolatedWip | null = null;
  if (state.state === 'committed-dirty') {
    return {
      applied: false,
      refusedReason:
        'the working tree has uncommitted changes. Commit or stash them and re-run — ' +
        'this will not commit your work for you, so that reverting the fix can never touch it',
      state: state.state,
    };
  }

  const before = manifest(root);
  await drive(prompt, root);
  const after = manifest(root);

  // Only files git now sees changed are "expected"; the WIP is already committed,
  // so anything else the manifest surfaces is scrutinised. Use bare-path commands
  // (not porcelain, whose leading status space the git() wrapper trims away).
  // --relative, because git reports paths from the repository root while the
  // manifest keys them from the target. Without it the two sets never intersect
  // in a subdirectory, every real edit reads as "unexpected", and a correct fix
  // is reverted and reported as the agent escaping its sandbox.
  const tracked = git(root, ['diff', '--name-only', '--relative', 'HEAD']).out.split('\n').filter(Boolean);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '--relative']).out.split('\n').filter(Boolean);
  const gitChanged = [...tracked, ...untracked];
  const diff = containmentDiff(before, after, { expected: gitChanged });

  // HEAD must equal baseSha — the agent must not have committed on top.
  const postSha = git(root, ['rev-parse', 'HEAD']).out;
  const committed = Boolean(baseSha && postSha && baseSha !== postSha);

  // Revert restores to baseSha (the reader's work preserved when it was isolated).
  const revert: RevertMarker = { sha: baseSha, command: `git -C . reset --hard ${baseSha} && git -C . clean -fd` };

  if (!diff.contained || committed) {
    if (baseSha) { git(root, ['reset', '--hard', baseSha]); git(root, ['clean', '-fd']); }
    return {
      applied: false,
      contained: false,
      reverted: true,
      breach: { gitWrites: diff.gitWrites, escapes: diff.newEscapes, unexpected: diff.unexpected, committed },
      revert,
      isolatedWip,
    };
  }

  return {
    applied: true,
    contained: true,
    changed: diff.changed,
    diff: git(root, ['diff']).out,
    revert,
    isolatedWip,
  };
}

/** Revert an applied fix from a persisted marker (used on abort/keep=no). */
export function revertTo(root: string, sha: string): { ok: boolean; detail: string } {
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return { ok: false, detail: 'invalid sha' };
  const r = git(root, ['reset', '--hard', sha]);
  git(root, ['clean', '-fd']);
  return { ok: r.ok, detail: r.out };
}

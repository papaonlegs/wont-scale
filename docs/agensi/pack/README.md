# Vibe Code Scale Audit

Two skills that check whether an AI-built app will survive real users, and tell you what
to fix first.

- **first-audit** interviews you about users, money, data and architecture, then writes a
  plan sized to what is at stake.
- **scale-audit** runs read-only checks for ten common failure modes and writes a report
  with evidence for every finding.

Start with "scope my first audit", or go straight to "audit this app before launch".

## What they touch

- They read your project. The checks search code, read git history and look at config.
- They write `wont-scale.config.json`, `FIRST-AUDIT.md` and `WONT-SCALE-REPORT.md` in the
  project root.
- Database checks are SELECT-only and run only on a connection you already have set up.
- A few optional checks use the network: requests to your own deployed app, and read-only
  AWS or Google Cloud lookups if you already use those tools.
- Fixes and guardrails are offered after the report. Nothing else changes unless you agree.

A check that could not run is reported as not verified, never as a pass.

MIT licence, copyright Farouk Umar. The full text is in LICENSE.

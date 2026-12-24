# Agensi listing

Copy for listing the two skills on Agensi as one **free** skill pack. Each section below
is one field on the submission form. Nothing here publishes anything.

Build the ZIP from the current commit with `npm run pack:agensi`. It writes
`release/wont-scale-agensi.zip`: the skills exactly as they are in `skills/`, `LICENSE`,
and [`pack/README.md`](pack/README.md), whose heading becomes the pack name.

Agensi does not allow links to your own site, docs or repository in listing text, so keep
the fields below free of URLs.

## Name

Vibe Code Scale Audit

## Summary

Audits an AI-built app for the ten reasons it will fail when real users arrive, then writes a prioritised report with evidence for every finding and the smallest real first fix.

## What it does

- Scopes the audit to your real stakes with a ten-question interview
- Checks data models, queries, authentication, authorisation and client trust
- Checks idempotency, statelessness, observability, running costs and bus factor
- Grades each finding Critical, High or Advisory, with evidence
- Writes a report with a first fix and time estimate for each finding
- Compares each new run with the last report

## Description

Apps built with AI tools demo well, because a demo only takes the happy path. The problems
show up later: a route nobody protected, a webhook that runs twice, a query that was fine
with ten rows, an API bill nobody capped. This pack looks for those before your users do.

### How it works

1. **first-audit** detects your stack, asks ten questions about users, money, data and
   architecture, and writes a plan. A weekend prototype and an app moving real money do
   not get the same list.
2. **scale-audit** works through the ten failure modes with read-only checks and writes
   `WONT-SCALE-REPORT.md`, worst problems first.
3. Fix something, run it again, and the report shows what is fixed, new or unchanged.

You can run all ten checks, only the pre-launch set, or a single one.

### Why this beats asking your agent to review the code

- Every finding needs evidence: a file and line, command output or a config value.
- A check that could not run is reported as not verified, never as a pass.
- Each of the ten modules has set checks, questions a search cannot answer, fixes in
  priority order, and real incidents behind it.

### Use cases

- Checking a vibe-coded app before launch
- Deciding what to fix before you take payments
- Taking over a codebase that an AI tool mostly wrote

MIT licensed.

## Who it's for

- **Solo builders about to launch:** a short list of what to fix first. Try: "Scope my first audit, I launch next week."
- **Founders adding payments:** the duplicate-charge and access problems to close first. Try: "Audit idempotency and authorisation in this app."
- **Engineers inheriting AI-written code:** an evidence-first map of the risks. Try: "Run a full scale audit on this repo."

## Compatibility note

Works on any codebase your agent can read and search. The example checks lean towards JavaScript, TypeScript, Python and Postgres, so your agent will need to adapt them for other stacks.

## Price

Free

## Categories

1. Code Quality & Review
2. Security
3. DevOps & Cloud

## Tags

production readiness, code audit, vibe coding, scalability, security review, pre-launch checklist, authorisation, idempotency

## Requires

- An agent that can run shell commands and write files in the project
- ripgrep (`rg`) and git
- Optional: a read-only database connection, for the SQL checks
- Optional: curl and the AWS or Google Cloud command line tools, for the infrastructure checks

## Limitations

- It finds likely problems from code and config. It is not a penetration test or a load test.
- The checks are searches plus judgement, so confirm a finding before a large change.
- Checks that need a database, a deployed app or a cloud account are reported as not verified when there is no access.

## FAQ

**Does it change my code?**
Not during the audit. It writes its plan, config and report files. Fixes are offered afterwards and need your say-so.

**Do I need both skills?**
No. scale-audit works alone. first-audit makes the order fit your project.

**Does my code go anywhere?**
The skills add no upload of their own. Your agent reads the code, so it goes to whichever model provider your agent already uses.

## Before submitting

- [ ] Agensi has answered how an MIT-licensed skill fits its no-copying buyer terms
- [ ] The category names match the form's list
- [ ] The detected permissions match "Requires" above
- [ ] The pack has been tried through an agent connected to Agensi
- [ ] "See it in action" has a real run pasted in, or is left empty

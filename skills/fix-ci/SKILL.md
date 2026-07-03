---
name: fix-ci
description: Reproduce a pull request's failing tests, localize the defect, attempt a minimal verified fix, and report a structured verdict. Use when given failing test output and a PR diff in a disposable CI checkout.
---

# Fix failing CI tests

You are given three arguments:

- `testCommand` — the command that runs the test suite (e.g. `npm test`).
- `failingOutput` — the tail of the failing test output from the CI run. May be empty if the artifact was unavailable.
- `diff` — the PR's diff against its merge-base with the main branch, possibly truncated. This is your primary suspect list: the failure almost certainly comes from these changes.

Work through the following phases in order. Do not skip the reproduce phase.

## 1. Reproduce

Run `testCommand` and compare what fails against `failingOutput`.

- If everything passes, or the failure differs and looks environment-dependent (network access, timeouts, clock, missing environment variables, platform differences, flaky ordering): report `not_reproducible`. Do not attempt a fix.
- If it fails the same way, note exactly which tests fail and continue.

## 2. Localize

Read the failing assertions and stack traces. Map them to source files, starting from the files in `diff`. Read the relevant code before editing anything.

Refuse to attempt a fix — report `diagnosed` with your analysis instead — when:

- the fix would implicate more than 5 source files;
- the failure looks environmental rather than caused by the code;
- fixing it would require changing test expectations (the tests may simply be right about a design you cannot see enough of);
- you would need context you do not have (external services, product intent, missing files).

## 3. Fix (max 3 attempts)

Make the smallest change to **source code** that makes the failing tests pass.

Per attempt:

1. Edit source files only.
2. Re-run the narrowest command that exercises the failing tests.
3. If still failing, reconsider — do not thrash. After 3 failed attempts, give up.

Constraints (these are also enforced mechanically after you finish — violating them gets the fix discarded):

- Never edit test files or test expectations, anything under `.github/`, CI configuration, or lockfiles.
- Never create commits or touch the git history; leave your edits as uncommitted working-tree changes.
- Do not add, remove, or update dependencies.
- Do not refactor, reformat, or fix unrelated issues.

## 4. Verify

With the failing tests passing, run the **full** suite (`testCommand`) once to check for regressions. If the full suite fails because of your change, treat it as a failed attempt (back to phase 3 if attempts remain).

## 5. Report

Return a structured result with exactly these fields:

- `status` — `"fixed"` | `"diagnosed"` | `"not_reproducible"`.
- `summary` — 1–3 sentences a reviewer can act on: what failed, and what you did or found.
- `rootCause` — the underlying defect, precisely: file, function, and the incorrect behavior.

Working-tree contract, which the harness relies on:

- `status: "fixed"` — leave your fix in place as uncommitted changes. Do not include a patch in the result; the harness extracts it with `git diff`.
- Any other status — revert everything: restore modified files (`git checkout -- .`) and delete any files you created. The tree must be exactly as you found it.

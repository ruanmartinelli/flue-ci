# ci-fix

Agent-suggested fixes for failing CI. When tests fail on a pull request, a
[Flue](https://flueframework.com) agent gets the PR diff and the failing test
output, attempts a fix in the disposable CI runner, verifies it against the
full test suite, and posts the result as a PR comment.

**Comment-only by design.** The agent never pushes, never commits, and the job
runs with `contents: read`. The only write permission is `pull-requests`
(for the comment). A human reads the comment and decides.

## What a comment looks like

- ✅ **Verified fix available** — a patch, extracted with `git diff` from the
  runner's working tree, that was re-verified against the full test suite in a
  clean checkout of the PR. Apply it with `git apply`.
- 🔍 **Diagnosis** — the agent could not produce a verified fix (or its fix was
  discarded by a guardrail), but reports the root cause it found.
- ⚠️ **Not reproducible** — the failure did not reproduce in a clean checkout
  (flaky test, environment-dependent, or matrix-leg specific).
- ⏭️ **Skipped** — the PR diff exceeded the size limit.
- ❌ **Agent run failed** — the agent itself crashed (missing API key, provider
  outage). Details in the job logs.

## Usage

In the repository's existing test workflow, capture failing output and add one
job:

```yaml
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      # ... checkout, setup, install ...
      - name: Test
        shell: bash # pipefail, so the tee doesn't mask the failure
        run: npm test 2>&1 | tee "$RUNNER_TEMP/failing.txt"
      - if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: failing-output
          path: ${{ runner.temp }}/failing.txt

  ci-fix:
    needs: test
    if: failure() && github.event_name == 'pull_request'
    uses: ruanmartinelli/flue-ci/.github/workflows/fix.yml@main
    permissions:
      contents: read
      pull-requests: write
    secrets: inherit
```

Add `ANTHROPIC_API_KEY` as a repository secret (or `OPENROUTER_API_KEY` with a
matching `model` input).

The failing-output artifact is a hint, not a requirement — the agent always
reproduces the failure itself before touching anything. If the artifact is
missing (e.g. only another matrix leg failed), the run degrades gracefully.

### Inputs

| Input                     | Default                       | Purpose                                                                        |
| ------------------------- | ----------------------------- | ------------------------------------------------------------------------------ |
| `test-command`            | `npm test`                    | Command that runs the test suite.                                              |
| `install-command`         | `npm ci`                      | Command that installs dependencies (`corepack` is enabled, so pnpm/yarn work). |
| `max-diff-lines`          | `1500`                        | Skip PRs with a larger diff vs merge-base.                                     |
| `require-label`           | `''`                          | Cost gate: only run when the PR has this label.                                |
| `model`                   | `anthropic/claude-sonnet-4-6` | Flue model specifier (`provider/model-id`).                                    |
| `failing-output-artifact` | `failing-output`              | Artifact name holding the failing test output (`.txt`).                        |
| `runner-ref`              | `main`                        | Ref of this repo to run the agent from.                                        |

## How it works

1. The caller's test job fails on a PR; the `ci-fix` job starts (`needs` +
   `if: failure()` — a pattern that structurally cannot retrigger itself).
2. The job checks out the PR head, installs dependencies, computes the diff
   against the merge-base with the base branch, and skips if it's too large.
3. It checks out this repo and invokes the `fix-ci` Flue workflow
   ([workflows/fix-ci.ts](workflows/fix-ci.ts)) via `npx flue run`. The agent
   works in the runner's real checkout through Flue's `local()` sandbox,
   following the methodology in [skills/fix-ci/SKILL.md](skills/fix-ci/SKILL.md):
   reproduce → localize → fix (max 3 attempts) → verify.
4. The workflow trusts nothing the model says. If the agent claims a fix, the
   workflow itself extracts the patch with `git diff`, rejects it if it touches
   forbidden paths, and re-runs the full test suite. Only a passing suite earns
   `status: fixed`.
5. A deterministic script — not the agent — builds the PR comment from the
   structured verdict.

### Guardrails

- **Never edited, enforced mechanically:** test files and expectations,
  `.github/`, CI config, lockfiles. Violations discard the fix and downgrade
  the verdict to a diagnosis.
- **Diff cap** (`max-diff-lines`), **15-minute job timeout**, **per-PR
  concurrency** with cancel-in-progress, optional **label gate**
  (`require-label`), and a per-response output-token cap
  (`CI_FIX_MAX_OUTPUT_TOKENS`, default 16000).
- Give-ups revert the working tree and report an honest diagnosis instead of
  an unverified patch.

## Local development

```bash
npm install
npx flue build --target node   # typecheck + discovery
CI_FIX_REPO_DIR=/path/to/broken/checkout \
ANTHROPIC_API_KEY=... \
npx flue run fix-ci --target node \
  --input '{"testCommand":"npm test","failingOutput":"...","diff":"..."}'
```

The verdict prints as JSON on stdout; run events stream to stderr.

## Non-goals (v1)

- No auto-commit or fix branches — comment-only.
- No org-wide GitHub App; wire it per-repo as above.
- No durable database: CI runs are ephemeral, Actions retry is the recovery
  story.
- Only npm-family test runners have been exercised (`test-command` exists for
  anything, but no promises).
- Forked PRs: secrets aren't available to `pull_request` runs from forks, so
  the agent job fails safe (no comment with a patch from untrusted input).

import { defineAgent, defineWorkflow, registerProvider } from '@flue/runtime';
import { local } from '@flue/runtime/node';
import * as v from 'valibot';
import fixCiSkill from '../skills/fix-ci/SKILL.md' with { type: 'skill' };

// Second layer of caps; the Actions workflow already truncates before invoking.
const MAX_FAILING_OUTPUT_CHARS = 16_000;
const MAX_DIFF_CHARS = 20_000;
const FULL_SUITE_TIMEOUT_MS = 10 * 60_000;

// Files the agent must never change. Enforced here on the real working tree,
// independently of the instructions the model was given.
const FORBIDDEN_PATHS = [
	/^\.github\//,
	/(^|\/)package-lock\.json$/,
	/(^|\/)npm-shrinkwrap\.json$/,
	/(^|\/)yarn\.lock$/,
	/(^|\/)pnpm-lock\.yaml$/,
	/(^|\/)bun\.lockb?$/,
	/\.(test|spec)\.[cm]?[jt]sx?$/,
	/(^|\/)(__tests__|__mocks__)\//,
	/(^|\/)tests?\//,
];

const MODEL = process.env.CI_FIX_MODEL ?? 'anthropic/claude-sonnet-4-6';

// Cap per-response output tokens (0 disables). Bounds worst-case cost and keeps
// prepaid gateways like OpenRouter from rejecting the model's full output limit.
const maxOutputTokens = Number(process.env.CI_FIX_MAX_OUTPUT_TOKENS ?? 16_000);
if (maxOutputTokens > 0) {
	registerProvider(MODEL.split('/')[0], { maxTokens: maxOutputTokens });
}

const agent = defineAgent(() => ({
	model: MODEL,
	sandbox: local(),
	cwd: process.env.CI_FIX_REPO_DIR ?? process.cwd(),
	skills: [fixCiSkill],
	instructions: [
		'You are a CI fix agent working in a disposable checkout of a pull request whose tests fail.',
		'You suggest fixes; a human applies them. Nothing you do is pushed anywhere.',
		'Hard rules, no exceptions:',
		'- Never modify test files or test expectations, anything under .github/, CI configuration, or lockfiles.',
		'- Never run git commit, git push, git rebase, or any command that contacts a remote.',
		'- Never install or remove dependencies.',
		'- Keep changes minimal and surgical; do not refactor or fix unrelated issues.',
	].join('\n'),
}));

const verdictSchema = v.object({
	status: v.picklist(['fixed', 'diagnosed', 'not_reproducible']),
	summary: v.string(),
	rootCause: v.string(),
});

export default defineWorkflow({
	agent,
	input: v.object({
		testCommand: v.optional(v.string(), 'npm test'),
		failingOutput: v.optional(v.string(), ''),
		diff: v.optional(v.string(), ''),
	}),
	output: v.object({
		status: v.picklist(['fixed', 'diagnosed', 'not_reproducible']),
		summary: v.string(),
		rootCause: v.string(),
		patch: v.nullable(v.string()),
		verifiedFullSuite: v.boolean(),
		guardViolations: v.array(v.string()),
		usage: v.any(),
	}),

	async run({ harness, input }) {
		const session = await harness.session();

		const { data: verdict, usage } = await session.skill('fix-ci', {
			args: {
				testCommand: input.testCommand,
				failingOutput: input.failingOutput.slice(-MAX_FAILING_OUTPUT_CHARS),
				diff: input.diff.slice(0, MAX_DIFF_CHARS),
			},
			result: verdictSchema,
		});

		let status = verdict.status;
		let summary = verdict.summary;
		let patch: string | null = null;
		let verifiedFullSuite = false;
		const guardViolations: string[] = [];

		// Trust nothing the model reported: derive the patch from the working
		// tree, enforce the forbidden-path rules, and re-run the suite ourselves.
		if (status === 'fixed') {
			await session.shell('git add --intent-to-add .');
			const changedFiles = (await session.shell('git diff --name-only')).stdout
				.split('\n')
				.filter(Boolean);

			for (const file of changedFiles) {
				if (FORBIDDEN_PATHS.some((pattern) => pattern.test(file))) {
					guardViolations.push(file);
				}
			}

			if (changedFiles.length === 0) {
				status = 'diagnosed';
				summary = `The agent reported a fix but left no changes in the working tree. ${summary}`;
			} else if (guardViolations.length > 0) {
				status = 'diagnosed';
				summary = `The fix changed files this agent is not allowed to touch (${guardViolations.join(', ')}), so it was discarded. ${summary}`;
			} else {
				const suite = await session.shell(input.testCommand, {
					timeoutMs: FULL_SUITE_TIMEOUT_MS,
				});
				if (suite.exitCode === 0) {
					patch = (await session.shell('git diff')).stdout;
					verifiedFullSuite = true;
				} else {
					status = 'diagnosed';
					summary = `The agent reported a fix, but the full test suite still fails with it applied, so it was discarded. ${summary}`;
				}
			}
		}

		return {
			status,
			summary,
			rootCause: verdict.rootCause,
			patch,
			verifiedFullSuite,
			guardViolations,
			usage,
		};
	},
});

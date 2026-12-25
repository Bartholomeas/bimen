import assert from "node:assert/strict";
import { test } from "node:test";
import { type CheckOnACommit, checksOf, checksOn, checksOrNoCheckOf, verdictOf } from "../github/checks.ts";
import type { Answer, Exec } from "../host/exec.ts";

const REPOSITORY = "acme/alpha";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const ok = (value: unknown): Answer => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const ghThatAnswers =
	(answers: Readonly<Record<string, unknown>>): Exec =>
	({ argv }) => {
		const path = argv.at(-1) ?? "";
		const found = Object.entries(answers).find(([start]) => path.startsWith(start));
		return found ? ok(found[1]) : { status: 1, stdout: "", stderr: `no answer for ${path}` };
	};
const CONCLUSION_OF = { failed: "failure", passed: "success", pending: "" } as const;
const check = (name: string, verdict: CheckOnACommit["verdict"], fields: Partial<CheckOnACommit> = {}) => ({
	name,
	verdict,
	status: verdict === "pending" ? "in_progress" : "completed",
	conclusion: CONCLUSION_OF[verdict],
	summary: "",
	link: "",
	...fields,
});

test("the checks of a commit are its check runs and its statuses, each with its name, its verdict, its status and its conclusion as GitHub gives them, its title and summary, and its link", () => {
	const gh = ghThatAnswers({
		[`repos/${REPOSITORY}/commits/${HEAD}/check-runs`]: [
			{
				total_count: 3,
				check_runs: [
					{
						name: "check",
						status: "completed",
						conclusion: "failure",
						html_url: "https://github.com/acme/alpha/runs/1",
						output: { title: "2 errors", summary: "prompt-lint failed", text: null },
					},
					{ name: "lint", status: "in_progress", conclusion: null, output: { title: null, summary: null } },
					{ name: "docs", status: "completed", conclusion: "skipped", output: { title: null, summary: null } },
				],
			},
		],
		[`repos/${REPOSITORY}/commits/${HEAD}/status`]: {
			state: "failure",
			statuses: [
				{ context: "license/cla", state: "error", description: "not signed", target_url: "https://cla" },
				{ context: "preview", state: "pending", description: "", target_url: "" },
				{ context: "coverage", state: "success", description: "91%", target_url: "" },
			],
		},
	});
	assert.deepEqual(checksOn(gh, REPOSITORY, HEAD), [
		check("check", "failed", {
			summary: "2 errors\n\nprompt-lint failed",
			link: "https://github.com/acme/alpha/runs/1",
		}),
		check("lint", "pending"),
		check("docs", "passed", { conclusion: "skipped" }),
		check("license/cla", "failed", { conclusion: "error", summary: "not signed", link: "https://cla" }),
		check("preview", "pending", { status: "pending" }),
		check("coverage", "passed", { summary: "91%" }),
	]);
});

test("the checks of a head passed when each check run and each status finished with no failure, a skipped and a neutral one too; one that did not finish makes them pending, one that failed makes them failed, and a head with no check passed", () => {
	const verdictOfTheHead = (runs: readonly object[], statuses: readonly object[] = []) => {
		const gh = ghThatAnswers({
			[`repos/${REPOSITORY}/commits/${HEAD}/check-runs`]: [{ total_count: runs.length, check_runs: runs }],
			[`repos/${REPOSITORY}/commits/${HEAD}/status`]: { state: "pending", statuses },
		});
		return verdictOf(checksOn(gh, REPOSITORY, HEAD));
	};
	const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion });
	const green = [
		run("macos", "completed", "success"),
		run("docs", "completed", "skipped"),
		run("lint", "completed", "neutral"),
	];
	assert.equal(verdictOfTheHead(green, [{ context: "coverage", state: "success" }]), "passed");
	assert.equal(verdictOfTheHead([...green, run("ubuntu", "in_progress", null)]), "pending");
	assert.equal(verdictOfTheHead([...green, run("ubuntu", "queued", null)]), "pending");
	assert.equal(verdictOfTheHead(green, [{ context: "preview", state: "pending" }]), "pending");
	assert.equal(verdictOfTheHead([...green, run("ubuntu", "completed", "failure")]), "failed");
	assert.equal(
		verdictOfTheHead([run("macos", "in_progress", null), run("ubuntu", "completed", "cancelled")]),
		"failed",
	);
	assert.equal(verdictOfTheHead(green, [{ context: "license/cla", state: "error" }]), "failed");
	assert.equal(verdictOfTheHead([]), "passed");
});

test("skipped and neutral checks do not block an ordinary merge but cannot justify skipping review", () => {
	const skipped = { status: "completed", conclusion: "skipped" };
	const neutral = { status: "completed", conclusion: "neutral" };
	for (const runs of [[], [skipped], [neutral], [skipped, neutral]]) {
		const gh = ghThatAnswers({
			[`repos/${REPOSITORY}/commits/${HEAD}/check-runs`]: [{ check_runs: runs }],
			[`repos/${REPOSITORY}/commits/${HEAD}/status`]: { state: "pending", statuses: [] },
		});
		assert.equal(checksOf(gh, REPOSITORY, HEAD), "passed");
		assert.equal(checksOrNoCheckOf(gh, REPOSITORY, HEAD), "no-check");
	}
});

test("a fast track needs a successful check run or commit status, and a failure or pending check still blocks it", () => {
	const checksOfTheHead = (runs: readonly object[], state: string, statuses: readonly object[]) => {
		const gh = ghThatAnswers({
			[`repos/${REPOSITORY}/commits/${HEAD}/check-runs`]: [{ total_count: runs.length, check_runs: runs }],
			[`repos/${REPOSITORY}/commits/${HEAD}/status`]: { state, statuses },
		});
		return checksOrNoCheckOf(gh, REPOSITORY, HEAD);
	};
	const greenRun = { name: "macos", status: "completed", conclusion: "success" };
	const skipped = { name: "docs", status: "completed", conclusion: "skipped" };
	const greenStatus = { context: "coverage", state: "success" };
	assert.equal(checksOfTheHead([skipped, greenRun], "pending", []), "passed");
	assert.equal(checksOfTheHead([skipped], "success", [greenStatus]), "passed");
	assert.equal(checksOfTheHead([skipped], "success", []), "no-check");
	assert.equal(checksOfTheHead([], "success", [{ context: "coverage", state: "neutral" }]), "no-check");
	assert.equal(checksOfTheHead([greenRun], "pending", [{ state: "pending" }]), "pending");
	assert.equal(checksOfTheHead([greenRun], "failure", [{ state: "error" }]), "failed");
	assert.equal(checksOfTheHead([{ status: "queued" }], "success", [greenStatus]), "pending");
	assert.equal(checksOfTheHead([{ ...greenRun, conclusion: "failure" }], "success", [greenStatus]), "failed");
	assert.equal(checksOfTheHead([], "success", [{ context: "coverage", state: "success" }]), "passed");
	assert.equal(checksOfTheHead([], "pending", [{ context: "preview", state: "pending" }]), "pending");
	assert.equal(checksOfTheHead([], "failure", [{ context: "license/cla", state: "failure" }]), "failed");
	assert.equal(checksOfTheHead([greenRun], "pending", []), "passed");
	assert.equal(checksOfTheHead([{ ...greenRun, status: "queued", conclusion: null }], "pending", []), "pending");
});

const TITLE_WORKFLOW = 11;
const OTHER_WORKFLOW = 22;
const actionsRun = (suite: number, workflow: number, fields: object = {}) => ({
	check_suite_id: suite,
	workflow_id: workflow,
	event: "pull_request",
	head_branch: "run/1",
	pull_requests: [{ number: 1 }],
	...fields,
});
const titleRun = (suite: number, conclusion: string | null, startedAt: string) => ({
	id: suite,
	name: "title",
	head_sha: HEAD,
	status: conclusion === null ? "in_progress" : "completed",
	conclusion,
	started_at: startedAt,
	app: { id: 15368 },
	check_suite: { id: suite },
});
const EARLIER = "2026-01-01T10:00:00Z";
const LATER = "2026-01-01T11:00:00Z";
const ghWithRuns = (runs: readonly object[], actionsRuns?: readonly object[]) =>
	ghThatAnswers({
		[`repos/${REPOSITORY}/commits/${HEAD}/check-runs`]: [{ total_count: runs.length, check_runs: runs }],
		[`repos/${REPOSITORY}/commits/${HEAD}/status`]: { state: "pending", statuses: [] },
		...(actionsRuns && {
			[`repos/${REPOSITORY}/actions/runs?head_sha=${HEAD}`]: [{ workflow_runs: actionsRuns }],
		}),
	});

test("a failure that a later run of the same check in the same workflow replaced does not count, and a later run that did not finish makes the checks pending", () => {
	const actions = [actionsRun(1, TITLE_WORKFLOW), actionsRun(2, TITLE_WORKFLOW)];
	const green = ghWithRuns([titleRun(2, "success", LATER), titleRun(1, "failure", EARLIER)], actions);
	assert.equal(checksOf(green, REPOSITORY, HEAD), "passed");
	assert.deepEqual(
		checksOn(green, REPOSITORY, HEAD).map((each) => each.conclusion),
		["success"],
	);
	const running = ghWithRuns([titleRun(2, null, LATER), titleRun(1, "failure", EARLIER)], actions);
	assert.equal(checksOf(running, REPOSITORY, HEAD), "pending");
	const queued = { ...titleRun(2, null, LATER), status: "queued", started_at: null };
	assert.equal(checksOf(ghWithRuns([queued, titleRun(1, "failure", EARLIER)], actions), REPOSITORY, HEAD), "pending");
});

test("a failure stays when the later run of the same name is skipped, or is of another workflow, event or branch, or is older, or the workflows cannot be read", () => {
	const runs = [titleRun(2, "success", LATER), titleRun(1, "failure", EARLIER)];
	const first = actionsRun(1, TITLE_WORKFLOW);
	for (const second of [
		actionsRun(2, OTHER_WORKFLOW),
		actionsRun(2, TITLE_WORKFLOW, { event: "push" }),
		actionsRun(2, TITLE_WORKFLOW, { head_branch: "other" }),
	]) {
		assert.equal(checksOf(ghWithRuns(runs, [first, second]), REPOSITORY, HEAD), "failed");
	}
	const same = [first, actionsRun(2, TITLE_WORKFLOW)];
	const skipped = [titleRun(2, "skipped", LATER), titleRun(1, "failure", EARLIER)];
	assert.equal(checksOf(ghWithRuns(skipped, same), REPOSITORY, HEAD), "failed");
	const failedLast = [titleRun(2, "failure", LATER), titleRun(1, "success", EARLIER)];
	assert.equal(checksOf(ghWithRuns(failedLast, same), REPOSITORY, HEAD), "failed");
	assert.equal(checksOf(ghWithRuns(runs), REPOSITORY, HEAD), "failed");
});

test("a failure stays when it is not certain that the later run is of the same workflow, pull request and job", () => {
	const runs = [titleRun(2, "success", LATER), titleRun(1, "failure", EARLIER)];
	for (const fields of [
		{ workflow_id: undefined },
		{ event: "" },
		{ event: "workflow_dispatch", pull_requests: [] },
		{ event: "push" },
		{ head_branch: null },
		{ pull_requests: [] },
		{ pull_requests: [{ number: 1 }, { number: 2 }] },
	]) {
		const actions = [actionsRun(1, TITLE_WORKFLOW, fields), actionsRun(2, TITLE_WORKFLOW, fields)];
		assert.equal(checksOf(ghWithRuns(runs, actions), REPOSITORY, HEAD), "failed", JSON.stringify(fields));
	}
	const same = [actionsRun(1, TITLE_WORKFLOW), actionsRun(2, TITLE_WORKFLOW)];
	const otherPullRequest = [
		actionsRun(1, TITLE_WORKFLOW),
		actionsRun(2, TITLE_WORKFLOW, { pull_requests: [{ number: 2 }] }),
	];
	assert.equal(checksOf(ghWithRuns(runs, otherPullRequest), REPOSITORY, HEAD), "failed");
	const twoJobsOfOneName = [...runs, { ...titleRun(1, "success", EARLIER), id: 3 }];
	assert.equal(checksOf(ghWithRuns(twoJobsOfOneName, same), REPOSITORY, HEAD), "failed");
});

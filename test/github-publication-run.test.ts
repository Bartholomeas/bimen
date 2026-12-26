import assert from "node:assert/strict";
import { test } from "node:test";
import type { BuilderHandoff } from "../github/handoff.ts";
import { originOfDocument } from "../github/origin.ts";
import {
	createPullRequest,
	type FinishedRun,
	planPublication,
	pullRequestNumberIn,
	runPublication,
} from "../github/publication.ts";
import { runMarkOf } from "../github/run-mark.ts";
import { loadTemplates } from "../github/templates.ts";
import type { Call, Exec } from "../host/exec.ts";

const templates = loadTemplates();
const named = "Pull request [#34](https://github.com/octo/alpha/pull/34)";
const code = { repository: "octo/alpha", head: "run/1712", base: "main" };
const run: FinishedRun = {
	repository: "octo/alpha",
	issue: { number: 1712, title: "Chat keeps the draft" },
	origin: { run: "alpha-1712-builder-1", machine: "studio-1", sandbox: "none", role: "builder", model: "m" },
	code,
	baseCommit: "a".repeat(40),
	commit: "c0ffee1",
	mark: {
		run: "alpha-1712-builder-1",
		role: "builder",
		machine: "studio-1",
		state: "ended",
		outcome: "ready",
		sawUpTo: 1,
		lastSeen: 1,
		endedAt: 2,
	},
};
const ready: BuilderHandoff = {
	role: "builder",
	outcome: "ready",
	summary: "Save drafts on exit.",
};

function ghThatPublishes(created: string, commented = ""): { readonly gh: Exec; readonly calls: Call[] } {
	const calls: Call[] = [];
	const gh: Exec = (request) => {
		calls.push(request);
		const stdout = request.argv[1] === "create" ? created : commented;
		return { status: 0, stdout, stderr: "" };
	};
	return { gh, calls };
}

function publish(gh: Exec) {
	const plan = planPublication(templates, ready, run);
	const create = plan[0];
	assert.ok(create?.kind === "open-pull-request");
	const result = createPullRequest(gh, create);
	assert.ok("opened" in result);
	const steps = plan.filter((step) => step.kind !== "open-pull-request");
	assert.equal(runPublication(gh, run.repository, steps, result.opened), undefined);
}

const issueComment = (calls: readonly Call[]) =>
	calls.find((call) => call.argv[0] === "issue" && call.argv[1] === "comment")?.stdin ?? "";

test("ready and ready-fast publish the current brief and link the issue to the per-run report", () => {
	const url = "https://github.com/octo/alpha/pull/34#issuecomment-567";
	for (const outcome of ["ready", "ready-fast"] as const) {
		for (const existing of [false, true]) {
			const mark = { ...run.mark, outcome };
			const finished = existing ? { ...run, mark, openPullRequest: 34, previousBody: "Owner note." } : { ...run, mark };
			const plan = planPublication(templates, { ...ready, outcome }, finished);
			const { gh, calls } = ghThatPublishes("", `${url}\n`);
			const steps = plan.filter((step) => step.kind !== "open-pull-request");
			assert.equal(runPublication(gh, run.repository, steps, 34), undefined);
			const description = plan[0];
			assert.ok(description?.kind === "open-pull-request" || description?.kind === "update-pull-request");
			assert.ok(description.body.includes(ready.summary));
			if (existing) {
				assert.deepEqual(calls[0]?.argv, [
					"api",
					"--method",
					"PATCH",
					"repos/octo/alpha/pulls/34",
					"--field",
					"body=@-",
				]);
				assert.ok(calls[0]?.stdin?.includes("Owner note."));
				assert.equal(calls[0]?.stdin, description.body);
			}
			assert.ok(
				calls.find((call) => call.argv[0] === "pr" && call.argv[1] === "comment")?.stdin?.includes(ready.summary),
			);
			const end = issueComment(calls);
			assert.ok(!end.includes(ready.summary));
			assert.ok(end.startsWith(`${named} is ${existing ? "updated" : "open"}`));
			assert.ok(end.split("\n")[0]?.includes(`](${url})`));
			assert.deepEqual(originOfDocument(end), run.origin);
			assert.deepEqual(runMarkOf(end), mark);
		}
	}
});

test("repairs replace only the marked report, migrate old descriptions and skip unchanged writes", () => {
	const [created] = planPublication(templates, ready, run);
	assert.ok(created?.kind === "open-pull-request");
	const legacy = "The result and what to check before you merge are in the comments below.";
	const revised = {
		...ready,
		summary:
			"## Summary\n\nRestore drafts.\n\n```mermaid\nflowchart LR\nA --> B\n```\n\n## Evidence\n\nTests passed.\n\n## Merge Danger\n\nRevert to undo.",
	};
	const repair = (previousBody: string) =>
		planPublication(templates, revised, { ...run, openPullRequest: 34, previousBody });
	for (const previous of [created.body, `Closes #1712\n\n${legacy}`]) {
		const [updated] = repair(previous.replace("\n\n", "\n\nOwner note.\n\n"));
		assert.ok(updated?.kind === "update-pull-request");
		assert.ok(updated.body.includes(revised.summary));
		assert.ok(updated.body.includes("Owner note."));
		assert.ok(!updated.body.includes(legacy) && !updated.body.includes(ready.summary));
		assert.equal(updated.body.match(/^Closes #1712/gm)?.length, 1);
		assert.equal(repair(updated.body)[0]?.kind, "comment-on-pull-request");
	}
	assert.throws(() => repair(created.body.replace("<!-- limen-summary:end -->", "")), /Cannot safely replace/);
});

test("missing or mismatched handoff URLs link only to the PR that the publication opened", () => {
	const pull = "https://github.com/octo/alpha/pull/34";
	for (const answer of [
		"",
		"https://github.com/octo/beta/pull/34#issuecomment-567",
		"https://github.com/octo/alpha/pull/35#issuecomment-567",
		`${pull}#issuecomment-567) extra`,
		`${pull}#issuecomment-567\nwarning`,
	]) {
		const { gh, calls } = ghThatPublishes(`${pull}\n`, answer);
		publish(gh);
		assert.equal(calls[1]?.argv[2], "34");
		assert.ok(issueComment(calls).includes(`[Builder handoff](${pull})`));
	}
});

test("the handoff URL can supply a missing PR number", () => {
	const url = "https://github.com/octo/alpha/pull/34#issuecomment-567";
	const { gh, calls } = ghThatPublishes("", `posted\n${url}\n`);
	publish(gh);
	assert.equal(calls[1]?.argv[2], code.head);
	assert.ok(issueComment(calls).includes(`${named} is open for this issue. [Builder handoff](${url})`));
});

test("no PR number in either response leaves an unlinked pointer, not a second summary", () => {
	const { gh, calls } = ghThatPublishes("Warning: 1 uncommitted change\n");
	publish(gh);
	assert.match(
		issueComment(calls),
		/^A pull request is open for this issue\. See the builder handoff in its comments\./,
	);
	assert.ok(!issueComment(calls).includes(ready.summary));
	assert.equal(calls.length, 3);
});

test("the number is read only from a pull request URL on the last line of the answer", () => {
	assert.equal(pullRequestNumberIn("Creating pull request\nhttps://github.com/o/r/pull/34\n"), 34);
	assert.equal(pullRequestNumberIn("https://github.com/o/r/issues/34\n"), undefined);
	assert.equal(pullRequestNumberIn("see https://github.com/o/r/pull/34 later\n"), undefined);
	assert.equal(pullRequestNumberIn(""), undefined);
});

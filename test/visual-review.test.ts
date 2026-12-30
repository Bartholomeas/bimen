import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { openRunRecord, RESULT_FILE } from "../extension/record.ts";
import { prepareVisualReview } from "../extension/visual-plan.ts";
import { type Decision, visualReviewFor } from "../extension/visual-review.ts";
import { IDENTITY } from "./repository-templates.ts";
import { gitFolder, runOnRealFilesAndGit } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const enabled = "<!-- limen:visual-review -->";
const design = "Visual reference: target.png";
const ready = { outcome: "ready-fast", summary: "Delivered" };
function fixture(body = design, project = enabled) {
	const dir = tempFolderOfATest("visual-");
	const record = openRunRecord(join(dir, "record"));
	const code = gitFolder(dir, "code");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: code, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();
	writeFileSync(join(code, "prototype.html"), "<main>Design</main>");
	writeFileSync(join(code, "target.png"), "approved");
	git("add", ".");
	const commit = () => {
		git(...IDENTITY, "commit", "--allow-empty", "-qm", "revision");
		return git("rev-parse", "HEAD");
	};
	const base = commit();
	const task = prepareVisualReview(record, "builder", project, body, base);
	function capture(head = base, number = 1) {
		const path = join(dir, "tmp", "visual", head, String(number));
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "head.txt"), head);
		writeFileSync(join(path, "actual.png"), `capture ${number}`);
		writeFileSync(join(path, "reference.png"), "local export");
		return path;
	}
	return { record, code, base, commit, capture, task, git, recordDir: record.dir };
}

test("ordinary tasks and projects without opt-in have no visual requirements or changed handoff", async () => {
	for (const [body, project] of [
		["Update UI in Figma. ![Current screenshot](bug.png)", enabled],
		[design, "No opt-in"],
	] as const) {
		const f = fixture(body, project);
		assert.equal(f.task, "");
		assert.equal(visualReviewFor(f.record, f.code), undefined);
		const run = runOnRealFilesAndGit(f);
		assert.equal(run.session.tools.has("visual_compare"), false);
		await run.reflect(ready);
		assert.equal(await run.call("finish", ready), "done");
		assert.deepEqual(JSON.parse(readFileSync(f.record.path(RESULT_FILE), "utf8")), { ...ready, role: "builder" });
	}
});

test("a refused proposal cannot publish an unreviewed revision when the model stops", async () => {
	for (const change of [false, true]) {
		const f = fixture();
		prepareVisualReview(f.record, "builder", enabled, design, f.base, () => ({ accepted: f.base }));
		const run = runOnRealFilesAndGit(f);
		await run.reflect(ready);
		assert.match(await run.call("finish", { ...ready, proposal: "é".repeat(1025) }), /proposal cannot be published/);
		if (change) {
			f.commit();
		}
		run.session.on.agent_before_settle?.({ outcome: "completed" });
		assert.equal(existsSync(f.record.path(RESULT_FILE)), !change);
		assert.equal(run.session.shutdowns, change ? 0 : 1);
	}
});

test("finish waits for current evidence, refuses concurrent publication and blocks once without an image model", async () => {
	const f = fixture();
	const run = runOnRealFilesAndGit(f);
	await run.reflect(ready);
	assert.match(await run.call("finish", ready), /target 1/);
	assert.ok(!existsSync(f.record.path(RESULT_FILE)));
	f.capture();
	const controller = new AbortController();
	const pending = run.callTool("finish", ready, controller.signal);
	controller.abort();
	assert.match((await pending).content[0]?.text ?? "", /cancelled/);
	assert.equal(run.session.shutdowns, 0);
	const [first, second] = await Promise.all([run.call("finish", ready), run.call("finish", ready)]);
	assert.equal(first, "done");
	assert.match(second, /already running/);
	assert.equal(run.status().state, "blocked");
	assert.doesNotMatch(readFileSync(f.record.path(RESULT_FILE), "utf8"), /close enough|Accept visual/);
	assert.equal(run.session.shutdowns, 1);
	assert.match(readFileSync(f.record.path("visual-blocker.txt"), "utf8"), /image-capable/);
});

test("continue, owner handoff and code review do not need visual evidence", async () => {
	for (const handoff of [
		{ outcome: "continue" },
		{ outcome: "blocked" },
		{ outcome: "nothing-to-do" },
		{ verdict: "approve" },
		{ verdict: "request-changes" },
	]) {
		const f = fixture();
		const run = runOnRealFilesAndGit({ ...f, role: handoff.verdict ? "reviewer" : "builder" });
		const result = { ...handoff, summary: "Work" };
		await run.reflect(result);
		assert.equal(await run.call("finish", result), "done");
		assert.equal(run.status().detail, handoff.verdict ?? handoff.outcome);
		if (handoff.verdict) {
			assert.equal(run.session.tools.has("visual_compare"), false);
			assert.equal(JSON.parse(readFileSync(f.record.path(RESULT_FILE), "utf8")).summary, "Work");
		}
	}
});

test("all targets must pass against the base design or the supplied Figma export on the same revision", async () => {
	const f = fixture(`${design}\nVisual reference: https://www.figma.com/design/abc/Page?node-id=1-2`);
	assert.match(f.task, /HEAD\)\/2/);
	writeFileSync(join(f.code, "target.png"), "changed");
	f.capture();
	f.capture(f.base, 2);
	const pairs: string[][] = [];
	const review = visualReviewFor(f.record, f.code, async (_session, reference, actual) => {
		pairs.push([reference.toString(), actual.toString()]);
		return { verdict: "pass", findings: "" };
	});
	assert.ok(review);
	assert.equal((await review({})).kind, "pass");
	assert.deepEqual(pairs, [
		["approved", "capture 1"],
		["local export", "capture 2"],
	]);
	const moving = visualReviewFor(f.record, f.code, async () => {
		f.commit();
		return { verdict: "pass", findings: "" };
	});
	assert.ok(moving);
	assert.equal((await moving({})).kind, "retry");
});

test("a plain repository uses private renders and cannot substitute a missing base prototype", async () => {
	for (const source of ["prototype.html", "missing.html"]) {
		const f = fixture(`Visual reference: ${source}`);
		assert.match(f.task, /\.\.\/tmp\/visual\/.*reference\.png/);
		assert.doesNotMatch(f.task, /pnpm|\.ai\/skills/);
		const head = f.commit();
		f.capture(head);
		assert.equal(f.git("status", "--porcelain"), "");
		const seen: string[] = [];
		const review = visualReviewFor(f.record, f.code, async (_, reference) => {
			seen.push(reference.toString());
			return { verdict: "pass", findings: "" };
		});
		assert.ok(review);
		const found = source === "prototype.html";
		assert.equal((await review({})).kind, found ? "pass" : "retry");
		assert.deepEqual(seen, found ? ["local export"] : []);
	}
});

test("three correction rounds, no repeat charge for one SHA, private escalation", async () => {
	const f = fixture();
	let calls = 0;
	const review = visualReviewFor(f.record, f.code, async () => {
		calls++;
		return { verdict: "changes", findings: "Move toolbar left" };
	});
	assert.ok(review);
	for (let i = 0; i < 4; i++) {
		f.capture(i === 0 ? f.base : f.commit());
		const result: Decision = await review({});
		assert.equal(result.kind, i === 3 ? "blocked" : "retry");
		assert.deepEqual(await review({}), result);
		assert.equal(calls, 2 * (i + 1));
		assert.equal(result.message.includes("Move toolbar"), i < 3);
	}
	assert.match(readFileSync(f.record.path("visual-blocker.txt"), "utf8"), /Move toolbar/);
});

test("only a difference that a second look confirms asks for changes, with the findings of that look", async () => {
	for (const second of ["pass", "changes", "blocked"] as const) {
		const f = fixture(`${design}\nVisual reference: prototype.html`);
		f.capture();
		f.capture(f.base, 2);
		const looks = [
			{ verdict: "pass", findings: "" },
			{ verdict: "changes", findings: "First look" },
			{ verdict: second, findings: second === "pass" ? "" : "Second look" },
		] as const;
		const seen: string[] = [];
		const review = visualReviewFor(f.record, f.code, async (_session, _reference, actual) => {
			seen.push(actual.toString());
			return looks[seen.length - 1] ?? assert.fail("One look too many");
		});
		assert.ok(review);
		const result = await review({});
		assert.equal(result.kind, { pass: "pass", changes: "retry", blocked: "blocked" }[second]);
		assert.deepEqual(seen, ["capture 1", "capture 2", "capture 2"]);
		assert.doesNotMatch(result.message, /First look/);
		assert.equal(result.message.includes("Target 2: Second look"), second === "changes");
	}
});

test("an attended builder with a plan has no visual tool or visual gate", async () => {
	const f = fixture();
	const run = runOnRealFilesAndGit({ ...f, attended: true });
	assert.equal(run.session.tools.has("visual_compare"), false);
	await run.reflect(ready);
	assert.equal(await run.call("finish", ready), "done");
	assert.equal(JSON.parse(readFileSync(f.record.path(RESULT_FILE), "utf8")).summary, ready.summary);
});

test("stale, linked, oversized or missing evidence never reaches the provider", async () => {
	const f = fixture();
	let calls = 0;
	const review = visualReviewFor(f.record, f.code, async () => {
		calls++;
		return { verdict: "pass", findings: "" };
	});
	assert.ok(review);
	const dir = f.capture();
	const actual = join(dir, "actual.png");
	writeFileSync(join(dir, "head.txt"), "old");
	assert.equal((await review({})).kind, "retry");
	writeFileSync(join(dir, "head.txt"), f.base);
	unlinkSync(actual);
	symlinkSync(join(f.code, "target.png"), actual);
	assert.equal((await review({})).kind, "retry");
	unlinkSync(actual);
	writeFileSync(actual, "large");
	truncateSync(actual, 9 * 1024 * 1024);
	assert.equal((await review({})).kind, "retry");
	unlinkSync(actual);
	assert.equal((await review({})).kind, "blocked");
	assert.equal(calls, 0);
});

test("an unavailable provider cannot approve ready or publish its exception", async () => {
	const f = fixture();
	f.capture();
	const review = visualReviewFor(f.record, f.code, async () => {
		throw Error("secret");
	});
	assert.ok(review);
	const result = await review({});
	assert.equal(result.kind, "blocked");
	assert.doesNotMatch(result.message, /secret/);
});

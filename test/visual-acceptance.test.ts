import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { openRunRecord } from "../extension/record.ts";
import { prepareVisualReview } from "../extension/visual-plan.ts";
import { visualReviewFor } from "../extension/visual-review.ts";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import { readHandoff } from "../github/handoff.ts";
import { runFolderName } from "../host/run-folder.ts";
import { visualApprovals } from "../host/visual-approval.ts";
import { IDENTITY } from "./repository-templates.ts";
import { gitFolder } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { laterEnd, markAuthor, origin, publishedBlock, replies, repository, thread } from "./visual-owner.ts";

const SIGNATURE = "Decided by the duty agent on the owner's behalf.";
const targets = ["target.png"];

async function builderThatStopsItself(reviewed: boolean) {
	const runsRoot = tempFolderOfATest("visual-acceptance-");
	const code = gitFolder(runsRoot, "code");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: code, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();
	writeFileSync(join(code, "target.png"), "design");
	git("add", ".");
	git(...IDENTITY, "commit", "-qm", "Design");
	const head = git("rev-parse", "HEAD");
	const record = openRunRecord(join(runsRoot, runFolderName(repository, origin.run), "record"));
	prepareVisualReview(record, "builder", "<!-- limen:visual-review -->", "Visual reference: target.png", head);
	if (reviewed) {
		const evidence = join(runsRoot, "tmp", "visual", head, "1");
		mkdirSync(evidence, { recursive: true });
		writeFileSync(join(evidence, "head.txt"), head);
		writeFileSync(join(evidence, "actual.png"), "capture");
		const review = visualReviewFor(record, code, async () => ({ verdict: "changes", findings: "Lines too strong" }));
		assert.equal((await review?.({}))?.kind, "retry");
	}
	const ownQuestion = { role: "builder", outcome: "blocked", summary: "May the pattern stay as it is?" };
	const question = publishedBlock(readHandoff(JSON.stringify(ownQuestion)), head, head);
	const host = { runsRoot, repository, markAuthor };
	const approvals = (answer: string, base = head) =>
		visualApprovals(host, replies(question, [answer]), { base, targets });
	return { head, approvals, record, host, question, code, git, runsRoot };
}

test("an acceptance counts for a builder that stopped before its corrections ran out, also on a newer base", async () => {
	const { head, approvals, record } = await builderThatStopsItself(true);
	assert.ok(existsSync(record.path("visual-report.html")));
	const accept = `Accept visual ${head}`;
	assert.deepEqual(approvals(accept), { accepted: head });
	assert.deepEqual(approvals(accept, "b".repeat(40)), { accepted: head });
	for (const signed of [`${accept}\n\n${SIGNATURE}`, `${accept}\r\n\r\n${SIGNATURE}\r\n`]) {
		assert.deepEqual(approvals(signed), { accepted: head });
	}
	for (const other of [
		`${accept}\n\nFix the header first.`,
		`${accept}\n\nFix the header first.\n\n${SIGNATURE}`,
		`${accept} ${SIGNATURE}`,
	]) {
		assert.deepEqual(approvals(other), {});
	}
});

test("an acceptance holds after later runs until the owner asks for another revision", async () => {
	const { head, host, question } = await builderThatStopsItself(true);
	const plan = { base: head, targets };
	const accept = { owner: `Accept visual ${head}` };
	const ready = { bot: laterEnd(2, "ready", 5, head) };
	const asks = { bot: laterEnd(2, "blocked", 5, "c".repeat(40)) };
	const iterate = { owner: "Iterate visual: wider padding" };
	const approvals = (...later: Parameters<typeof thread>[0]) =>
		visualApprovals(host, thread([{ bot: question }, accept, ...later]), plan);
	for (const later of [
		[ready],
		[ready, { bot: laterEnd(3, "ready", 6, head) }],
		[ready, { owner: "Please also fix the lint error." }],
		[asks],
		[asks, { owner: "Use the second option." }],
	]) {
		assert.deepEqual(approvals(...later), { accepted: head });
	}
	for (const later of [
		[ready, iterate],
		[asks, iterate],
		[asks, iterate, { bot: laterEnd(3, "ready", 7, head) }],
		[{ owner: "The header is still wrong." }],
		[asks, { owner: `Accept visual ${"c".repeat(40)}` }],
	]) {
		assert.deepEqual(approvals(...later), {});
	}
	const exceptions = [{ target: "target.png", difference: "Wider gap" }];
	assert.deepEqual(approvals(ready, { owner: "Visual exceptions\n- target.png: Wider gap" }), { exceptions });
	const otherTargets = { ...plan, targets: ["other.png"] };
	assert.deepEqual(visualApprovals(host, thread([{ bot: question }, accept, ready]), otherTargets), {});
});

test("an accepted appearance holds at finish while only test files differ from it", async () => {
	const { head, code, git, runsRoot } = await builderThatStopsItself(true);
	const record = openRunRecord(join(runsRoot, "later", "record"));
	prepareVisualReview(record, "builder", "<!-- limen:visual-review -->", "Visual reference: target.png", head, () => ({
		accepted: head,
	}));
	const review = visualReviewFor(record, code, async () => ({ verdict: "changes", findings: "Lines too strong" }));
	assert.ok(review);
	const finishWith = async (change: () => void) => {
		git("reset", "-q", "--hard", head);
		change();
		git("add", "-A");
		git(...IDENTITY, "commit", "--allow-empty", "-qm", "Later");
		return (await review({})).kind;
	};
	const write = (path: string) => () => writeFileSync(join(code, path), "export const changed = true;");
	mkdirSync(join(code, "test"));
	assert.equal((await review({})).kind, "pass");
	for (const path of ["żółw.test.ts", "page.spec.tsx", "mail.test.mjs"]) {
		assert.equal(await finishWith(write(path)), "pass", path);
	}
	for (const path of ["page.tsx", "test/helper.ts", "page.test.css", "latest.ts", "page.test.ts.snap"]) {
		mkdirSync(join(code, "test"), { recursive: true });
		assert.equal(await finishWith(write(path)), "retry", path);
	}
	const both = () => {
		write("page.test.ts")();
		write("page.ts")();
	};
	assert.equal(await finishWith(both), "retry");
	assert.equal(await finishWith(() => renameSync(join(code, "target.png"), join(code, "target.test.ts"))), "retry");
});

test("an accepted commit that the checkout does not have needs a new review", async () => {
	const { head, code, runsRoot } = await builderThatStopsItself(true);
	const record = openRunRecord(join(runsRoot, "gone", "record"));
	prepareVisualReview(record, "builder", "<!-- limen:visual-review -->", "Visual reference: target.png", head, () => ({
		accepted: "d".repeat(40),
	}));
	const review = visualReviewFor(record, code, async () => ({ verdict: "changes", findings: "Lines too strong" }));
	assert.equal((await review?.({}))?.kind, "retry");
});

test("a revision that no visual review looked at cannot be accepted", async () => {
	const { head, approvals } = await builderThatStopsItself(false);
	assert.deepEqual(approvals(`Accept visual ${head}`), {});
});

test("a signed list of visual exceptions counts, a signed empty list clears it, another line is refused", () => {
	const host = { runsRoot: tempFolderOfATest("visual-signed-"), repository, markAuthor };
	const base = "b".repeat(40);
	const approvals = (...answers: string[]) =>
		visualApprovals(host, replies(LINE_OF_A_QUESTION_TO_THE_OWNER, answers), { base, targets });
	const list = "Visual exceptions\n- target.png: Wider gap";
	const exceptions = [{ target: "target.png", difference: "Wider gap" }];
	assert.deepEqual(approvals(`${list}\n\n${SIGNATURE}`), { exceptions });
	assert.deepEqual(approvals(list, `Visual exceptions\n\n${SIGNATURE}`), {});
	assert.match(approvals(`${list}\n\nDecided by someone else.`).rejected ?? "", /^line 4 .*format/);
});

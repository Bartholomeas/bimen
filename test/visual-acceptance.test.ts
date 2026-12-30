import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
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
import { markAuthor, origin, publishedBlock, replies, repository } from "./visual-owner.ts";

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
	const approvals = (answer: string, base = head) =>
		visualApprovals({ runsRoot, repository, markAuthor }, replies(question, [answer]), head, { base, targets });
	return { head, approvals, record };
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

test("a revision that no visual review looked at cannot be accepted", async () => {
	const { head, approvals } = await builderThatStopsItself(false);
	assert.deepEqual(approvals(`Accept visual ${head}`), {});
});

test("a signed list of visual exceptions counts, a signed empty list clears it, another line is refused", () => {
	const host = { runsRoot: tempFolderOfATest("visual-signed-"), repository, markAuthor };
	const base = "b".repeat(40);
	const approvals = (...answers: string[]) =>
		visualApprovals(host, replies(LINE_OF_A_QUESTION_TO_THE_OWNER, answers), base, { base, targets });
	const list = "Visual exceptions\n- target.png: Wider gap";
	const exceptions = [{ target: "target.png", difference: "Wider gap" }];
	assert.deepEqual(approvals(`${list}\n\n${SIGNATURE}`), { exceptions });
	assert.deepEqual(approvals(list, `Visual exceptions\n\n${SIGNATURE}`), {});
	assert.match(approvals(`${list}\n\nDecided by someone else.`).rejected ?? "", /^line 4 .*format/);
});

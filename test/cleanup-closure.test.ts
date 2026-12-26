import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { OVER_FILE } from "../extension/record.ts";
import { lockReference } from "../github/claim.ts";
import { runMarkOf } from "../github/run-mark.ts";
import { CLEANUP_CLOSURE } from "../host/cleanup-closure.ts";
import { type RunFolder, readLocalRun } from "../host/run-folder.ts";
import { BUILDER } from "./app-command-world.ts";
import { commandWorld } from "./command-world.ts";
import { type FakeGitHub, failed, okText } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const BUILDER_RUN = "alpha-7-builder-1";
const REVIEWER_RUN = "alpha-7-reviewer-2";
const api = await fakeGitHubOfThisFile();

function assertClosure(
	folder: RunFolder,
	github: FakeGitHub,
	expectedRun: string,
	head: string,
	writer = github.writer.login,
): void {
	const local = readLocalRun(folder.record);
	assert.ok(local);
	const comments = github.comments.filter((c) => c.issue === local.issue && runMarkOf(c.body)?.run === expectedRun);
	const [comment, ...extra] = comments;
	assert.ok(comment);
	assert.deepEqual(extra, []);
	assert.equal(comment.user.login, writer);
	const mark = runMarkOf(comment.body);
	assert.ok(mark);
	assert.equal(mark.publicationFailed, undefined);
	const { completedAt, ...closure } = JSON.parse(readFileSync(join(folder.record, CLEANUP_CLOSURE), "utf8"));
	assert.deepEqual(closure, {
		v: 1,
		id: basename(folder.root),
		repository: local.repository,
		issue: local.issue,
		run: expectedRun,
		attempt: local.attempt,
		started: local.started,
		role: mark.role,
		head,
		endedAt: mark.endedAt,
		commentId: comment.id,
		platform: process.platform,
	});
	assert.ok(Number.isSafeInteger(completedAt) && mark.endedAt <= completedAt);
	assert.ok(completedAt <= Date.parse(readFileSync(join(folder.record, OVER_FILE), "utf8").trim()));
}

test(
	"a published builder closure uses the end comment, not the pull request handoff",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, run } = commandWorld();
		assert.equal(await run(), 0);
		const head = world.gitIn(world.bare, "rev-parse", "run/7");
		assertClosure(world.folderOf(BUILDER_RUN), world.github, BUILDER_RUN, head);
		assert.equal(lockIn(world.bare, 7), undefined);
	},
);

test(
	"a completed handoff without a PR uses the marker response ID without another comment read",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, parts, run } = commandWorld("ask-the-owner");
		const { github, bare } = world;
		let postedThisTick = false;
		assert.equal(
			await run({
				sleep: (ms, signal) => {
					postedThisTick = false;
					return parts.sleep(ms, signal);
				},
				gh: (call) => {
					if (postedThisTick && call.argv.at(-1)?.endsWith("/issues/7/comments")) {
						return failed("a second end comment read is unavailable");
					}
					const answer = parts.gh(call);
					if (answer.status === 0 && call.argv[0] === "issue" && call.argv[1] === "comment") {
						const posted = github.comments.at(-1);
						assert.ok(posted);
						postedThisTick = true;
						return okText(`https://github.com/${github.repository}/issues/7#issuecomment-${posted.id}\n`);
					}
					return answer;
				},
			}),
			0,
		);
		assertClosure(world.folderOf(BUILDER_RUN), github, BUILDER_RUN, world.gitIn(bare, "rev-parse", "main"));
		assert.deepEqual(github.pullRequests, []);
	},
);

test(
	"a successfully published reviewer closure names the reviewed head and issue end comment",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake reviewer: approve");
		const { world, github } = review;
		review.stopWhen(() => github.comments.some((comment) => runMarkOf(comment.body)?.run === REVIEWER_RUN));
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const submitted = review.reviewsByTheReviewer();
		assert.equal(submitted.length, 1);
		const head = submitted[0]?.commit_id;
		assert.ok(head);
		assertClosure(world.folderOf(REVIEWER_RUN), github, REVIEWER_RUN, head, BUILDER.login);
		assert.equal(github.pullRequests.length, 1);
	},
);

test(
	"a failed release cannot gain closure evidence from a later successful release",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, parts, run } = commandWorld();
		let refused = false;
		assert.equal(
			await run({
				git: (call) => {
					if (!refused && call.argv.at(-1) === `:${lockReference(7)}`) {
						refused = true;
						return failed("simulated lock release failure");
					}
					return parts.git(call);
				},
			}),
			0,
		);
		assert.ok(refused);
		const { record } = world.folderOf(BUILDER_RUN);
		assert.ok(existsSync(join(record, OVER_FILE)));
		assert.equal(lockIn(world.bare, 7), undefined);
		assert.equal(existsSync(join(record, CLEANUP_CLOSURE)), false);
	},
);

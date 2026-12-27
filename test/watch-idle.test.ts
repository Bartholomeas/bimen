import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { takeWatchLock } from "../host/lock-file.ts";
import { localRunsHere } from "../host/machine.ts";
import { type DashboardMark, publishDashboard } from "../host/watch-dashboard.ts";
import { memoryOf, type WatchMemory } from "../host/watch-reads.ts";
import { pollOf, requestOf } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { mergeWorld, OLDER } from "./merge-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import {
	ALPHA,
	BETA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const TICK_MS = 15_000;
const ONE_TIME = TICK_MS;
const TWO_TIMES = 2 * TICK_MS;
const FOUR_TIMES = 4 * TICK_MS;

type WorldOfTheWatch = ReturnType<typeof watchWorld>;

const sleepsOf = (world: WorldOfTheWatch) => world.ticks.map((tick) => tick.sleepMs);
const actionLines = (lines: readonly string[]) => lines.filter((line) => /^[^ ]+\/[^ ]+#\d+: /.test(line));

function stopAfter(world: WorldOfTheWatch, ticks: number): void {
	world.afterEachTick.push((tick) => {
		if (tick.number >= ticks) {
			world.controller.abort();
		}
	});
}

function worldWithOneIssueThatWaitsForItsOwner() {
	const world = watchWorld([ALPHA, BETA]);
	world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL });
	world.githubOf(ALPHA).addIssue({ number: 5, labels: ["run:mac", "needs-owner"] });
	world.githubOf(BETA).addIssue({ number: 7, labels: ["run:mac", "needs-owner"] });
	world.githubOf(BETA).addIssue({ number: 9, labels: ["run:linux"] });
	return world;
}

const api = await fakeGitHubOfThisFile();

test("dashboard marks follow open work without publishing comments or refreshing unchanged siblings", async () => {
	const world = worldWithOneIssueThatWaitsForItsOwner();
	const file = join(world.runsRoot, ".watch-dashboard.json");
	const marks: Record<string, DashboardMark>[] = [];
	world.afterEachTick.push(({ number }) => {
		const text = readFileSync(file, "utf8");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.doesNotMatch(text, /private question/);
		marks.push(JSON.parse(text).repositories);
		if (number === 2) {
			world.githubOf(ALPHA).addComment(5, "private question");
		}
	});
	stopAfter(world, 3);
	assert.equal(await world.watch(), 0);
	assert.equal(marks[0]?.[ALPHA]?.noQuestions, false);
	assert.equal(marks[0]?.[ALPHA]?.digest, marks[1]?.[ALPHA]?.digest);
	assert.notEqual(marks[1]?.[ALPHA]?.digest, marks[2]?.[ALPHA]?.digest);
	assert.equal(marks[1]?.[BETA]?.digest, marks[2]?.[BETA]?.digest);
	const before = marks[1]?.[ALPHA]?.changes;
	const after = marks[2]?.[ALPHA]?.changes;
	assert.ok(before && after);
	assert.match(before.issues[5] ?? "", /^[0-9a-f]{64}$/);
	assert.notEqual(before.issues[5], after.issues[5]);
	assert.deepEqual(marks[1]?.[BETA]?.changes, marks[2]?.[BETA]?.changes);
});

test("a changed pull request tip leaves the issue fingerprint alone", async () => {
	const { world, pull, stopAfter } = mergeWorld(api);
	const marks: DashboardMark[] = [];
	world.afterEachTick.push(() => {
		const text = readFileSync(join(world.runsRoot, ".watch-dashboard.json"), "utf8");
		assert.doesNotMatch(text, /run\/7/);
		marks.push(JSON.parse(text).repositories[ALPHA]);
		pull.polledTip = OLDER;
	});
	stopAfter(2);
	assert.equal(await world.watch(), 0);
	const before = marks[0]?.changes;
	const after = marks[1]?.changes;
	assert.ok(before && after);
	assert.match(before.pulls[1] ?? "", /^[0-9a-f]{64}$/);
	assert.notEqual(before.pulls[1], after.pulls[1]);
	assert.deepEqual(before.issues, after.issues);
});

test("a large dashboard still publishes the repository digest without partial change lists", () => {
	const { runsRoot } = watchWorld([ALPHA]);
	const lock = takeWatchLock(runsRoot);
	assert.ok(typeof lock !== "string");
	try {
		const memory: WatchMemory = new Map();
		const issues = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [i + 1, "a".repeat(64)]));
		const mark = { builder: "bot", reviewer: "", observedAt: 1, digest: "b".repeat(64), idle: true, noQuestions: true };
		memoryOf(memory, ALPHA, { markAuthor: "bot", reviewerLogin: undefined }).dashboard = {
			...mark,
			changes: { issues, pulls: {} },
		};
		publishDashboard(runsRoot, lock, memory);
		const text = readFileSync(join(runsRoot, ".watch-dashboard.json"), "utf8");
		assert.deepEqual(JSON.parse(text).repositories[ALPHA], mark);
	} finally {
		lock.release();
	}
});

test("an idle tick steps the sleep to 2 times and then to 4 times the tick time, and it stays there: the first tick reads each issue that matters and sleeps 1 time, and each idle tick still makes its one poll of each repository", async () => {
	const world = worldWithOneIssueThatWaitsForItsOwner();
	stopAfter(world, 6);
	assert.equal(await world.watch(), 0);
	assert.deepEqual(sleepsOf(world), [ONE_TIME, TWO_TIMES, FOUR_TIMES, FOUR_TIMES, FOUR_TIMES, FOUR_TIMES]);
	const pollsOfEachIdleTick = world.ticks.slice(1).map((tick) => tick.calls.map(requestOf));
	assert.deepEqual(pollsOfEachIdleTick, Array(5).fill([pollOf(ALPHA), pollOf(BETA)]));
	assert.deepEqual(actionLines(world.lines), []);
	assert.match(world.lines[0] ?? "", /; one tick each 15 s, and each 60 s while the watch is idle\.$/);
});

test("a new comment on an issue that matters sets the sleep back to 1 time, and so does a new label; the idle ticks after each step up again", async () => {
	const world = worldWithOneIssueThatWaitsForItsOwner();
	world.afterEachTick.push((tick) => {
		if (tick.number === 3) {
			world.githubOf(ALPHA).addComment(5, "A note for the next run.");
		}
		if (tick.number === 6) {
			world.githubOf(BETA).issues.get(7)?.labels.push("bug");
		}
	});
	stopAfter(world, 9);
	assert.equal(await world.watch(), 0);
	assert.deepEqual(sleepsOf(world), [
		ONE_TIME,
		TWO_TIMES,
		FOUR_TIMES,
		ONE_TIME,
		TWO_TIMES,
		FOUR_TIMES,
		ONE_TIME,
		TWO_TIMES,
		FOUR_TIMES,
	]);
});

test("a change of an issue that does not matter to this machine, one with no run label of its places, is no activity: the sleep stays at 4 times", async () => {
	const world = worldWithOneIssueThatWaitsForItsOwner();
	world.afterEachTick.push((tick) => {
		if (tick.number === 3) {
			world.githubOf(BETA).addComment(9, "A note on an issue of another place.");
		}
	});
	stopAfter(world, 5);
	assert.equal(await world.watch(), 0);
	assert.deepEqual(sleepsOf(world), [ONE_TIME, TWO_TIMES, FOUR_TIMES, FOUR_TIMES, FOUR_TIMES]);
});

test("a repository whose poll fails is not known to be idle, so the sleep stays at 1 time while it fails, and steps up after it works again", async () => {
	const world = worldWithOneIssueThatWaitsForItsOwner();
	const TICKS_WITH_A_FAILED_POLL = [3, 4];
	world.githubOf(ALPHA).failWhen = (argv) =>
		TICKS_WITH_A_FAILED_POLL.includes(world.ticks.length + 1) && requestOf({ argv }) === pollOf(ALPHA)
			? "HTTP 502 from the fake"
			: undefined;
	stopAfter(world, 6);
	assert.equal(await world.watch(), 0);
	assert.deepEqual(sleepsOf(world), [ONE_TIME, TWO_TIMES, ONE_TIME, ONE_TIME, TWO_TIMES, FOUR_TIMES]);
});

test("an issue whose pull request waits for a landing keeps the sleep at 1 time, also in a tick that reads only the poll", async () => {
	const { world, stopAfter: stopTheWatchAfter, actionLines: linesOfActions } = mergeWorld(api);
	stopTheWatchAfter(5);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(linesOfActions(), []);
	assert.deepEqual(sleepsOf(world), Array(5).fill(ONE_TIME));
	assert.deepEqual(world.ticks.at(-1)?.calls.map(requestOf), [pollOf(ALPHA)]);
});

test(
	"a live local run keeps the sleep at 1 time: the tick of its start and each tick while its engine lives",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
		world.githubOf(ALPHA).addIssue({
			number: 7,
			labels: ["run:mac"],
			body: "Fake engine: sleep",
			created_at: minutesAgo(10),
		});
		const liveRunsAfterEachTick: number[] = [];
		world.afterEachTick.push(() => {
			liveRunsAfterEachTick.push(localRunsHere(world.runsRoot).filter((local) => local.processAlive).length);
		});
		stopAfter(world, 6);
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.deepEqual(liveRunsAfterEachTick, Array(6).fill(1), world.lines.join("\n"));
			assert.deepEqual(sleepsOf(world), Array(6).fill(ONE_TIME));
			assert.deepEqual(
				actionLines(world.lines).filter((line) => !line.includes("claimed attempt 1 of #7")),
				[],
				"after the start no tick applied an action, so only the live run kept the sleep short",
			);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

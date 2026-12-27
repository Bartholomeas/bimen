import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { OVER_FILE, RESULT_FILE } from "../extension/record.ts";
import { requestWatchCleanup, watchCleanupControl } from "../host/cleanup-control.ts";
import {
	cleanupHandshake,
	cleanupSocketPath,
	MAX_REQUEST_BYTES,
	parseCleanupRequest,
} from "../host/cleanup-protocol.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import { cleanupStatus } from "../host/retirement-record.ts";
import { runFolderOf } from "../host/run-folder.ts";
import { watchCommand } from "../host/watch.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { reviewWorld } from "./review-world.ts";
import { DAY_MS, putRun } from "./runs-world.ts";
import { until } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const runNode = promisify(execFile);
const config = {
	repositories: [ALPHA],
	places: ["mac"],
	engine: FAKE_MODEL,
	limits: TIMES_LONGER_THAN_A_TEST,
	machine: "studio",
	cleanup: { work: true },
};
const api = await fakeGitHubOfThisFile();
const BUDGET = { timeout: 25_000 };

test("operator request preserves candidate kinds and caps their combined count", () => {
	const handshake = { version: 1 as const, root: "/fixture", scope: "scope", pid: 7, generation: "fixture" };
	const proof = `12345.${"a".repeat(64)}`;
	const request = (work: number, projects: number) =>
		parseCleanupRequest(
			JSON.stringify({
				handshake,
				mode: "apply",
				legacy: false,
				candidates: Array.from({ length: work }, (_, i) => `run-${i}:${proof}`),
				e2eCandidates: Array.from({ length: projects }, (_, i) => `project-${i}:${proof}`),
			}),
			handshake,
		);
	assert.deepEqual(request(1, 1), {
		mode: "apply",
		legacy: false,
		candidates: [{ id: "run-0", proof }],
		e2eCandidates: [{ id: "project-0", proof }],
	});
	assert.equal(request(32, 32).e2eCandidates?.length, 32);
	assert.throws(() => request(32, 33), /cleanup-candidate-count/);
});

function watchOn(
	world: ReturnType<typeof watchWorld>,
	root = realpathSync(mkdirSync(world.runsRoot, { recursive: true }) ?? world.runsRoot),
) {
	return watchCommand(
		[],
		{
			...world.parts,
			environment: { ...world.parts.environment, LIMEN_RUNS_DIR: root },
			sleep: (ms, stop) => {
				// Watch defers a blocked process check by one minute on its own clock.
				const deferred = cleanupStatus(root).runs.some((row) => row.reason === "process");
				return world.parts.sleep(deferred ? Math.max(ms, 60_000) : ms, stop);
			},
			cloneUrl: (name) => {
				const repo = world.repositories.find((repo) => repo.name === name);
				assert.ok(repo);
				return pathToFileURL(repo.bare).href;
			},
		},
		world.controller.signal,
	);
}

test("real CLI preview uses the live watch and keeps active, unpublished, and foreign entries", BUDGET, async () => {
	const world = watchWorld([ALPHA], { realPauseMs: 20 });
	world.writeConfig(config);
	const root = realpathSync(tempFolderOfATest("lc-", undefined, "/tmp"));
	const started = Date.now() - 60_000;
	const active = putRun(root, { repository: ALPHA, issue: 1, started, pid: process.pid });
	const old = started - 8 * DAY_MS;
	const ended = putRun(root, { repository: ALPHA, issue: 2, started: old, over: old + 1_000 });
	mkdirSync(join(root, "foreign", "record"), { recursive: true });
	const watch = watchOn(world, root);
	try {
		await until(() => existsSync(join(root, ".cleanup", "control.sock")), `watch socket: ${root}`);
		const { stdout } = await runNode(process.execPath, ["bin/main.ts", "cleanup", "preview", "--json", "--legacy"], {
			cwd: join(import.meta.dirname, ".."),
			timeout: 10_000,
			env: { ...process.env, HOME: world.parts.home, LIMEN_CONFIG: world.configFile, LIMEN_RUNS_DIR: root },
		});
		const report = JSON.parse(stdout);
		assert.equal(report.version, 1);
		assert.deepEqual(
			report.runs.map(({ id, state, proof }: { id: string; state: string; proof?: string }) => [id, state, proof]),
			[
				[active, "active", undefined],
				[ended, "blocked", undefined],
				["foreign", "unverified", undefined],
			],
		);
		for (const id of [active, ended]) {
			assert.ok(existsSync(runFolderOf(root, id).code));
		}
		assert.ok(existsSync(join(runFolderOf(root, ended).record, OVER_FILE)));
	} finally {
		world.controller.abort();
		assert.equal(await watch, 0, world.lines.join("\n"));
	}
});

function operatorSocket() {
	const root = realpathSync(tempFolderOfATest("lc-", undefined, "/tmp"));
	const lock = takeWatchLock(root);
	if (typeof lock === "string") {
		assert.fail(lock);
	}
	const handshake = cleanupHandshake(root, "first", lock.pid);
	let wakes = 0;
	const control = watchCleanupControl(
		handshake,
		lock.held,
		() => {
			wakes += 1;
		},
		assert.fail,
	);
	const scope = {
		root,
		platform: process.platform,
		key: "first",
		now: Date.now,
		held: lock.held,
		host: () => undefined,
	};
	const { path } = cleanupSocketPath(root);
	const proof = `${Date.now() + 60_000}.${"0".repeat(64)}`;
	const request = {
		mode: "apply" as const,
		legacy: false,
		candidates: [7, 8].map((issue) => ({
			id: putRun(root, { repository: ALPHA, issue, started: Date.now() - 1_000 }),
			proof,
		})),
	};
	return {
		root,
		lock,
		control,
		scope,
		path,
		handshake,
		request,
		ready: () => until(() => existsSync(path), "socket"),
		woken: (count: number) => until(() => wakes >= count, "operator queued"),
		async close() {
			await control.close();
			lock.release();
		},
	};
}

test("manual socket removal needs a configured repository but no preview or live host", BUDGET, async () => {
	const fixture = operatorSocket();
	const { root, control, scope, handshake } = fixture;
	const id = putRun(root, { repository: ALPHA, issue: 9, started: Date.now() - 2_000, over: Date.now() - 1_000 });
	const directory = join(runFolderOf(root, id).code, "node_modules");
	mkdirSync(directory);
	writeFileSync(join(directory, "fixture.txt"), "keep unless selected");
	const candidate = `manual-node-modules+${id}`;
	let hostLookups = 0;
	const local = {
		...scope,
		manualRepositories: [ALPHA],
		host: () => {
			hostLookups++;
			return undefined;
		},
	};
	try {
		await fixture.ready();
		const request = {
			mode: "manual-remove" as const,
			legacy: false,
			candidates: [{ id: candidate, repository: ALPHA }],
		};
		const denied = requestWatchCleanup(handshake, request);
		await fixture.woken(1);
		assert.equal(control.tick({ ...local, manualRepositories: [] }, "first"), true);
		assert.equal((await denied).runs[0]?.reason, "repository-unavailable");
		assert.equal(readFileSync(join(directory, "fixture.txt"), "utf8"), "keep unless selected");

		const applied = requestWatchCleanup(handshake, request);
		await fixture.woken(2);
		assert.equal(control.tick(local, "first"), true);
		const removed = (await applied).runs[0];
		assert.equal(removed?.state, "removed", removed?.reason);
		assert.equal(existsSync(directory), false);
		assert.equal(hostLookups, 0);
	} finally {
		await fixture.close();
	}
});

test("manual preview yields between runs and refuses a changed watch scope", BUDGET, async () => {
	const fixture = operatorSocket();
	const { control, scope, handshake } = fixture;
	try {
		await fixture.ready();
		const result = requestWatchCleanup(handshake, { mode: "manual-preview", legacy: false, candidates: [] });
		await fixture.woken(1);
		assert.equal(control.tick(scope, "first"), true);
		await fixture.woken(2);
		assert.equal(control.tick(scope, "second"), true);
		await assert.rejects(result, /incompatible-watch-scope-or-generation/);
	} finally {
		await fixture.close();
	}
});

test(
	"operator apply takes one candidate per tick and preserves the first result when scope changes",
	BUDGET,
	async () => {
		const fixture = operatorSocket();
		const { control, path, scope, handshake, request } = fixture;
		try {
			await fixture.ready();
			await assert.rejects(
				requestWatchCleanup({ ...handshake, generation: "old" }, request),
				/incompatible-watch-scope/,
			);
			await assert.rejects(
				requestWatchCleanup(handshake, {
					...request,
					candidates: Array.from({ length: 65 }, (_, i) => ({
						id: `run-${i}`,
						proof: request.candidates[0]?.proof ?? "",
					})),
				}),
				/cleanup-candidate-count/,
			);
			const result = requestWatchCleanup(handshake, request);
			await fixture.woken(1);
			assert.equal(control.operatorPending(), true);
			await assert.rejects(requestWatchCleanup(handshake, request), /cleanup-request-in-progress/);
			assert.equal(control.tick(scope, "first"), true);
			await fixture.woken(2);
			assert.equal(control.tick(scope, "second"), true);
			assert.deepEqual(
				(await result).runs.map(({ state, reason }) => [state, reason]),
				[
					["active", "not-over"],
					["blocked", "incompatible-watch-scope-or-generation"],
				],
			);
		} finally {
			await fixture.close();
		}
		assert.equal(existsSync(path), false);
	},
);

test("oversized and disconnected socket requests cannot keep operator priority", BUDGET, async () => {
	const fixture = operatorSocket();
	const { control, scope, path, handshake, request } = fixture;
	try {
		await fixture.ready();
		await new Promise<void>((resolve, reject) => {
			const socket = createConnection(path, () => socket.write(" ".repeat(MAX_REQUEST_BYTES + 1)));
			socket.on("error", reject);
			socket.on("close", () => resolve());
		});
		assert.equal(control.operatorPending(), false);
		const socket = createConnection(path, () => {
			const candidates = request.candidates.map(({ id, proof }) => `${id}:${proof}`);
			socket.write(`${JSON.stringify({ ...request, handshake, candidates })}\n`);
		});
		try {
			await fixture.woken(1);
			assert.equal(control.operatorPending(), true);
		} finally {
			socket.destroy();
		}
		await until(() => !control.operatorPending(), "client disconnect");
		assert.equal(control.tick(scope, "first"), true);
		assert.equal(control.tick(scope, "first"), false);
	} finally {
		await fixture.close();
	}
});

async function medianIdleTick(root: string, work: boolean) {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ ...config, cleanup: { work } });
	const durations: number[] = [];
	let started = performance.now();
	await watchCommand(
		[],
		{
			...world.parts,
			environment: { ...world.parts.environment, LIMEN_RUNS_DIR: root },
			sleep: async () => {
				durations.push(performance.now() - started);
				if (durations.length === 6) {
					world.controller.abort();
				}
				started = performance.now();
			},
		},
		world.controller.signal,
	);
	const median = durations.slice(1).sort((a, b) => a - b)[2];
	assert.ok(median !== undefined);
	return median;
}

test("60 closed records keep idle tick overhead below 100ms and CLI status below one second", BUDGET, async () => {
	const root = realpathSync(tempFolderOfATest("lc-", undefined, "/tmp"));
	const now = Date.now();
	for (let issue = 1; issue <= 60; issue += 1) {
		putRun(root, { repository: ALPHA, issue, started: now - 60_000, over: now - 30_000 });
	}
	const before = await medianIdleTick(root, false);
	const after = await medianIdleTick(root, true);
	assert.ok(after - before < 100, `median idle tick: ${before}ms → ${after}ms`);
	const started = performance.now();
	const { stdout } = await runNode(process.execPath, ["bin/main.ts", "cleanup", "status", "--json"], {
		cwd: join(import.meta.dirname, ".."),
		env: { PATH: "/nonexistent", HOME: root, LIMEN_RUNS_DIR: root },
	});
	const elapsed = performance.now() - started;
	assert.equal(JSON.parse(stdout).runs.length, 60);
	assert.ok(elapsed < 1_000, `status: ${elapsed}ms`);
});

test("watch retires a newly published builder while another run stays live", BUDGET, async () => {
	const world = watchWorld([ALPHA], { realPauseMs: 20 });
	world.writeConfig(config);
	const github = world.githubOf(ALPHA);
	for (const number of [7, 8]) {
		github.addIssue({ number, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" });
	}
	const finished = world.folderOf("alpha-7-builder-1");
	const live = world.folderOf("alpha-8-builder-1");
	const watch = watchOn(world);
	const root = realpathSync(world.runsRoot);
	try {
		await until(
			() => [finished, live].every(({ record }) => existsSync(join(record, "local.json"))),
			"both builders started",
			10_000,
		);
		const session = join(finished.record, "session", "saved.jsonl");
		mkdirSync(join(finished.record, "session"), { recursive: true });
		writeFileSync(session, "saved session\n");
		writeFileSync(join(finished.record, "go-on"), "");
		await until(
			() => existsSync(join(finished.record, OVER_FILE)) && !existsSync(finished.work),
			"automatic builder cleanup",
			10_000,
		);
		assert.equal(readFileSync(session, "utf8"), "saved session\n");
		assert.ok(readFileSync(join(finished.record, RESULT_FILE), "utf8").includes('"ready"'));
		assert.equal(existsSync(join(live.record, OVER_FILE)), false);
		assert.ok(existsSync(live.code));
		assert.equal(cleanupStatus(root).runs.find((row) => row.issue === 7)?.state, "removed");
	} finally {
		world.controller.abort();
		assert.equal(await watch, 0, world.lines.join("\n"));
	}
});

test("a published reviewer is retired without a new pull request", BUDGET, async () => {
	const review = reviewWorld(api, "Fake reviewer: approve");
	const { world, github, bare } = review;
	github.mergeIntoBase = ({ base, head }) => {
		execFileSync("git", ["update-ref", `refs/heads/${base}`, `refs/heads/${head}`], { cwd: bare });
	};
	world.writeConfig(config);
	const folder = world.folderOf("alpha-7-reviewer-2");
	const watch = watchOn(world);
	const root = realpathSync(world.runsRoot);
	try {
		try {
			await until(
				() => existsSync(join(folder.record, OVER_FILE)) && !existsSync(folder.work),
				"automatic reviewer cleanup",
				20_000,
			);
		} catch (error) {
			throw Error(JSON.stringify(cleanupStatus(root).runs), { cause: error });
		}
		assert.equal(github.pullRequests.length, 1);
		assert.equal(review.reviewsByTheReviewer().length, 1);
		assert.equal(cleanupStatus(root).runs.find(({ role }) => role === "reviewer")?.state, "removed");
	} finally {
		world.controller.abort();
		assert.equal(await watch, 0, world.lines.join("\n"));
	}
});

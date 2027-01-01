import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { OVER_FILE } from "../extension/record.ts";
import { requestWatchCleanup, watchCleanupControl } from "../host/cleanup-control.ts";
import {
	cleanupHandshake,
	cleanupScopeKey,
	cleanupSocketPath,
	MAX_REQUEST_BYTES,
	parseCleanupRequest,
} from "../host/cleanup-protocol.ts";
import { readMachineConfig } from "../host/config.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import { cleanupStatus } from "../host/retirement-record.ts";
import { runFolderOf } from "../host/run-folder.ts";
import { settingsOf } from "../host/settings.ts";
import { watchCommand } from "../host/watch.ts";
import { putRun } from "./runs-world.ts";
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
};
const BUDGET = { timeout: 25_000 };

test("an operator request keeps artifact and project candidates apart and caps their count", () => {
	const handshake = { version: 1 as const, root: "/fixture", scope: "scope", pid: 7, generation: "fixture" };
	const proof = `12345.${"a".repeat(64)}`;
	const request = (artifacts: number, projects: number, mode = "apply") =>
		parseCleanupRequest(
			JSON.stringify({
				handshake,
				mode,
				legacy: false,
				candidates: Array.from({ length: artifacts }, (_, i) => `cargo-debug+alpha-${i + 1}-builder-1:${proof}`),
				e2eCandidates: Array.from({ length: projects }, (_, i) => `project-${i}:${proof}`),
			}),
			handshake,
		);
	assert.deepEqual(request(0, 1).e2eCandidates, [{ id: "project-0", proof }]);
	assert.equal(request(0, 64).e2eCandidates?.length, 64);
	assert.equal(request(64, 0, "artifact-apply").candidates.length, 64);
	assert.throws(() => request(0, 65), /cleanup-candidate-count/);
	assert.throws(() => request(65, 0, "artifact-apply"), /cleanup-candidate-count/);
	assert.throws(() => request(1, 0), /invalid-artifact-request/);
	assert.throws(() => request(1, 1, "artifact-apply"), /invalid-artifact-request/);
});

function watchOn(
	world: ReturnType<typeof watchWorld>,
	root = realpathSync(mkdirSync(world.runsRoot, { recursive: true }) ?? world.runsRoot),
) {
	return watchCommand(
		[],
		{
			...world.parts,
			platform: process.platform,
			environment: { ...world.parts.environment, LIMEN_RUNS_DIR: root },
			sleep: (ms, stop) => {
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

test("real CLI preview uses the live watch, lists no workspace and keeps every run", BUDGET, async () => {
	const world = watchWorld([ALPHA], { realPauseMs: 20 });
	world.writeConfig(config);
	const root = realpathSync(tempFolderOfATest("lc-", undefined, "/tmp"));
	const started = Date.now() - 60_000;
	const active = putRun(root, { repository: ALPHA, issue: 1, started, pid: process.pid });
	const ended = putRun(root, { repository: ALPHA, issue: 2, started, over: started + 1_000 });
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
		assert.deepEqual(report.runs, []);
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
		mode: "artifact-apply" as const,
		legacy: false,
		candidates: [7, 8].map((issue) => ({
			id: `cargo-debug+${putRun(root, { repository: ALPHA, issue, started: Date.now() - 1_000 })}`,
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
						id: `cargo-debug+run-${i}`,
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
					["absent", "no-artifact"],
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

test("CLI status of 60 closed records takes less than one second", BUDGET, async () => {
	const root = realpathSync(tempFolderOfATest("lc-", undefined, "/tmp"));
	const now = Date.now();
	for (let issue = 1; issue <= 60; issue += 1) {
		putRun(root, { repository: ALPHA, issue, started: now - 60_000, over: now - 30_000 });
	}
	const started = performance.now();
	const { stdout } = await runNode(process.execPath, ["bin/main.ts", "cleanup", "status", "--json"], {
		cwd: join(import.meta.dirname, ".."),
		env: { PATH: "/nonexistent", HOME: root, LIMEN_RUNS_DIR: root },
	});
	const elapsed = performance.now() - started;
	assert.equal(JSON.parse(stdout).runs.length, 60);
	assert.ok(elapsed < 1_000, `status: ${elapsed}ms`);
});

test("status reports a cleared workspace as absent and an interrupted one as interrupted", () => {
	const root = realpathSync(tempFolderOfATest("limen-status-"));
	const started = Date.now() - 60_000;
	const [cleared, interrupted, kept] = [1, 2, 3].map((issue) =>
		putRun(root, { repository: ALPHA, issue, started, over: started + 1_000 }),
	);
	assert.ok(cleared && interrupted && kept);
	rmSync(runFolderOf(root, cleared).work, { recursive: true });
	const folder = runFolderOf(root, interrupted);
	renameSync(folder.work, join(folder.root, ".retiring-fixture"));
	assert.deepEqual(
		cleanupStatus(root).runs.map(({ id, state, reason }) => [id, state, reason]),
		[
			[cleared, "absent", "no-work"],
			[interrupted, "interrupted", "quarantined"],
			[kept, "unverified", "not-previewed"],
		],
	);
});

test("cleanup scope ignores the config file path", () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig(config);
	const parsed = readMachineConfig({ path: world.configFile }, world.parts);
	if (typeof parsed === "string") {
		assert.fail(parsed);
	}
	const settings = settingsOf(parsed, { machine: undefined, places: undefined }, world.parts);
	const moved = { ...parsed, file: `${world.configFile}.moved` };
	assert.equal(cleanupScopeKey(moved, settings, "darwin"), cleanupScopeKey(parsed, settings, "darwin"));
});

import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createConnection } from "node:net";
import { basename, join } from "node:path";
import { Writable } from "node:stream";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { cleanupCommand } from "../bin/cleanup.ts";
import { terminalOf } from "../cli/terminal.ts";
import { LOCAL_RUN_FILE, OVER_FILE, PUBLICATION_RECEIPT, SESSION_FOLDER } from "../extension/record.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { CLEANUP_CLOSURE } from "../host/cleanup-closure.ts";
import { cleanupHandshake, cleanupScopeKey, cleanupSocketPath } from "../host/cleanup-protocol.ts";
import { readMachineConfig } from "../host/config.ts";
import type { Call } from "../host/exec.ts";
import { expireMergedRun, MERGE_RETENTION_MS } from "../host/expire-merged-run.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import { assessWork } from "../host/retirement.ts";
import {
	type CleanupReport,
	type CleanupRun,
	type CleanupScope,
	readyForArchive,
	runAt,
	STATUS,
} from "../host/retirement-record.ts";
import { type LocalRunFacts, localRunText, readLocalRun, runFolderOf } from "../host/run-folder.ts";
import { settingsOf } from "../host/settings.ts";
import { nextCleanup, watchCommand } from "../host/watch.ts";
import { hostOf, type WatchParts } from "../host/watch-hosts.ts";
import { writerFor } from "../host/writer.ts";
import { commandWorld } from "./command-world.ts";
import { newPullRequestFields } from "./fake-gh.ts";
import { putRun } from "./runs-world.ts";
import { until } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

export async function cleanup(
	parts: WatchParts,
	mode: "status" | "preview" | "apply" | "discard-work",
	...args: string[]
) {
	const lines: string[] = [];
	const terminal = terminalOf(
		new Writable({
			write(chunk, _, done) {
				lines.push(String(chunk));
				done();
			},
		}),
	);
	const code = await cleanupCommand(mode, ["--json", ...args], { terminal, watch: parts });
	assert.equal(lines.length, 1);
	const report = JSON.parse(lines[0] ?? "") as CleanupReport & { error?: string };
	return { ...report, code };
}

async function fixture(legacy = false, socket = false) {
	const { world, parts, run } = commandWorld("commit-and-finish", ["run:studio"]);
	if (legacy) {
		world.github.pullRequests.push({
			...newPullRequestFields(8),
			head: "run/7",
			base: "main",
			title: "Add hello.txt",
			body: "Closes #7",
			author: world.github.writer.login,
			comments: [],
			commentAuthors: [],
		});
	}
	const cloneUrl = () => pathToFileURL(world.bare).href;
	assert.equal(await run({ cloneUrl, platform: process.platform }, !legacy), 0);
	let root = realpathSync(world.runsRoot);
	if (socket) {
		const parent = realpathSync(tempFolderOfATest("lc-", undefined, "/tmp"));
		renameSync(root, join(parent, "runs"));
		root = join(parent, "runs");
	}
	const id = basename(world.folderOf("alpha-7-builder-1").root);
	const folder = runFolderOf(root, id);
	const config = limenPlacesOf(parts).configFile;
	writeFileSync(config, JSON.stringify({ repositories: ["octo/alpha"], cleanup: { work: true } }));
	let offset = 0;
	let beforeGit: ((call: Call) => void) | undefined;
	const watch = {
		...parts,
		platform: process.platform,
		cloneUrl,
		git: (call: Call) => {
			beforeGit?.(call);
			return parts.git(call);
		},
		now: () => Date.now() + offset,
		environment: { ...parts.environment, LIMEN_RUNS_DIR: root },
	};
	const command = (mode: "status" | "preview" | "apply", ...args: string[]) => cleanup(watch, mode, ...args);
	const preview = async () => {
		const report = await command("preview");
		assert.equal(report.code, 0, JSON.stringify(report));
		return report.runs.find((row) => row.id === id);
	};
	return {
		world,
		root,
		id,
		folder,
		config,
		watch,
		command,
		preview,
		observeGit: (observer: (call: Call) => void) => {
			beforeGit = observer;
		},
		advance: (ms: number) => {
			offset += ms;
		},
	};
}

async function automaticScope(
	root: string,
	config: string,
	watch: WatchParts & { readonly now: () => number },
	repository: string,
): Promise<CleanupScope> {
	const parsed = readMachineConfig({ path: config }, watch);
	if (typeof parsed === "string") {
		assert.fail(parsed);
	}
	const writer = await writerFor(watch, [repository]);
	if (typeof writer === "string") {
		assert.fail(writer);
	}
	const settings = settingsOf(parsed, { machine: undefined, places: undefined }, watch);
	const host = hostOf({ ...watch, memory: new Map() }, repository, settings, writer);
	return {
		root,
		platform: watch.platform,
		key: "test",
		now: watch.now,
		held: () => true,
		host: () => host,
		manualRepositories: [repository],
	};
}

test("watch automatic cleanup discards opted-in dirty work after two hours and preserves safety", async () => {
	const { root, folder, config, id, watch, advance } = await fixture();
	const facts = readLocalRun(folder.record);
	assert.ok(facts);
	assert.equal(facts.cleanupWork, true);
	const scope = await automaticScope(root, config, watch, facts.repository);
	const local = join(folder.record, LOCAL_RUN_FILE);
	const session = join(folder.record, SESSION_FOLDER, "operator-test.jsonl");
	const transcript = '{"type":"session"}\n{"type":"message","message":"Keep this"}\n';
	mkdirSync(join(folder.record, SESSION_FOLDER), { recursive: true });
	writeFileSync(session, transcript);
	writeFileSync(join(folder.code, "unpublished.txt"), "Unpublished local changes\n");
	const writeFacts = (next: LocalRunFacts) => writeFileSync(local, localRunText(next));

	const retry = nextCleanup(scope, id, watch, () => true);
	assert.ok(typeof retry === "number" && retry > watch.now());
	assert.ok(existsSync(folder.work));

	const withoutCleanup: Record<string, unknown> = { ...facts };
	delete withoutCleanup.cleanupWork;
	writeFacts(withoutCleanup as unknown as LocalRunFacts);
	advance(3 * 60 * 60_000);
	assert.equal(
		nextCleanup(scope, id, watch, () => true),
		undefined,
	);
	assert.ok(existsSync(folder.work));

	writeFacts({ ...facts, cleanupWork: true, pushing: "unpublished" });
	assert.equal(
		nextCleanup(scope, id, watch, () => true),
		undefined,
	);
	assert.ok(existsSync(folder.work));

	writeFacts({ ...facts, cleanupWork: true, pid: process.pid });
	const processRetry = nextCleanup(scope, id, watch, () => true);
	assert.ok(typeof processRetry === "number" && processRetry > watch.now());
	assert.ok(existsSync(folder.work));

	const restored = localRunText({ ...facts, cleanupWork: true });
	writeFacts({ ...facts, cleanupWork: true });
	const over = readFileSync(join(folder.record, OVER_FILE));
	let removed: number | undefined;
	for (let attempt = 0; attempt < 5 && existsSync(folder.work); attempt++) {
		removed = nextCleanup(scope, id, watch, () => true);
	}
	assert.equal(removed, undefined);
	assert.equal(existsSync(folder.work), false);
	assert.deepEqual(readFileSync(join(folder.record, OVER_FILE)), over);
	assert.equal(readFileSync(session, "utf8"), transcript);
	assert.equal(readFileSync(local, "utf8"), restored);
	const status = JSON.parse(readFileSync(join(folder.record, STATUS), "utf8")) as {
		state?: string;
		reason?: string;
		archiveAfterMerge?: boolean;
	};
	assert.equal(status.state, "removed");
	assert.equal(status.reason, "discarded");
	assert.equal(status.archiveAfterMerge, false);
	assert.equal(readyForArchive(runAt(root, id)), false);
});

test("watch automatic cleanup discards opted-in work without publication proof after two hours", async () => {
	const { root, folder, config, id, watch, advance } = await fixture();
	const facts = readLocalRun(folder.record);
	assert.ok(facts);
	assert.equal(facts.cleanupWork, true);
	const scope = await automaticScope(root, config, watch, facts.repository);
	const session = join(folder.record, SESSION_FOLDER, "operator-test.jsonl");
	const transcript = '{"type":"session"}\n';
	mkdirSync(join(folder.record, SESSION_FOLDER), { recursive: true });
	writeFileSync(session, transcript);
	writeFileSync(join(folder.code, "unpublished.txt"), "Unpublished local changes\n");
	rmSync(join(folder.record, CLEANUP_CLOSURE));
	rmSync(join(folder.record, PUBLICATION_RECEIPT));
	advance(3 * 60 * 60_000);
	let removed: number | undefined;
	for (let attempt = 0; attempt < 5 && existsSync(folder.work); attempt++) {
		removed = nextCleanup(scope, id, watch, () => true);
	}
	assert.equal(removed, undefined);
	assert.equal(existsSync(folder.work), false);
	assert.ok(existsSync(folder.record));
	assert.equal(readFileSync(session, "utf8"), transcript);
	const status = JSON.parse(readFileSync(join(folder.record, STATUS), "utf8")) as {
		state?: string;
		reason?: string;
		archiveAfterMerge?: boolean;
	};
	assert.equal(status.state, "removed");
	assert.equal(status.reason, "discarded");
	assert.equal(status.archiveAfterMerge, false);
	assert.equal(readyForArchive(runAt(root, id)), false);
});

function candidate(row: CleanupRun | undefined): string {
	assert.equal(row?.state, "eligible", JSON.stringify(row));
	assert.ok(row?.proof && /^\d+\.[0-9a-f]{64}$/.test(row.proof));
	return `${row.id}:${row.proof}`;
}

test("preview preserves the checkout; apply removes only the named work and leaves prior records byte-identical", async () => {
	const { root, folder, id, command, preview } = await fixture();
	const active = putRun(root, { repository: "octo/alpha", issue: 8, started: Date.now(), pid: process.pid });
	const records = readdirSync(folder.record).filter((name) => readFileSyncOrNull(join(folder.record, name)) !== null);
	const before = records.map((name) => readFileSync(join(folder.record, name)));
	const confirm = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
	assert.ok(existsSync(folder.code));
	assert.equal(
		(await command("apply", "--candidate", confirm, "--candidate", confirm)).error,
		"invalid-or-duplicate-candidate",
	);
	const report = await retryProcessRefusal(
		() => command("apply", "--candidate", confirm),
		(result) => result.runs[0]?.reason === "process" && existsSync(folder.code),
	);
	assert.equal(report.code, 0, JSON.stringify(report));
	assert.deepEqual(
		report.runs.map(({ id, state }) => [id, state]),
		[[id, "removed"]],
	);
	assert.ok(!existsSync(folder.work));
	assert.ok(existsSync(runFolderOf(root, active).work));
	assert.deepEqual(
		records.map((name) => readFileSync(join(folder.record, name))),
		before,
	);
	assert.equal((await command("status")).runs.find((row) => row.id === id)?.state, "removed");
	assert.equal((await command("apply", "--candidate", confirm)).runs[0]?.state, "absent");
});

async function retiredAttempt() {
	const { root, folder, id, watch, config } = await fixture();
	const facts = readLocalRun(folder.record);
	assert.ok(facts);
	const parsed = readMachineConfig({ path: config }, watch);
	if (typeof parsed === "string") {
		assert.fail(parsed);
	}
	const writer = await writerFor(watch, [facts.repository]);
	if (typeof writer === "string") {
		assert.fail(writer);
	}
	const settings = settingsOf(parsed, { machine: undefined, places: undefined }, watch);
	const host = hostOf({ ...watch, memory: new Map() }, facts.repository, settings, writer);
	const scope = { root, platform: watch.platform, key: "test", now: watch.now, held: () => true, host: () => host };
	const applied = await retryProcessRefusal(
		async () => assessWork(scope, id, false, "automatic"),
		(row) => row.reason === "process",
	);
	assert.equal(applied.state, "removed", JSON.stringify(applied));
	const repo = { full_name: facts.repository, default_branch: "main" };
	const mergedAt = Math.ceil(Date.now() / 1000) * 1000 + 60_000;
	const pull = {
		number: 8,
		state: "closed",
		head: { ref: "run/7", sha: facts.pushed, repo },
		base: { ref: "main", repo },
		merged: false,
		merged_at: new Date(mergedAt).toISOString().replace(".000Z", "Z"),
		merge_commit_sha: "a".repeat(40),
	};
	const gh = (call: Call) => {
		const path = call.argv[3];
		if (path === `repos/${facts.repository}`) {
			return { status: 0, stdout: JSON.stringify(repo), stderr: "" };
		}
		if (path?.includes("/compare/")) {
			return { status: 0, stdout: '{"status":"diverged","behind_by":1}', stderr: "" };
		}
		if (path?.startsWith(`repos/${facts.repository}/pulls`)) {
			return { status: 0, stdout: JSON.stringify(path.endsWith("/8") ? pull : [pull]), stderr: "" };
		}
		return host.gh(call);
	};
	return { root, folder, id, watch, facts, host, gh, mergedAt, pull };
}

test("only a merged, archived attempt expires after three days, including after a retry", async () => {
	const { root, folder, id, watch, facts, host, gh, mergedAt, pull } = await retiredAttempt();
	let now = mergedAt + MERGE_RETENTION_MS - 1;
	const scope = {
		root,
		platform: watch.platform,
		key: "test",
		now: () => now,
		held: () => true,
		host: () => ({ ...host, gh }),
	};
	const lines: string[] = [];
	const expire = () =>
		expireMergedRun(
			scope,
			id,
			watch.home,
			() => true,
			(line) => lines.push(line),
		);
	assert.ok((expire() ?? 0) > now + 1);
	pull.merged = true;
	pull.head.sha = "b".repeat(40);
	assert.ok((expire() ?? 0) > now + 1);
	pull.head.sha = facts.pushed;
	assert.equal(expire(), now + 1);
	now++;
	const extra = join(folder.root, "fake-engine.gitconfig");
	expire();
	assert.ok(existsSync(extra), "unexpected files outside record must survive");
	rmSync(extra);
	expire();
	assert.ok(existsSync(folder.record), "missing exporter preserves record");
	const bin = join(watch.home, ".local/libexec/bimen");
	mkdirSync(bin, { recursive: true });
	const row = {
		repo: facts.repository,
		issue: facts.issue,
		attempt: facts.attempt,
		run: facts.run,
		role: "builder",
		started: new Date(facts.started),
		head: facts.pushed,
		usage: "complete",
		models: [{ model: "test/model" }],
	};
	const data = JSON.stringify({ version: 2, complete: true, runs: [row] });
	writeFileSync(join(bin, "tui"), `#!/bin/sh\nprintf '%s' '${data}'\n`, { mode: 0o700 });
	const archived = join(root, ".analytics", `${id}.json`);
	mkdirSync(join(root, ".analytics"), { recursive: true });
	writeFileSync(archived, "different");
	expire();
	assert.ok(existsSync(folder.record), "conflicting summary preserves record");
	rmSync(archived);
	await retryProcessRefusal(
		async () => expire(),
		() => existsSync(folder.root),
	);
	assert.ok(!existsSync(folder.root), lines.join("\n"));
	assert.equal(readFileSync(archived, "utf8"), data);
});

function readFileSyncOrNull(path: string) {
	try {
		return readFileSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EISDIR") {
			throw error;
		}
		return null;
	}
}

test("changed scope, unknown work, expiry and a legacy watch lock never authorize apply", async () => {
	const { root, config, folder, preview, command, advance } = await fixture();
	const confirm = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
	writeFileSync(config, JSON.stringify({ repositories: ["octo/alpha"], cleanup: { work: false } }));
	const changed = await retryProcessRefusal(
		() => command("apply", "--candidate", confirm),
		(result) => result.runs[0]?.reason === "process" && existsSync(folder.code),
	);
	assert.equal(changed.runs[0]?.reason, "proof-changed");
	const file = join(folder.code, "untracked");
	writeFileSync(file, "unexported data");
	const dirty = await preview();
	assert.equal(dirty?.state, "blocked");
	assert.equal(dirty.proof, undefined);
	rmSync(file);
	const next = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
	advance(15 * 60_000);
	assert.equal((await command("apply", "--candidate", next)).runs[0]?.reason, "request-expired-or-lock-lost");
	const lock = takeWatchLock(root);
	assert.equal(typeof lock, "object");
	if (typeof lock === "string") {
		assert.fail(lock);
	}
	try {
		assert.equal((await command("apply", "--candidate", next)).code, 1);
	} finally {
		lock.release();
	}
	assert.ok(existsSync(folder.work));
});

test("end evidence cannot override a live process, an unreadable record, or interrupted quarantine", async () => {
	const { folder, preview, command } = await fixture();
	const confirm = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
	const file = join(folder.record, LOCAL_RUN_FILE);
	const before = readFileSync(file);
	const facts = readLocalRun(folder.record);
	assert.ok(facts);
	writeFileSync(file, localRunText({ ...facts, pid: process.pid }));
	assert.equal((await preview())?.reason, "process");
	renameSync(file, `${file}.saved`);
	symlinkSync(`${file}.saved`, file);
	const unreadable = await command("apply", "--candidate", confirm);
	assert.equal(unreadable.code, 1);
	assert.equal(unreadable.runs[0]?.reason, "unsafe-record");
	rmSync(file);
	writeFileSync(file, before);
	const quarantine = join(folder.root, ".retiring-fixture");
	renameSync(folder.work, quarantine);
	mkdirSync(join(quarantine, "unexported"));
	assert.equal((await command("apply", "--candidate", confirm)).runs[0]?.state, "interrupted");
	assert.equal((await command("status")).runs[0]?.state, "interrupted");
	assert.ok(existsSync(join(quarantine, "unexported")));
});

test("raw duplicate end markers and the loss of the confirmed remote both block apply", async () => {
	const { world, folder, preview, command } = await fixture();
	const confirm = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
	const original = world.github.comments.find(({ issue, body }) => issue === 7 && body.includes("<!-- limen-run "));
	assert.ok(original);
	const conflict = world.github.addComment(7, original.body);
	assert.equal((await command("apply", "--candidate", confirm)).runs[0]?.reason, "end-marker");
	world.github.comments.splice(world.github.comments.indexOf(conflict), 1);
	world.gitIn(world.bare, "update-ref", "-d", "refs/heads/run/7");
	assert.equal((await command("apply", "--candidate", confirm)).runs[0]?.reason, "unrecoverable");
	assert.ok(existsSync(folder.work));
});

async function retryProcessRefusal<T>(observe: () => Promise<T>, refused: (value: T) => boolean): Promise<T> {
	let observation = await observe();
	for (let remaining = 4; remaining > 0 && refused(observation); remaining -= 1) {
		observation = await observe();
	}
	return observation;
}

test("expiry during the last remote observation prevents detaching work", async () => {
	const { folder, preview, command, observeGit, advance } = await fixture();
	const confirm = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
	let advertisements = 0;
	observeGit(({ argv }) => {
		if (argv.includes("ls-remote") && argv.at(-1)?.startsWith("file:") && ++advertisements === 2) {
			advance(15 * 60_000);
		}
	});
	const report = await retryProcessRefusal(
		() => command("apply", "--candidate", confirm),
		(row) => advertisements === 0 && row.runs[0]?.reason === "process",
	);
	assert.equal(advertisements, 2);
	assert.equal(report.code, 1);
	assert.equal(report.runs[0]?.reason, "request-expired-or-lock-lost");
	assert.ok(existsSync(folder.work));
	assert.ok(!readdirSync(folder.root).some((name) => name.startsWith(".retiring-")));
});

test("live watch refuses an apply that expires during its final remote validation", { timeout: 25_000 }, async () => {
	const { folder, root, config, watch, preview, command, observeGit, advance } = await fixture(false, true);
	writeFileSync(config, JSON.stringify({ repositories: ["octo/alpha"], cleanup: { work: false } }));
	const stop = new AbortController();
	const loop = watchCommand([], watch, stop.signal);
	try {
		await until(() => existsSync(join(root, ".cleanup", "control.sock")), "watch control socket");
		const confirm = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
		let advertisements = 0;
		observeGit(({ argv }) => {
			if (argv.includes("ls-remote") && argv.at(-1)?.startsWith("file:") && ++advertisements === 2) {
				advance(15 * 60_000);
			}
		});
		const report = await retryProcessRefusal(
			() => command("apply", "--candidate", confirm),
			(row) => advertisements === 0 && row.runs[0]?.reason === "process",
		);
		assert.equal(advertisements, 2);
		assert.equal(report.code, 1);
		assert.equal(report.runs[0]?.reason, "request-expired-or-lock-lost");
		assert.ok(existsSync(folder.work));
		assert.ok(!readdirSync(folder.root).some((name) => name.startsWith(".retiring-")));
	} finally {
		stop.abort();
		assert.equal(await loop, 0);
	}
});

test("live discard removes one unpublished workspace and keeps its raw session", { timeout: 25_000 }, async () => {
	const { folder, root, config, id, watch, advance } = await fixture(false, true);
	writeFileSync(config, JSON.stringify({ repositories: ["octo/alpha"], cleanup: { work: false } }));
	rmSync(join(folder.record, CLEANUP_CLOSURE), { force: true });
	rmSync(join(folder.record, PUBLICATION_RECEIPT), { force: true });
	const session = join(folder.record, "session", "operator-test.jsonl");
	mkdirSync(join(folder.record, "session"), { recursive: true });
	writeFileSync(session, '{"event":"session evidence"}\n');
	writeFileSync(join(folder.code, "unpublished.txt"), "not backed by a remote");
	advance(3 * 60 * 60_000);

	const stop = new AbortController();
	const loop = watchCommand([], watch, stop.signal);
	try {
		await until(() => existsSync(cleanupSocketPath(root).path), "watch control socket");
		const candidate = `${id}:octo/alpha`;
		const multiple = await cleanup(watch, "discard-work", "--candidate", candidate, "--candidate", candidate);
		assert.equal(multiple.error, "invalid-workspace-discard");
		assert.ok(existsSync(folder.work));
		const result = await retryProcessRefusal(
			() => cleanup(watch, "discard-work", "--candidate", candidate),
			(report) => report.runs[0]?.reason === "process",
		);
		assert.equal(result.code, 0, JSON.stringify(result));
		assert.deepEqual(
			result.runs.map(({ id, state }) => [id, state]),
			[[id, "removed"]],
		);
		assert.ok(!existsSync(folder.work));
		assert.equal(readFileSync(session, "utf8"), '{"event":"session evidence"}\n');
	} finally {
		stop.abort();
		assert.equal(await loop, 0);
	}
});

test("live watch cannot detach eligible work after the client disconnects during validation", {
	timeout: 25_000,
}, async () => {
	const { folder, root, config, watch, preview, command, observeGit } = await fixture(false, true);
	writeFileSync(config, JSON.stringify({ repositories: ["octo/alpha"], cleanup: { work: false } }));
	const stop = new AbortController();
	const loop = watchCommand([], watch, stop.signal);
	try {
		const { path } = cleanupSocketPath(root);
		await until(() => existsSync(path), "watch control socket");
		const confirm = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
		const parsed = readMachineConfig({ path: config }, watch);
		assert.equal(typeof parsed, "object");
		if (typeof parsed === "string") {
			assert.fail(parsed);
		}
		const settings = settingsOf(parsed, { machine: undefined, places: undefined }, watch);
		const handshake = cleanupHandshake(root, cleanupScopeKey(parsed, settings, watch.platform), process.pid);
		let advertisements = 0;
		const response = await retryProcessRefusal(
			() =>
				new Promise<string>((resolve, reject) => {
					const socket = createConnection(path, () => {
						socket.write(`${JSON.stringify({ handshake, mode: "apply", legacy: false, candidates: [confirm] })}\n`);
					});
					let text = "";
					socket.setEncoding("utf8").on("data", (chunk: string) => {
						text += chunk;
					});
					socket.setTimeout(15_000, () => socket.destroy(Error("cleanup fixture timed out")));
					socket.once("error", reject);
					socket.once("close", () => resolve(text));
					observeGit(({ argv }) => {
						if (argv.includes("ls-remote") && argv.at(-1)?.startsWith("file:") && ++advertisements === 2) {
							socket.destroy();
						}
					});
				}),
			(text) => advertisements === 0 && JSON.parse(text).result?.runs[0]?.reason === "process",
		);
		assert.equal(advertisements, 2, response);
		assert.equal(response, "");
		const report = await command("status");
		assert.equal(report.runs[0]?.reason, "request-expired-or-lock-lost");
		assert.ok(existsSync(folder.work));
		assert.ok(!readdirSync(folder.root).some((name) => name.startsWith(".retiring-")));
	} finally {
		observeGit(() => undefined);
		stop.abort();
		assert.equal(await loop, 0);
	}
});

test("cleanup scope ignores the config file path", async () => {
	const { config, watch } = await fixture();
	const parsed = readMachineConfig({ path: config }, watch);
	if (typeof parsed === "string") {
		assert.fail(parsed);
	}
	const settings = settingsOf(parsed, { machine: undefined, places: undefined }, watch);
	const moved = { ...parsed, file: `${config}.moved` };
	assert.equal(cleanupScopeKey(moved, settings, watch.platform), cleanupScopeKey(parsed, settings, watch.platform));
});

test("cleanup accepts disposable workspace home and tmp data", async () => {
	const { folder, preview, command } = await fixture();
	mkdirSync(join(folder.work, "home", "cache"), { recursive: true });
	mkdirSync(join(folder.work, "tmp", "build"), { recursive: true });
	writeFileSync(join(folder.work, "home", "cache", "entry"), "cache");
	writeFileSync(join(folder.work, "tmp", "build", "output"), "temp");
	const confirm = candidate(await retryProcessRefusal(preview, (row) => row?.reason === "process"));
	const report = await retryProcessRefusal(
		() => command("apply", "--candidate", confirm),
		(result) => result.runs[0]?.reason === "process" && existsSync(folder.work),
	);
	assert.deepEqual(
		report.runs.map(({ state }) => state),
		["removed"],
	);
	assert.ok(!existsSync(folder.work));
	assert.ok(existsSync(folder.record));
});

test("legacy requires both the original receipt and clean work without a scaffold exemption", async () => {
	const { folder, command } = await fixture(true);
	rmSync(join(folder.record, CLEANUP_CLOSURE));
	const receipt = join(folder.record, PUBLICATION_RECEIPT);
	assert.ok(existsSync(receipt));
	const preview = (...flags: string[]) =>
		retryProcessRefusal(
			async () => (await command("preview", ...flags)).runs[0],
			(row) => row?.reason === "process",
		);
	assert.equal((await preview())?.reason, "legacy-excluded");
	assert.equal((await preview("--legacy"))?.reason, "unknown-work-data");
	rmSync(join(folder.work, FIXED_PROMPT_FILE));
	const confirm = candidate(await preview("--legacy"));
	rmSync(receipt);
	assert.equal((await command("apply", "--legacy", "--candidate", confirm)).runs[0]?.reason, "no-publication-proof");
	assert.ok(existsSync(folder.work));
});

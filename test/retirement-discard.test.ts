import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LOCAL_RUN_FILE, OVER_FILE, SESSION_FOLDER } from "../extension/record.ts";
import { discardWork } from "../host/retirement.ts";
import { type CleanupScope, readyForArchive, runAt, STATUS } from "../host/retirement-record.ts";
import { localRunText, readLocalRun, runFolderOf } from "../host/run-folder.ts";
import { putRun } from "./runs-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const REPOSITORY = "octo/alpha";
const MIN_AGE = 2 * 60 * 60_000;

function makeSocket(path: string) {
	mkdirSync(dirname(path), { recursive: true });
	execFileSync(process.execPath, [
		"-e",
		"require('node:net').createServer().listen(process.argv[1], () => process.exit(0))",
		path,
	]);
}

function fixture(age = MIN_AGE, pid?: number, shortRoot = false) {
	let root = realpathSync(tempFolderOfATest("work-discard-"));
	if (shortRoot) {
		const parent = realpathSync(tempFolderOfATest("lc-", undefined, "/tmp"));
		renameSync(root, join(parent, "runs"));
		root = join(parent, "runs");
	}
	const now = Date.now();
	const id = putRun(root, {
		repository: REPOSITORY,
		issue: 7,
		...(pid !== undefined && { pid }),
		started: now - 2 * MIN_AGE,
		over: now - age,
	});
	const folder = runFolderOf(root, id);
	const scope: CleanupScope = {
		root,
		platform: process.platform,
		key: "test",
		now: () => now,
		held: () => true,
		manualRepositories: [REPOSITORY],
		host: () => assert.fail("discard must not resolve a publication host"),
	};
	const sessions = join(folder.record, SESSION_FOLDER);
	mkdirSync(sessions);
	const session = join(sessions, "agent.jsonl");
	const transcript = '{"type":"session"}\n{"type":"message","message":"Keep this"}\n';
	writeFileSync(session, transcript);
	const workspace = join(folder.code, "unpublished.txt");
	writeFileSync(workspace, "Unpublished local changes\n");
	const local = join(folder.record, LOCAL_RUN_FILE);
	return { scope, id, folder, local, session, transcript, workspace };
}

test("explicit discard removes only work and cannot authorize archive of an opted-in run", () => {
	const { scope, id, folder, local, session, transcript } = fixture();
	const facts = readLocalRun(folder.record);
	assert.ok(facts);
	writeFileSync(local, localRunText({ ...facts, cleanupWork: true }));
	const status = join(folder.record, STATUS);
	writeFileSync(status, JSON.stringify({ v: 1, state: "removed", archiveAfterMerge: true }));
	symlinkSync(session, join(folder.code, "session-link"));
	const preserved = [local, session, join(folder.record, OVER_FILE)].map((path) => [path, readFileSync(path)] as const);
	assert.equal(readyForArchive(runAt(scope.root, id)), true);

	const result = discardWork(scope, id, REPOSITORY);

	assert.equal(result.state, "removed", result.reason);
	assert.equal(result.reason, "discarded");
	assert.equal(existsSync(folder.work), false);
	for (const [path, bytes] of preserved) {
		assert.deepEqual(readFileSync(path), bytes);
	}
	assert.equal(readFileSync(session, "utf8"), transcript);
	assert.equal(readyForArchive(runAt(scope.root, id)), false);
});

test("discard accepts Unix sockets only inside disposable workspace home and tmp", () => {
	const accepted = fixture(MIN_AGE, undefined, true);
	const tmpSocket = join(accepted.folder.work, "tmp", "run", "sock");
	const homeSocket = join(accepted.folder.work, "home", "sock");
	makeSocket(tmpSocket);
	makeSocket(homeSocket);
	assert.ok(lstatSync(tmpSocket).isSocket());
	assert.ok(lstatSync(homeSocket).isSocket());
	const removed = discardWork(accepted.scope, accepted.id, REPOSITORY);
	assert.equal(removed.state, "removed", removed.reason);
	assert.equal(removed.reason, "discarded");
	assert.equal(existsSync(accepted.folder.work), false);

	const inCode = fixture(MIN_AGE, undefined, true);
	const codeSocket = join(inCode.folder.code, "sock");
	makeSocket(codeSocket);
	const codeRefusal = discardWork(inCode.scope, inCode.id, REPOSITORY);
	assert.equal(codeRefusal.reason, "unsafe-tree");
	assert.ok(lstatSync(codeSocket).isSocket());
	assert.equal(existsSync(inCode.workspace), true);

	const atRoot = fixture(MIN_AGE, undefined, true);
	const rootSocket = join(atRoot.folder.work, "sock");
	makeSocket(rootSocket);
	const rootRefusal = discardWork(atRoot.scope, atRoot.id, REPOSITORY);
	assert.equal(rootRefusal.reason, "unsafe-tree");
	assert.ok(lstatSync(rootSocket).isSocket());
	assert.equal(existsSync(atRoot.workspace), true);
});

test("discard accepts standalone nested Git only under the checkout temp folder", () => {
	const accepted = fixture();
	mkdirSync(join(accepted.folder.code, ".tmp", "controls", "reviewed", ".git"), { recursive: true });
	writeFileSync(join(accepted.folder.code, ".tmp", "controls", "reviewed", ".git", "config"), "[core]\n");
	mkdirSync(join(accepted.folder.code, ".tmp", "controls", "base", ".git"), { recursive: true });
	const removed = discardWork(accepted.scope, accepted.id, REPOSITORY);
	assert.equal(removed.state, "removed", removed.reason);
	assert.equal(removed.reason, "discarded");
	assert.equal(existsSync(accepted.folder.work), false);

	const refused = (prepare: (code: string) => void) => {
		const item = fixture();
		prepare(item.folder.code);
		assert.equal(discardWork(item.scope, item.id, REPOSITORY).reason, "git-unsafe");
		assert.equal(readFileSync(item.workspace, "utf8"), "Unpublished local changes\n");
	};
	refused((code) => {
		mkdirSync(join(code, ".tmp", "linked"), { recursive: true });
		writeFileSync(join(code, ".tmp", "linked", ".git"), "gitdir: elsewhere\n");
	});
	refused((code) => {
		mkdirSync(join(code, ".tmp", "repo", ".git"), { recursive: true });
		writeFileSync(join(code, ".tmp", "repo", ".git", "commondir"), "../..\n");
	});
	refused((code) => {
		mkdirSync(join(code, ".tmp", "repo", ".git"), { recursive: true });
		writeFileSync(join(code, ".tmp", "repo", ".git", "gitdir"), "linked\n");
	});
	refused((code) => {
		mkdirSync(join(code, ".tmp", "repo", ".git", "worktrees", "linked"), { recursive: true });
	});
});

test("discard refuses an open, recent, pending, live, or unconfigured run", () => {
	const open = fixture();
	unlinkSync(join(open.folder.record, OVER_FILE));
	const malformed = fixture();
	writeFileSync(join(malformed.folder.record, OVER_FILE), "invalid\n");
	const recent = fixture(MIN_AGE - 1);
	const pending = fixture();
	const facts = readLocalRun(pending.folder.record);
	assert.ok(facts);
	writeFileSync(pending.local, localRunText({ ...facts, pushing: "unpublished" }));
	const live = fixture(MIN_AGE, process.pid);
	const unknown = fixture();
	const fixtures = [
		[open, "not-over"],
		[malformed, "invalid-over"],
		[recent, "too-recent"],
		[pending, "pending"],
		[live, "process"],
		[{ ...unknown, scope: { ...unknown.scope, manualRepositories: [] } }, "repository-unavailable"],
	] as const;
	for (const [{ scope, id, workspace }, reason] of fixtures) {
		assert.equal(discardWork(scope, id, REPOSITORY).reason, reason);
		assert.equal(readFileSync(workspace, "utf8"), "Unpublished local changes\n");
	}
	assert.equal(discardWork(unknown.scope, unknown.id, "another/alpha").reason, "identity");
});

test("discard refuses lock, quarantines, symlinks, and nested or linked Git", () => {
	const locked = fixture();
	writeFileSync(join(locked.folder.record, ".retirement"), "");
	const quarantined = fixture();
	mkdirSync(join(quarantined.folder.root, ".retiring-work"));
	const nested = fixture();
	mkdirSync(join(nested.folder.code, ".retiring-artifact"));
	const record = fixture();
	mkdirSync(join(record.folder.record, SESSION_FOLDER, ".retiring-session"));
	const symlink = fixture();
	const external = fixture();
	rmdirSync(join(symlink.folder.code, ".git"));
	const originalWork = join(symlink.folder.code, "..", "original-code");
	renameSync(symlink.folder.code, originalWork);
	symlinkSync(external.folder.code, symlink.folder.code);
	const linkedGit = fixture();
	const git = join(linkedGit.folder.code, ".git");
	rmdirSync(git);
	writeFileSync(git, `gitdir: ${locked.folder.code}/.git/worktrees/linked\n`);
	const nestedGit = fixture();
	mkdirSync(join(nestedGit.folder.code, "nested", ".git"), { recursive: true });
	const gitWithDependents = fixture();
	mkdirSync(join(gitWithDependents.folder.code, ".git", "worktrees", "linked"), { recursive: true });
	for (const [{ scope, id, workspace }, reason] of [
		[locked, "retirement-busy"],
		[quarantined, "quarantined"],
		[nested, "quarantined"],
		[record, "quarantined"],
		[{ ...symlink, workspace: join(originalWork, "unpublished.txt") }, "unsafe-tree"],
		[linkedGit, "git-unsafe"],
		[nestedGit, "git-unsafe"],
		[gitWithDependents, "git-unsafe"],
	] as const) {
		assert.equal(discardWork(scope, id, REPOSITORY).reason, reason);
		assert.equal(readFileSync(workspace, "utf8"), "Unpublished local changes\n");
	}
});

test("discard accepts git data inside disposable workspace home and tmp", () => {
	const { scope, id, folder } = fixture();
	mkdirSync(join(folder.work, "tmp", "base", ".git"), { recursive: true });
	writeFileSync(join(folder.work, "tmp", "base", ".git", "config"), "[core]\n");
	mkdirSync(join(folder.work, "home", ".cache", "clone", ".git"), { recursive: true });

	const result = discardWork(scope, id, REPOSITORY);

	assert.equal(result.state, "removed", result.reason);
	assert.equal(result.reason, "discarded");
	assert.equal(existsSync(folder.work), false);
});

test("discard requires a nonempty raw session that survives final validation", () => {
	const missing = fixture();
	writeFileSync(missing.session, "");
	assert.equal(discardWork(missing.scope, missing.id, REPOSITORY).reason, "missing-session");
	assert.ok(existsSync(missing.workspace));

	const linked = fixture();
	unlinkSync(linked.session);
	symlinkSync(linked.workspace, linked.session);
	assert.equal(discardWork(linked.scope, linked.id, REPOSITORY).reason, "missing-session");
	assert.ok(existsSync(linked.workspace));

	const changed = fixture();
	let entered = false;
	const result = discardWork(changed.scope, changed.id, REPOSITORY, () => {
		if (entered) {
			writeFileSync(changed.session, "");
		}
		entered = true;
		return true;
	});
	assert.equal(result.state, "blocked", result.reason);
	assert.ok(existsSync(changed.workspace));
});

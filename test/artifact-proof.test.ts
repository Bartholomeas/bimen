import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { mergedRunPull } from "../github/merged-run-pull.ts";
import { type Exec, execOf, succeeded } from "../host/exec.ts";
import { artifactCheckoutProof } from "../host/retirement-git.ts";
import { runFolderOf } from "../host/run-folder.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const repository = "owner/project";
const gitExec = execOf("git");

function checkout() {
	const runsRoot = realpathSync(tempFolderOfATest("limen-artifact-proof-"));
	const folder = runFolderOf(runsRoot, "one");
	mkdirSync(folder.code, { recursive: true });
	const git = (...argv: string[]) =>
		succeeded(
			gitExec({
				cwd: folder.code,
				argv,
				environment: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
			}),
			argv[0] ?? "git",
		).trim();
	git("init", "--quiet", "-b", "main");
	git("config", "user.name", "Limen Test");
	git("config", "user.email", "limen@example.invalid");
	mkdirSync(join(folder.code, "src"));
	writeFileSync(join(folder.code, "src", "tracked.txt"), "tracked\n");
	writeFileSync(join(folder.code, ".gitignore"), "node_modules/\n");
	git("add", ".");
	git("commit", "--quiet", "-m", "original");
	const local = {
		runsRoot,
		git: ((call) => {
			assert.ok(!call.argv.includes("ls-remote"), "artifact proof must be local");
			return gitExec(call);
		}) satisfies Exec,
	};
	return { folder, git, local, proof: (path: string) => artifactCheckoutProof(folder, local, path) };
}

const tracked = { message: "artifact-tracked" };

test("artifact exclusion leaves dirty and ignored siblings alone, including beneath a tracked directory", () => {
	const { folder, git, proof } = checkout();
	const original = proof("src/cache");
	assert.match(original, /^[0-9a-f]{64}$/);
	writeFileSync(join(folder.code, "src", "tracked.txt"), "dirty\n");
	mkdirSync(join(folder.code, "src", "cache"));
	mkdirSync(join(folder.code, "node_modules"));
	writeFileSync(join(folder.code, "node_modules", "library"), "ignored\n");
	writeFileSync(join(folder.code, "src", "cache", "output"), "output\n");
	assert.equal(proof("src/cache"), original);
	assert.equal(readFileSync(join(folder.code, "src", "cache", "output"), "utf8"), "output\n");
	git("commit", "--quiet", "--allow-empty", "-m", "new head");
	assert.notEqual(proof("src/cache"), original);
});

test("artifact exclusion blocks staged paths and HEAD paths staged for deletion, including normalized aliases", () => {
	const { folder, git, proof } = checkout();
	assert.throws(() => proof("src"), tracked);
	git("update-index", "--force-remove", "src/tracked.txt");
	assert.throws(() => proof("SRC/TRACKED.TXT"), tracked);
	mkdirSync(join(folder.code, "Cache"));
	writeFileSync(join(folder.code, "Cache", "Café.txt"), "staged\n");
	git("add", "Cache");
	assert.throws(() => proof("cache"), tracked);
	assert.throws(() => proof("CACHE/cafe\u0301.txt"), tracked);
	assert.throws(() => proof("cache/Café.txt/children"), tracked);
});

test("artifact exclusion rejects gitlink ancestors and a linked worktree's gitfile", () => {
	const { folder, git, local, proof } = checkout();
	git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},dependency`);
	assert.throws(() => proof("DEPENDENCY/node_modules"), tracked);
	assert.match(proof("src/cache"), /^[0-9a-f]{64}$/);
	const linked = runFolderOf(local.runsRoot, "linked");
	mkdirSync(linked.code, { recursive: true });
	writeFileSync(join(linked.code, ".git"), `gitdir: ${join(folder.code, ".git", "worktrees", "linked")}\n`);
	assert.throws(() => artifactCheckoutProof(linked, local, "src/cache"), { message: "git-unsafe" });
});

const repo = { full_name: repository, default_branch: "develop" };
const listed = {
	number: 42,
	state: "closed",
	head: { repo, ref: "run/7" },
	base: { repo, ref: "develop" },
};
const merged = { ...listed, merged: true, merged_at: "2026-03-20T14:35:12Z", merge_commit_sha: "a".repeat(40) };

function fakeGh({ detail = merged, pulls = [listed] }: { detail?: unknown; pulls?: unknown[] } = {}): Exec {
	return ({ argv, timeoutMs, onTimeout }) => {
		assert.deepEqual(argv.slice(0, 3), ["api", "--hostname", "github.com"]);
		assert.ok(timeoutMs && timeoutMs <= 5_000);
		assert.equal(onTimeout?.signal, "SIGKILL");
		const request = new URL(argv[3] ?? "", "https://api.github.com/");
		let result: unknown;
		switch (request.pathname) {
			case `/repos/${repository}`:
				result = repo;
				break;
			case `/repos/${repository}/pulls`:
				assert.equal(request.searchParams.get("head"), "owner:run/7");
				assert.equal(request.searchParams.get("base"), "develop");
				assert.equal(request.searchParams.get("state"), "closed");
				result = pulls;
				break;
			case `/repos/${repository}/pulls/42`:
				result = detail;
				break;
			default:
				assert.fail(`Unexpected GitHub request: ${request.pathname}`);
		}
		return { status: 0, stdout: JSON.stringify(result), stderr: "" };
	};
}

test("merge evidence is fresh and requires detail to confirm it was merged, not merely closed", () => {
	const detail = { ...merged };
	const gh = fakeGh({ detail });
	const proof = mergedRunPull(gh, repository, 7);
	assert.equal(proof?.number, 42);
	detail.merge_commit_sha = "b".repeat(40);
	assert.notEqual(mergedRunPull(gh, repository, 7)?.stamp, proof?.stamp);
	detail.merged = false;
	assert.equal(mergedRunPull(gh, repository, 7), undefined);
});

test("merge evidence excludes other branches, forks, and PRs retargeted after listing", () => {
	const wrongNumber = { ...merged, number: 43 };
	const fork = { ...merged, head: { ...merged.head, repo: { ...repo, full_name: "fork/project" } } };
	const wrongIssue = { ...merged, head: { ...merged.head, ref: "run/8" } };
	const wrongBase = { ...merged, base: { ...merged.base, ref: "release" } };
	const wrongTarget = { ...merged, base: { ...merged.base, repo: { ...repo, full_name: "fork/project" } } };
	for (const detail of [wrongNumber, fork, wrongIssue, wrongBase, wrongTarget]) {
		assert.equal(mergedRunPull(fakeGh({ detail }), repository, 7), undefined);
	}
	const unrelated = [fork, wrongIssue, wrongBase, wrongTarget].map((pull, i) => ({ ...pull, number: i + 1 }));
	assert.equal(mergedRunPull(fakeGh({ pulls: unrelated }), repository, 7), undefined);
});

test("malformed merges and unbounded or failed evidence are errors", () => {
	for (const detail of [
		{ ...merged, merged_at: "2026-02-31T14:35:12Z" },
		{ ...merged, merge_commit_sha: "0".repeat(40) },
	]) {
		assert.throws(() => mergedRunPull(fakeGh({ detail }), repository, 7), /Invalid merge evidence/);
	}
	assert.throws(() => mergedRunPull(fakeGh({ pulls: Array(100).fill(listed) }), repository, 7), /Too many/);
	const oversized: Exec = () => ({ status: 0, stdout: " ".repeat(4 * 1024 * 1024 + 1), stderr: "" });
	const offline: Exec = () => ({ status: 1, stdout: "", stderr: "offline" });
	assert.throws(() => mergedRunPull(oversized, repository, 7), /bounded/);
	assert.throws(() => mergedRunPull(offline, repository, 7), /bounded/);
});

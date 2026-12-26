import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { type Exec, execOf, succeeded } from "../host/exec.ts";
import { checkoutProof } from "../host/retirement-git.ts";
import { runFolderOf } from "../host/run-folder.ts";
import type { Host } from "../host/tick-state.ts";
import { prepareWorkspace } from "../host/workspace.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const gitExec = execOf("git");
const git = (cwd: string, ...argv: string[]) => succeeded(gitExec({ cwd, argv }), argv[0] ?? "git").trim();
const repository = "owner/project";
const gitHubUrl = `https://github.com/${repository}.git`;

function fixture() {
	const root = realpathSync(tempFolderOfATest("limen-retirement-git-"));
	const seed = join(root, "seed");
	const bare = join(root, "origin.git");
	const runsRoot = join(root, "runs");
	const folder = runFolderOf(runsRoot, "one");
	mkdirSync(seed);
	mkdirSync(folder.work, { recursive: true });
	git(seed, "init", "--quiet", "-b", "main");
	git(seed, "config", "user.name", "Limen Test");
	git(seed, "config", "user.email", "limen@example.invalid");
	writeFileSync(join(seed, ".gitignore"), "node_modules/\n");
	writeFileSync(join(seed, "tracked.txt"), "tracked\n");
	git(seed, "add", ".");
	git(seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "original");
	git(root, "clone", "--quiet", "--bare", seed, bare);
	const host = {
		git: gitExec,
		gh: () => assert.fail("a local remote must not use GitHub compare"),
		repository,
		cloneUrl: bare,
		runsRoot,
	} as unknown as Host;
	prepareWorkspace({ git: gitExec, cloneUrl: bare, localCopy: undefined }, folder.code, "run/7", {
		name: "Limen Test",
		email: "limen@example.invalid",
	});
	const head = git(folder.code, "rev-parse", "HEAD");
	return { root, bare, seed, folder, host, head, proof: (withHost = host) => checkoutProof(folder, withHost, head) };
}

const reason = (message: string) => ({ message });

test("a clean Limen checkout can recover its commits from an advertised descendant", () => {
	const { bare, seed, folder, head, proof } = fixture();
	const original = proof();
	assert.match(original, /^[0-9a-f]{64}$/);
	assert.equal(proof(), original);
	git(seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "descendant");
	git(seed, "push", "--quiet", bare, "main");
	git(folder.code, "fetch", "--quiet", "origin");
	const advanced = proof();
	assert.notEqual(advanced, original);
	git(bare, "update-ref", "refs/heads/another", head);
	assert.notEqual(proof(), advanced);
});

test("GitHub compare must identify the exact local merge base of a missing advertised tip", () => {
	const { bare, seed, folder, host, head, proof } = fixture();
	git(seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "--allow-empty", "-m", "descendant");
	const tip = git(seed, "rev-parse", "HEAD");
	git(seed, "push", "--quiet", bare, "main");
	git(folder.code, "config", "remote.origin.url", gitHubUrl);
	const gitForFixture: Exec = (call) => {
		if (!call.argv.includes("ls-remote")) {
			return gitExec(call);
		}
		assert.equal(call.cwd, host.runsRoot);
		assert.ok(call.argv.includes(gitHubUrl));
		return gitExec({
			...call,
			environment: { ...call.environment, GIT_ALLOW_PROTOCOL: "file" },
			argv: call.argv.map((arg) => (arg === gitHubUrl ? bare : arg)),
		});
	};
	const comparing = (sha: string, status: string) =>
		proof({
			...host,
			git: gitForFixture,
			cloneUrl: gitHubUrl,
			gh: ({ argv }) => {
				assert.ok(argv.includes(`repos/${repository}/compare/${head}...${tip}?per_page=1`));
				return { status: 0, stdout: JSON.stringify({ status, merge_base_commit: { sha } }), stderr: "" };
			},
		});
	assert.throws(() => comparing(tip, "ahead"), reason("unrecoverable"));
	assert.throws(() => comparing(head, "diverged"), reason("unrecoverable"));
	assert.match(comparing(head, "ahead"), /^[0-9a-f]{64}$/);
});

test("possessing a Git object remotely does not prove that an annotated tag is recoverable", () => {
	const { bare, folder, proof } = fixture();
	git(folder.code, "tag", "-a", "unique", "-m", "annotated tag");
	git(folder.code, "push", "--quiet", "origin", "refs/tags/unique:refs/tags/different");
	assert.throws(proof, reason("unrecoverable"));
	git(bare, "update-ref", "refs/tags/unique", git(bare, "rev-parse", "refs/tags/different"));
	assert.match(proof(), /^[0-9a-f]{64}$/);
});

test("a remote-tracking ref and an otherwise unreachable commit each require advertised recovery", () => {
	const { bare, folder, head, proof } = fixture();
	const commit = git(
		folder.code,
		"-c",
		"commit.gpgsign=false",
		"commit-tree",
		`${head}^{tree}`,
		"-p",
		head,
		"-m",
		"local",
	);
	assert.throws(proof, reason("unrecoverable"));
	git(folder.code, "update-ref", "refs/remotes/origin/stray", commit);
	assert.throws(proof, reason("unrecoverable"));
	git(folder.code, "push", "--quiet", "origin", `${commit}:refs/heads/shared`);
	assert.match(proof(), /^[0-9a-f]{64}$/);
	git(bare, "update-ref", "-d", "refs/heads/shared");
	assert.throws(proof, reason("unrecoverable"));
});

test("a missing object named by the old value of a reflog record blocks cleanup", () => {
	const { folder, head, proof } = fixture();
	appendFileSync(
		join(folder.code, ".git", "logs", "HEAD"),
		`${"a".repeat(40)} ${head} Test <test@example.invalid> 1 +0000\treset\n`,
	);
	assert.throws(proof, reason("unrecoverable"));
});

test("ignored secrets, untracked data and hidden index changes block a checkout", () => {
	const { folder, proof } = fixture();
	const hidden = join(folder.code, "node_modules");
	mkdirSync(hidden);
	writeFileSync(join(hidden, "secret"), "not generated by Limen");
	assert.throws(proof, reason("dirty"));
	const untracked = join(folder.code, "untracked");
	renameSync(hidden, untracked);
	assert.throws(proof, reason("dirty"));
	renameSync(untracked, join(folder.work, "outside-code"));
	git(folder.code, "update-index", "--assume-unchanged", "tracked.txt");
	writeFileSync(join(folder.code, "tracked.txt"), "secret\n");
	assert.throws(proof, reason("git-unsafe"));
});

test("Git metadata symlinks, includes and checkout executable config are never followed", () => {
	const { root, folder, proof } = fixture();
	const dotGit = join(folder.code, ".git");
	const config = join(dotGit, "config");
	const original = join(root, "original-config");
	const malicious = join(root, "malicious-config");
	const marker = join(root, "executed");
	writeFileSync(malicious, `[filter "test"]\n\tclean = touch ${marker}; cat\n`);
	renameSync(config, original);
	symlinkSync(original, config);
	assert.throws(proof, reason("git-unsafe"));
	const unused = join(root, "unused-link");
	renameSync(config, unused);
	renameSync(original, config);
	appendFileSync(config, `[include]\n\tpath = ${malicious}\n`);
	writeFileSync(join(folder.code, ".gitattributes"), "*.txt filter=test\n");
	writeFileSync(join(folder.code, "tracked.txt"), "would trigger a clean filter\n");
	assert.throws(proof, reason("git-unsafe"));
	assert.equal(existsSync(marker), false);
});

test("advertisement uses the host URL instead of trusting the checkout's origin", () => {
	const { bare, folder, host, proof } = fixture();
	git(folder.code, "config", "remote.origin.url", join(bare, "does-not-exist"));
	assert.match(proof({ ...host, cloneUrl: pathToFileURL(bare).href }), /^[0-9a-f]{64}$/);
});

test("checkout metadata that hands Git another repository or object store is unsafe", () => {
	const { bare, folder, proof } = fixture();
	const dotGit = join(folder.code, ".git");
	const alternates = join(dotGit, "objects", "info", "alternates");
	writeFileSync(alternates, `${join(bare, "objects")}\n`);
	assert.throws(proof, reason("git-unsafe"));
	renameSync(alternates, join(folder.work, "alternates"));
	const moved = join(folder.work, "moved-git");
	renameSync(dotGit, moved);
	writeFileSync(dotGit, `gitdir: ${moved}\n`);
	assert.throws(proof, reason("git-unsafe"));
});

test("an advertisement that exceeds the evidence limit does not qualify", () => {
	const { head, host, proof } = fixture();
	const overwhelmed: Exec = (call) => {
		if (!call.argv.includes("ls-remote")) {
			return gitExec(call);
		}
		const stdout = Array.from({ length: 4097 }, (_, i) => `${head}\trefs/heads/ref-${i}\n`).join("");
		return { status: 0, stdout, stderr: "" };
	};
	assert.throws(() => proof({ ...host, git: overwhelmed }), reason("inventory-limit"));
});

test("stashes are unsafe even when their commits exist in the remote", () => {
	const { folder, proof } = fixture();
	writeFileSync(join(folder.code, "tracked.txt"), "stashed\n");
	git(folder.code, "stash", "push", "--quiet");
	git(folder.code, "push", "--quiet", "origin", "refs/stash:refs/heads/stashed");
	assert.throws(proof, reason("git-unsafe"));
});

test("a remote failure or a checkout change during remote observation blocks the proof", () => {
	const { bare, folder, host, proof } = fixture();
	assert.throws(() => proof({ ...host, cloneUrl: join(bare, "missing.git") }), reason("remote"));
	const swapped: Exec = (call) => {
		if (call.argv.includes("ls-remote")) {
			appendFileSync(join(folder.code, ".git", "config"), "# changed\n");
		}
		return gitExec(call);
	};
	assert.throws(() => proof({ ...host, git: swapped }), reason("changed"));
});

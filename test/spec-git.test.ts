import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Exec, execOf } from "../host/exec.ts";
import { containsTicket, integrateTicket } from "../host/spec-git.ts";
import { prepareWorkspace } from "../host/workspace.ts";
import { hostWorld } from "./host-world.ts";
import { pushCommit } from "./project-repository.ts";

const git = execOf("git");
const PARENT = 10;
const PARENT_BRANCH = "run/10";
const IDENTITY = { name: "Builder", email: "builder@example.com" };

function specWorld() {
	const world = hostWorld();
	const source = { git, cloneUrl: world.bare, localCopy: undefined };
	const child = (issue: number, name: string, repairConflicts = false) => {
		const code = join(world.base, name);
		return { code, ...prepareWorkspace(source, code, `run/${issue}`, IDENTITY, PARENT, { repairConflicts }) };
	};
	const commit = (code: string, file: string, text: string) => {
		writeFileSync(join(code, file), text);
		world.gitIn(code, "add", file);
		world.gitIn(code, "commit", "-qm", `Change ${file}`);
		return world.gitIn(code, "rev-parse", "HEAD");
	};
	return { ...world, child, commit };
}

test("a child starts from the parent if integrated work exists and trusts the current default separately", () => {
	const world = specWorld();
	const first = world.child(11, "first");
	assert.equal(first.head, first.base);
	assert.equal(first.base, world.gitIn(world.bare, "rev-parse", "main"));
	const ticket = world.commit(first.code, "ticket.txt", "first ticket\n");
	assert.equal(integrateTicket(git, first.code, PARENT, ticket, first.base), ticket);
	const nextDefault = pushCommit(world.bare, { "default-only.txt": "new on main\n" });
	const next = world.child(12, "next");
	assert.equal(next.base, nextDefault);
	assert.equal(next.head, ticket);
	assert.equal(next.branchExisted, false);
	assert.equal(world.gitIn(next.code, "branch", "--show-current"), "run/12");
	assert.equal(readFileSync(join(next.code, "ticket.txt"), "utf8"), "first ticket\n");
	assert.equal(existsSync(join(next.code, "default-only.txt")), false);
	assert.equal(existsSync(join(first.code, "default-only.txt")), false);
});

test("a resumed child incorporates new parent work without moving the remote child branch", () => {
	const world = specWorld();
	const first = world.child(11, "first");
	const sibling = world.child(12, "sibling");
	const own = world.commit(first.code, "own.txt", "resumed work\n");
	world.gitIn(first.code, "push", "-q", "origin", first.branch);
	const other = world.commit(sibling.code, "other.txt", "parent work\n");
	integrateTicket(git, sibling.code, PARENT, other, sibling.base);
	const resumed = world.child(11, "resumed");
	assert.equal(resumed.branchExisted, true);
	assert.equal(resumed.remoteHeads.get(first.branch), own);
	assert.equal(world.gitIn(resumed.code, "rev-parse", "HEAD"), resumed.head);
	assert.equal(world.gitIn(resumed.code, "status", "--porcelain"), "");
	assert.equal(containsTicket(git, resumed.code, resumed.head, own), true);
	assert.equal(containsTicket(git, resumed.code, resumed.head, other), true);
	assert.equal(world.gitIn(world.bare, "rev-parse", first.branch), own);
	assert.equal(readFileSync(join(resumed.code, "own.txt"), "utf8"), "resumed work\n");
	assert.equal(readFileSync(join(resumed.code, "other.txt"), "utf8"), "parent work\n");
});

test("a lost creation lease integrates both independent tickets and a retry leaves their history unchanged", () => {
	const world = specWorld();
	const left = world.child(11, "left");
	const right = world.child(12, "right");
	const a = world.commit(left.code, "left.txt", "left ticket\n");
	const b = world.commit(right.code, "right.txt", "right ticket\n");
	writeFileSync(join(right.code, "right.txt"), "local edits after the ticket commit\n");
	const hooks = join(right.code, ".git", "hooks");
	for (const hook of ["pre-push", "post-checkout", "post-merge"]) {
		writeFileSync(join(hooks, hook), `#!/bin/sh\ntouch '${join(right.code, "hook-ran")}'\nexit 1\n`, { mode: 0o755 });
	}
	world.gitIn(right.code, "config", "core.hooksPath", hooks);
	let won: string | undefined;
	const racing: Exec = (call) => {
		if (won === undefined && call.argv.includes("push")) {
			won = integrateTicket(git, left.code, PARENT, a, left.base);
		}
		return git(call);
	};
	const integrated = integrateTicket(racing, right.code, PARENT, b, right.base);
	assert.equal(won, a);
	assert.equal(world.gitIn(world.bare, "rev-parse", PARENT_BRANCH), integrated);
	assert.equal(containsTicket(git, right.code, integrated, a), true);
	assert.equal(containsTicket(git, right.code, integrated, b), true);
	assert.equal(containsTicket(git, right.code, a, b), false);
	assert.equal(world.gitIn(world.bare, "show", `${PARENT_BRANCH}:left.txt`), "left ticket");
	assert.equal(world.gitIn(world.bare, "show", `${PARENT_BRANCH}:right.txt`), "right ticket");
	assert.equal(world.gitIn(right.code, "rev-parse", "HEAD"), b);
	assert.equal(readFileSync(join(right.code, "right.txt"), "utf8"), "local edits after the ticket commit\n");
	assert.equal(existsSync(join(right.code, "hook-ran")), false);
	assert.equal(integrateTicket(git, left.code, PARENT, a, left.base), integrated);
	assert.equal(world.gitIn(world.bare, "rev-parse", PARENT_BRANCH), integrated);
});

test("a push that reaches the parent still counts when the client loses its acknowledgement", () => {
	const world = specWorld();
	const child = world.child(11, "child");
	const ticket = world.commit(child.code, "work.txt", "ticket work\n");
	const losesAcknowledgement: Exec = (call) => {
		const answer = git(call);
		return call.argv.includes("push") && answer.status === 0
			? { status: 1, stdout: "", stderr: "connection lost" }
			: answer;
	};
	assert.equal(integrateTicket(losesAcknowledgement, child.code, PARENT, ticket, child.base), ticket);
	assert.equal(world.gitIn(world.bare, "rev-parse", PARENT_BRANCH), ticket);
	assert.equal(integrateTicket(git, child.code, PARENT, ticket, child.base), ticket);
});

test("conflicting tickets leave the integrated branch intact and prevent an unsafe resume", () => {
	const world = specWorld();
	const left = world.child(11, "left");
	const right = world.child(12, "right");
	const a = world.commit(left.code, "README.md", "the integrated version\n");
	const b = world.commit(right.code, "README.md", "the incompatible version\n");
	world.gitIn(right.code, "push", "-q", "origin", right.branch);
	integrateTicket(git, left.code, PARENT, a, left.base);
	assert.throws(() => integrateTicket(git, right.code, PARENT, b, right.base), /merge conflict[\s\S]*README\.md/);
	assert.throws(() => world.child(12, "resumed"), /merge conflict[\s\S]*README\.md/);
	assert.equal(world.gitIn(world.bare, "rev-parse", PARENT_BRANCH), a);
	assert.equal(world.gitIn(world.bare, "rev-parse", right.branch), b);
	assert.equal(world.gitIn(right.code, "status", "--porcelain"), "");
	assert.equal(readFileSync(join(right.code, "README.md"), "utf8"), "the incompatible version\n");
	assert.equal(existsSync(join(world.base, "resumed", "README.md")), false);
	const repair = world.child(12, "repair", true);
	assert.equal(repair.head, b);
	assert.deepEqual(repair.repair, { ticketHead: b, draftHead: a, paths: ["README.md"] });
	assert.equal(world.gitIn(repair.code, "branch", "--show-current"), right.branch);
	assert.equal(world.gitIn(repair.code, "rev-parse", "HEAD"), b);
	assert.equal(world.gitIn(repair.code, "rev-parse", "MERGE_HEAD"), a);
	assert.equal(world.gitIn(repair.code, "show", ":2:README.md"), "the incompatible version");
	assert.equal(world.gitIn(repair.code, "show", ":3:README.md"), "the integrated version");
	const resolved = world.commit(repair.code, "README.md", "resolved together\n");
	assert.equal(world.gitIn(repair.code, "show", "-s", "--format=%P", resolved), `${b} ${a}`);
	assert.equal(world.gitIn(world.bare, "rev-parse", PARENT_BRANCH), a);
	assert.equal(world.gitIn(world.bare, "rev-parse", right.branch), b);
	world.gitIn(repair.code, "push", "-q", "origin", right.branch);
	const resumed = world.child(12, "resolved", true);
	assert.equal(resumed.head, resolved);
	assert.equal(resumed.repair, undefined);
	assert.equal(world.gitIn(resumed.code, "status", "--porcelain"), "");
	assert.equal(integrateTicket(git, resumed.code, PARENT, resolved, resumed.base), resolved);
});

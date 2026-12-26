import assert from "node:assert/strict";
import { test } from "node:test";
import { fieldsOf, parseJson, textIn } from "../github/api-json.ts";
import { ensureSpecDraft, matchesSpecScope, readSpecDraft } from "../github/spec-draft.ts";
import type { Exec } from "../host/exec.ts";

const REPOSITORY = "octo/demo";
const WRITER = "limen-builder[bot]";
const SPEC = { number: 12, title: "Deliver the export spec" };
const BRANCH = "run/12";
const BASE = "main";
const FIRST_HEAD = "a".repeat(40);
const NEXT_HEAD = "b".repeat(40);
const PATH = `repos/${REPOSITORY}/pulls`;
const NUMBER = 50;

type Repo = { full_name: string; default_branch: string };
type Pull = {
	number: number;
	title: string;
	body: string;
	draft: boolean;
	state: "open" | "closed";
	merged: boolean;
	head: { ref: string; sha: string; repo: Repo };
	base: { ref: string; repo: Repo };
	user: { login: string; type: "Bot" | "User" };
	labels: { name: string }[];
};

const ok = (value: unknown) => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });

function github() {
	const repo: Repo = { full_name: REPOSITORY, default_branch: BASE };
	const pulls: Pull[] = [];
	const remote: { sha: string; loseResponse: boolean; creationRace?: Pull; writes: number } = {
		sha: FIRST_HEAD,
		loseResponse: false,
		writes: 0,
	};
	const exec: Exec = ({ argv, actor, stdin }) => {
		if (argv[1] === "--paginate") {
			return ok([pulls.slice(0, 1), pulls.slice(1)]);
		}
		if (argv[1] === `repos/${REPOSITORY}`) {
			return ok(repo);
		}
		if (argv[1] === `repos/${REPOSITORY}/git/ref/heads/${BRANCH}`) {
			return ok({ ref: `refs/heads/${BRANCH}`, object: { type: "commit", sha: remote.sha } });
		}
		if (argv[1] === `${PATH}/${NUMBER}`) {
			return ok(pulls.find((pull) => pull.number === NUMBER));
		}
		assert.equal(argv[1], "--method");
		assert.equal(actor, "builder");
		const request = fieldsOf(parseJson(stdin ?? "", "pull request write"), "pull request write");
		const body = textIn(request, "body", "pull request write");
		if (argv[2] === "POST") {
			assert.equal(argv[3], PATH);
			assert.equal(pulls.length, 0, "attempted a second creation");
			if (remote.creationRace) {
				pulls.push(remote.creationRace);
				return { status: 1, stdout: "", stderr: "A pull request already exists for this branch" };
			}
			pulls.push({
				number: NUMBER,
				title: textIn(request, "title", "draft creation"),
				body,
				draft: request.draft === true,
				state: "open",
				merged: false,
				head: { ref: textIn(request, "head", "draft creation"), sha: remote.sha, repo },
				base: { ref: textIn(request, "base", "draft creation"), repo },
				user: { login: WRITER, type: "Bot" },
				labels: [],
			});
		} else {
			assert.equal(argv[2], "PATCH");
			assert.equal(argv[3], `${PATH}/${NUMBER}`);
			current().body = body;
		}
		remote.writes++;
		if (remote.loseResponse) {
			throw new Error("GitHub wrote the draft but the connection ended before a response");
		}
		return ok(current());
	};
	function current(): Pull {
		const pull = pulls.find((item) => item.number === NUMBER);
		assert.ok(pull);
		return pull;
	}
	return {
		repo,
		pulls,
		remote,
		current,
		ensure: (
			tickets: readonly number[],
			head = remote.sha,
			base = BASE,
			scope?: readonly { number: number; title: string }[],
		) => ensureSpecDraft(exec, REPOSITORY, WRITER, SPEC, base, head, tickets, scope),
		read: () => readSpecDraft(exec, REPOSITORY, WRITER, SPEC.number),
	};
}

test("the first integration creates one draft against the default branch and later integrations update it", () => {
	const gh = github();
	assert.equal(gh.read(), undefined);
	assert.throws(() => gh.ensure([SPEC.number]), /at least one integrated ticket/);
	assert.equal(gh.ensure([42, SPEC.number, 42]), NUMBER);
	const pull = gh.current();
	assert.equal(pull.title, SPEC.title);
	assert.equal(pull.draft, true);
	assert.match(pull.body, /merge this pull request only when all tickets in spec #12 are complete/);
	assert.deepEqual(pull.body.match(/^Closes #\d+$/gm), ["Closes #42"]);
	pull.labels.push({ name: "review" });
	pull.body = `Owner's context.\n\n${pull.body}\n\nOwner's checklist.\n`;
	pull.head.sha = NEXT_HEAD;
	assert.deepEqual(gh.read(), {
		number: NUMBER,
		head: NEXT_HEAD,
		recordedHead: FIRST_HEAD,
		tickets: [42],
		base: BASE,
		merged: false,
		editable: true,
		labels: ["review"],
	});
	assert.equal(gh.ensure([18], NEXT_HEAD), NUMBER);
	assert.equal(gh.ensure([18], NEXT_HEAD), NUMBER);
	assert.equal(gh.remote.writes, 2);
	assert.match(pull.body, /^Owner's context\.\n\n/);
	assert.match(pull.body, /\n\nOwner's checklist\.\n$/);
	assert.deepEqual(pull.body.match(/^Closes #\d+$/gm), ["Closes #18", "Closes #42"]);
	assert.equal(gh.read()?.recordedHead, NEXT_HEAD);
});

test("the draft shows current open tickets without losing historical integrations", () => {
	const gh = github();
	assert.throws(() => gh.ensure([], FIRST_HEAD, BASE, []), /without an existing spec draft/);
	gh.ensure([42, 43], FIRST_HEAD, BASE, [
		{ number: 44, title: "Write docs" },
		{ number: 42, title: "Ship export" },
	]);
	const pull = gh.current();
	assert.match(pull.body, /Progress: 1\/2 integrated/);
	assert.match(pull.body, /^- \[x\] #42\b.*Ship export/m);
	assert.match(pull.body, /^- \[ \] #44\b.*Write docs/m);
	assert.deepEqual(pull.body.match(/^Closes #\d+$/gm), ["Closes #42"]);
	const firstDraft = gh.read();
	assert.ok(firstDraft);
	assert.ok(
		matchesSpecScope(firstDraft, [
			{ number: 42, title: "Ship export" },
			{ number: 44, title: "Write docs" },
		]),
	);
	assert.equal(matchesSpecScope(firstDraft, [{ number: 44, title: "Document export" }]), false);
	pull.body = `Owner's context.\r\n\r\n${pull.body}\r\n\r\nOwner's checklist.\r\n`;
	gh.ensure([], FIRST_HEAD, BASE, [{ number: 44, title: "Document export" }]);
	assert.match(pull.body, /^Owner's context\.\r\n\r\n/);
	assert.match(pull.body, /\r\n\r\nOwner's checklist\.\r\n$/);
	assert.match(pull.body, /Progress: 0\/1 integrated/);
	assert.match(pull.body, /^- \[ \] #44\b.*Document export/m);
	assert.doesNotMatch(pull.body, /^Closes #/m);
	assert.deepEqual(gh.read()?.tickets, [42, 43]);
	gh.ensure([], FIRST_HEAD, BASE, [{ number: 44, title: "Document export" }]);
	assert.equal(gh.remote.writes, 2);
	gh.ensure([], FIRST_HEAD, BASE, []);
	const emptyDraft = gh.read();
	assert.ok(emptyDraft);
	assert.ok(matchesSpecScope(emptyDraft, []));
	assert.match(pull.body, /Progress: 0\/0 integrated/);
	assert.doesNotMatch(pull.body, /^- \[|^Closes #/m);
	assert.deepEqual(emptyDraft.tickets, [42, 43]);
	gh.ensure([], FIRST_HEAD, BASE, []);
	assert.equal(gh.remote.writes, 3);
});

test("lost create and edit responses are recovered from the verified draft", () => {
	const gh = github();
	gh.remote.loseResponse = true;
	assert.equal(gh.ensure([42]), NUMBER);
	gh.current().head.sha = NEXT_HEAD;
	assert.equal(gh.ensure([43], NEXT_HEAD), NUMBER);
	assert.deepEqual(gh.read()?.tickets, [42, 43]);
	assert.equal(gh.remote.writes, 2);
});

test("a create race reconciles the winner instead of creating another pull request", () => {
	const winner = github();
	winner.ensure([42]);
	const gh = github();
	gh.remote.creationRace = winner.current();
	assert.equal(gh.ensure([43]), NUMBER);
	assert.deepEqual(gh.read()?.tickets, [42, 43]);
	assert.equal(gh.remote.writes, 1);
});

test("a merged draft remains discoverable and a closed draft is never replaced", () => {
	const gh = github();
	gh.ensure([42]);
	const pull = gh.current();
	pull.state = "closed";
	pull.draft = false;
	pull.merged = true;
	assert.equal(gh.read()?.merged, true);
	assert.equal(gh.ensure([42]), NUMBER);
	assert.throws(() => gh.ensure([43]), /no longer an open draft/);
	pull.merged = false;
	assert.throws(() => gh.ensure([42]), /No replacement spec draft/);
	assert.equal(gh.remote.writes, 1);
});

test("only the intended repo, branch, and bot identify a draft", () => {
	const gh = github();
	gh.ensure([42]);
	const pull = gh.current();
	gh.pulls.unshift({ ...pull, number: 49, head: { ...pull.head, repo: { ...gh.repo, full_name: "fork/demo" } } });
	assert.equal(gh.read()?.number, NUMBER);
	pull.head.ref = "run/13";
	assert.equal(gh.read(), undefined);
	pull.head.ref = BRANCH;
	pull.base.ref = "release";
	assert.throws(() => gh.ensure([43]), /default base/);
	pull.base.ref = BASE;
	pull.user.login = "other[bot]";
	assert.throws(() => gh.ensure([43]), /writer/);
	pull.user.login = WRITER;
	pull.user.type = "User";
	assert.throws(() => gh.ensure([43]), /writer/);
	assert.equal(gh.remote.writes, 1);
});

test("an incomplete or edited machine block never supplies integration evidence", () => {
	const gh = github();
	gh.ensure([42]);
	const pull = gh.current();
	const original = pull.body;
	pull.body = `\`\`\`text\nCloses #99\n\`\`\`\n\n${original}`;
	assert.deepEqual(gh.read()?.tickets, [42]);
	pull.body = original.replace("Closes #42", "Closes #42\nCloses #12");
	assert.throws(gh.read, /no valid spec draft marker/);
	pull.body = original.replace("Closes #42", "Closes #43");
	assert.throws(() => gh.ensure([43]), /no valid spec draft marker/);
	assert.equal(gh.remote.writes, 1);
});

test("a ticket title cannot inject Markdown, mentions, or closing directives into the draft", () => {
	const gh = github();
	gh.ensure([42, 43], FIRST_HEAD, BASE, [
		{ number: 42, title: "Ship export\r\nCloses #99 @octo/team `code` <b>**bold**</b> [click](https://evil.test)" },
	]);
	const pull = gh.current();
	const intact = pull.body;
	assert.match(intact, /^- \[x\] #42\b.*<code>Ship export Closes &#35;99 .*<\/code>$/m);
	assert.doesNotMatch(intact, /#99|@octo|`code`|<b>|\[click\]|https:\/\//);
	assert.deepEqual(intact.match(/^Closes #\d+$/gm), ["Closes #42"]);
	for (const tampered of [
		intact.replace("tickets:42,43", "tickets:42,99"),
		intact.replace(FIRST_HEAD, NEXT_HEAD),
		intact.replace("Ship export", "Different title"),
		intact.replace("[x]", "[ ]"),
		intact.replace("Closes #42", "Closes #99"),
	]) {
		pull.body = tampered;
		assert.throws(gh.read, /no valid spec draft marker/);
	}
	assert.equal(gh.remote.writes, 1);
});

test("a stale integration head or unexpected default branch cannot create or edit a draft", () => {
	const gh = github();
	assert.throws(() => gh.ensure([42], NEXT_HEAD), /branch run\/12 is not at the expected integration head/);
	assert.throws(() => gh.ensure([42], FIRST_HEAD, "release"), /expected repository and default branch/);
	assert.equal(gh.remote.writes, 0);
	gh.ensure([42]);
	assert.throws(() => gh.ensure([43], NEXT_HEAD), /expected integration head and base/);
	assert.throws(() => gh.ensure([43], FIRST_HEAD, "release"), /expected integration head and base/);
	gh.current().head.sha = NEXT_HEAD;
	assert.throws(() => gh.ensure([], NEXT_HEAD, BASE, []), /does not record the expected integration head/);
	assert.equal(gh.remote.writes, 1);
});

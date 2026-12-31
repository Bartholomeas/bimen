import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { storeApp } from "../apps/config.ts";
import { dispatch } from "../bin/dispatch.ts";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import type { Call, Exec } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { dutyPlacesOf } from "../machine/duty-journal.ts";
import { limenWorld } from "./limen-world.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

const ENDPOINT = "https://duty.example.invalid";
const TOKEN = "fake-owner-login";
const REPOSITORY = "team/ink";
const ISSUE = 7;
export const OWNER_ID = 1;
const FAILED = { status: 1, stdout: "", stderr: "HTTP 502" };
const START = Date.parse("2026-12-14T12:00:00Z");

type Person = "builder[bot]" | "person";
type Comment = {
	id: number;
	created_at: string;
	user: { login: string; type: string };
	body: string;
	edited?: boolean;
};

export const answerOf = (text: string) => ({
	choice: "answer",
	text,
	reason: "The request leaves this open.",
	touches: [],
});

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });

function clockFrom(start: number) {
	let time = start;
	return {
		now: () => time,
		text: () => new Date(time).toISOString().replace(".000Z", "Z"),
		minute: () => {
			time += 60_000;
		},
	};
}
type Clock = ReturnType<typeof clockFrom>;

function issueOnGitHub(body: string, clock: Clock) {
	const comments: Comment[] = [];
	const issue = { state: "open", labels: ["needs-owner"] };
	const seen = () => ({
		id: 50,
		number: ISSUE,
		repository_url: `${ENDPOINT}/repos/${REPOSITORY}`,
		state: issue.state,
		updated_at: clock.text(),
		created_at: "2026-12-14T11:00:00Z",
		labels: issue.labels.map((name) => ({ name })),
		comments: comments.length,
		title: "A page",
		body,
	});

	function read(path: string): unknown {
		const open = issue.state === "open" ? [seen()] : [];
		const waiting = open.filter(({ labels }) => labels.some(({ name }) => name === "needs-owner"));
		const written = comments.map((one) => ({
			...one,
			issue_url: `${ENDPOINT}/repos/${REPOSITORY}/issues/${ISSUE}`,
		}));
		const repo = `repos/${REPOSITORY}`;
		const pages: Record<string, unknown> = {
			user: { id: 1, login: "person", type: "User" },
			[repo]: { id: 100, full_name: REPOSITORY, has_issues: true },
			[`${repo}/issues?state=open&per_page=100`]: [open],
			[`${repo}/issues?labels=needs-owner&state=open&per_page=100`]: [waiting],
			"repos/team/other/issues?labels=needs-owner&state=open&per_page=100": [[]],
			[`${repo}/git/matching-refs/limen?per_page=100`]: [[]],
			[`${repo}/issues/${ISSUE}/comments`]: [written],
			[`${repo}/issues/${ISSUE}/comments?per_page=100`]: [written],
			[`${repo}/issues/${ISSUE}/timeline?per_page=100`]: [[]],
			[`${repo}/collaborators/person/permission`]: { permission: "write" },
		};
		return pages[path] ?? assert.fail(`an unknown read: ${path}`);
	}

	function readByGraphql() {
		const nodes = comments.map((one) => ({
			fullDatabaseId: String(one.id),
			body: one.body,
			createdAt: one.created_at,
			lastEditedAt: one.edited ? clock.text() : null,
			editor: one.edited ? { __typename: "User" } : null,
			author: {
				__typename: one.user.type,
				login: one.user.login.replace("[bot]", ""),
				...(one.user.type === "User" ? { databaseId: OWNER_ID } : {}),
			},
		}));
		const page = { totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes };
		const repository = {
			nameWithOwner: REPOSITORY,
			databaseId: 100,
			defaultBranchRef: { name: "main" },
			issue: { number: ISSUE, comments: page },
		};
		return { data: { repository } };
	}
	return { comments, issue, read, readByGraphql };
}

function fakeGitHub(body: string, clock: Clock) {
	const { comments, issue, read, readByGraphql } = issueOnGitHub(body, clock);
	const posts: string[] = [];
	const failing = new Set<string>();

	function say(login: Person, text: string, id = 100 + comments.length): number {
		const type = login === "person" ? "User" : "Bot";
		comments.push({ id, created_at: clock.text(), user: { login, type }, body: text });
		return id;
	}
	const ask = (text = "Which color?", more = "") =>
		say("builder[bot]", `${text}\n${more}${LINE_OF_A_QUESTION_TO_THE_OWNER}`);

	function post(text: string) {
		if (failing.has("post")) {
			return FAILED;
		}
		posts.push(text);
		const html_url = `https://github.com/${REPOSITORY}/issues/${ISSUE}#issuecomment-${say("person", text)}`;
		return failing.has("answer to the post") ? FAILED : ok(JSON.stringify({ html_url }));
	}

	function gh({ argv, stdin, environment }: Call) {
		assert.equal(environment?.GH_TOKEN, TOKEN);
		if (argv.includes("POST")) {
			return post(JSON.parse(stdin ?? "").body);
		}
		if (argv.includes("graphql")) {
			return ok(JSON.stringify(readByGraphql()));
		}
		const path = argv.find((word) => word === "user" || word.startsWith("repos/")) ?? "";
		return failing.has(path) ? FAILED : ok(JSON.stringify(read(path)));
	}
	return { comments, issue, posts, failing, say, ask, gh };
}

function fakeServices() {
	const services = { on: false, calls: [] as string[] };
	function launchctl({ argv }: Call) {
		services.calls.push(argv.join(" "));
		if (argv[0] === "print") {
			return services.on ? ok() : { status: 113, stdout: "", stderr: "Could not find service" };
		}
		services.on = argv[0] === "bootstrap";
		return ok();
	}
	return { services, launchctl };
}

function fakeAgent() {
	const asked: string[] = [];
	let verdict: (folder: string) => unknown = () => assert.fail("no decision is expected");
	function agent({ argv }: Call) {
		const folder = argv[0] ?? assert.fail("the agent gets a folder");
		asked.push(folder);
		const value = verdict(folder);
		if (value !== undefined) {
			writeFileSync(join(folder, "verdict.json"), typeof value === "string" ? value : JSON.stringify(value));
		}
		return ok();
	}
	const decides = (next: (folder: string) => unknown) => {
		verdict = next;
	};
	return { asked, agent, decides };
}

function installedLimen(config: object) {
	const { parts } = limenWorld();
	const home = realpathSync(parts.watch.home);
	const { configFile, appsFile } = limenPlacesOf({ home, environment: {} });
	mkdirSync(dirname(configFile), { recursive: true });
	writeFileSync(configFile, JSON.stringify({ repositories: [REPOSITORY], ...config }));
	storeApp(appsFile, { role: "builder", id: 5, slug: "builder", name: "builder" });
	return { parts, home, places: dutyPlacesOf({ home, environment: {} }) };
}

export function dutyWorld(body = "Build the page.", config = {}) {
	const { parts, home, places } = installedLimen(config);
	const clock = clockFrom(START);
	const { gh, ...github } = fakeGitHub(body, clock);
	const { services, launchctl } = fakeServices();
	const { asked, agent, decides } = fakeAgent();
	const programs: Record<string, Exec> = { gh, launchctl, [places.agent]: agent };
	const program = (binary: string): Exec => programs[binary] ?? (() => assert.fail(`no ${binary} here`));

	async function bimen(...args: readonly string[]) {
		const script = scriptedTerminal({ columns: 4000 });
		const code = await dispatch(["watch", ...args], {
			...parts,
			terminal: script.terminal,
			machine: { ...parts.machine, program },
			watch: { ...parts.watch, api: ENDPOINT, environment: { GH_TOKEN: TOKEN }, home, now: clock.now },
		});
		return { code, shown: script.shown() };
	}
	async function status() {
		const { code, shown } = await bimen("duty-status", "--json");
		assert.equal(code, 0, shown);
		return JSON.parse(shown);
	}
	const tick = () => {
		clock.minute();
		return bimen("duty-tick");
	};
	return { ...github, home, places, services, asked, decides, minute: clock.minute, bimen, status, tick };
}

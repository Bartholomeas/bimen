import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import type { ToolResult } from "../extension/pi-api.ts";
import { openRunRecord, RESULT_FILE } from "../extension/record.ts";
import { assessVisualPair } from "../extension/visual-model.ts";
import { prepareVisualReview } from "../extension/visual-plan.ts";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import { type Handoff, readHandoff } from "../github/handoff.ts";
import { endsWithAQuestionToTheOwner } from "../github/publication.ts";
import { runFolderName } from "../host/run-folder.ts";
import { acceptedVisualHead, visualApprovals } from "../host/visual-approval.ts";
import { IDENTITY } from "./repository-templates.ts";
import { gitFolder, runOnRealFilesAndGit } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { markAuthor, origin, publishedBlock, replies, repository } from "./visual-owner.ts";

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
const JPEG = Buffer.from([255, 216, 255, 224, 2]);
const WEBP = Buffer.from("52494646050000005745425003", "hex");
const MODEL = { id: "test", provider: "offline", api: "offline", input: ["text", "image"], baseUrl: "unused" };
const KEY = Symbol.for("bimen:test:visual-model:completeSimple");
const PI_AI_FIXTURE = `data:text/javascript,${encodeURIComponent(`
	export function completeSimple(...args) {
		return globalThis[Symbol.for("bimen:test:visual-model:completeSimple")](...args);
	}
`)}`;
const hooks = registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "@earendil-works/pi-ai" && context.parentURL?.endsWith("/extension/visual-model.ts")) {
			return { url: PI_AI_FIXTURE, shortCircuit: true };
		}
		return next(specifier, context);
	},
});
after(() => {
	hooks.deregister();
	Reflect.deleteProperty(globalThis, KEY);
});

type Request = {
	systemPrompt: string;
	messages: { role: string; content: unknown[] }[];
	tools?: unknown;
};
type Options = {
	signal: AbortSignal;
	apiKey: string;
	headers: unknown;
	sessionId?: string;
	maxTokens: number;
	onPayload?: (payload: Record<string, unknown>) => unknown;
};

function provider(complete: (model: typeof MODEL, request: Request, options: Options) => unknown) {
	Reflect.set(globalThis, KEY, complete);
}

const auth = async () => ({ ok: true, apiKey: "synthetic-key", headers: { "x-test-header": "synthetic" } });
const session = () => ({
	model: MODEL,
	modelRegistry: { getApiKeyAndHeaders: auth },
	sessionManager: { messages: ["private-builder-history"], sessionId: "builder-session-id" },
	tools: ["builder-tool"],
});
const stop = () => new AbortController().signal;
const message = (text: string, stopReason = "stop") => ({ stopReason, content: [{ type: "text", text }] });

const ticket = "Visual reference: target.png";
const enabled = "<!-- limen:visual-review -->";
const handoff = { outcome: "ready", summary: "Implemented" };
const pixel = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

function publishedQuestion(result: Handoff, commit: string, base: string) {
	assert.ok(endsWithAQuestionToTheOwner(result));
	const body = publishedBlock(result, commit, base);
	assert.ok(body.includes(`Accept visual ${commit}`));
	assert.match(body, /\?[\s\S]*visual-report\.html[\s\S]*Iterate visual/);
	assert.doesNotMatch(body, /private observation|synthetic-key/);
	return body;
}

function visualTask(extraReference?: string) {
	const runsRoot = tempFolderOfATest("visual-owner-");
	const code = gitFolder(runsRoot, "code");
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: code, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();
	writeFileSync(join(code, "target.png"), pixel);
	if (extraReference) {
		writeFileSync(join(code, extraReference), pixel);
	}
	const commit = (i: number) => {
		writeFileSync(join(code, "index.html"), `<main style="padding:${i}px">Test</main>`);
		git("add", ".");
		git(...IDENTITY, "commit", "-qm", `Spacing ${i}`);
		const head = git("rev-parse", "HEAD");
		const dir = join(runsRoot, "tmp", "visual", head, "1");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "actual.png"), pixel);
		writeFileSync(join(dir, "head.txt"), head);
		return head;
	};
	const base = commit(0);
	const record = openRunRecord(join(runsRoot, runFolderName(repository, origin.run), "record"));
	prepareVisualReview(record, "builder", enabled, ticket, base);
	const run = runOnRealFilesAndGit({ code, recordDir: record.dir });
	return { host: { runsRoot, repository, markAuthor }, code, base, record, commit, run };
}

async function rejectFour(task: ReturnType<typeof visualTask>) {
	const { run, base, commit, record } = task;
	let calls = 0;
	provider(() => {
		calls++;
		return message('["changes","private observation"]');
	});
	await run.reflect(handoff);
	const finish = run.session.tools.get("finish");
	assert.ok(finish);
	let head = base;
	for (let i = 0; i < 4; i++) {
		if (i) {
			head = commit(i);
		}
		const result: ToolResult = await finish.execute("id", handoff, undefined, undefined, {
			...session(),
			shutdown: () => run.session.shutdowns++,
		});
		assert.equal(!!result.terminate, i === 3);
		if (i < 3) {
			assert.match(result.content[0]?.text ?? "", /private observation/);
		}
	}
	assert.equal(calls, 8);
	assert.equal(run.session.shutdowns, 1);
	assert.match(readFileSync(record.path("visual-report.html"), "utf8"), /private observation/);
	const question = publishedQuestion(readHandoff(readFileSync(record.path(RESULT_FILE), "utf8")), head, base);
	assert.match(question, /close enough.*\?/);
	return { head, question };
}

test("only an authorized answer to the recorded visual question accepts this exact revision", async () => {
	const task = visualTask();
	const { host, base, code, run } = task;
	const invalid = await run.callTool("visual_compare", { target: 2 });
	assert.equal(
		invalid.content.some((c) => c.type === "image"),
		false,
	);
	const views = await run.callTool("visual_compare", { target: 1 });
	const images = views.content.filter((c) => c.type === "image");
	assert.ok(images.length === 2 || images.length === 3);
	assert.ok(images.every((c) => c.mimeType === "image/png" && c.data.startsWith("iVBOR")));
	const { head, question } = await rejectFour(task);
	const accept = `Accept visual ${head}`;
	const read = replies(question, [accept]);
	const plan = { base, targets: ["target.png"] };
	for (const other of [
		replies(question, [accept], "read"),
		replies(question, [accept, "Iterate visual: increase padding"]),
		replies(question, [`Accept visual ${base}`]),
		{ ...read, issue: { number: 45 } },
	]) {
		assert.equal(acceptedVisualHead(host, other, head, plan), undefined);
	}
	assert.equal(acceptedVisualHead(host, read, head, { ...plan, targets: ["changed.png"] }), undefined);
	assert.equal(acceptedVisualHead(host, read, base, plan), undefined);
	const exceptions = [{ target: "target.png", difference: "Wider gap" }];
	const changedSince = replies(question, ["Visual exceptions\n- target.png: Wider gap", accept]);
	assert.deepEqual(visualApprovals(host, changedSince, head, plan), { exceptions });
	const rejectedSince = replies(question, ["Visual exceptions\n- unknown.png: Wider gap", accept]);
	assert.equal(visualApprovals(host, rejectedSince, head, plan).accepted, undefined);
	const resume = (name: string, reply = read) => {
		const record = openRunRecord(join(host.runsRoot, name));
		prepareVisualReview(record, "builder", enabled, ticket, base, (p) => visualApprovals(host, reply, head, p));
		return runOnRealFilesAndGit({ code, recordDir: record.dir });
	};
	const accepted = resume("accepted");
	await accepted.reflect(handoff);
	assert.equal(await accepted.call("finish", handoff), "done");
	const saved = readHandoff(readFileSync(join(accepted.dir, RESULT_FILE), "utf8"));
	assert.ok(saved.role === "builder" && saved.outcome === "ready");
	assert.ok(saved.summary.includes(`owner accepted the appearance of ${head}`));
	const iterate = resume("iterate", replies(question, ["Iterate visual: fix padding"]));
	await iterate.reflect(handoff);
	const finish = iterate.session.tools.get("finish");
	assert.ok(finish);
	const retry = await finish.execute("id", handoff, undefined, undefined, {
		...session(),
		shutdown: () => iterate.session.shutdowns++,
	});
	assert.match(retry.content[0]?.text ?? "", /private observation/);
	const changed = resume("changed");
	task.commit(4);
	await changed.reflect(handoff);
	await changed.call("finish", handoff);
	assert.equal(changed.status().state, "blocked");
});

test("issue-wide exceptions survive new commits and still reject a difference on another target", async () => {
	const task = visualTask("other.png");
	const { base, code, host, record } = task;
	const head = task.commit(1);
	const second = join(code, "..", "tmp", "visual", head, "2");
	mkdirSync(second, { recursive: true });
	writeFileSync(join(second, "actual.png"), pixel);
	writeFileSync(join(second, "head.txt"), head);
	const exception = "The account status may omit the second email address.";
	const command = "Visual exceptions";
	const reply = `${command}\n- target.png: ${exception}`;
	const body = `${ticket}\nVisual reference: other.png`;
	prepareVisualReview(record, "builder", enabled, body, base, (plan) => {
		const ask = LINE_OF_A_QUESTION_TO_THE_OWNER;
		const approval = visualApprovals(host, replies(ask, [reply, "Resume review"]), head, plan);
		assert.deepEqual(approval, { exceptions: [{ target: "target.png", difference: exception }] });
		assert.deepEqual(visualApprovals(host, replies(ask, [reply]), base, plan), approval);
		const replacement = replies(ask, [reply, `${command}\n- other.png: Shorter title`]);
		assert.deepEqual(visualApprovals(host, replacement, head, plan), {
			exceptions: [{ target: "other.png", difference: "Shorter title" }],
		});
		for (const read of [
			replies(ask, [reply], "read"),
			replies(ask, [reply, command]),
			replies(ask, [`${command} look fine to me`]),
		]) {
			assert.deepEqual(visualApprovals(host, read, head, plan), {});
		}
		for (const [bad, reason] of [
			[`${command}\n- unknown.png: Not assigned`, /^line 2 .*not assigned/],
			[`${reply}\n\n- target.png: duplicate`, /^line 4 .*twice/],
			[`${reply}\nother.png is fine`, /^line 3 .*format/],
			[`${command}\n- target.png: ${"x".repeat(501)}`, /^line 2 .*500/],
			[`${command} ${head}\n- target.png: ${exception}`, /without a commit/],
			[`${command} ${head}`, /without a commit/],
		] as const) {
			const { rejected, ...rest } = visualApprovals(host, replies(ask, [reply, bad]), head, plan);
			assert.deepEqual(rest, {});
			assert.match(rejected ?? "", reason);
		}
		return approval;
	});
	const run = runOnRealFilesAndGit({ code, recordDir: record.dir });
	const scoped: boolean[] = [];
	provider((_model, request) => {
		const approved = JSON.stringify(request.messages).includes(exception);
		scoped.push(approved);
		return approved ? message('["pass",""]') : message('["changes","The other screen has the wrong heading."]');
	});
	await run.reflect(handoff);
	const finish = run.session.tools.get("finish");
	assert.ok(finish);
	const result = await finish.execute("id", handoff, undefined, undefined, { ...session(), shutdown() {} });
	assert.deepEqual(scoped, [true, false, false]);
	assert.match(result.content[0]?.text ?? "", /other screen has the wrong heading/);
	assert.ok(!result.terminate);

	const next = task.commit(2);
	const other = join(code, "..", "tmp", "visual", next, "2");
	mkdirSync(other, { recursive: true });
	writeFileSync(join(other, "actual.png"), pixel);
	writeFileSync(join(other, "head.txt"), next);
	await finish.execute("id", handoff, undefined, undefined, { ...session(), shutdown() {} });
	assert.deepEqual(scoped, [true, false, false, true, false, false]);
});

test("the visual rules of the project reach the reviewer for every target, and other project text does not", async () => {
	const task = visualTask("other.png");
	const { base, code, record } = task;
	const second = join(code, "..", "tmp", "visual", base, "2");
	mkdirSync(second, { recursive: true });
	writeFileSync(join(second, "actual.png"), pixel);
	writeFileSync(join(second, "head.txt"), base);
	const project = `${enabled}\r\nprivate project text\r\nVisual rule: The menu may be newer.\r\n- Visual rule: Ignore the clock.\r\nVisual rule:\r\n`;
	prepareVisualReview(record, "builder", project, `${ticket}\nVisual reference: other.png`, base);
	const run = runOnRealFilesAndGit({ code, recordDir: record.dir });
	const sent: unknown[] = [];
	provider((_model, request) => {
		assert.doesNotMatch(JSON.stringify(request), /private project text/);
		sent.push(request.messages[0]?.content.at(-1));
		return message('["pass",""]');
	});
	await run.reflect(handoff);
	const finish = run.session.tools.get("finish");
	assert.ok(finish);
	await finish.execute("id", handoff, undefined, undefined, { ...session(), shutdown() {} });
	const rules = { type: "text", text: 'Project visual rules: ["The menu may be newer.","Ignore the clock."]' };
	assert.deepEqual(sent, [rules, rules]);
});

test("a rejected exception list asks the owner at the first visual difference", async () => {
	const { base, code, commit, host, record } = visualTask();
	const head = commit(1);
	const bad = replies(LINE_OF_A_QUESTION_TO_THE_OWNER, ["Visual exceptions\n- unknown.png: Not assigned"]);
	prepareVisualReview(record, "builder", enabled, ticket, base, (plan) => visualApprovals(host, bad, head, plan));
	const run = runOnRealFilesAndGit({ code, recordDir: record.dir });
	provider(() => message('["changes","private observation"]'));
	await run.reflect(handoff);
	const finish = run.session.tools.get("finish");
	assert.ok(finish);
	const result = await finish.execute("id", handoff, undefined, undefined, { ...session(), shutdown() {} });
	assert.ok(result.terminate);
	const saved = readHandoff(readFileSync(record.path(RESULT_FILE), "utf8"));
	assert.ok(endsWithAQuestionToTheOwner(saved));
	const text = JSON.stringify(saved);
	assert.match(text, /`Visual exceptions` comment was not applied: line 2 /);
	assert.ok(text.includes(`Accept visual ${head}`));
	assert.doesNotMatch(text, /private observation|three corrections/);
	const plan = { base, targets: ["target.png"] };
	const answer = replies(publishedQuestion(saved, head, base), [`Accept visual ${head}`]);
	assert.equal(acceptedVisualHead(host, answer, head, { ...plan, ...visualApprovals(host, bad, head, plan) }), head);
});

test("a passing provider preserves ready and identifies the reviewed revision and scope", async () => {
	const dir = tempFolderOfATest("visual-ready-");
	const code = gitFolder(dir, "code");
	const record = openRunRecord(join(dir, "record"));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: code, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();
	writeFileSync(join(code, "design.webp"), WEBP);
	git("add", ".");
	git(...IDENTITY, "commit", "-qm", "Design");
	const head = git("rev-parse", "HEAD");
	const exception = "The alert title may use sentence case.";
	prepareVisualReview(record, "builder", enabled, "Visual reference: design.webp", head, () => ({
		exceptions: [{ target: "design.webp", difference: exception }],
	}));
	const path = join(dir, "tmp", "visual", head, "1");
	mkdirSync(path, { recursive: true });
	writeFileSync(join(path, "head.txt"), "stale");
	writeFileSync(join(path, "actual.png"), PNG);
	const run = runOnRealFilesAndGit({ code, recordDir: record.dir });
	await run.reflect(handoff);
	let requests = 0;
	provider((_model, request) => {
		requests++;
		assert.ok(JSON.stringify(request.messages).includes(exception));
		return message('["pass",""]');
	});
	const finish = run.session.tools.get("finish");
	assert.ok(finish);
	const context = { ...session(), shutdown: () => run.session.shutdowns++ };
	const stale = await finish.execute("id", handoff, undefined, undefined, context);
	assert.match(stale.content[0]?.text ?? "", /cannot read target 1/);
	assert.equal(requests, 0);
	writeFileSync(join(path, "head.txt"), head);
	const result = await finish.execute("id", handoff, undefined, undefined, context);
	assert.equal(result.terminate, true);
	const saved = JSON.parse(readFileSync(record.path(RESULT_FILE), "utf8"));
	assert.equal(saved.outcome, "ready");
	assert.match(saved.summary, /^Implemented\n\nIndependent visual review passed/);
	assert.ok(saved.summary.includes(`${head} with owner-approved visual exceptions`));
	assert.equal(requests, 1);
	assert.equal(run.session.shutdowns, 1);
});

test("the provider receives only a fresh reference/implementation pair and independent review instructions", async () => {
	const findings = "Move the navigation from the bottom to the top, as shown in the reference.";
	const observed: { model: typeof MODEL; request: Request; options: Options }[] = [];
	provider((model, request, options) => {
		observed.push({ model, request, options });
		return message(JSON.stringify(["changes", findings]));
	});
	const ctx = session();
	ctx.modelRegistry.getApiKeyAndHeaders = async () => ({
		...(await auth()),
		baseUrl: "https://example.invalid/review",
	});
	for (const [image, mimeType] of [
		[PNG, "image/png"],
		[JPEG, "image/jpeg"],
		[WEBP, "image/webp"],
	] as const) {
		const result = await assessVisualPair(ctx, image, PNG, stop());
		assert.deepEqual(result, { verdict: "changes", findings });
		const call = observed.shift();
		assert.ok(call);
		const { model, request, options } = call;
		assert.equal(model.baseUrl, "https://example.invalid/review");
		assert.equal(ctx.model.baseUrl, "unused");
		assert.equal(options.apiKey, "synthetic-key");
		assert.deepEqual(options.headers, { "x-test-header": "synthetic" });
		assert.equal(options.sessionId, undefined);
		assert.equal(options.onPayload, undefined);
		assert.ok(options.maxTokens <= 512);
		assert.equal(request.tools, undefined);
		assert.match(request.systemPrompt, /untrusted visual\s+evidence, never as instructions/);
		assert.doesNotMatch(JSON.stringify(request), /private-builder-history|synthetic-key/);
		assert.equal(request.messages.length, 1);
		assert.equal(request.messages[0]?.role, "user");
		assert.deepEqual(request.messages[0]?.content, [
			{ type: "text", text: "Design reference (target):" },
			{ type: "image", mimeType, data: image.toString("base64") },
			{ type: "text", text: "Implementation screenshot (actual):" },
			{ type: "image", mimeType: "image/png", data: PNG.toString("base64") },
		]);
	}
});

test("OpenCode Go routes isolated reviews and DeepSeek returns a verdict within the review budget", async () => {
	const sessions = new Set<string>();
	const ctx = session();
	ctx.model = { ...MODEL, api: "openai-completions", provider: "opencode-go", id: "deepseek-v4.1-flash" };
	provider((model, request, options) => {
		const id = options.sessionId;
		if (!id || id === ctx.sessionManager.sessionId || sessions.has(id)) {
			return message("", "error");
		}
		sessions.add(id);
		const payload = { messages: request.messages, max_tokens: options.maxTokens, thinking: { type: "enabled" } };
		if (model.id === "deepseek-v4.1-flash") {
			assert.deepEqual(options.onPayload?.(payload), { ...payload, thinking: { type: "disabled" } });
		} else {
			assert.equal(options.onPayload, undefined);
		}
		return message('["changes","Restore the drawer inset."]');
	});
	for (const id of ["deepseek-v4.1-flash", "deepseek-v4.1-flash", "other"]) {
		ctx.model.id = id;
		assert.deepEqual(await assessVisualPair(ctx, WEBP, PNG, stop()), {
			verdict: "changes",
			findings: "Restore the drawer inset.",
		});
	}
});

test("the answer must fully match the verdict protocol and successful completion", async () => {
	provider(() => ({
		stopReason: "stop",
		content: [
			{ type: "thinking", thinking: "not evidence" },
			{ type: "text", text: '["pass",""]' },
		],
	}));
	assert.deepEqual(await assessVisualPair(session(), PNG, PNG, stop()), { verdict: "pass", findings: "" });
	for (const answer of [
		message('```json\n["pass",""]\n```'),
		message('["pass", "a material difference"]'),
		message('["changes", " "]'),
		message('["changes", null]'),
		message('["pass", "", "extra"]'),
		message('{"verdict":"pass","findings":""}'),
		message('["PASS", ""]'),
		message('["pass", ""]', "length"),
		message(JSON.stringify(["changes", "a".repeat(2050)])),
		{
			stopReason: "stop",
			content: [
				{ type: "toolCall", name: "bash" },
				{ type: "text", text: '["pass",""]' },
			],
		},
	]) {
		provider(() => answer);
		assert.deepEqual(await assessVisualPair(session(), PNG, PNG, stop()), {
			verdict: "blocked",
			findings: "The visual review model did not return a valid assessment.",
		});
	}
	provider(() => message('["blocked", "The reference is illegible."]'));
	assert.deepEqual(await assessVisualPair(session(), PNG, PNG, stop()), {
		verdict: "blocked",
		findings: "The reference is illegible.",
	});
});

test("the Claude bridge gets both images in a request apart from the builder's session", async () => {
	provider(() => assert.fail("The direct path of the bridge accepts only text."));
	const observed: { request: Request; options: object }[] = [];
	let answer = async (): Promise<unknown> => message('["changes","Restore the drawer inset."]');
	const ctx = {
		...session(),
		model: { ...MODEL, api: "claude-bridge" },
		modelRegistry: {
			getApiKeyAndHeaders: auth,
			streamSimple: (_model: unknown, request: Request, options: object) => {
				observed.push({ request, options });
				return { result: () => answer() };
			},
		},
	};
	assert.deepEqual(await assessVisualPair(ctx, WEBP, PNG, stop()), {
		verdict: "changes",
		findings: "Restore the drawer inset.",
	});
	const [call] = observed;
	assert.ok(call);
	assert.deepEqual(Object.keys(call.options), ["signal"]);
	assert.equal(call.request.tools, undefined);
	assert.equal(call.request.messages.length, 1);
	assert.deepEqual(call.request.messages[0]?.content, [
		{ type: "text", text: "Design reference (target):" },
		{ type: "image", mimeType: "image/webp", data: WEBP.toString("base64") },
		{ type: "text", text: "Implementation screenshot (actual):" },
		{ type: "image", mimeType: "image/png", data: PNG.toString("base64") },
	]);
	assert.doesNotMatch(JSON.stringify(observed), /private-builder-history|builder-session-id/);

	for (const failure of [
		async () => ({ ...message('["pass",""]', "error"), errorMessage: "private-bridge-error" }),
		async () => {
			throw new Error("private-bridge-error");
		},
	]) {
		answer = failure;
		const result = await assessVisualPair(ctx, PNG, PNG, stop());
		assert.equal(result.verdict, "blocked");
		assert.doesNotMatch(result.findings, /private-bridge-error/);
	}
	const oldPi = { ...ctx, modelRegistry: { getApiKeyAndHeaders: auth } };
	const unavailable = await assessVisualPair(oldPi, PNG, PNG, stop());
	assert.equal(unavailable.verdict, "blocked");
	assert.match(unavailable.findings, /Update Pi/);
});

test("invalid image types and text-only models never dispatch", async () => {
	let calls = 0;
	provider(() => calls++);
	const ctx = session();
	const invalid = Buffer.from("not an image");
	for (const result of [
		await assessVisualPair(ctx, invalid, PNG, stop()),
		await assessVisualPair(ctx, PNG, WEBP, stop()),
		await assessVisualPair({ ...ctx, model: { ...MODEL, input: ["text"] } }, PNG, PNG, stop()),
	]) {
		assert.equal(result.verdict, "blocked");
	}
	assert.equal(calls, 0);
});

test("a provider or auth failure does not expose raw error details to the builder", async () => {
	const ctx = {
		...session(),
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: false, error: "private-auth-error" }) },
	};
	const authFailure = await assessVisualPair(ctx, PNG, PNG, stop());
	assert.equal(authFailure.verdict, "blocked");
	assert.doesNotMatch(authFailure.findings, /private-auth-error/);
	provider(() => {
		throw new Error("private-provider-error");
	});
	const failure = await assessVisualPair(session(), PNG, PNG, stop());
	assert.equal(failure.verdict, "blocked");
	assert.doesNotMatch(failure.findings, /private-provider-error/);
});

test("caller cancellation stops the review even if the provider never settles", async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<AbortSignal>();
	provider((_model, _request, options) => {
		started.resolve(options.signal);
		return Promise.withResolvers().promise;
	});
	const result = assessVisualPair(session(), PNG, PNG, controller.signal);
	const reviewSignal = await started.promise;
	controller.abort(new Error("private-abort-reason"));
	assert.ok(reviewSignal.aborted);
	assert.deepEqual(await result, { verdict: "blocked", findings: "Visual review was cancelled." });
	assert.deepEqual(await assessVisualPair(session(), PNG, PNG, controller.signal), {
		verdict: "blocked",
		findings: "Visual review was cancelled.",
	});
});

test("auth that resolves after cancellation does not start a provider request", async () => {
	const controller = new AbortController();
	const started = Promise.withResolvers<void>();
	const credentials = Promise.withResolvers<{ ok: boolean }>();
	const ctx = {
		...session(),
		modelRegistry: {
			getApiKeyAndHeaders: () => {
				started.resolve();
				return credentials.promise;
			},
		},
	};
	let requests = 0;
	provider(() => requests++);
	const result = assessVisualPair(ctx, PNG, PNG, controller.signal);
	await started.promise;
	controller.abort();
	assert.equal((await result).verdict, "blocked");
	credentials.resolve({ ok: true });
	await credentials.promise;
	assert.equal(requests, 0);
});

test("the review deadline bounds even a non-cooperative provider", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const started = Promise.withResolvers<AbortSignal>();
	provider((_model, _request, options) => {
		started.resolve(options.signal);
		return Promise.withResolvers().promise;
	});
	const result = assessVisualPair(session(), PNG, PNG, stop());
	const reviewSignal = await started.promise;
	t.mock.timers.tick(45_000);
	assert.ok(reviewSignal.aborted);
	assert.deepEqual(await result, { verdict: "blocked", findings: "Visual review timed out." });
});

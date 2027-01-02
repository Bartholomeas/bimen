import { readStoredApps } from "../apps/config.ts";
import { botLoginOf } from "../apps/token.ts";
import { visualTargets } from "../extension/visual-targets.ts";
import { newestQuestionAsksToMergeByHand, newestQuestionToTheOwner } from "../github/answers.ts";
import { fieldsOf, labelNamesOf, numberIn, parseJson, readPages, textIn, textOrEmpty } from "../github/api-json.ts";
import {
	type CommentOnGitHub,
	collaboratorsLookedUpOnce,
	inputKindOf,
	permissionsLookedUpOnce,
	readComments,
	timeOf,
} from "../github/comments.ts";
import { hasLabel, NEEDS_OWNER_LABEL, STOP_LABEL } from "../github/names.ts";
import { ownerComments } from "../github/owner-task.ts";
import { marksIn } from "../github/run-mark.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import type { MachineConfig } from "../host/config.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Exec, succeeded } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import { countedRunsSince } from "../loop/budget.ts";
import { INVENTORY_CHANGED } from "./decision-inbox.ts";
import { appendDecision, type CheckFailure, type Decision, dutyPlacesOf, readDecisions } from "./duty-journal.ts";
import { type AgentFacts, askTheAgent, type Question, rejectedTargetsOf } from "./duty-question.ts";
import { composedBody } from "./duty-verdict.ts";
import { inboxReport } from "./inbox-read.ts";
import { readOwnerToken, withToken } from "./read-identity.ts";
import { GH } from "./reading.ts";

type Tick = AgentFacts & {
	readonly watch: WatchParts;
	readonly gh: Exec;
	readonly owners: MachineConfig["taskOwnerIds"];
	readonly mostRunsForOneIssue: number;
};
type Change = Pick<Decision, "state"> & Partial<Decision>;

const MOST_ATTEMPTS = 2;
const MOST_ANSWERS_FOR_AN_ISSUE = 4;
const MS_IN_A_DAY = 24 * 60 * 60 * 1000;
const MOST_LETTERS_OF_A_SHOWN_QUESTION = 400;
const OPEN_STATES = ["deciding", "failed", "for-owner"];

const shownQuestion = (body: string) =>
	withoutSecrets(body.replace(/<!--[\s\S]*?-->/g, "").trim()).slice(0, MOST_LETTERS_OF_A_SHOWN_QUESTION);

export function postAnswer(gh: Exec, repository: string, issue: number, body: string) {
	const argv = ["api", "--method", "POST", `repos/${repository}/issues/${issue}/comments`, "--input", "-"];
	const what = "the answer to a question";
	const answer = succeeded(gh({ argv, stdin: JSON.stringify({ body }) }), what);
	return textIn(fieldsOf(parseJson(answer, what), what), "html_url", what);
}

const linkOf = (repository: string, issue: number, comment: number) =>
	`https://github.com/${repository}/issues/${issue}#issuecomment-${comment}`;

function firstDecisionOn(
	{ writer }: Tick,
	{ repository, issue, title, comment }: Question,
): Omit<Decision, "state" | "at"> {
	const merge = newestQuestionAsksToMergeByHand([comment], writer);
	return {
		id: comment.id,
		repository,
		issue,
		title: withoutSecrets(title),
		link: linkOf(repository, issue, comment.id),
		question: shownQuestion(comment.body),
		questionAt: new Date(comment.at).toISOString(),
		answer: null,
		reason: null,
		touches: [],
		by: null,
		answerLink: null,
		pullRequestLink:
			merge && Number.isSafeInteger(merge.pullRequest) && merge.pullRequest > 0
				? `https://github.com/${repository}/pull/${merge.pullRequest}`
				: null,
		attempts: 0,
	};
}

function record({ places, watch }: Tick, before: Omit<Decision, "state" | "at">, change: Change): Decision {
	const kept = readDecisions(places).get(before.id);
	if (kept?.by === "owner") {
		return kept;
	}
	const decision = { ...before, ...kept, ...change, at: new Date(watch.now()).toISOString() };
	appendDecision(places, decision);
	return decision;
}

const sameText = (one: string, other: string) =>
	one.replaceAll("\r\n", "\n").trim() === other.replaceAll("\r\n", "\n").trim();

function answerAlreadyPosted(decision: Decision | undefined, comments: readonly CommentOnGitHub[]): Change | undefined {
	if (typeof decision?.answer !== "string") {
		return undefined;
	}
	const { id: question, answer } = decision;
	const posted = comments.find(({ id, body }) => id > question && sameText(body, answer));
	return posted
		? { state: "answered", by: "duty", answerLink: linkOf(decision.repository, decision.issue, posted.id) }
		: undefined;
}

function commentsOn({ gh, owners, writer }: Tick, repository: string, issue: number) {
	const pin = owners?.[repository.toLowerCase()];
	return pin ? ownerComments({ gh, repository, markAuthor: writer }, issue, pin) : readComments(gh, repository, issue);
}

function inputsFrom(gh: Exec, repository: string) {
	const permissionOf = permissionsLookedUpOnce(gh, repository);
	const isACollaborator = collaboratorsLookedUpOnce(gh, repository);
	return (comments: readonly CommentOnGitHub[]) => {
		const inputs: Question["inputs"][number][] = [];
		for (const comment of comments) {
			const kind = inputKindOf(comment, permissionOf, isACollaborator);
			if (kind !== undefined) {
				inputs.push({ ...comment, kind });
			}
		}
		return inputs;
	};
}

function questionsOf(tick: Tick, repository: string) {
	const { gh, writer } = tick;
	const path = `repos/${repository}/issues?labels=${NEEDS_OWNER_LABEL}&state=open&per_page=100`;
	const inputsOf = inputsFrom(gh, repository);
	return readPages(gh, path, "the issues that wait for the owner").flatMap((value) => {
		const issue = fieldsOf(value, "an issue");
		if (issue.pull_request) {
			return [];
		}
		const number = numberIn(issue, "number", "an issue");
		const comments = commentsOn(tick, repository, number);
		const comment = newestQuestionToTheOwner(comments, writer);
		if (!comment) {
			return [];
		}
		const question: Question = {
			repository,
			issue: number,
			title: textIn(issue, "title", "an issue"),
			body: textOrEmpty(issue, "body"),
			openedAt: timeOf(issue, "an issue"),
			comment,
			comments,
			inputs: inputsOf(comments),
		};
		return [{ question, stopped: hasLabel(labelNamesOf(issue), STOP_LABEL) }];
	});
}

function reconciledQuestions(tick: Tick, repository: string): Question[] {
	const current = questionsOf(tick, repository);
	const ids = new Set(current.map(({ question }) => question.comment.id));
	const decisions = readDecisions(tick.places);
	for (const decision of decisions.values()) {
		if (decision.repository !== repository || ids.has(decision.id) || !OPEN_STATES.includes(decision.state)) {
			continue;
		}
		const comments = decision.answer === null ? [] : commentsOn(tick, repository, decision.issue);
		record(tick, decision, answerAlreadyPosted(decision, comments) ?? { state: "closed" });
	}
	return current.flatMap(({ question, stopped }) => {
		const state = decisions.get(question.comment.id)?.state;
		return stopped || state === "answered" || state === "for-owner" ? [] : [question];
	});
}

async function inboxItemOf({ watch, program }: Tick, { repository, issue, comment }: Question) {
	const { problem, failures, items } = await inboxReport(watch, program, repository);
	const reason = problem ?? failures.find((failure) => failure.reason !== INVENTORY_CHANGED)?.reason;
	if (reason) {
		throw new Error(`the inbox could not be confirmed: ${reason}`);
	}
	const item = items.find((each) => each.issue === issue);
	return item?.kind === "unconfirmed" || item?.link.endsWith(`#issuecomment-${comment.id}`) ? item : undefined;
}

type InboxItem = NonNullable<Awaited<ReturnType<typeof inboxItemOf>>>;

function limitReason({ writer, mostRunsForOneIssue }: Tick, question: Question, item: InboxItem) {
	const reason = "Only the owner can continue after the run limit is reached.";
	if (item.budget) {
		return item.budget.kind === "total-runs"
			? reason
			: "Only the owner can continue after the review limit is reached.";
	}
	if ((item.attemptsOnRecord ?? 0) < mostRunsForOneIssue) {
		return undefined;
	}
	const { at } = question.comment;
	let requestAt = question.openedAt;
	for (const input of question.inputs) {
		if (input.at < at && input.kind === "request") {
			requestAt = Math.max(requestAt, input.at);
		}
	}
	const runs = marksIn(question.comments, writer).map(({ mark }) => mark);
	return countedRunsSince(runs, requestAt).length >= mostRunsForOneIssue ? reason : undefined;
}

function reasonForTheOwner(tick: Tick, question: Question, item: InboxItem, before: Decision | undefined) {
	if (item.kind === "unconfirmed") {
		return "The question could not be verified on the issue.";
	}
	if (item.kind === "merge-by-hand") {
		return "Only the owner merges by hand.";
	}
	const limit = limitReason(tick, question, item);
	if (limit) {
		return limit;
	}
	if (before && before.attempts >= MOST_ATTEMPTS) {
		return `The duty agent failed ${before.attempts} times. ${before.reason ?? "It ended without a decision."}`;
	}
	const answered = [...readDecisions(tick.places).values()].filter(
		({ repository, issue, by, at }) =>
			repository === question.repository &&
			issue === question.issue &&
			by === "duty" &&
			tick.watch.now() - Date.parse(at) < MS_IN_A_DAY,
	);
	return answered.length >= MOST_ANSWERS_FOR_AN_ISSUE
		? `The duty agent already answered ${answered.length} questions on this issue within a day.`
		: undefined;
}

async function decide(tick: Tick, question: Question, item: InboxItem, before: Decision | undefined): Promise<void> {
	const first = firstDecisionOn(tick, question);
	const attempt = (before?.attempts ?? 0) + 1;
	record(tick, first, { state: "deciding", attempts: attempt, answer: null, reason: null });
	const { questionCommit: commit, link, kind } = item;
	try {
		const rejected = rejectedTargetsOf(question, commit, tick);
		const lastFailure = before?.reason ?? null;
		const verdict = askTheAgent(tick, { question, link, kind, commit, rejected, attempt, lastFailure });
		const { reason, touches } = verdict;
		if (verdict.choice === "owner" || touches.length > 0) {
			record(tick, first, { state: "for-owner", reason, touches });
			return;
		}
		const targets = visualTargets(question.body);
		const comments = commentsOn(tick, question.repository, question.issue);
		const inputs = inputsFrom(tick.gh, question.repository)(comments);
		const composed = composedBody(verdict, { inputs, targets, commit, rejected });
		if ("refused" in composed) {
			throw new Error(composed.refused);
		}
		const still = await inboxItemOf(tick, question);
		if (!still || still.kind === "unconfirmed") {
			record(tick, first, { state: "closed", reason });
			return;
		}
		const limit = limitReason(tick, { ...question, comments, inputs }, still);
		if (limit) {
			record(tick, first, { state: "for-owner", reason: limit });
			return;
		}
		const { body } = composed;
		if (record(tick, first, { state: "deciding", answer: body, reason }).by === "owner") {
			return;
		}
		const answerLink = postAnswer(tick.gh, question.repository, question.issue, body);
		record(tick, first, { state: "answered", by: "duty", answerLink });
	} catch (error) {
		record(tick, first, { state: "failed", reason: withoutSecrets(messageOf(error)) });
		throw error;
	}
}

async function handle(tick: Tick, question: Question): Promise<boolean> {
	const { comment, comments, inputs } = question;
	const before = readDecisions(tick.places).get(comment.id);
	const first = firstDecisionOn(tick, question);
	const posted = answerAlreadyPosted(before, comments);
	if (posted) {
		record(tick, first, posted);
		return false;
	}
	const answered = inputs.some(({ at }) => at > comment.at);
	const item = answered ? undefined : await inboxItemOf(tick, question);
	if (!item) {
		if (before?.state !== "closed") {
			record(tick, first, { state: "closed" });
		}
		return false;
	}
	const reason = reasonForTheOwner(tick, question, item, before);
	if (reason) {
		record(tick, first, { state: "for-owner", reason });
		return false;
	}
	await decide(tick, question, item, before);
	return true;
}

function tickOf(watch: WatchParts, program: Tick["program"], config: MachineConfig): Tick {
	const owner = readOwnerToken(watch.environment, program(GH));
	if (typeof owner === "string") {
		throw new Error(owner);
	}
	const places = limenPlacesOf({ ...watch, runsFolder: config.runsFolder });
	const slug = readStoredApps(places.appsFile).builder?.slug;
	if (!slug) {
		throw new Error(`${places.appsFile} names no builder App.`);
	}
	return {
		watch,
		program,
		gh: withToken(program(GH), owner.token),
		owners: config.taskOwnerIds,
		mostRunsForOneIssue: config.limits.mostRunsForOneIssue ?? PROPOSED_LIMITS.mostRunsForOneIssue,
		places: dutyPlacesOf(watch),
		writer: botLoginOf(slug),
		runsRoot: places.runs,
	};
}

export async function dutyTick(
	watch: WatchParts,
	program: Tick["program"],
	config: MachineConfig,
): Promise<readonly Omit<CheckFailure, "since">[]> {
	const tick = tickOf(watch, program, config);
	const problems: Omit<CheckFailure, "since">[] = [];
	const waiting: Question[] = [];
	for (const repository of config.repositories) {
		try {
			waiting.push(...reconciledQuestions(tick, repository));
		} catch (error) {
			problems.push({ target: repository, reason: withoutSecrets(messageOf(error)) });
		}
	}
	waiting.sort((one, other) => one.comment.at - other.comment.at);
	for (const question of waiting) {
		try {
			if (await handle(tick, question)) {
				break;
			}
		} catch (error) {
			problems.push({ target: `${question.repository}#${question.issue}`, reason: withoutSecrets(messageOf(error)) });
		}
	}
	return problems;
}

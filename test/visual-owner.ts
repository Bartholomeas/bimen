import assert from "node:assert/strict";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import { withOrigin } from "../github/documents.ts";
import type { Handoff } from "../github/handoff.ts";
import { planPublication } from "../github/publication.ts";
import { commentInputs } from "../github/read.ts";
import { endedMarkLine, marksIn } from "../github/run-mark.ts";
import { loadTemplates } from "../github/templates.ts";

export const repository = "octo/alpha";
export const markAuthor = "builder[bot]";
export const origin = {
	run: "alpha-44-builder-1",
	role: "builder",
	sandbox: "none",
	machine: "test",
	model: "offline",
} as const;

export function publishedBlock(result: Handoff, commit: string, base: string) {
	const [step] = planPublication(loadTemplates(), result, {
		repository,
		issue: { number: 44, title: "Test account view" },
		origin,
		commit,
		baseCommit: base,
		code: { repository, head: "limen/44", base: "main" },
		mark: {
			run: origin.run,
			role: origin.role,
			machine: origin.machine,
			state: "ended",
			outcome: "blocked",
			sawUpTo: 1,
			lastSeen: 2,
			endedAt: 3,
		},
		questionToTheOwner: [LINE_OF_A_QUESTION_TO_THE_OWNER],
	});
	assert.ok(step?.kind === "comment");
	return step.body;
}

export function laterEnd(attempt: number, outcome: string, sawUpTo: number, commit: string) {
	const run = `alpha-44-builder-${attempt}`;
	const { role, machine } = origin;
	const ended = { state: "ended", outcome, sawUpTo, lastSeen: sawUpTo, endedAt: sawUpTo, commit } as const;
	const asks = outcome === "blocked" ? [LINE_OF_A_QUESTION_TO_THE_OWNER] : [];
	return withOrigin(["Report", ...asks, endedMarkLine({ run, role, machine, ...ended })], { ...origin, run });
}

export const replies = (question: string, answers: string[], permission = "write") =>
	thread([{ bot: question }, ...answers.map((owner) => ({ owner }))], permission);

export function thread(written: ({ bot: string } | { owner: string })[], permission = "write") {
	const comments = written.map((comment, i) => {
		const at = { id: i + 1, at: 4 + i };
		return "bot" in comment
			? { ...at, body: comment.bot, login: markAuthor, isBot: true }
			: { ...at, body: comment.owner, login: "person", isBot: false };
	});
	const { texts } = commentInputs(
		() => ({ status: 0, stdout: JSON.stringify({ permission }), stderr: "" }),
		repository,
		comments,
		markAuthor,
	);
	return {
		issue: { number: 44 },
		comments,
		marks: marksIn(comments, markAuthor),
		texts: new Map(texts.map((t) => [t.id, t])),
	};
}

import { isRecord } from "../apps/api.ts";
import type { RejectedTarget } from "../extension/visual-report.ts";
import { signedByTheDutyAgent } from "../github/answers.ts";
import type { CommentOnGitHub } from "../github/comments.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import { visualExceptions } from "../host/visual-approval.ts";

export const TOUCHES = ["data-loss", "production", "security", "money"] as const;
type Touch = (typeof TOUCHES)[number];
type VisualException = { readonly target: string; readonly difference: string };
type Choice =
	| { readonly choice: "answer"; readonly text: string }
	| { readonly choice: "visual-exceptions"; readonly entries: readonly VisualException[] }
	| { readonly choice: "accept-visual"; readonly commit: string }
	| { readonly choice: "owner" };
export type Verdict = Choice & { readonly reason: string; readonly touches: readonly Touch[] };

export type AnswerFacts = {
	readonly inputs: readonly CommentOnGitHub[];
	readonly targets: string[];
	readonly commit: string | null;
	readonly rejected: readonly RejectedTarget[];
};
type Composed = { readonly body: string } | { readonly refused: string };

const MOST_LETTERS_OF_AN_ANSWER = 10_000;
const ID_OF_THE_COMMENT_TO_POST = -1;

const textOf = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const isTouch = (value: unknown): value is Touch => TOUCHES.some((touch) => touch === value);

function entriesOf(value: unknown): readonly VisualException[] | undefined {
	if (!Array.isArray(value) || value.length === 0) {
		return undefined;
	}
	const entries = value.map((entry) => ({
		target: textOf(isRecord(entry) ? entry.target : undefined),
		difference: textOf(isRecord(entry) ? entry.difference : undefined).replace(/\s+/g, " "),
	}));
	return entries.every(({ target, difference }) => target && difference) ? entries : undefined;
}

function choiceOf(value: Readonly<Record<string, unknown>>): Choice | undefined {
	if (value.choice === "owner") {
		return { choice: "owner" };
	}
	if (value.choice === "answer") {
		return { choice: "answer", text: textOf(value.text) };
	}
	if (value.choice === "accept-visual") {
		return { choice: "accept-visual", commit: textOf(value.commit) };
	}
	const entries = value.choice === "visual-exceptions" ? entriesOf(value.entries) : undefined;
	return entries && { choice: "visual-exceptions", entries };
}

export function verdictOf(text: string): Verdict {
	const value: unknown = JSON.parse(text);
	const choice = isRecord(value) ? choiceOf(value) : undefined;
	const reason = isRecord(value) ? withoutSecrets(textOf(value.reason)) : "";
	const touches: unknown = isRecord(value) ? value.touches : undefined;
	if (!choice || !reason || !Array.isArray(touches) || !touches.every(isTouch)) {
		throw new Error("The verdict of the duty agent is not in the agreed form.");
	}
	return { ...choice, reason, touches };
}

function composedAnswer(text: string): Composed {
	if (!text || text.length > MOST_LETTERS_OF_AN_ANSWER) {
		return { refused: `An answer needs 1 to ${MOST_LETTERS_OF_AN_ANSWER} characters.` };
	}
	if (text.includes("<!--") || /^\s*@limen\b/im.test(text)) {
		return { refused: "An answer may hold no hidden line and no line that starts with @limen." };
	}
	if (/^(visual exceptions|accept visual)\b/i.test(text)) {
		return { refused: "A visual decision needs its own choice, not the text of an answer." };
	}
	return { body: signedByTheDutyAgent(withoutSecrets(text)) };
}

export const currentExceptions = ({ inputs, targets }: Pick<AnswerFacts, "inputs" | "targets">) =>
	visualExceptions({ comments: [...inputs], texts: { has: () => true } }, targets).exceptions ?? [];

function composedExceptions(entries: readonly VisualException[], facts: AnswerFacts): Composed {
	const listed = new Map(currentExceptions(facts).map(({ target, difference }) => [target, difference]));
	for (const { target, difference } of entries) {
		if (!facts.targets.includes(target)) {
			return { refused: `${target} is not an assigned visual target.` };
		}
		listed.set(target, withoutSecrets(difference));
	}
	const uncovered = facts.rejected
		.map(({ target }) => target)
		.filter((target) => facts.targets.includes(target) && !entries.some((entry) => entry.target === target));
	if (uncovered.length > 0) {
		return {
			refused: `The visual review also rejected ${uncovered.join(", ")}. List an exception for every rejected target, or choose accept-visual or owner.`,
		};
	}
	const lines = facts.targets.flatMap((target) => {
		const difference = listed.get(target);
		return difference === undefined ? [] : [`- ${target}: ${difference}`];
	});
	const body = signedByTheDutyAgent(["Visual exceptions", ...lines].join("\n"));
	const posted = { id: ID_OF_THE_COMMENT_TO_POST, body, at: Number.MAX_SAFE_INTEGER, login: "", isBot: false };
	const { rejected } = visualExceptions({ comments: [posted], texts: { has: () => true } }, facts.targets);
	return rejected === undefined ? { body } : { refused: `The list of visual exceptions is invalid: ${rejected}.` };
}

export function composedBody(verdict: Exclude<Verdict, { choice: "owner" }>, facts: AnswerFacts): Composed {
	if (verdict.choice === "answer") {
		return facts.rejected.length > 0
			? {
					refused:
						"The visual review rejected this commit and does not read the text of an answer. Choose accept-visual, visual-exceptions or owner.",
				}
			: composedAnswer(verdict.text);
	}
	if (verdict.choice === "visual-exceptions") {
		return composedExceptions(verdict.entries, facts);
	}
	return facts.commit !== null && verdict.commit === facts.commit
		? { body: signedByTheDutyAgent(`Accept visual ${facts.commit}`) }
		: { refused: "Only the commit that the question names can be accepted." };
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inPrivateRecord } from "../extension/record.ts";
import { VISUAL_DECISION, type VisualPlan, visualDecision } from "../extension/visual-plan.ts";
import { answersTheQuestion, newestQuestionToTheOwner, withoutTheDutySignature } from "../github/answers.ts";
import type { IssueRead } from "../github/read.ts";
import { publishedBuilderEnd } from "./previous-handoff.ts";
import { runFolderName, runFolderOf } from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

const EXCEPTIONS = /^Visual exceptions( [a-f0-9]{7,64})?$/;

export function visualExceptions(
	read: Pick<IssueRead, "comments"> & { readonly texts: { has(name: string): boolean } },
	targets: string[],
): Pick<VisualPlan, "exceptions" | "rejected"> {
	const lines = read.comments
		.filter((comment) => read.texts.has(`comment-${comment.id}`))
		.map((comment) => withoutTheDutySignature(comment.body).split(/\r?\n/))
		.findLast(([header = ""]) => EXCEPTIONS.test(header.trimEnd()));
	if (EXCEPTIONS.exec(lines?.[0]?.trimEnd() ?? "")?.[1]) {
		return { rejected: "the list now covers the whole issue, so its first line must be written without a commit" };
	}
	if (!lines?.slice(1).some((line) => line.trim())) {
		return {};
	}
	const remaining = new Set(targets);
	const exceptions = [];
	for (const [index, line] of lines.entries()) {
		if (index === 0 || !line.trim()) {
			continue;
		}
		const entry = /^- (.+?): (.+)$/.exec(line.trim());
		const target = entry?.[1];
		const difference = entry?.[2]?.trim();
		if (!target || !difference) {
			return { rejected: `line ${index + 1} does not follow the format \`- <target>: <difference>\`` };
		}
		if (difference.length > 500) {
			return { rejected: `line ${index + 1} describes the difference in more than 500 characters` };
		}
		if (!remaining.delete(target)) {
			const problem = targets.includes(target) ? "lists a target twice" : "names a target that is not assigned";
			return { rejected: `line ${index + 1} ${problem}` };
		}
		exceptions.push({ target, difference });
	}
	return { exceptions };
}

export function visualApprovals(
	host: Parameters<typeof acceptedVisualHead>[0],
	read: Parameters<typeof acceptedVisualHead>[1],
	plan: VisualPlan,
): Pick<VisualPlan, "accepted" | "exceptions" | "rejected"> {
	const approved = visualExceptions(read, plan.targets);
	const accepted = acceptedVisualHead(host, read, { ...plan, ...approved });
	return { ...approved, ...(accepted && { accepted }) };
}

const DECISION = /^(?:Accept|Iterate) visual\b/i;

export function acceptedVisualHead(
	host: Pick<Host, "repository" | "markAuthor" | "runsRoot">,
	read: Pick<IssueRead, "comments" | "marks"> & {
		issue: { number: number };
		readonly texts: { has(name: string): boolean };
	},
	plan: VisualPlan,
): string | undefined {
	const trusted = read.comments.filter((comment) => read.texts.has(`comment-${comment.id}`));
	const decided = trusted.findLast((comment) => DECISION.test(comment.body.trim()));
	if (!decided) {
		return;
	}
	const before = read.comments.filter((comment) => comment.at < decided.at);
	const question = newestQuestionToTheOwner(before, host.markAuthor);
	const mark = question && read.marks.find(({ commentId }) => commentId === question.id);
	const end = mark && publishedBuilderEnd(host, read, mark);
	const head = end?.mark.commit;
	if (!question || !head || end.mark.outcome !== "blocked") {
		return;
	}
	if (trusted.findLast(answersTheQuestion(read.comments, host.markAuthor, question)) !== decided) {
		return;
	}
	if (withoutTheDutySignature(decided.body) !== `Accept visual ${head}`) {
		return;
	}
	const folder = runFolderOf(host.runsRoot, runFolderName(host.repository, end.mark.run));
	try {
		const decision = inPrivateRecord(folder.record, (dir) => readFileSync(join(dir, VISUAL_DECISION), "utf8"));
		return decision === visualDecision(plan, head) ? head : undefined;
	} catch {
		return undefined;
	}
}

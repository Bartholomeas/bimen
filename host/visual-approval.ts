import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inPrivateRecord } from "../extension/record.ts";
import { VISUAL_DECISION, type VisualPlan, visualDecision } from "../extension/visual-plan.ts";
import { asksTheOwner } from "../github/answers.ts";
import { sameName } from "../github/names.ts";
import type { IssueRead } from "../github/read.ts";
import { latestPublishedBuilderEnd } from "./previous-handoff.ts";
import { runFolderName, runFolderOf } from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

function approvedVisualScope(
	read: Pick<IssueRead, "comments" | "texts">,
	head: string,
	plan: VisualPlan,
): VisualPlan["scope"] {
	const command = `Visual exceptions ${head}`;
	const approval = read.comments.findLast(
		(comment) =>
			read.texts.has(`comment-${comment.id}`) && comment.body.trim().split(/\r?\n/, 1)[0]?.trimEnd() === command,
	);
	if (!approval) {
		return;
	}
	const remaining = new Set(plan.targets);
	const exceptions = [];
	for (const line of approval.body.trim().split(/\r?\n/).slice(1)) {
		if (!line.trim()) {
			continue;
		}
		const entry = /^- (.+?): (.+)$/.exec(line.trim());
		const target = entry?.[1];
		const difference = entry?.[2]?.trim();
		if (!target || !difference || difference.length > 500 || !remaining.delete(target)) {
			return;
		}
		exceptions.push({ target, difference });
	}
	return exceptions.length ? { head, exceptions } : undefined;
}

export function visualApprovals(
	host: Parameters<typeof acceptedVisualHead>[0],
	read: Parameters<typeof acceptedVisualHead>[1],
	head: string,
	plan: VisualPlan,
): Pick<VisualPlan, "accepted" | "scope"> {
	const scope = approvedVisualScope(read, head, plan);
	const accepted = acceptedVisualHead(host, read, head, scope ? { ...plan, scope } : plan);
	return { ...(scope && { scope }), ...(accepted && { accepted }) };
}

export function acceptedVisualHead(
	host: Pick<Host, "repository" | "markAuthor" | "runsRoot">,
	read: Pick<IssueRead, "comments" | "marks" | "texts"> & { issue: { number: number } },
	head: string,
	plan: VisualPlan,
): string | undefined {
	const end = latestPublishedBuilderEnd(host, read);
	if (
		!end ||
		end.commentId !== read.marks.at(-1)?.commentId ||
		end.mark.outcome !== "blocked" ||
		end.mark.commit !== head
	) {
		return;
	}
	const question = read.comments.findLast((c) => sameName(c.login, host.markAuthor) && asksTheOwner(c.body));
	if (question?.id !== end.commentId) {
		return;
	}
	const answer = read.comments.findLast((c) => c.at > end.at && read.texts.has(`comment-${c.id}`));
	if (!answer || !read.texts.get(`comment-${answer.id}`)?.answer || answer.body.trim() !== `Accept visual ${head}`) {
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

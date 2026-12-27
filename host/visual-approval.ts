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

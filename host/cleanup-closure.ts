import { hash } from "node:crypto";
import { basename } from "node:path";
import { inPrivateRecord, saveOnce } from "../extension/record.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { readComments } from "../github/comments.ts";
import { parseRunId, runId, sameName } from "../github/names.ts";
import { runMarkOf } from "../github/run-mark.ts";
import { OUTCOMES_THAT_THE_LOOP_WRITES } from "../loop/world.ts";
import { FULL_COMMIT } from "./build.ts";
import { REPOSITORY_NAME } from "./config.ts";
import type { Publication } from "./pr-create.ts";
import { type PublicationSource, recheckPublicationSource } from "./publication-receipt.ts";
import { matchesRunFolder } from "./run-folder.ts";
import { repositoryName } from "./tick-state.ts";

export const CLEANUP_CLOSURE = "cleanup-closure.json";
export const CLEANUP_SCAFFOLD = "cleanup-scaffold.json";

const MOST_COMMENT_BYTES = 2 * 1024 * 1024;
const MOST_MS_OF_A_COMMENT_READ = 5_000;

function writeEvidence(record: string, name: string, value: unknown): boolean {
	return inPrivateRecord(record, (dir) => saveOnce(dir, [name], `${JSON.stringify(value)}\n`)) === true;
}

export function writeCleanupScaffold(record: string, fixedPrompt: string): void {
	const files = { [FIXED_PROMPT_FILE]: hash("sha256", fixedPrompt) };
	if (!writeEvidence(record, CLEANUP_SCAFFOLD, { v: 1, files })) {
		throw new Error("Could not record the cleanup scaffold of the new run.");
	}
}

function freshEndComment({ tick: { host }, lock, end }: Publication): number | undefined {
	const comments = readComments(
		(call) => {
			const answer = host.gh({
				...call,
				timeoutMs: MOST_MS_OF_A_COMMENT_READ,
				onTimeout: { signal: "SIGKILL", name: "Reading the published end comment" },
			});
			if (Buffer.byteLength(answer.stdout) + Buffer.byteLength(answer.stderr) > MOST_COMMENT_BYTES) {
				throw new Error("The published end comment read exceeded its output limit.");
			}
			return answer;
		},
		host.repository,
		lock.issue,
	);
	let found: number | undefined;
	for (const comment of comments) {
		if (!sameName(comment.login, host.markAuthor)) {
			continue;
		}
		const mark = runMarkOf(comment.body);
		if (!mark || parseRunId(mark.run)?.attempt !== end.mark.attempt) {
			continue;
		}
		if (
			found !== undefined ||
			mark.run !== end.mark.run ||
			mark.role !== end.mark.role ||
			mark.machine !== end.mark.machine ||
			mark.outcome !== end.mark.outcome ||
			mark.endedAt !== end.mark.endedAt ||
			mark.publicationFailed ||
			(mark.role === "builder" && mark.commit !== end.code.head) ||
			!Number.isSafeInteger(comment.id) ||
			comment.id <= 0
		) {
			return undefined;
		}
		found = comment.id;
	}
	return found;
}

export function recordCleanupClosure(
	publication: Publication,
	source: PublicationSource,
	completedAt: number,
	postedCommentId?: number,
): void {
	const { tick, local, lock, end } = publication;
	const { host, read } = tick;
	const { folder, facts } = local;
	const { repository, issue, run, attempt, started } = facts;
	const { mark } = end;
	const { head } = end.code;
	const { role, endedAt } = mark;
	const id = basename(folder.root);
	if (
		!REPOSITORY_NAME.test(repository) ||
		repository !== host.repository ||
		issue !== read.issue.number ||
		issue !== lock.issue ||
		!matchesRunFolder(id, facts) ||
		run !== runId({ repository: repositoryName(repository), issue, role, attempt }) ||
		mark.run !== run ||
		mark.attempt !== attempt ||
		mark.machine !== host.machine ||
		lock.data.run !== run ||
		lock.data.role !== role ||
		(facts.review ? role !== "reviewer" || facts.review.commit !== head : role !== "builder") ||
		facts.pushing !== undefined ||
		facts.prCreateAttempted ||
		(facts.cleanupPlatform !== undefined && facts.cleanupPlatform !== process.platform) ||
		!FULL_COMMIT.test(head) ||
		![issue, attempt, started, endedAt, completedAt].every((n) => Number.isSafeInteger(n) && n > 0) ||
		endedAt < started ||
		completedAt < endedAt ||
		completedAt >= lock.data.expiresAt ||
		mark.publicationFailed ||
		OUTCOMES_THAT_THE_LOOP_WRITES.includes(mark.outcome)
	) {
		return;
	}
	try {
		const commentId = postedCommentId ?? freshEndComment(publication);
		if (commentId !== undefined && recheckPublicationSource(folder, source)) {
			writeEvidence(folder.record, CLEANUP_CLOSURE, {
				v: 1,
				id,
				repository,
				issue,
				run,
				attempt,
				started,
				role,
				head,
				endedAt,
				completedAt,
				commentId,
				platform: process.platform,
			});
		}
	} catch {
		// Publication succeeded; without durable evidence cleanup must leave the work alone.
	}
}

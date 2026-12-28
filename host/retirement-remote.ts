import { readObject } from "../github/api-json.ts";
import { lockReference, NO_LOCK, shaOfLock } from "../github/claim.ts";
import { readComments } from "../github/comments.ts";
import { hiddenDataIn } from "../github/hidden-line.ts";
import { parseRunId, readLabels, sameName } from "../github/names.ts";
import { issueStateAndLabels } from "../github/read.ts";
import { runMarkOf } from "../github/run-mark.ts";
import { OUTCOMES_THAT_THE_LOOP_WRITES } from "../loop/world.ts";
import { FULL_COMMIT } from "./build.ts";
import type { Exec } from "./exec.ts";
import { checkoutProof } from "./retirement-git.ts";
import { digest, positiveInteger, type Run, type records, refuse } from "./retirement-record.ts";
import type { LocalRunFacts } from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

const bounded =
	(exec: Exec): Exec =>
	(call) => {
		const result = exec({ ...call, timeoutMs: 5_000, onTimeout: { signal: "SIGKILL", name: "cleanup read" } });
		if (result.stderr || Buffer.byteLength(result.stdout) > 4 * 1024 * 1024) {
			refuse("remote");
		}
		return result;
	};

function authorizedEnd(gh: Exec, host: Host, { repository, issue, run, attempt }: LocalRunFacts) {
	let match: { mark: NonNullable<ReturnType<typeof runMarkOf>>; id: number } | undefined;
	for (const comment of readComments(gh, repository, issue)) {
		if (!sameName(comment.login, host.markAuthor)) {
			continue;
		}
		for (const line of comment.body.split("\n")) {
			const raw = hiddenDataIn("run", line);
			if (
				!raw ||
				(raw.run !== run &&
					raw.attempt !== attempt &&
					(typeof raw.run !== "string" || parseRunId(raw.run)?.attempt !== attempt))
			) {
				continue;
			}
			const mark = runMarkOf(line);
			if (
				match ||
				!mark ||
				(raw.publicationFailed !== undefined && raw.publicationFailed !== false) ||
				raw.commit !== mark.commit ||
				!positiveInteger(comment.id)
			) {
				refuse("end-marker");
			}
			match = { mark, id: comment.id };
		}
	}
	return match ?? refuse("end-marker");
}

function publishedEnd(
	host: Host,
	run: Run,
	evidence: Pick<ReturnType<typeof records>, "endedAt" | "commentId" | "outcome">,
) {
	const { facts, role } = run;
	const { repository, issue } = facts;
	const gh = bounded(host.gh);
	const labels = readLabels(
		issueStateAndLabels(readObject(gh, `repos/${repository}/issues/${issue}`, "cleanup issue"), issue).labels,
	);
	if (labels.needsOwner || labels.stop) {
		refuse("issue-hold");
	}
	const match = authorizedEnd(gh, host, facts);
	if (
		(evidence.commentId !== undefined && match.id !== evidence.commentId) ||
		match.mark.run !== facts.run ||
		match.mark.role !== role ||
		match.mark.endedAt !== evidence.endedAt ||
		match.mark.publicationFailed ||
		match.mark.outcome !== evidence.outcome ||
		OUTCOMES_THAT_THE_LOOP_WRITES.includes(match.mark.outcome) ||
		(role === "builder"
			? match.mark.commit !== facts.pushed
			: match.mark.commit !== undefined && match.mark.commit !== facts.pushed)
	) {
		refuse("end-marker");
	}
	return match;
}

export function publicationProof(host: Host, run: Run, evidence: ReturnType<typeof records>) {
	publishedEnd(host, run, evidence);
	if (readIssueLock(host, run.facts.issue) !== NO_LOCK) {
		refuse("issue-lock");
	}
}

export function remoteProof(host: Host, run: Run, evidence: ReturnType<typeof records>) {
	const match = publishedEnd(host, run, evidence);
	const checkout = checkoutProof(run.folder, host, run.facts.pushed);
	if (readIssueLock(host, run.facts.issue) !== NO_LOCK) {
		refuse("issue-lock");
	}
	return digest([match, checkout]);
}

function readIssueLock(host: Host, issue: number) {
	const observe = bounded(host.git);
	const git: Exec = (call) => {
		const answer = observe({
			...call,
			inheritEnvironment: false,
			environment: {
				...call.environment,
				PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
				LC_ALL: "C",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_DIR: "/dev/null",
				GIT_ALLOW_PROTOCOL: host.cloneUrl.startsWith("https://") ? "https" : "file",
				GIT_TERMINAL_PROMPT: "0",
			},
		});
		if (answer.status === 0 && answer.stdout) {
			const [oid, ref, tail] = answer.stdout.split(/[\t\n]/);
			if (
				!oid ||
				!FULL_COMMIT.test(oid) ||
				ref !== lockReference(issue) ||
				tail !== "" ||
				answer.stdout !== `${oid}\t${ref}\n`
			) {
				refuse("remote");
			}
		}
		return answer;
	};
	return shaOfLock({ ...host.locks, remote: host.cloneUrl, folder: host.runsRoot, git }, issue);
}

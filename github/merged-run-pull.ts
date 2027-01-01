import { FULL_COMMIT } from "../host/build.ts";
import type { Exec } from "../host/exec.ts";
import { type Fields, fieldsOf, listOf, numberIn, textIn } from "./api-json.ts";
import { branchName, sameName } from "./names.ts";
import { partOf } from "./pull-requests.ts";

const MOST_MERGE_CANDIDATES = 32;
const MOST_MERGE_READ_BYTES = 4 * 1024 * 1024;
const MOST_MERGE_READ_MS = 5_000;
const MOST_MERGE_QUERY_MS = 15_000;

function mergeEvidenceReader(gh: Exec) {
	const expires = performance.now() + MOST_MERGE_QUERY_MS;
	let bytes = 0;
	return (path: string): unknown => {
		const timeoutMs = Math.min(MOST_MERGE_READ_MS, Math.floor(expires - performance.now()));
		if (timeoutMs < 1) {
			throw new Error("Run pull request evidence exceeded its time limit.");
		}
		const answer = gh({
			argv: ["api", "--hostname", "github.com", path],
			environment: { GH_PROMPT_DISABLED: "1" },
			timeoutMs,
			onTimeout: { signal: "SIGKILL", name: "Run pull request evidence" },
		});
		bytes += Buffer.byteLength(answer.stdout);
		if (answer.status !== 0 || answer.stderr || bytes > MOST_MERGE_READ_BYTES || performance.now() >= expires) {
			throw new Error("Could not read bounded run pull request evidence.");
		}
		try {
			return JSON.parse(answer.stdout);
		} catch {
			throw new Error("Invalid JSON in run pull request evidence.");
		}
	};
}

export type MergeEvidence = { readonly number: number; readonly stamp: string; readonly mergedAt: number };

type MergedAttempt = { pushed: string; targetBranch?: string | undefined; pullRequest?: number | undefined };

function includesAttempt(
	read: ReturnType<typeof mergeEvidenceReader>,
	source: string,
	detail: Fields,
	attempt: MergedAttempt,
) {
	if (attempt.pullRequest !== undefined && detail.number !== attempt.pullRequest) {
		return false;
	}
	const head = textIn(partOf(detail, "head", "merged PR"), "sha", "merged PR");
	if (!FULL_COMMIT.test(head) || !FULL_COMMIT.test(attempt.pushed)) {
		throw new Error("Invalid run head.");
	}
	if (head === attempt.pushed) {
		return true;
	}
	const comparison = fieldsOf(read(`${source}/compare/${attempt.pushed}...${head}?per_page=1`), "merged PR history");
	return comparison.status === "ahead" && comparison.behind_by === 0;
}

export function mergedRunPull(
	gh: Exec,
	repository: string,
	issue: number,
	attempt?: MergedAttempt,
): MergeEvidence | undefined {
	if (!/^[a-z\d_-]+\/[a-z\d_.-]+$/i.test(repository) || !Number.isSafeInteger(issue) || issue < 1) {
		throw new Error("Invalid run pull request identity.");
	}
	const read = mergeEvidenceReader(gh);
	const source = `repos/${repository}`;
	const branch = branchName(issue);
	const repo = fieldsOf(read(source), "the run repository");
	const name = textIn(repo, "full_name", "the run repository");
	const defaultBranch = textIn(repo, "default_branch", "the run repository");
	const base = attempt?.targetBranch ?? defaultBranch;
	if (!sameName(name, repository) || !base) {
		throw new Error("Cannot confirm the run repository and its default branch.");
	}

	const what = "the run pull request";
	const matches = (pull: Fields) => {
		const head = partOf(pull, "head", what);
		const target = partOf(pull, "base", what);
		const targetRepo = partOf(target, "repo", what);
		return (
			pull.state === "closed" &&
			head.ref === branch &&
			head.repo !== null &&
			sameName(textIn(partOf(head, "repo", what), "full_name", what), repository) &&
			target.ref === base &&
			targetRepo.default_branch === defaultBranch &&
			sameName(textIn(targetRepo, "full_name", what), repository)
		);
	};

	const query = new URLSearchParams({
		state: "closed",
		per_page: String(MOST_MERGE_CANDIDATES + 1),
		head: `${repository.split("/")[0]}:${branch}`,
		base,
	});
	const listed = listOf(read(`${source}/pulls?${query}`), "the run pull requests");
	if (listed.length > MOST_MERGE_CANDIDATES) {
		throw new Error("Too many run pull requests to verify.");
	}
	const seen = new Set<number>();
	for (const item of listed) {
		const pull = fieldsOf(item, what);
		const number = numberIn(pull, "number", what);
		if (!Number.isSafeInteger(number) || number < 1 || seen.has(number)) {
			throw new Error("Invalid or duplicate run pull request number.");
		}
		seen.add(number);
		if (!matches(pull)) {
			continue;
		}
		const detail = fieldsOf(read(`${source}/pulls/${number}`), what);
		if (
			detail.number !== number ||
			!matches(detail) ||
			detail.merged === false ||
			(attempt && !includesAttempt(read, source, detail, attempt))
		) {
			continue;
		}
		const { merged_at: at, merge_commit_sha: commit } = detail;
		if (
			detail.merged !== true ||
			typeof at !== "string" ||
			!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(at) ||
			!Number.isFinite(Date.parse(at)) ||
			new Date(at).toISOString() !== `${at.slice(0, -1)}.000Z` ||
			typeof commit !== "string" ||
			!FULL_COMMIT.test(commit)
		) {
			throw new Error("Invalid merge evidence for the run pull request.");
		}
		return { number, mergedAt: Date.parse(at), stamp: JSON.stringify([name, number, branch, base, at, commit]) };
	}
	return undefined;
}

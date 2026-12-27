import { FULL_COMMIT } from "../host/build.ts";
import type { Exec } from "../host/exec.ts";
import {
	type Fields,
	fieldsOf,
	labelNamesOf,
	listOf,
	loginOf,
	numberIn,
	readObject,
	readPages,
	textIn,
} from "./api-json.ts";
import { branchName, sameName } from "./names.ts";

export type ListedPullRequest = {
	readonly number: number;
	readonly head: string;
	readonly branch: string;
	readonly fromThisRepository: boolean;
	readonly toTheDefaultBranch: boolean;
	readonly author: string;
	readonly labels: readonly string[];
	readonly change: string;
};
type PullRequestNow = {
	readonly open: boolean;
	readonly merged: boolean;
	readonly head: string;
	readonly mergeState: string;
	readonly base: string | undefined;
};

const PULL_REQUESTS_ON_ONE_PAGE = 100;
const FILES_ON_ONE_PAGE = 100;
const STATE_BEFORE_GITHUB_COMPUTED_IT = "unknown";

const partOf = (fields: Fields, name: string, what: string) => fieldsOf(fields[name], `the ${name} of ${what}`);

export function hasExpectedBase(base: string, defaultBranch: string | undefined, targetBranch?: string): boolean {
	if (targetBranch === undefined) {
		return base === defaultBranch;
	}
	return !!defaultBranch && !sameName(targetBranch, defaultBranch) && base === targetBranch;
}

function listedPullRequestOf(value: unknown, repository: string, targetBranch?: string) {
	const what = "a pull request of the list";
	const fields = fieldsOf(value, what);
	const head = partOf(fields, "head", what);
	const base = partOf(fields, "base", what);
	const headRepository = head.repo === null ? undefined : partOf(head, "repo", what);
	const target = partOf(base, "repo", what);
	const defaultBranch = textIn(target, "default_branch", what);
	const labels = labelNamesOf(fields);
	const sha = textIn(head, "sha", what);
	const baseBranch = textIn(base, "ref", what);
	const number = numberIn(fields, "number", what);
	const state = textIn(fields, "state", what);
	if (!Number.isSafeInteger(number) || number <= 0 || (state !== "open" && state !== "closed")) {
		throw new Error(`invalid number or state of ${what}`);
	}
	return {
		number,
		state,
		body: typeof fields.body === "string" ? fields.body : "",
		base: baseBranch,
		target: textIn(target, "full_name", what),
		head: sha,
		branch: textIn(head, "ref", what),
		fromThisRepository: headRepository !== undefined && sameName(textIn(headRepository, "full_name", what), repository),
		toTheDefaultBranch: hasExpectedBase(baseBranch, defaultBranch, targetBranch),
		author: loginOf(fields.user, `the user of ${what}`),
		labels,
		change: JSON.stringify([sha, textIn(fields, "updated_at", what), [...labels].sort()]),
	};
}

type RunOfAnIssue = { readonly issue: number; readonly writer: string };

export const isThePullRequestOfTheRun = (listed: ListedPullRequest, { issue, writer }: RunOfAnIssue) =>
	listed.branch === branchName(issue) &&
	listed.fromThisRepository &&
	listed.toTheDefaultBranch &&
	sameName(listed.author, writer);

export const conflictsWithTarget = (listed: ListedPullRequest, issue: number) =>
	listed.fromThisRepository && listed.branch === branchName(issue) && !listed.toTheDefaultBranch;

type Publication = RunOfAnIssue & {
	readonly branch: string;
	readonly base: string;
	readonly targetBranch?: string | undefined;
};

export function pullRequestsOfTheRun(gh: Exec, repository: string, run: Publication) {
	if (run.branch !== branchName(run.issue)) {
		throw new Error(`the branch does not match issue #${run.issue}`);
	}
	if (run.targetBranch !== undefined && run.targetBranch !== run.base) {
		throw new Error(`the recorded base does not match the target branch ${run.targetBranch}`);
	}
	const owner = repository.split("/")[0] ?? "";
	const path = `repos/${repository}/pulls?state=all&per_page=${PULL_REQUESTS_ON_ONE_PAGE}&head=${owner}:${run.branch}`;
	const listed = readPages(gh, path, "the pull requests of a branch").map((value) =>
		listedPullRequestOf(value, repository, run.targetBranch),
	);
	const closed = listed.filter((pull) => pull.state === "closed").map((pull) => pull.number);
	const open = listed.filter((pull) => pull.state === "open");
	if (open.length === 0) {
		return { closed };
	}
	if (run.targetBranch !== undefined) {
		const conflict = open.find((pull) => conflictsWithTarget(pull, run.issue));
		if (conflict) {
			throw new Error(`pull request #${conflict.number} does not match the non-default base ${run.targetBranch}`);
		}
	}
	const matches = open.filter(
		(pull) => isThePullRequestOfTheRun(pull, run) && sameName(pull.target, repository) && pull.base === run.base,
	);
	const [pull] = matches;
	if (!pull) {
		const numbers = open.map((each) => `#${each.number}`).join(", ");
		const base = run.targetBranch ?? "default";
		throw new Error(`pull request ${numbers} does not match the expected author, source branch or ${base} base`);
	}
	if (matches.length > 1) {
		throw new Error(`found ${matches.length} open pull requests for the run branch`);
	}
	const conflict = listed.some(
		(each) =>
			(each !== pull && each.number === pull.number) ||
			(each.fromThisRepository && each.branch === pull.branch && each.head !== pull.head),
	);
	return { closed, openPullRequest: pull.number, previousBody: pull.body, listedHead: pull.head, conflict };
}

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

	// Ask for one extra result so an incomplete candidate set fails closed.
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

export function checkDefaultBase(gh: Exec, repository: string, base: string): void {
	const fields = readObject(gh, `repos/${repository}`, repository);
	if (
		!sameName(textIn(fields, "full_name", repository), repository) ||
		textIn(fields, "default_branch", repository) !== base
	) {
		throw new Error("cannot confirm the expected repository and default branch");
	}
}

export function readPullRequest(
	gh: Exec,
	repository: string,
	number: number,
	targetBranch?: string,
	run?: RunOfAnIssue,
): PullRequestNow {
	const what = `the pull request #${number}`;
	const fields = readObject(gh, `repos/${repository}/pulls/${number}`, what);
	if (targetBranch !== undefined) {
		const pull = listedPullRequestOf(fields, repository, targetBranch);
		if (pull.number !== number || !sameName(pull.target, repository) || !pull.toTheDefaultBranch) {
			throw new Error(`cannot confirm ${what} targets ${repository}:${targetBranch} as a non-default base`);
		}
		if (run && !isThePullRequestOfTheRun(pull, run)) {
			throw new Error(`cannot confirm ${what} belongs to issue #${run.issue}`);
		}
	}
	const computed = fields.mergeable !== null && typeof fields.mergeable_state === "string";
	const base = fields.base;
	return {
		base: base && typeof base === "object" && "sha" in base && typeof base.sha === "string" ? base.sha : undefined,
		open: fields.state === "open",
		merged: fields.merged === true,
		head: textIn(partOf(fields, "head", what), "sha", what),
		mergeState: computed ? textIn(fields, "mergeable_state", what) : STATE_BEFORE_GITHUB_COMPUTED_IT,
	};
}

export function readBranchTip(gh: Exec, repository: string, branch: string): string {
	const what = `the branch ${branch}`;
	const ref = readObject(gh, `repos/${repository}/git/ref/heads/${branch}`, what);
	const target = partOf(ref, "object", what);
	if (ref.ref !== `refs/heads/${branch}` || target.type !== "commit") {
		throw new Error(`GitHub did not return the commit of ${what}.`);
	}
	return textIn(target, "sha", what);
}

export type ChangedPaths = {
	readonly paths: readonly string[];
	readonly atBase: ReadonlyMap<string, string>;
};

export function changedPathsOf(gh: Exec, repository: string, number: number, base: string | undefined): ChangedPaths {
	const files = readPages(gh, `repos/${repository}/pulls/${number}/files?per_page=${FILES_ON_ONE_PAGE}`, "the files");
	const paths: string[] = [];
	const atBase = new Map<string, string>();
	for (const file of files) {
		const { filename, previous_filename: previous, status } = fieldsOf(file, "a file of a pull request");
		if (typeof filename === "string") {
			paths.push(filename);
			if (status === "removed") {
				atBase.set(filename, base ?? "");
			}
		}
		if (typeof previous === "string") {
			paths.push(previous);
			atBase.set(previous, base ?? "");
		}
	}
	return { paths, atBase };
}

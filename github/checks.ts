import { type Exec, succeeded } from "../host/exec.ts";
import type { ChecksOfAFastTrack, ChecksVerdict } from "../loop/world.ts";
import { type Fields, fieldsOf, listOf, parseJson, readObject, textOrEmpty } from "./api-json.ts";
import { saysNotFound } from "./contents-api.ts";

export type CheckOnACommit = {
	readonly name: string;
	readonly verdict: ChecksVerdict;
	readonly status: string;
	readonly conclusion: string;
	readonly summary: string;
	readonly link: string;
};

const CONCLUSIONS_OF_A_FAILED_CHECK = ["failure", "timed_out", "cancelled", "action_required", "startup_failure"];
const STATES_OF_A_FAILED_STATUS = ["failure", "error"];
const STATUS_OF_A_FINISHED_CHECK = "completed";
const STATE_OF_A_PENDING_STATUS = "pending";
const CONCLUSION_OF_A_SKIPPED_CHECK = "skipped";
const ON_ONE_PAGE = 100;
const BETWEEN_THE_TITLE_AND_THE_SUMMARY = "\n\n";

const verdictOfOne = (failed: boolean, pending: boolean): ChecksVerdict => {
	if (failed) {
		return "failed";
	}
	return pending ? "pending" : "passed";
};

function checkRunOf(value: unknown): CheckOnACommit {
	const run = fieldsOf(value, "a check run");
	const output: Fields = typeof run.output === "object" && run.output !== null ? { ...run.output } : {};
	const failed = CONCLUSIONS_OF_A_FAILED_CHECK.includes(String(run.conclusion));
	const said = [textOrEmpty(output, "title"), textOrEmpty(output, "summary")].filter((text) => text.trim());
	return {
		name: textOrEmpty(run, "name"),
		verdict: verdictOfOne(failed, run.status !== STATUS_OF_A_FINISHED_CHECK),
		status: textOrEmpty(run, "status"),
		conclusion: textOrEmpty(run, "conclusion"),
		summary: said.join(BETWEEN_THE_TITLE_AND_THE_SUMMARY),
		link: textOrEmpty(run, "html_url"),
	};
}

function statusOf(value: unknown): CheckOnACommit {
	const status = fieldsOf(value, "a status");
	const failed = STATES_OF_A_FAILED_STATUS.includes(String(status.state));
	const pending = status.state === STATE_OF_A_PENDING_STATUS;
	return {
		name: textOrEmpty(status, "context"),
		verdict: verdictOfOne(failed, pending),
		status: pending ? STATE_OF_A_PENDING_STATUS : STATUS_OF_A_FINISHED_CHECK,
		conclusion: pending ? "" : textOrEmpty(status, "state"),
		summary: textOrEmpty(status, "description"),
		link: textOrEmpty(status, "target_url"),
	};
}

function workflowsOf(gh: Exec, repository: string, head: string): Map<unknown, string | undefined> {
	const path = `repos/${repository}/actions/runs?head_sha=${head}&per_page=${ON_ONE_PAGE}`;
	const answer = gh({ argv: ["api", "--paginate", "--slurp", path] });
	if (answer.status !== 0) {
		return new Map();
	}
	const pages = listOf(parseJson(answer.stdout, "the workflow runs"), "pages");
	const runs = pages.flatMap((page) => listOf(fieldsOf(page, "a page of workflow runs").workflow_runs, "the runs"));
	return new Map(
		runs.map((value) => {
			const run = fieldsOf(value, "a workflow run");
			return [run.check_suite_id, originOf(run)];
		}),
	);
}

function originOf(run: Fields): string | undefined {
	const { workflow_id: workflow, event, head_branch: branch, pull_requests: pulls } = run;
	if (typeof workflow !== "number" || !event || !branch) {
		return undefined;
	}
	const onPullRequest = String(event).startsWith("pull_request");
	const numbers = Array.isArray(pulls) ? pulls.map((pull) => fieldsOf(pull, "a pull request of a run").number) : [];
	if (onPullRequest && (numbers.length !== 1 || typeof numbers[0] !== "number")) {
		return undefined;
	}
	return JSON.stringify([workflow, event, branch, onPullRequest ? numbers[0] : null]);
}

const nestedId = (value: unknown) => (typeof value === "object" && value !== null && "id" in value ? value.id : null);

function standingRunsOf(gh: Exec, repository: string, head: string, values: readonly unknown[]) {
	const runs = values.map((value) => {
		const fields = fieldsOf(value, "a check run");
		return {
			value,
			check: checkRunOf(value),
			name: JSON.stringify([nestedId(fields.app), textOrEmpty(fields, "name")]),
			suite: nestedId(fields.check_suite),
			startedAt: Date.parse(textOrEmpty(fields, "started_at")),
		};
	});
	type Run = (typeof runs)[number];
	const alone = (run: Run) =>
		!runs.some((other) => other !== run && other.name === run.name && other.suite === run.suite);
	const mayReplace = (later: Run, failed: Run) =>
		later.name === failed.name &&
		alone(later) &&
		alone(failed) &&
		later.suite !== failed.suite &&
		later.check.conclusion !== CONCLUSION_OF_A_SKIPPED_CHECK &&
		later.startedAt > failed.startedAt;
	const doubted = runs.filter((run) => run.check.verdict === "failed" && runs.some((other) => mayReplace(other, run)));
	if (doubted.length === 0) {
		return runs.map((run) => run.check);
	}
	const workflows = workflowsOf(gh, repository, head);
	const replaced = new Set(
		doubted.filter((failed) => {
			const workflow = workflows.get(failed.suite);
			return runs.some(
				(later) => mayReplace(later, failed) && workflow !== undefined && workflows.get(later.suite) === workflow,
			);
		}),
	);
	return runs.filter((run) => !replaced.has(run)).map((run) => run.check);
}

type ChecksRead = { readonly runs: readonly CheckOnACommit[]; readonly status: Fields };

function readChecks(gh: Exec, repository: string, head: string) {
	const path = `repos/${repository}/commits/${head}/check-runs?per_page=${ON_ONE_PAGE}`;
	const answer = succeeded(gh({ argv: ["api", "--paginate", "--slurp", path] }), "the read of the check runs");
	const pages = listOf(parseJson(answer, "the check runs"), "pages");
	const runs = pages.flatMap((page) => listOf(fieldsOf(page, "a page of check runs").check_runs, "the check runs"));
	const status = readObject(gh, `repos/${repository}/commits/${head}/status?per_page=${ON_ONE_PAGE}`, "the status");
	return { runs: standingRunsOf(gh, repository, head, runs), status, raw: runs };
}

export function checksOn(gh: Exec, repository: string, head: string): CheckOnACommit[] {
	const { runs, status } = readChecks(gh, repository, head);
	return [...runs, ...listOf(status.statuses, "the statuses").map(statusOf)];
}

export function verdictOf(checks: readonly CheckOnACommit[]): ChecksVerdict {
	const failed = checks.some((check) => check.verdict === "failed");
	const pending = checks.some((check) => check.verdict === "pending");
	return verdictOfOne(failed, pending);
}

function verdictOfTheRead({ runs, status }: ChecksRead): ChecksVerdict {
	const ofRuns = verdictOf(runs);
	const statusFailed = STATES_OF_A_FAILED_STATUS.includes(String(status.state));
	const reported = listOf(status.statuses, "the statuses").length > 0;
	const statusPending = reported && status.state === STATE_OF_A_PENDING_STATUS;
	return verdictOfOne(ofRuns === "failed" || statusFailed, ofRuns === "pending" || statusPending);
}

export function newCheckForReview(gh: Exec, repository: string, head: string, after: number, before: number) {
	const read = readChecks(gh, repository, head);
	if (verdictOfTheRead(read) !== "passed") {
		return undefined;
	}
	const ids = new Set<number>();
	let proof: number | undefined;
	for (const value of read.raw) {
		const run = fieldsOf(value, "a check run");
		const { id, status, conclusion } = run;
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || ids.has(id) || run.head_sha !== head) {
			return undefined;
		}
		ids.add(id);
		const at = Date.parse(textOrEmpty(run, "completed_at"));
		if (status === "completed" && conclusion === "success" && at > after && at < before) {
			proof = Math.max(proof ?? 0, id);
		}
	}
	return proof;
}

export const checksOf = (gh: Exec, repository: string, head: string) =>
	verdictOfTheRead(readChecks(gh, repository, head));

export function checksOrNoCheckOf(gh: Exec, repository: string, head: string): ChecksOfAFastTrack {
	const read = readChecks(gh, repository, head);
	const verdict = verdictOfTheRead(read);
	if (verdict !== "passed") {
		return verdict;
	}
	const runSucceeded = read.runs.some((run) => run.conclusion === "success");
	const statusSucceeded = listOf(read.status.statuses, "the statuses").some(
		(status) => fieldsOf(status, "a status").state === "success",
	);
	return runSucceeded || statusSucceeded ? "passed" : "no-check";
}

const WORKFLOWS_FOLDER = ".github/workflows";
const THE_WORKFLOWS_FOLDER = `the folder ${WORKFLOWS_FOLDER}`;

export function repositoryHasWorkflows(gh: Exec, repository: string): boolean {
	const answer = gh({ argv: ["api", `repos/${repository}/contents/${WORKFLOWS_FOLDER}`] });
	if (saysNotFound(answer)) {
		return false;
	}
	const listed = parseJson(succeeded(answer, `the read of ${THE_WORKFLOWS_FOLDER}`), THE_WORKFLOWS_FOLDER);
	return Array.isArray(listed) && listed.length > 0;
}

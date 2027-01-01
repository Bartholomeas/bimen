import { rmSync } from "node:fs";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { GuideBoundary } from "../extension/guide-boundary.ts";
import { missingPin } from "../extension/knowledge.ts";
import { BOUNDARY_FILE, type RunRecord, TASK_FILE } from "../extension/record.ts";
import type { Reference } from "../extension/references.ts";
import { ROLE_THAT_CHANGES_THE_GUIDES, type Role } from "../extension/roles.ts";
import { prepareVisualReview } from "../extension/visual-plan.ts";
import { createLock, deleteLock, type Lock, shaOfLock } from "../github/claim.ts";
import { ensureLabels } from "../github/gh.ts";
import { branchName, builderSelection, isKnowledgeMaintenance, NEEDS_OWNER_LABEL, runId } from "../github/names.ts";
import { builderRequest } from "../github/owner-task.ts";
import { RULE_FILE } from "../github/repository-rule.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import { runsAtTheLimit } from "../loop/budget.ts";
import type { RunMark } from "../loop/world.ts";
import { commentOnADeadRun, endRun } from "./act-end.ts";
import { askOwner } from "./act-owner.ts";
import { startFacts } from "./attempt-facts.ts";
import { artifactBaseOf, withBaseArtifacts } from "./base-artifacts.ts";
import { writeCleanupScaffold } from "./cleanup-closure.ts";
import { seedFor } from "./dependency-seed.ts";
import { type EngineChoice, packagesOfTheEngine, secretsOfTheMachine, startEngine } from "./engine.ts";
import { messageOf } from "./error-facts.ts";
import { writeTheIssueTextOfTheRun } from "./notes.ts";
import { refuseANewEngineWithItsOwnTools } from "./own-tools.ts";
import { linksAreAsRead } from "./prerequisites.ts";
import { stillRequested } from "./reconsider.ts";
import {
	createRunFolder,
	fixedPromptOfTheRun,
	type LocalRunFacts,
	runFolderName,
	writeFixedPrompt,
	writeLocalRun,
} from "./run-folder.ts";
import { blockAfterTheTask, type RunTask, taskForRun } from "./run-task.ts";
import { type SandboxChoice, writeSandboxSettings } from "./sandbox-choice.ts";
import { freshAssignment } from "./spec-schedule.ts";
import { confirmTarget } from "./target-guard.ts";
import {
	type ActionOf,
	engineOfTheIssue,
	type Host,
	modelLabel,
	repositoryName,
	type TickState,
} from "./tick-state.ts";
import { visualApprovals } from "./visual-approval.ts";
import { indexScopeAtStart } from "./work-index.ts";
import { prepareWorkspace, type WorkspaceWithRefs } from "./workspace.ts";

type Started = { readonly pid: number } | { readonly fault: string };
type Claimed = RunTask & { readonly branch: string; readonly engine: EngineChoice };

function cleanupAtStart(host: Host, record: string, prompt: string) {
	if (!host.cleanupWork) {
		return {};
	}
	writeCleanupScaffold(record, prompt);
	return { cleanupWork: true, cleanupPlatform: process.platform } as const;
}

function verifyReviewHead(step: TickState["read"]["view"]["schedule"], head: string) {
	if (typeof step === "object" && step.head !== head) {
		throw new Error("The specification head changed before review.");
	}
}

function confirmedBase({ host, read }: TickState, claimed: Claimed, workspace: WorkspaceWithRefs) {
	const pullRequest = claimed.review?.pullRequest ?? claimed.fix?.pullRequest;
	const expected = pullRequest ? { pullRequest, commit: workspace.head } : undefined;
	confirmTarget(host, read.issue.number, expected, workspace.base);
	return {
		repository: host.repository,
		defaultBranch: workspace.defaultBranch,
		targetBranch: host.targetBranch,
		commit: workspace.base,
	};
}

function recordStart(
	{ host, read, nearby }: TickState,
	{ record, folder }: ReturnType<typeof createRunFolder>,
	facts: LocalRunFacts,
): void {
	writeLocalRun(record, facts);
	if (nearby) {
		host.updateWorkIndex?.(host, nearby, read, { folder, facts });
	}
}

const NO_GRANT_FOR_A_REQUIRED_SOURCE =
	"A required knowledge source is not approved on this machine. Check the project pins and machine grants.";

function sandboxWithTheKnowledge(host: Host, knowledge?: readonly Reference[]): SandboxChoice | undefined {
	const current = host.sandboxAtStart?.() ?? host.sandbox;
	if (!knowledge) {
		return current;
	}
	const notGranted = current.name === "none" || missingPin(knowledge, current.knowledgeGrants);
	return notGranted ? undefined : { ...current, knowledge };
}

type GuidesOfTheProject = { readonly guides: readonly string[]; readonly maintainer?: string };

function guidesThatLimitTheRun(host: Host, role: Role, { guides, maintainer }: GuidesOfTheProject): readonly string[] {
	const theSettingHasEffect = maintainer !== undefined && !host.taskOwnerId && !host.targetBranch;
	const isLimited = role === ROLE_THAT_CHANGES_THE_GUIDES || (role === "builder" && theSettingHasEffect);
	return isLimited ? guides : [];
}

function writeTheBoundaryOfTheRun(
	record: RunRecord,
	workspace: WorkspaceWithRefs,
	guidesOfEveryRun: readonly string[],
) {
	if (guidesOfEveryRun.length === 0) {
		return;
	}
	const { branch, base, head: start } = workspace;
	const boundary: GuideBoundary = { branch, base, start, ruleFile: RULE_FILE, guidesOfEveryRun };
	record.replaceWhole(BOUNDARY_FILE, `${JSON.stringify(boundary)}\n`);
}

function engineExit(host: Host, run: string) {
	return (exit: number | null) => {
		host.outage.engineExited({ repository: host.repository, run }, exit);
		host.wake();
	};
}

function startLocally(tick: TickState, claimed: Claimed): Started {
	const { host } = tick;
	const run = createRunFolder(host.runsRoot, runFolderName(host.repository, claimed.mark.run));
	let engineStarted = false;
	try {
		return startInFolder(tick, claimed, run, () => {
			engineStarted = true;
		});
	} finally {
		if (!engineStarted) {
			rmSync(run.folder.root, { recursive: true, force: true });
		}
	}
}

function startInFolder(
	tick: TickState,
	claimed: Claimed,
	run: ReturnType<typeof createRunFolder>,
	onEngineStarted: () => void,
): Started {
	const { host, read } = tick;
	const { mark, branch, now, engine } = claimed;
	const { folder, record } = run;
	const workspace = prepareWorkspace(host, folder.code, branch, host.commitIdentity, read.specification?.number, {
		repairConflicts: mark.role === "builder",
	});
	verifyReviewHead(read.view.schedule, workspace.head);
	const base = confirmedBase(tick, claimed, workspace);
	const fixedPrompt = fixedPromptOfTheRun(host.git, folder.code, mark.role, base);
	if ("fault" in fixedPrompt) {
		return fixedPrompt;
	}
	writeFixedPrompt(folder, fixedPrompt.text);
	const cleanup = cleanupAtStart(host, folder.record, fixedPrompt.text);
	const review = claimed.review && { pullRequest: claimed.review.pullRequest, commit: workspace.head };
	const { details, repair } = blockAfterTheTask(tick, claimed, workspace);
	const sandbox = sandboxWithTheKnowledge(host, fixedPrompt.knowledge);
	if (!sandbox) {
		return { fault: NO_GRANT_FOR_A_REQUIRED_SOURCE };
	}
	const managedE2e = host.managedE2e?.(basename(folder.root), sandbox.name, sandbox.shared);
	const artifacts = artifactBaseOf(tick.nearby?.poll, workspace);
	const granted = {
		...withBaseArtifacts(host, sandbox, artifacts, folder.work),
		...(managedE2e ? { managedE2e } : {}),
	};
	const guidesThatLimit = guidesThatLimitTheRun(host, mark.role, fixedPrompt);
	const visual = prepareVisualReview(record, mark.role, fixedPrompt.text, read.issue.body, workspace.base, (plan) =>
		visualApprovals(host, read, workspace.head, plan),
	);
	const environment = { sandbox, granted, guidesThatLimit };
	record.replaceWhole(TASK_FILE, taskForRun(tick, claimed, workspace, details, environment, folder.code) + visual);
	if (review === undefined) {
		writeTheIssueTextOfTheRun(record, read.issue);
	}
	writeTheBoundaryOfTheRun(record, workspace, guidesThatLimit);
	const name = `${host.repository}#${read.issue.number} ${mark.role}`;
	const builder = mark.role === "builder" ? host.repository : undefined;
	writeSandboxSettings(record, granted, builder, host.repository, read.issue.number);
	const onExit = engineExit(host, mark.run);
	const telemetry = host.trace ? { startFacts: startFacts(tick, mark, claimed, fixedPrompt.text, workspace.head) } : {};
	const seed = host.dependencyHome ? seedFor(host.dependencyHome, host.repository, sandbox) : undefined;
	const scope = indexScopeAtStart(tick, workspace.defaultBranch);
	const pid = startEngine(engine, { folder, role: mark.role, name, onExit, seed });
	onEngineStarted();
	const facts: LocalRunFacts = {
		...telemetry,
		repository: host.repository,
		issue: read.issue.number,
		run: mark.run,
		attempt: mark.attempt,
		pid,
		branch,
		defaultBranch: workspace.defaultBranch,
		...(host.targetBranch ? { targetBranch: host.targetBranch } : {}),
		base: workspace.base,
		pushed: workspace.remoteHeads.get(branch) ?? workspace.head,
		branchOnRemote: workspace.branchExisted,
		...(read.specification ? { specification: read.specification.number } : {}),
		...(workspace.repair
			? { repair: { ticketHead: workspace.repair.ticketHead, draftHead: workspace.repair.draftHead } }
			: {}),
		started: now,
		model: modelLabel(engine),
		...(engine.profile === undefined ? {} : { engineProfile: engine.profile }),
		...(host.fullBuild?.startsWith(host.build) ? { releaseCommit: host.fullBuild } : {}),
		sandbox: sandbox.name,
		...cleanup,
		...repair,
		...(isKnowledgeMaintenance(read.issue.labels) ? { knowledgeMaintenance: true } : {}),
		...(review ? { review } : {}),
		...scope,
	};
	recordStart(tick, run, facts);
	return { pid };
}

const ROLE_OF_A_REVIEW = "reviewer";

function lockOfTheClaim(host: Host, issue: number, mark: RunMark): Lock | undefined {
	ensureLabels(host.gh, host.repository, [NEEDS_OWNER_LABEL]);
	const { run, role, machine, sawUpTo, lastSeen } = mark;
	const data = { machine, run, role, expiresAt: lastSeen + host.limits.leaseMs, sawUpTo, build: host.build };
	const created = createLock(host.locks, issue, data);
	return created.lock === "written" ? { issue, sha: created.sha, data } : undefined;
}

function sameBuilderSelection(tick: TickState, fresh: TickState["read"]) {
	const { host, read } = tick;
	const before = tick.parentSelection ?? builderSelection(read.issue.labels);
	const parent = fresh.specification?.labels ?? tick.parentSelection !== undefined;
	const after = builderRequest(host, fresh.issue, parent);
	return (
		typeof before !== "string" &&
		typeof after !== "string" &&
		before.engine === after.engine &&
		before.effort === after.effort
	);
}

function claimStillDue(tick: TickState, lock: Lock, attempt: number): boolean {
	const { host, read } = tick;
	let due = false;
	try {
		const fresh = freshAssignment(host, read);
		if (
			!fresh ||
			(host.taskOwnerId && (fresh.issue.title !== read.issue.title || fresh.issue.body !== read.issue.body))
		) {
			return false;
		}
		const { view } = fresh;
		const available = view.open && !view.stop && !view.needsOwner;
		const sameEngine = isDeepStrictEqual(view.engines, read.view.engines);
		const sameTask = view.place === read.view.place && view.role === read.view.role && sameEngine;
		const nextAttempt = view.runs.length + 1 === attempt && !view.runs.some((run) => run.attempt === attempt);
		const inBudget = read.reviewScope !== undefined || !runsAtTheLimit(view, host.limits);
		if (!available || !sameTask || !nextAttempt || !inBudget) {
			return false;
		}
		if (lock.data.role === "builder" && !sameBuilderSelection(tick, fresh)) {
			return false;
		}
		if (read.blockedBy !== undefined && !linksAreAsRead(host, read)) {
			return false;
		}
		const request = read.view.landing?.pullRequest?.reconsider;
		if (request && !stillRequested(tick, request)) {
			return false;
		}
		due = shaOfLock(host.locks, lock.issue) === lock.sha && host.now() < lock.data.expiresAt;
		return due;
	} finally {
		if (!due) {
			deleteLock(host.locks, lock.issue, lock.sha);
		}
	}
}

const withTheClaim = (tick: TickState, lock: Lock, mark: RunMark): TickState => ({
	...tick,
	read: { ...tick.read, lock, view: { ...tick.read.view, runs: [...tick.read.view.runs, mark] } },
});

function markOfTheClaim(tick: TickState, action: ActionOf<"claim-and-start">): RunMark {
	const { host, read } = tick;
	const role = action.review ? ROLE_OF_A_REVIEW : read.view.role;
	const run = runId({
		repository: repositoryName(host.repository),
		issue: action.issue,
		role,
		attempt: action.attempt,
	});
	const sawUpTo = Math.max(0, ...read.view.inputs.map((input) => input.at));
	const now = host.now();
	return {
		run,
		role,
		machine: host.machine,
		build: host.build,
		state: "claimed",
		outcome: "",
		sawUpTo,
		lastSeen: now,
		endedAt: null,
		attempt: action.attempt,
	};
}

function startOrWhyNot(tick: TickState, claimed: Claimed): Started | { readonly failed: string } {
	try {
		return startLocally(tick, claimed);
	} catch (error) {
		return { failed: messageOf(error) };
	}
}

function engineThatCanStart({ host, read, startEngine }: TickState): EngineChoice {
	const engine = startEngine ?? engineOfTheIssue(host, read.view);
	if (!engine) {
		throw new Error(`this machine defines no engine profile ${read.view.engines?.join(", ")}`);
	}
	packagesOfTheEngine(engine);
	refuseANewEngineWithItsOwnTools(engine);
	return engine;
}

export function claimAndStart(unclaimed: TickState, action: ActionOf<"claim-and-start">): string {
	const { host, read } = unclaimed;
	const { issue, attempt } = action;
	if (host.targetBranch && (read.specification || read.reviewScope)) {
		return askOwner(unclaimed, {
			kind: "ask-owner",
			issue,
			reason: "Shared specification drafts require the repository default branch.",
		});
	}
	host.sandboxAtStart?.();
	const engine = engineThatCanStart(unclaimed);
	const mark = markOfTheClaim(unclaimed, action);
	const lock = lockOfTheClaim(host, issue, mark);
	if (!lock) {
		return `lost the claim of attempt ${attempt} of #${issue}: a lock holds the issue, so nothing starts here`;
	}
	if (!claimStillDue(unclaimed, lock, attempt)) {
		return `the claim of attempt ${attempt} of #${issue} is stale, so nothing starts here`;
	}
	const tick = withTheClaim(unclaimed, lock, mark);
	const { run, lastSeen: now } = mark;
	const { review, fix } = action;
	const started = startOrWhyNot(tick, { mark, branch: branchName(issue), now, engine, review, fix });
	if ("pid" in started) {
		return `claimed attempt ${attempt} of #${issue} and started ${run}: engine process ${started.pid}`;
	}
	const end = { kind: "end-run", issue, run, outcome: "died" } as const;
	const why = "failed" in started ? started.failed : started.fault;
	const ended = endRun(tick, end, (_tick, _action, mark) => commentOnADeadRun(tick, mark, why));
	if ("failed" in started) {
		const secrets = secretsOfTheMachine(engine.environment);
		return `${ended}; the error: ${withoutSecrets(started.failed, secrets).split(/\r?\n/)[0]}`;
	}
	return `${ended}, and no engine started; ${askOwner(tick, { kind: "ask-owner", issue, reason: started.fault })}`;
}

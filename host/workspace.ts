import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { branchName } from "../github/names.ts";
import { messageOf } from "./error-facts.ts";
import { type Exec, succeeded } from "./exec.ts";
import { MOST_WAIT_FOR_THE_LOCK_OF_A_LOCAL_COPY_MS, waitForTheLockOfTheLocalCopy } from "./lock-file.ts";
import { type Sharing, sharingOn } from "./shared-objects.ts";

export type LocalCopy = {
	readonly folder: string;
	readonly say: (line: string) => void;
	readonly mostWaitForTheLockMs?: number;
	readonly sharing?: Sharing;
};
type Source = {
	readonly targetBranch?: string | undefined;
	readonly git: Exec;
	readonly cloneUrl: string;
	readonly localCopy: LocalCopy | undefined;
};
type Clone = (optionsOfTheCopy: readonly string[]) => void;
type Step = { readonly name: string; readonly refresh: (source: Source, folder: string) => void };

const EACH_BRANCH = "+refs/heads/*:refs/heads/*";
const GC_ENDS_BEFORE_THE_FETCH_ENDS = ["-c", "gc.autoDetach=false"];
const FOLDER_OF_A_BUILD_THAT_DID_NOT_END = ".new";
export const MOST_MS_OF_A_FULL_CLONE = 180_000;

export const localCopyFolderOf = (root: string, repository: string) => join(root, `${repository.toLowerCase()}.git`);
export const locksFolderOf = (root: string, repository: string) => join(root, `${repository.toLowerCase()}.locks.git`);

const objectsFromTheCopy = (folder: string) => ["--no-local", "--reference", folder];
const objectsFromTheCopyAndNoLinkToIt = (folder: string) => [...objectsFromTheCopy(folder), "--dissociate"];

function howTheCopyGaveItsObjects({ git }: Source, copy: LocalCopy, clone: Clone, to: string): string {
	const sharing = copy.sharing ?? sharingOn(process.platform);
	const wholeCopy = (why: string) => {
		clone(objectsFromTheCopyAndNoLinkToIt(copy.folder));
		return `a whole copy of its objects, because ${why}`;
	};
	const whyNot = sharing.whyNot(copy.folder, to);
	if (whyNot !== undefined) {
		return wholeCopy(whyNot);
	}
	clone(objectsFromTheCopy(copy.folder));
	try {
		sharing.take(git, copy.folder, to);
		return "its objects shared on the disk";
	} catch (error) {
		rmSync(to, { recursive: true, force: true });
		return wholeCopy(messageOf(error));
	}
}

function fetchInto({ git, cloneUrl }: Source, folder: string): void {
	const argv = [...GC_ENDS_BEFORE_THE_FETCH_ENDS, "fetch", "--quiet", "--prune", cloneUrl, EACH_BRANCH];
	succeeded(git({ argv, cwd: folder }), "git fetch");
}

export function buildWhole({ git, cloneUrl }: Source, folder: string, timeoutMs = MOST_MS_OF_A_FULL_CLONE): void {
	const underAnotherName = `${folder}${FOLDER_OF_A_BUILD_THAT_DID_NOT_END}`;
	rmSync(underAnotherName, { recursive: true, force: true });
	const argv = ["clone", "--quiet", "--bare", cloneUrl, underAnotherName];
	succeeded(git({ argv, timeoutMs }), "git clone --bare");
	rmSync(folder, { recursive: true, force: true });
	renameSync(underAnotherName, folder);
}

const FETCH: Step = { name: "git fetch", refresh: fetchInto };
const BUILD: Step = { name: "a build of the copy with git clone --bare", refresh: buildWhole };

function gaveTheProject(source: Source, copy: LocalCopy, clone: Clone, to: string): boolean {
	const steps = existsSync(copy.folder) ? [FETCH, BUILD] : [BUILD];
	for (const step of steps) {
		try {
			step.refresh(source, copy.folder);
			const how = howTheCopyGaveItsObjects(source, copy, clone, to);
			copy.say(`The local copy ${copy.folder} gave the project to ${to} after ${step.name}, with ${how}.`);
			return true;
		} catch (error) {
			const gitKeptTheCloneSoTheCopyGaveItsObjects = existsSync(to) && readdirSync(to).length > 0;
			if (gitKeptTheCloneSoTheCopyGaveItsObjects) {
				throw error;
			}
			copy.say(`The local copy ${copy.folder} did not give the project to ${to}: ${messageOf(error)}`);
		}
	}
	return false;
}

function lockedCopyGaveTheProject(source: Source, copy: LocalCopy, clone: Clone, to: string): boolean {
	const mostWaitMs = copy.mostWaitForTheLockMs ?? MOST_WAIT_FOR_THE_LOCK_OF_A_LOCAL_COPY_MS;
	const lock = waitForTheLockOfTheLocalCopy(copy.folder, mostWaitMs);
	if (typeof lock === "string") {
		copy.say(`The local copy ${copy.folder} did not give the project to ${to}: ${lock}`);
		return false;
	}
	try {
		return gaveTheProject(source, copy, clone, to);
	} finally {
		lock.release();
	}
}

export function cloneOf(source: Source, options: readonly string[], folder: string): void {
	const clone: Clone = (optionsOfTheCopy) => {
		const argv = ["clone", "--quiet", ...options, ...optionsOfTheCopy, source.cloneUrl, folder];
		succeeded(source.git({ argv, timeoutMs: MOST_MS_OF_A_FULL_CLONE }), "git clone");
	};
	const copy = source.localCopy;
	if (copy === undefined) {
		clone([]);
		return;
	}
	if (!lockedCopyGaveTheProject(source, copy, clone, folder)) {
		copy.say(`Git clones the whole project from ${source.cloneUrl} to ${folder}, with no local copy.`);
		clone([]);
	}
}

export type Workspace = {
	readonly branch: string;
	readonly defaultBranch: string;
	readonly base: string;
	readonly head: string;
	readonly branchExisted: boolean;
};
export type GitIdentity = { readonly name: string; readonly email: string };

export const REMOTE = "origin";
const REMOTE_BRANCHES = `refs/remotes/${REMOTE}/`;
const REMOTE_DEFAULT = `${REMOTE_BRANCHES}HEAD`;
const FIELDS_OF_A_REMOTE_BRANCH = "%(refname)%00%(objectname)%00%(symref)";
const NO_SIGNING_IN_THE_CLONE = ["--config", "commit.gpgsign=false", "--config", "tag.gpgsign=false"];
const NO_HOOKS_OR_REPLACEMENTS = ["--no-replace-objects", "-c", "core.hooksPath=/dev/null"];
const MERGE_IDENTITY = ["-c", "user.name=Limen", "-c", "user.email=limen@localhost"];
const NO_CLEANUP_THAT_ENDS_THE_SHARING = ["--config", "gc.auto=0", "--config", "maintenance.auto=false"];

type RemoteBranch = { readonly name: string; readonly commit: string; readonly pointsTo: string };

export const cloneUrlOf = (repository: string) => `https://github.com/${repository}.git`;

function gitIn(git: Exec, code: string) {
	return (what: string, ...argv: string[]) => succeeded(git({ argv, cwd: code }), what).trim();
}

export const workspacePlumbing =
	(git: Exec): Exec =>
	(call) =>
		git({
			...call,
			argv: [...NO_HOOKS_OR_REPLACEMENTS, ...call.argv],
			environment: { ...call.environment, GIT_GRAFT_FILE: "" },
		});

export function containsCommit(git: Exec, code: string, integration: string, head: string): boolean {
	const answer = workspacePlumbing(git)({ argv: ["merge-base", "--is-ancestor", head, integration], cwd: code });
	if (answer.status === 1) {
		return false;
	}
	succeeded(answer, "git merge-base");
	return true;
}

class MergeConflict extends Error {}

export function mergeWorkspaceHeads(git: Exec, code: string, target: string, source: string): string {
	if (target === source || containsCommit(git, code, target, source)) {
		return target;
	}
	if (containsCommit(git, code, source, target)) {
		return source;
	}
	const plumbing = workspacePlumbing(git);
	const merged = plumbing({ argv: ["merge-tree", "--write-tree", "--name-only", target, source], cwd: code });
	if (merged.status === 1) {
		const conflicts = merged.stdout.slice(merged.stdout.indexOf("\n") + 1).trim();
		throw new MergeConflict(`Git could not combine ${target} and ${source} due to a merge conflict.\n${conflicts}`);
	}
	const tree = succeeded(merged, "git merge-tree").trim();
	return gitIn(plumbing, code)(
		"git commit-tree",
		...MERGE_IDENTITY,
		"commit-tree",
		tree,
		"--no-gpg-sign",
		"-p",
		target,
		"-p",
		source,
		"-m",
		`Merge ${source} into ${target}`,
	);
}

function remoteBranchesOf(git: Exec, code: string): RemoteBranch[] {
	const listed = gitIn(git, code)(
		"the remote branches",
		"for-each-ref",
		`--format=${FIELDS_OF_A_REMOTE_BRANCH}`,
		REMOTE_BRANCHES,
	);
	return listed
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [name = "", commit = "", pointsTo = ""] = line.split("\0");
			return { name, commit, pointsTo };
		});
}

function branchHeads(remote: readonly RemoteBranch[]) {
	return new Map(
		remote.filter((ref) => !ref.pointsTo).map((ref) => [ref.name.slice(REMOTE_BRANCHES.length), ref.commit]),
	);
}

export const remoteHeadsOf = (git: Exec, code: string) => branchHeads(remoteBranchesOf(git, code));

const identityOfTheClone = (identity: GitIdentity | undefined) =>
	identity ? ["--config", `user.name=${identity.name}`, "--config", `user.email=${identity.email}`] : [];

type Repair = { readonly ticketHead: string; readonly draftHead: string; readonly paths: readonly string[] };
export type WorkspaceWithRefs = Workspace & {
	readonly remoteHeads: ReadonlyMap<string, string>;
	readonly repair?: Repair;
};

function startRepair(git: Exec, code: string, ticketHead: string, draftHead: string): Repair {
	const merge = git({
		argv: [...MERGE_IDENTITY, "-c", "rerere.enabled=false", "merge", "--no-commit", "--no-ff", "--no-edit", draftHead],
		cwd: code,
	});
	if (merge.status !== 1) {
		succeeded(merge, "git merge");
		throw new Error("Git did not reproduce the merge conflict.");
	}
	const files = succeeded(git({ argv: ["diff", "--name-only", "--diff-filter=U", "-z"], cwd: code }), "git diff");
	const paths = files.split("\0").filter(Boolean);
	if (!paths.length || gitIn(git, code)("git rev-parse", "rev-parse", "--verify", "MERGE_HEAD") !== draftHead) {
		throw new Error("Git did not leave the draft merge open for repair.");
	}
	return { ticketHead, draftHead, paths };
}

export function prepareWorkspace(
	source: Source,
	code: string,
	branch: string,
	identity?: GitIdentity,
	parent?: number,
	options?: { readonly repairConflicts: boolean },
): WorkspaceWithRefs {
	const { git } = source;
	const settings = [...NO_SIGNING_IN_THE_CLONE, ...NO_CLEANUP_THAT_ENDS_THE_SHARING, ...identityOfTheClone(identity)];
	cloneOf(source, ["--no-checkout", ...settings], code);
	const remote = remoteBranchesOf(git, code);
	const defaultName = remote.find((each) => each.name === REMOTE_DEFAULT)?.pointsTo ?? "";
	const remoteHeads = branchHeads(remote);
	const remoteDefault = defaultName.slice(REMOTE_BRANCHES.length);
	if (!defaultName.startsWith(REMOTE_BRANCHES) || !remoteHeads.has(remoteDefault)) {
		throw new Error(`The clone has no default branch: ${REMOTE_DEFAULT} names no branch of ${REMOTE}.`);
	}
	const defaultBranch = source.targetBranch ?? remoteDefault;
	const base = remoteHeads.get(defaultBranch);
	if (!base || source.targetBranch === remoteDefault) {
		throw new Error(`The clone has no separate development branch ${defaultBranch}.`);
	}
	const existing = remoteHeads.get(branch);
	const parentHead = parent === undefined ? undefined : remoteHeads.get(branchName(parent));
	const checkout = parent === undefined ? git : workspacePlumbing(git);
	let head = existing ?? parentHead ?? base;
	let pendingDraft: string | undefined;
	if (existing && parentHead) {
		try {
			head = mergeWorkspaceHeads(git, code, existing, parentHead);
		} catch (error) {
			if (!options?.repairConflicts || !(error instanceof MergeConflict)) {
				throw error;
			}
			pendingDraft = parentHead;
		}
	}
	const switchToTheBranch = ["switch", "--quiet", "--no-track", "-c", branch, head];
	succeeded(checkout({ argv: switchToTheBranch, cwd: code, timeoutMs: MOST_MS_OF_A_FULL_CLONE }), "git switch");
	return {
		branch,
		defaultBranch,
		base,
		head,
		branchExisted: existing !== undefined,
		remoteHeads,
		...(pendingDraft && { repair: startRepair(checkout, code, head, pendingDraft) }),
	};
}

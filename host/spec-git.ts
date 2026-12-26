import { branchName } from "../github/names.ts";
import { type Exec, succeeded } from "./exec.ts";
import { pushWithALease } from "./push.ts";
import { mergeWorkspaceHeads, REMOTE, workspacePlumbing } from "./workspace.ts";

export { containsCommit as containsTicket } from "./workspace.ts";

const MOST_PARENT_UPDATES = 5;

function parentHead(git: Exec, code: string, branch: string): string {
	const argv = ["ls-remote", "--refs", REMOTE, `refs/heads/${branch}`];
	const listed = succeeded(git({ argv, cwd: code }), "git ls-remote of the parent branch");
	return listed.split("\t", 1)[0] ?? "";
}

function fetchParent(git: Exec, code: string, head: string): void {
	const local = git({ argv: ["cat-file", "-e", `${head}^{commit}`], cwd: code });
	if (local.status !== 0) {
		const argv = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", REMOTE, head];
		succeeded(git({ argv, cwd: code }), "git fetch of the parent branch");
	}
}

export function integrateTicket(
	git: Exec,
	code: string,
	parent: number,
	head: string,
	base: string,
	beforePush?: (previous: string, integrated: string) => void,
): string {
	const branch = branchName(parent);
	const plumbing = workspacePlumbing(git);
	let current = parentHead(plumbing, code, branch);
	for (let remaining = MOST_PARENT_UPDATES; ; remaining -= 1) {
		if (current) {
			fetchParent(plumbing, code, current);
		}
		const integrated = mergeWorkspaceHeads(git, code, current || base, head);
		beforePush?.(current, integrated);
		if (integrated === current) {
			return integrated;
		}
		try {
			pushWithALease(plumbing, code, integrated, { branch, pushed: current, onRemote: current !== "" });
			return integrated;
		} catch (error) {
			const latest = parentHead(plumbing, code, branch);
			if (latest === integrated) {
				return integrated;
			}
			if (latest === current || (current && !latest) || remaining === 1) {
				throw error;
			}
			current = latest;
		}
	}
}

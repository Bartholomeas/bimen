import { spawnSync } from "node:child_process";
import { GIT_TIME_LIMIT_MS, withoutLocalGitVariables } from "./git-environment.ts";

const WORKFLOWS = ".github/workflows";

export function unpushedWorkflowFilesOf(checkout: string): string[] {
	const options = { cwd: checkout, env: withoutLocalGitVariables(), timeout: GIT_TIME_LIMIT_MS } as const;
	const argv = ["log", "--format=", "--name-only", "--ignore-missing", "HEAD", "--not", "--remotes", "--", WORKFLOWS];
	const git = spawnSync("git", argv, { ...options, encoding: "utf8" });
	const reason = (git.stderr ?? "").trim().split("\n")[0] || git.error?.message || "no reason given";
	return git.status === 0
		? [...new Set(git.stdout.split("\n").filter(Boolean))]
		: [`Git could not read the commits (${reason}).`];
}

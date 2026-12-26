import { FULL_COMMIT } from "./build.ts";
import { ENV, lines, localRemote, MOST_REFS, refName, refuse, run } from "./retirement-metadata.ts";
import type { Host } from "./tick-state.ts";

export type Advertisement = {
	readonly refs: ReadonlyMap<string, string>;
	readonly peeled: ReadonlyMap<string, string>;
	readonly github: boolean;
};

export function advertisedRefs(host: Host, cwd: string, remainingMs: () => number): Advertisement {
	const { cloneUrl, repository } = host;
	const github = /^[a-z\d_.-]+\/[a-z\d_.-]+$/i.test(repository) && cloneUrl === `https://github.com/${repository}.git`;
	if (!github) {
		localRemote(cloneUrl, cwd);
	}
	const { stdout } = run(
		host.git,
		{
			argv: ["--no-replace-objects", "ls-remote", "--", cloneUrl],
			cwd,
			environment: { ...ENV, GIT_ALLOW_PROTOCOL: github ? "https" : "file" },
		},
		remainingMs,
		"remote",
	);
	return parseAdvertisement(stdout, github);
}

function parseAdvertisement(stdout: string, github: boolean): Advertisement {
	const refs = new Map<string, string>();
	const peeled = new Map<string, string>();
	let headSeen = false;
	for (const line of lines(stdout, "remote")) {
		const oid = line.slice(0, 40);
		const name = line.slice(41);
		if (line[40] !== "\t" || !FULL_COMMIT.test(oid)) {
			refuse("remote");
		}
		if (name === "HEAD" && !headSeen) {
			headSeen = true;
			continue;
		}
		const isPeeled = name.endsWith("^{}");
		const base = isPeeled ? name.slice(0, -3) : name;
		const map = isPeeled ? peeled : refs;
		if (!refName(base) || map.has(base)) {
			refuse("remote");
		}
		map.set(base, oid);
		if (refs.size + peeled.size > MOST_REFS) {
			refuse("inventory-limit");
		}
	}
	if (!refs.size || [...peeled.keys()].some((name) => !refs.has(name))) {
		return refuse("remote");
	}
	return { refs, peeled, github };
}

export function confirmsAncestry(host: Host, cwd: string, base: string, tip: string, remainingMs: () => number) {
	const { stdout } = run(
		host.gh,
		{
			argv: [
				"api",
				"--hostname",
				"github.com",
				`repos/${host.repository}/compare/${base}...${tip}?per_page=1`,
				"--jq",
				"{status, merge_base_commit: {sha: .merge_base_commit.sha}}",
			],
			cwd,
			environment: { ...ENV, GH_PROMPT_DISABLED: "1" },
		},
		remainingMs,
		"remote",
	);
	try {
		const result: unknown = JSON.parse(stdout);
		if (typeof result === "object" && result !== null && "status" in result && "merge_base_commit" in result) {
			const mergeBase = result.merge_base_commit;
			if (
				(result.status === "ahead" || result.status === "identical") &&
				typeof mergeBase === "object" &&
				mergeBase !== null &&
				"sha" in mergeBase &&
				mergeBase.sha === base
			) {
				return result.status;
			}
			return undefined;
		}
	} catch {
		return refuse("remote");
	}
	return refuse("remote");
}

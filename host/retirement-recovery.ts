import { FULL_COMMIT } from "./build.ts";
import type { Answer } from "./exec.ts";
import {
	addObject,
	forbiddenRef,
	lines,
	MOST_ANCESTOR_CHECKS,
	MOST_COMPARES,
	MOST_OBJECTS,
	MOST_REFS,
	type Reason,
	refName,
	refuse,
	TYPES,
} from "./retirement-metadata.ts";
import type { Advertisement } from "./retirement-remote-refs.ts";

export type Query = (argv: string[], reason?: Reason, stdin?: string, allowOne?: boolean) => Answer;

type Ref = { readonly name: string; readonly oid: string; readonly type: string };

export function localRefs(query: Query): Ref[] {
	const entries = lines(
		query(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(objecttype)"]).stdout,
		"git-unsafe",
	);
	if (entries.length > MOST_REFS) {
		return refuse("inventory-limit");
	}
	return entries.map((entry) => {
		const [name = "", oid = "", type = "", extra] = entry.split("\0");
		if (
			!refName(name) ||
			forbiddenRef(name) ||
			!FULL_COMMIT.test(oid) ||
			!Object.hasOwn(TYPES, type) ||
			extra !== undefined
		) {
			return refuse("git-unsafe");
		}
		return { name, oid, type };
	});
}

function addUnreachable(query: Query, commits: Set<string>) {
	const { stdout } = query(["fsck", "--full", "--no-reflogs", "--unreachable", "--no-progress"], "unrecoverable");
	for (const occurrence of lines(stdout, "unrecoverable")) {
		const [kind = "", type = "", oid = "", extra] = occurrence.split(" ");
		if (kind !== "unreachable" || !Object.hasOwn(TYPES, type) || !FULL_COMMIT.test(oid) || extra !== undefined) {
			refuse("unrecoverable");
		}
		if (type === "commit") {
			addObject(commits, oid);
		}
	}
}

function classifyObjects(query: Query, wanted: string[]) {
	if (wanted.length > MOST_OBJECTS) {
		return refuse("inventory-limit");
	}
	const { stdout } = query(
		["cat-file", "--batch-check=%(objectname) %(objecttype)"],
		"unrecoverable",
		`${wanted.join("\n")}\n`,
	);
	const types = lines(stdout, "unrecoverable");
	if (types.length !== wanted.length) {
		return refuse("unrecoverable");
	}
	return new Map(
		wanted.map((oid, i) => {
			const row = types[i] ?? "";
			const type = row.slice(41);
			if (!row.startsWith(`${oid} `) || (!Object.hasOwn(TYPES, type) && type !== "missing")) {
				return refuse("unrecoverable");
			}
			return [oid, type] as const;
		}),
	);
}

type RecoveryObjects = {
	readonly commits: ReadonlySet<string>;
	readonly remoteTips: ReadonlySet<string>;
	readonly candidateTips: ReadonlySet<string>;
	readonly classified: ReadonlyMap<string, string>;
};

export function recoveryObjects(
	query: Query,
	head: string,
	reflog: ReadonlySet<string>,
	local: readonly Ref[],
	remote: Advertisement,
): RecoveryObjects {
	const commits = new Set([head]);
	addUnreachable(query, commits);
	for (const { name, oid, type } of local) {
		if (name.startsWith("refs/tags/") || type !== "commit") {
			if (remote.refs.get(name) !== oid) {
				return refuse("unrecoverable");
			}
		} else {
			addObject(commits, oid);
		}
	}
	const remoteTips = new Set([...remote.refs.values(), ...remote.peeled.values()]);
	const classified = classifyObjects(query, [...new Set([...commits, ...reflog, ...remoteTips])]);
	for (const oid of reflog) {
		if (classified.get(oid) === "commit") {
			addObject(commits, oid);
		} else if (classified.get(oid) === "missing" || !remoteTips.has(oid)) {
			return refuse("unrecoverable");
		}
	}

	const candidateTips = new Set([...remote.refs].map(([name, oid]) => remote.peeled.get(name) ?? oid));
	return { commits, remoteTips, candidateTips, classified };
}

export function recoverCommits(
	query: Query,
	{ commits, remoteTips, candidateTips, classified }: RecoveryObjects,
	missingAncestry?: (base: string, tip: string) => string | undefined,
) {
	const sortedTips = [...candidateTips].sort();
	const localTips = sortedTips.filter((oid) => classified.get(oid) === "commit");
	const missingTips = missingAncestry ? sortedTips.filter((oid) => classified.get(oid) === "missing") : [];
	let ancestorChecks = 0;
	let compares = 0;
	return [...commits].sort().map((oid) => {
		if (classified.get(oid) !== "commit") {
			return refuse("unrecoverable");
		}
		if (remoteTips.has(oid)) {
			return [oid, oid, "advertised"];
		}
		const localTip = localTips.find((tip) => {
			if (++ancestorChecks > MOST_ANCESTOR_CHECKS) {
				return refuse("inventory-limit");
			}
			return query(["merge-base", "--is-ancestor", oid, tip], "unrecoverable", undefined, true).status === 0;
		});
		if (localTip) {
			return [oid, localTip, "local"];
		}
		for (const tip of missingTips) {
			if (++compares > MOST_COMPARES) {
				return refuse("inventory-limit");
			}
			const status = missingAncestry?.(oid, tip);
			if (status) {
				return [oid, tip, status];
			}
		}
		return refuse("unrecoverable");
	});
}

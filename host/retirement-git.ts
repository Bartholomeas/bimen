import { hash } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { FULL_COMMIT } from "./build.ts";
import type { Answer } from "./exec.ts";
import { privateFolder } from "./private-inventory.ts";
import {
	addObject,
	boundedRead,
	budget,
	CheckoutRefusal,
	EXACT,
	forbiddenRef,
	GIT_FLAGS,
	hasControl,
	inside,
	LOCAL_ENV,
	lines,
	MOST_ANCESTOR_CHECKS,
	MOST_COMPARES,
	MOST_CONFIG_BYTES,
	MOST_OBJECTS,
	MOST_REFS,
	metadataOf,
	type Reason,
	refName,
	refuse,
	run,
	safeConfig,
	stamp,
	TYPES,
} from "./retirement-metadata.ts";
import { type Advertisement, advertisedRefs, confirmsAncestry } from "./retirement-remote-refs.ts";
import type { RunFolder } from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

type Query = (argv: string[], reason?: Reason, stdin?: string, allowOne?: boolean) => Answer;

function cleanHead(query: Query, head: string) {
	if (query(["rev-parse", "--verify", "HEAD"]).stdout !== `${head}\n`) {
		refuse("dirty");
	}
	for (const entry of lines(query(["ls-files", "--stage", "-v", "-z"]).stdout, "git-unsafe", "\0")) {
		if (!/^H (?:100644|100755|120000) [0-9a-f]{40} 0\t.+/s.test(entry)) {
			refuse("git-unsafe");
		}
	}
	const monitored = lines(query(["ls-files", "-f", "-z"]).stdout, "git-unsafe", "\0");
	if (monitored.some((entry) => !entry.startsWith("H "))) {
		refuse("git-unsafe");
	}
	const { stdout } = query([
		"status",
		"--porcelain=v1",
		"-z",
		"--no-renames",
		"--untracked-files=all",
		"--ignored=matching",
		"--ignore-submodules=none",
	]);
	if (stdout) {
		refuse("dirty");
	}
}

type Ref = { readonly name: string; readonly oid: string; readonly type: string };

function localRefs(query: Query): Ref[] {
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

function recoveryObjects(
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

function recoverCommits(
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

type Pin = readonly [path: string, info: BigIntStats];

function usingPins(pins: readonly Pin[], inspect: (guard: () => void) => string) {
	const handles: [path: string, version: string, fd: number][] = [];
	const guard = () => {
		try {
			for (const [path, version, fd] of handles) {
				if (version !== stamp(fstatSync(fd, EXACT)) || version !== stamp(lstatSync(path, EXACT))) {
					refuse("changed");
				}
			}
		} catch {
			refuse("changed");
		}
	};
	try {
		for (const [path, info] of pins) {
			const directory = info.isDirectory() ? constants.O_DIRECTORY : 0;
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | directory);
			handles.push([path, stamp(info), fd]);
		}
		guard();
		const result = inspect(guard);
		guard();
		return result;
	} finally {
		for (const [, , fd] of handles) {
			closeSync(fd);
		}
	}
}

function sameMetadata(git: string, device: bigint, remainingMs: () => number, expected: string) {
	try {
		if (metadataOf(git, device, remainingMs) !== expected) {
			refuse("changed");
		}
	} catch (error) {
		if (error instanceof CheckoutRefusal && error.message === "inventory-limit") {
			throw error;
		}
		refuse("changed");
	}
}

type CheckoutInspection = {
	readonly query: Query;
	readonly metadata: string;
	readonly cwd: string;
	readonly remainingMs: () => number;
};

function inspectCheckout(
	folder: RunFolder,
	host: Pick<Host, "git">,
	cwd: string,
	git: string,
	device: bigint,
	[config, configInfo]: Pin,
	guard: () => void,
	inspect: (checkout: CheckoutInspection) => string,
	reflog?: Set<string>,
) {
	const remainingMs = budget();
	const metadata = metadataOf(git, device, remainingMs, reflog);
	const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
		boundedRead(config, configInfo, MOST_CONFIG_BYTES),
	);
	// Git parses pinned bytes outside the checkout; even an include directive is just data here.
	safeConfig(
		run(
			host.git,
			{
				argv: ["config", "--file", "-", "--no-includes", "--null", "--list"],
				stdin: text,
				cwd,
				environment: LOCAL_ENV,
			},
			remainingMs,
			"git-unsafe",
		).stdout,
	);
	const query: Query = (argv, reason = "git-unsafe", stdin, allowOne) => {
		guard();
		const answer = run(
			host.git,
			{
				argv: [`--git-dir=${git}`, `--work-tree=${folder.code}`, ...GIT_FLAGS, ...argv],
				cwd,
				environment: LOCAL_ENV,
				...(stdin === undefined ? {} : { stdin }),
			},
			remainingMs,
			reason,
			allowOne,
		);
		guard();
		return answer;
	};
	const proof = inspect({ query, metadata, cwd, remainingMs });
	guard();
	sameMetadata(git, device, remainingMs, metadata);
	return proof;
}

type LocalCheckout = Pick<Host, "git" | "runsRoot">;

function withCheckout(
	folder: RunFolder,
	host: LocalCheckout,
	inspect: (checkout: CheckoutInspection) => string,
	reflog?: Set<string>,
) {
	try {
		const cwd = realpathSync.native(host.runsRoot);
		if (
			folder.root === cwd ||
			!inside(cwd, folder.root) ||
			folder.work !== join(folder.root, "work") ||
			folder.code !== join(folder.work, "code")
		) {
			return refuse("git-unsafe");
		}
		const work = privateFolder(folder.work);
		const checkout = privateFolder(folder.code);
		const git = join(folder.code, ".git");
		const gitDir = privateFolder(git);
		const config = join(git, "config");
		const index = join(git, "index");
		const configInfo = lstatSync(config, EXACT);
		const indexInfo = lstatSync(index, EXACT);
		if (work.dev !== checkout.dev || gitDir.dev !== checkout.dev || !configInfo.isFile() || !indexInfo.isFile()) {
			return refuse("git-unsafe");
		}
		const pins = [
			[folder.work, work],
			[folder.code, checkout],
			[git, gitDir],
			[config, configInfo],
			[index, indexInfo],
		] as const;
		return usingPins(pins, (guard) =>
			inspectCheckout(folder, host, cwd, git, checkout.dev, pins[3], guard, inspect, reflog),
		);
	} catch (error) {
		if (error instanceof CheckoutRefusal) {
			throw error;
		}
		return refuse("git-unsafe");
	}
}

export function checkoutProof(folder: RunFolder, host: Host, head: string): string {
	if (!FULL_COMMIT.test(head)) {
		return refuse("git-unsafe");
	}
	const reflog = new Set<string>();
	return withCheckout(
		folder,
		host,
		({ query, metadata, cwd, remainingMs }) => {
			cleanHead(query, head);
			const local = localRefs(query);
			const remote = advertisedRefs(host, cwd, remainingMs);
			const objects = recoveryObjects(query, head, reflog, local, remote);
			const recovered = recoverCommits(
				query,
				objects,
				remote.github ? (base, tip) => confirmsAncestry(host, cwd, base, tip, remainingMs) : undefined,
			);
			return hash(
				"sha256",
				JSON.stringify([
					head,
					metadata,
					host.repository,
					host.cloneUrl,
					local,
					[...remote.refs].sort(),
					[...remote.peeled].sort(),
					recovered,
				]),
			);
		},
		reflog,
	);
}

const pathKey = (path: string) => path.normalize("NFC").toUpperCase().normalize("NFC");

function rejectTrackedArtifact(query: Query, head: string, target: string) {
	const belowTarget = `${target}/`;
	for (const [argv, format] of [
		[["ls-files", "--stage", "--full-name", "-z"], /^(?:100644|100755|120000|160000) [0-9a-f]{40} [0-3]$/],
		[
			["ls-tree", "-r", "-t", "--full-tree", "-z", head],
			/^(040000 tree|100644 blob|100755 blob|120000 blob|160000 commit) [0-9a-f]{40}$/,
		],
	] as const) {
		for (const row of lines(query([...argv]).stdout, "git-unsafe", "\0")) {
			const tab = row.indexOf("\t");
			const name = row.slice(tab + 1);
			if (tab < 0 || !name || name.includes("\uFFFD") || !format.test(row.slice(0, tab))) {
				refuse("git-unsafe");
			}
			const key = pathKey(name);
			if (
				key === target ||
				key.startsWith(belowTarget) ||
				(!row.startsWith("040000 ") && target.startsWith(`${key}/`))
			) {
				refuse("artifact-tracked");
			}
		}
	}
}

export function artifactCheckoutProof(
	folder: RunFolder,
	host: LocalCheckout,
	path: string | null,
	inputs?: ReadonlyMap<string, string>,
): string {
	const target = path === null ? null : pathKey(path);
	if (
		path !== null &&
		(hasControl(path) ||
			path.split("/").some((part) => !part || part === "." || part === "..") ||
			target === ".GIT" ||
			target?.startsWith(".GIT/"))
	) {
		return refuse("git-unsafe");
	}
	return withCheckout(folder, host, ({ query, metadata }) => {
		const [head, extra] = lines(query(["rev-parse", "--verify", "HEAD^{commit}"]).stdout, "git-unsafe");
		if (!head || extra !== undefined || !FULL_COMMIT.test(head)) {
			return refuse("git-unsafe");
		}
		if (target !== null) {
			rejectTrackedArtifact(query, head, target);
		}
		for (const [name, text] of inputs ?? []) {
			if (query(["cat-file", "blob", `${head}:${name}`]).stdout !== text) {
				return refuse("git-unsafe");
			}
		}
		return hash("sha256", JSON.stringify([head, metadata, inputs && [...inputs]]));
	});
}

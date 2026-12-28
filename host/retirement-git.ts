import { hash } from "node:crypto";
import { type BigIntStats, closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { FULL_COMMIT } from "./build.ts";
import { privateFolder } from "./private-inventory.ts";
import {
	boundedRead,
	budget,
	CheckoutRefusal,
	EXACT,
	GIT_FLAGS,
	hasControl,
	inside,
	LOCAL_ENV,
	lines,
	MOST_CONFIG_BYTES,
	metadataOf,
	refuse,
	run,
	safeConfig,
	stamp,
} from "./retirement-metadata.ts";
import { localRefs, type Query, recoverCommits, recoveryObjects } from "./retirement-recovery.ts";
import { advertisedRefs, confirmsAncestry } from "./retirement-remote-refs.ts";
import type { RunFolder } from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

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

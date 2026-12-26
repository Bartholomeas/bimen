import { lstatSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { mergedRunPull } from "../github/pull-requests.ts";
import { type Exec, execOf } from "./exec.ts";
import { pinnedPrivateEntry, privateFolder, unchangedPrivateEntry } from "./private-inventory.ts";
import { artifactCheckoutProof } from "./retirement-git.ts";
import { cleanupStatus } from "./retirement-record.ts";
import { runFolderOf } from "./run-folder.ts";

const paths = {
	"work/code/target": "rust",
	"work/code/src-tauri/target": "rust",
	"work/home/Library/pnpm/store": "pnpm",
	"work/home/pnpm-store": "pnpm",
	"work/home/.pnpm-store": "pnpm",
	"work/home/Library/Caches/pnpm": "pnpm",
	"work/home/.local/share/pnpm/store": "pnpm",
	"work/home/.cache/pnpm": "pnpm",
	"work/code/node_modules": "dependencies",
} as const;

function marker(path: string) {
	const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!info?.isFile() || !info.size || info.size > 8388608n || realpathSync.native(path) !== path) {
		return;
	}
	const bytes = Buffer.alloc(Number(info.size));
	pinnedPrivateEntry(path, info, (fd) => {
		if (readSync(fd, bytes) !== bytes.length) {
			throw Error("incomplete-marker");
		}
	});
	return bytes;
}

function directory(path: string) {
	return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && realpathSync.native(path) === path;
}

function evidence(path: string, group: string, code: string) {
	if (group === "rust") {
		const tag = marker(join(path, "CACHEDIR.TAG"))?.toString().split(/\r?\n/);
		if (
			tag?.[0] !== "Signature: 8a477f597d28d172789f06886806bc55" ||
			tag[1] !== "# This file is a cache directory tag created by cargo."
		) {
			return "missing-cargo-tag";
		}
		return ["debug", "release"].some((profile) => directory(join(path, profile, ".fingerprint")))
			? "cargo-layout"
			: "unknown-cargo-layout";
	}
	if (group === "pnpm") {
		if (path.endsWith("/pnpm")) {
			return ["metadata-v1.3", "v12/metadata", "v12/metadata-v1.3"].some((name) => directory(join(path, name)))
				? "pnpm-metadata"
				: "unknown-cache-layout";
		}
		return ["v10", "v11"].some(
			(version) =>
				directory(join(path, version, "files")) &&
				(directory(join(path, version, "index")) ||
					lstatSync(join(path, version, "index.db"), { throwIfNoEntry: false })?.isFile()),
		)
			? "pnpm-store-layout"
			: "unknown-store-layout";
	}
	return dependencyEvidence(path, code);
}

function dependencyEvidence(path: string, code: string) {
	if (!marker(join(code, "package.json"))) {
		return "missing-manifest";
	}
	const lock = marker(join(code, "pnpm-lock.yaml"));
	if (lock) {
		const installed = marker(join(path, ".pnpm/lock.yaml"));
		if (!installed) {
			return "missing-installed-lock";
		}
		return installed.equals(lock) ? "matching-pnpm-lock" : "different-pnpm-lock";
	}
	const npm = marker(join(code, "package-lock.json"));
	if (!npm) {
		return "missing-lockfile";
	}
	const installed = marker(join(path, ".package-lock.json"));
	if (!installed) {
		return "missing-installed-lock";
	}
	const packages = JSON.parse(npm.toString()).packages;
	const actual = JSON.parse(installed.toString()).packages;
	const names = Object.keys(actual);
	return names.length &&
		names.every(
			(name) =>
				name.startsWith("node_modules/") &&
				actual[name].integrity &&
				packages[name]?.integrity === actual[name].integrity &&
				packages[name].version === actual[name].version,
		)
		? "matching-npm-metadata"
		: "different-npm-metadata";
}

function locate(root: string, relative: string, device: bigint) {
	let here = root;
	for (const part of relative.split("/")) {
		here = join(here, part);
		if (!lstatSync(here, { throwIfNoEntry: false })) {
			return;
		}
		if (privateFolder(here).dev !== device) {
			throw Error("foreign-device");
		}
	}
	return privateFolder(here);
}

type Merge = number | null | "unavailable";
function disposition(mergedPR: Merge, layout: string) {
	if (mergedPR === "unavailable") {
		return "merge-unverified";
	}
	if (!mergedPR) {
		return "no-verified-merge";
	}
	return /^(cargo-layout|pnpm-store-layout|pnpm-metadata|matching-)/.test(layout) ? "contents-unverified" : layout;
}

// Inventory is separate from proof-bearing rows. Neither layout nor a lockfile authenticates local file contents.
export function artifactInventory(
	root: string,
	git: Exec,
	repositories: readonly string[],
	githubFor: (repository: string) => Exec | undefined,
) {
	const device = privateFolder(root).dev;
	const runs = cleanupStatus(root).runs;
	const merges = new Map<string, Merge>();
	const rows = [];
	const skipped = [];
	for (const run of runs) {
		const { id, repository, issue, role, attempt } = run;
		if (
			!repository ||
			!issue ||
			!repositories.includes(repository) ||
			run.state === "active" ||
			run.state === "interrupted"
		) {
			skipped.push({ id, reason: run.reason });
			continue;
		}
		const key = `${repository}#${issue}`;
		if (!merges.has(key)) {
			try {
				const gh = githubFor(repository);
				merges.set(key, gh ? (mergedRunPull(gh, repository, issue)?.number ?? null) : "unavailable");
			} catch {
				merges.set(key, "unavailable");
			}
		}
		const mergedPR = merges.get(key) ?? null;
		rows.push(...inventoryRun(root, device, git, { run: id, repository, issue, role, attempt, mergedPR }));
	}
	return { runs: runs.length, skipped, rows };
}

type Context = {
	run: string;
	repository: string;
	issue: number;
	role: string | null;
	attempt: number | null;
	mergedPR: Merge;
};
const du = execOf("/usr/bin/du", 180_000);

function inspectionReason(error: unknown) {
	return error instanceof Error &&
		["artifact-tracked", "git-unsafe", "size-unavailable", "unsafe-path"].includes(error.message)
		? error.message
		: "inspection-failed";
}

function inventoryRun(root: string, device: bigint, git: Exec, context: Context) {
	const folder = runFolderOf(root, context.run);
	const rows = [];
	const targets = [];
	for (const [artifactPath, group] of Object.entries(paths)) {
		const path = join(folder.root, artifactPath);
		const base = { ...context, group, artifactPath };
		try {
			const stamp = locate(folder.root, artifactPath, device);
			if (stamp) {
				targets.push({ base, path, stamp });
			}
		} catch {
			rows.push({ ...base, workBytes: null, state: "blocked", reason: "unsafe-path" });
		}
	}
	if (!targets.length) {
		return rows;
	}
	const result = du({ argv: ["-skx", ...targets.map(({ path }) => path)], environment: { LC_ALL: "C" } });
	const sizes = new Map(
		result.stdout
			.trimEnd()
			.split("\n")
			.map((line) => {
				const [size, path] = line.split("\t");
				return [path, size] as const;
			}),
	);
	for (const { base, path, stamp } of targets) {
		let workBytes: string | null = null;
		try {
			const size = sizes.get(path);
			if (result.status || result.stderr || !size || !/^\d+$/.test(size)) {
				throw Error("size-unavailable");
			}
			const latest = locate(folder.root, base.artifactPath, device);
			if (!latest) {
				throw Error("unsafe-path");
			}
			unchangedPrivateEntry(stamp, latest);
			workBytes = String(BigInt(size) * 1024n);
			const layout = evidence(path, base.group, folder.code);
			if (base.artifactPath.startsWith("work/code/")) {
				artifactCheckoutProof(folder, { git, runsRoot: root }, base.artifactPath.slice("work/code/".length));
			}
			const reason = disposition(context.mergedPR, layout);
			rows.push({
				...base,
				workBytes,
				layout,
				state: reason === "contents-unverified" ? "unverified" : "blocked",
				reason,
			});
		} catch (error) {
			rows.push({ ...base, workBytes, state: "blocked", reason: inspectionReason(error) });
		}
	}
	return rows;
}

import { createHash, randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { RUN_HOME_FOLDER, RUN_TEMP_FOLDER } from "../extension/work-folder.ts";
import { pinnedPrivateEntry, pinnedPrivateFolder, privateFolder } from "./private-inventory.ts";
import { type RunFolder, WORK_FOLDER } from "./run-folder.ts";

const EXACT = { bigint: true } as const;
const MOST_ENTRIES = 1_000_000;
const MOST_DEPTH = 48;
const OPEN_DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const LIMIT = "inventory-limit";
const UNSAFE = "unsafe-tree";
const UNKNOWN_ARTIFACT = "unknown-artifact-data";

const identity = (entry: BigIntStats) => `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
const content = (entry: BigIntStats) => `${identity(entry)}:${entry.mode}:${entry.mtimeNs}:${entry.size}`;
const version = (entry: BigIntStats) => `${content(entry)}:${entry.ctimeNs}:${entry.nlink}`;

export function retirementMountOf(fd: number): string {
	if (process.platform !== "linux") {
		return "";
	}
	const id = /^mnt_id:\s+(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"))?.[1];
	if (id === undefined) {
		throw Error(UNSAFE);
	}
	return id;
}

function pin<T>(path: string, info: BigIntStats, inspect: (parent: string, fd: number) => T): T {
	const fd = openSync(path, OPEN_DIRECTORY);
	try {
		const pinned = fstatSync(fd, EXACT);
		if (identity(pinned) !== identity(info)) {
			throw Error(UNSAFE);
		}
		return inspect(pinnedPrivateFolder(fd, pinned), fd);
	} finally {
		closeSync(fd);
	}
}

type Entry = {
	readonly kind: "directory" | "file" | "symlink" | "socket";
	readonly size: bigint;
	readonly info: BigIntStats;
};

type Inventory = {
	readonly stamp: string;
	readonly bytes: bigint;
	readonly entries: ReadonlyMap<string, Entry>;
	readonly base: BigIntStats;
};

export type RetirementTree = {
	readonly stamp: string;
	readonly bytes: bigint;
	readonly entries: ReadonlyMap<string, Pick<Entry, "kind" | "size">>;
	readonly unchanged: () => boolean;
	readonly remove: (
		held: () => boolean,
		prepare: () => boolean,
		ready?: (pin: { readonly fd: number; readonly path: string }) => boolean,
	) => "changed" | "removed" | "interrupted";
};

function entryKind(info: BigIntStats, socketAllowed: boolean): Entry["kind"] {
	if (info.isDirectory()) {
		return "directory";
	}
	if (info.isFile()) {
		return "file";
	}
	if (info.isSymbolicLink()) {
		return "symlink";
	}
	if (info.isSocket() && socketAllowed) {
		return "socket";
	}
	throw Error(UNSAFE);
}

type ValidateEntry = (path: string, relative: string, info: BigIntStats, mount: string) => boolean;
type SocketAllowed = (relative: string) => boolean;

function walk(
	root: string,
	device: bigint,
	mount: string,
	validateEntry?: ValidateEntry,
	socketAllowed?: SocketAllowed,
): Inventory {
	const entries = new Map<string, Entry>();
	const hardlinks = new Set<string>();
	let remaining = MOST_ENTRIES;
	let bytes = 0n;
	function visit(path: string, relative: string, depth: number) {
		const current = lstatSync(path, EXACT);
		if (current.dev !== device) {
			throw Error(UNSAFE);
		}
		if (validateEntry && !validateEntry(path, relative, current, mount)) {
			throw Error(UNKNOWN_ARTIFACT);
		}
		const kind = entryKind(current, socketAllowed?.(relative) === true);
		entries.set(relative, { kind, size: current.size, info: current });
		if (kind === "directory") {
			directory(path, current, relative, depth);
		}
		if (kind === "directory" || current.nlink === 1n) {
			bytes += current.blocks * 512n;
		} else {
			const id = identity(current);
			if (!hardlinks.has(id)) {
				hardlinks.add(id);
				bytes += current.blocks * 512n;
			}
		}
	}

	function directory(path: string, info: BigIntStats, relative: string, depth: number) {
		if (depth > MOST_DEPTH) {
			throw Error(LIMIT);
		}
		if (info.dev !== device || !info.isDirectory()) {
			throw Error(UNSAFE);
		}
		pinnedPrivateEntry(path, info, (fd) => {
			if (retirementMountOf(fd) !== mount) {
				throw Error(UNSAFE);
			}
			const parent = pinnedPrivateFolder(fd, info);
			const dir = opendirSync(parent);
			try {
				for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
					if (--remaining < 0) {
						throw Error(LIMIT);
					}
					const name = entry.name;
					if (name.includes("\uFFFD") || name.includes("/")) {
						throw Error(UNSAFE);
					}
					visit(join(parent, name), join(relative, name), depth + 1);
				}
			} finally {
				dir.closeSync();
			}
		});
	}
	const base = lstatSync(root, EXACT);
	directory(root, base, "", 0);
	bytes += base.blocks * 512n;

	const digest = createHash("sha256").update(`${content(base)}:${base.nlink}`);
	for (const [key, entry] of [...entries].sort(([a], [b]) => (a < b ? -1 : Number(a > b)))) {
		digest.update("\n").update(JSON.stringify([key, version(entry.info)]));
	}
	return { stamp: digest.digest("hex"), bytes, entries, base };
}

function removeTree(root: string, tree: Inventory, mount: string, attached: () => boolean, held: () => boolean) {
	const unlinked = new Map<string, bigint>();
	function verify(path: string, relative: string, parentAttached: () => boolean) {
		if (!held() || !parentAttached()) {
			throw Error(UNSAFE);
		}
		const info = lstatSync(path, EXACT);
		const expected = relative ? tree.entries.get(relative)?.info : tree.base;
		if (expected === undefined || content(info) !== content(expected)) {
			throw Error(UNSAFE);
		}
		const id = identity(info);
		const alreadyUnlinked = unlinked.get(id) ?? 0n;
		if (
			info.nlink !== expected.nlink - alreadyUnlinked ||
			(alreadyUnlinked === 0n && info.ctimeNs !== expected.ctimeNs)
		) {
			throw Error(UNSAFE);
		}
		return { info, id, alreadyUnlinked };
	}

	function remove(path: string, relative: string, parentAttached: () => boolean) {
		const { info, id, alreadyUnlinked } = verify(path, relative, parentAttached);
		if (!info.isDirectory()) {
			if (!held() || !parentAttached() || version(lstatSync(path, EXACT)) !== version(info)) {
				throw Error(UNSAFE);
			}
			unlinkSync(path);
			if (info.nlink > 1n) {
				unlinked.set(id, alreadyUnlinked + 1n);
			}
			return;
		}
		pin(path, info, (parent, fd) => {
			const stillAttached = () => parentAttached() && identity(lstatSync(path, EXACT)) === id;
			if (retirementMountOf(fd) !== mount || !held() || !stillAttached()) {
				throw Error(UNSAFE);
			}
			const dir = opendirSync(parent);
			try {
				for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
					if (entry.name.includes("\uFFFD") || entry.name.includes("/")) {
						throw Error(UNSAFE);
					}
					remove(join(parent, entry.name), join(relative, entry.name), stillAttached);
				}
			} finally {
				dir.closeSync();
			}
			if (!held() || !stillAttached()) {
				throw Error(UNSAFE);
			}
			rmdirSync(path);
		});
	}
	remove(root, "", attached);
}

const disposableSocket = (relative: string) =>
	relative === RUN_HOME_FOLDER ||
	relative.startsWith(`${RUN_HOME_FOLDER}/`) ||
	relative === RUN_TEMP_FOLDER ||
	relative.startsWith(`${RUN_TEMP_FOLDER}/`);

export function retirementTree(folder: RunFolder): RetirementTree {
	if (folder.work !== join(folder.root, WORK_FOLDER)) {
		throw Error(UNSAFE);
	}
	return retirementSubtree(folder.root, WORK_FOLDER, undefined, undefined, disposableSocket);
}

export function retirementSubtree(
	directory: string,
	name: string,
	expected?: (info: BigIntStats) => boolean,
	validateEntry?: ValidateEntry,
	socketAllowed?: SocketAllowed,
): RetirementTree {
	let root: BigIntStats;
	let tree: Inventory;
	try {
		if (!/^[a-zA-Z0-9._+-]+$/.test(name) || name === "." || name === "..") {
			throw Error(UNSAFE);
		}
		root = privateFolder(directory);
		tree = pin(directory, root, (parent, fd) =>
			walk(join(parent, name), root.dev, retirementMountOf(fd), validateEntry, socketAllowed),
		);
		if ((expected && !expected(tree.base)) || identity(privateFolder(directory)) !== identity(root)) {
			throw Error(UNSAFE);
		}
	} catch (error) {
		throw Error(
			error instanceof Error && (error.message === LIMIT || error.message === UNKNOWN_ARTIFACT)
				? error.message
				: UNSAFE,
		);
	}
	const { stamp, bytes, entries } = tree;
	const attached = () => identity(privateFolder(directory)) === identity(root);
	return {
		stamp,
		bytes,
		entries,
		unchanged() {
			try {
				return pin(
					directory,
					root,
					(parent, fd) =>
						walk(join(parent, name), root.dev, retirementMountOf(fd), validateEntry, socketAllowed).stamp === stamp &&
						attached(),
				);
			} catch {
				return false;
			}
		},
		remove(held, prepare, ready = () => true) {
			let quarantined = false;
			try {
				if (!held()) {
					return "changed";
				}
				return pin(directory, root, (parent, fd) => {
					const mount = retirementMountOf(fd);
					const path = join(parent, name);
					const quarantine = join(parent, `.retiring-${randomUUID()}`);
					if (!prepare() || !held()) {
						return "changed";
					}
					const latest = walk(path, root.dev, mount, validateEntry, socketAllowed);
					if (latest.stamp !== stamp || !ready({ fd, path: directory }) || !held() || !attached()) {
						return "changed";
					}
					if (version(lstatSync(path, EXACT)) !== version(latest.base)) {
						return "changed";
					}
					renameSync(path, quarantine);
					quarantined = true;
					if (!held()) {
						return "interrupted";
					}
					const detached = walk(quarantine, root.dev, mount, validateEntry, socketAllowed);
					if (detached.stamp !== stamp) {
						return "interrupted";
					}
					removeTree(quarantine, detached, mount, attached, held);
					return "removed";
				});
			} catch {
				return quarantined ? "interrupted" : "changed";
			}
		},
	};
}

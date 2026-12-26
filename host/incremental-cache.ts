import { hash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { checkoutOf } from "../extension/work-folder.ts";
import { parseRunId, runId } from "../github/names.ts";
import { pinnedPrivateEntry, pinnedPrivateFolder, privateFolder } from "./private-inventory.ts";
import { type RetirementTree, retirementMountOf, retirementSubtree } from "./retirement-tree.ts";
import { type RunFolder, WORK_FOLDER } from "./run-folder.ts";

const dependencies = {
	"node-modules": "work/code/node_modules",
	"pnpm-mac-store": "work/home/Library/pnpm/store",
	"pnpm-store": "work/home/pnpm-store",
	"pnpm-dot-store": "work/home/.pnpm-store",
	"pnpm-linux-store": "work/home/.local/share/pnpm/store",
	"pnpm-mac-cache": "work/home/Library/Caches/pnpm",
	"pnpm-linux-cache": "work/home/.cache/pnpm",
} as const;
const verifiedPaths = {
	"cargo-debug": "work/code/target/debug/incremental",
	"cargo-release": "work/code/target/release/incremental",
	"tauri-debug": "work/code/src-tauri/target/debug/incremental",
	"tauri-release": "work/code/src-tauri/target/release/incremental",
	...dependencies,
};
const operatorPaths = {
	"cargo-target": "work/code/target",
	"tauri-target": "work/code/src-tauri/target",
	...dependencies,
};
const paths = new Map<string, string>(Object.entries(verifiedPaths));
export const artifactKinds = Object.keys(verifiedPaths);
export const manualKinds = Object.entries(operatorPaths).map(([name, path]) => {
	const kind = `manual-${name}`;
	paths.set(kind, path);
	return kind;
});
type ArtifactKind = keyof typeof verifiedPaths | `manual-${keyof typeof operatorPaths}`;

const EXACT = { bigint: true } as const;
const DIRECTORY = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const TAG_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
const CARGO_TAG = "# This file is a cache directory tag created by cargo.";
const MAX_TAG_BYTES = 4096;
const MAX_PROFILE_ENTRIES = 16_384;
const CRATE = /^[A-Za-z0-9_]+-[a-z0-9]{13}$/;
const SESSION = /^(s-[a-z0-9]+-[a-z0-9]+)-[a-z0-9]+$/;
const LOCK = /^s-[a-z0-9]+-[a-z0-9]+(?:-[a-z0-9]+)?\.lock$/;
const OBJECT = /^[a-z0-9]{1,25}\.(?:o|obj)$/;
const SESSION_FILES = ["dep-graph.bin", "query-cache.bin", "work-products.bin"] as const;
const MACH_O = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
const COFF_MACHINES = new Set([0x014c, 0x8664, 0x01c0, 0x01c4, 0xaa64]);
const UNSAFE = "unsafe-tree";
const UNKNOWN = "unknown-artifact-data";
const BAD_TAG = "unverified-cargo-cache";

export function artifactPath(kind: ArtifactKind): string {
	const path = paths.get(kind);
	if (!path) {
		throw Error(UNSAFE);
	}
	return path;
}

export type ArtifactTarget = { readonly kind: ArtifactKind; readonly run: string };

export function artifactTarget(id: string): ArtifactTarget | undefined {
	const [kindName, scope, scopedRun, extra] = id.split("+", 4);
	const kind = kindName && paths.has(kindName) ? (kindName as ArtifactKind) : undefined;
	if (
		!kind ||
		!scope ||
		extra !== undefined ||
		(scopedRun !== undefined && (scope.length !== 24 || /[^a-f0-9]/.test(scope)))
	) {
		return undefined;
	}
	const name = scopedRun ?? scope;
	const parsed = parseRunId(name);
	if (
		!parsed ||
		/[^A-Za-z0-9_.-]/.test(parsed.repository) ||
		![parsed.issue, parsed.attempt].every((n) => Number.isSafeInteger(n) && n > 0) ||
		runId(parsed) !== name
	) {
		return undefined;
	}
	return { kind, run: id.slice(kind.length + 1) };
}

function identity(info: BigIntStats) {
	return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

type Profile = {
	readonly canonical: string;
	readonly pinned: string;
	readonly target: string;
	readonly device: bigint;
	readonly mount: string;
	readonly ancestry: readonly string[];
};

function withProfile<T>(folder: RunFolder, kind: ArtifactKind, inspect: (profile: Profile) => T): T | undefined {
	const runsRoot = dirname(folder.root);
	if (
		join(runsRoot, basename(folder.root)) !== folder.root ||
		folder.work !== join(folder.root, WORK_FOLDER) ||
		folder.code !== checkoutOf(folder.work)
	) {
		throw Error(UNSAFE);
	}
	const parts = [basename(folder.root), ...artifactPath(kind).split(sep).slice(0, -1)];
	const root = privateFolder(runsRoot);
	const ancestry: string[] = [];
	function visit(path: string, canonical: string, index: number, mount?: string): T | undefined {
		const entry = lstatSync(path, { ...EXACT, throwIfNoEntry: false });
		if (!entry) {
			return undefined;
		}
		if (!entry.isDirectory() || entry.dev !== root.dev || (index === 0 && identity(entry) !== identity(root))) {
			throw Error(UNSAFE);
		}
		const fd = openSync(path, DIRECTORY);
		try {
			const pinned = fstatSync(fd, EXACT);
			const key = identity(entry);
			const mounted = retirementMountOf(fd);
			if (identity(pinned) !== key || mounted !== (mount ?? mounted)) {
				throw Error(UNSAFE);
			}
			const parent = pinnedPrivateFolder(fd, pinned);
			ancestry.push(`${key}:${mounted}`);
			const child = parts[index];
			if (child === undefined && identity(privateFolder(canonical)) !== key) {
				throw Error(UNSAFE);
			}
			const result =
				child === undefined
					? inspect({ canonical, pinned: parent, target: dirname(path), device: root.dev, mount: mounted, ancestry })
					: visit(join(parent, child), join(canonical, child), index + 1, mounted);
			if (identity(lstatSync(path, EXACT)) !== key) {
				throw Error(UNSAFE);
			}
			return result;
		} finally {
			closeSync(fd);
		}
	}
	const result = visit(runsRoot, runsRoot, 0);
	if (identity(privateFolder(runsRoot)) !== identity(root)) {
		throw Error(UNSAFE);
	}
	return result;
}

function noQuarantine(profile: Profile) {
	const dir = opendirSync(profile.pinned);
	try {
		let remaining = MAX_PROFILE_ENTRIES;
		for (let item = dir.readSync(); item; item = dir.readSync()) {
			if (item.name.startsWith(".retiring-")) {
				throw Error("quarantined");
			}
			if (--remaining < 0) {
				throw Error("inventory-limit");
			}
		}
	} finally {
		dir.closeSync();
	}
}

function evidence(profile: Profile) {
	const path = join(profile.target, "CACHEDIR.TAG");
	try {
		const entry = lstatSync(path, EXACT);
		if (!entry.isFile() || entry.nlink !== 1n || entry.size > MAX_TAG_BYTES || entry.dev !== profile.device) {
			throw Error(BAD_TAG);
		}
		const bytes = Buffer.alloc(Number(entry.size));
		pinnedPrivateEntry(path, entry, (fd) => {
			if (retirementMountOf(fd) !== profile.mount || readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) {
				throw Error(BAD_TAG);
			}
		});
		const canonical = join(dirname(profile.canonical), "CACHEDIR.TAG");
		const [signature, source, ...comments] = bytes.toString("utf8").split(/\r?\n/);
		if (
			signature !== TAG_SIGNATURE ||
			source !== CARGO_TAG ||
			comments.some((line) => line.length && !line.startsWith("#")) ||
			bytes.some((byte) => byte !== 10 && byte !== 13 && (byte < 32 || byte > 126)) ||
			realpathSync.native(canonical) !== canonical
		) {
			throw Error(BAD_TAG);
		}
		return hash(
			"sha256",
			JSON.stringify([
				profile.canonical,
				profile.ancestry,
				identity(entry),
				`${entry.mode}:${entry.ctimeNs}:${entry.mtimeNs}`,
				hash("sha256", bytes),
			]),
		);
	} catch {
		throw Error(BAD_TAG);
	}
}

function objectHeader(bytes: Buffer, size: bigint, length: number) {
	if (length < 20) {
		return false;
	}
	const magic = bytes.readUInt32BE();
	if (magic === 0x7f454c46) {
		return elfObject(bytes, length);
	}
	if (MACH_O.has(magic)) {
		return machObject(bytes, size, length, magic);
	}
	const sections = bytes.readUInt16LE(2);
	// COFF object files have neither an optional image header nor executable/DLL flags.
	return (
		COFF_MACHINES.has(bytes.readUInt16LE()) &&
		sections > 0 &&
		bytes.readUInt16LE(16) === 0 &&
		(bytes.readUInt16LE(18) & 0x2002) === 0 &&
		BigInt(20 + 40 * sections) <= size
	);
}

function elfObject(bytes: Buffer, length: number) {
	const elf64 = bytes[4] === 2;
	const width = elf64 ? 64 : 52;
	const endian = bytes[5];
	if ((!elf64 && bytes[4] !== 1) || (endian !== 1 && endian !== 2) || bytes[6] !== 1 || length < width) {
		return false;
	}
	const u16 = endian === 1 ? bytes.readUInt16LE.bind(bytes) : bytes.readUInt16BE.bind(bytes);
	const u32 = endian === 1 ? bytes.readUInt32LE.bind(bytes) : bytes.readUInt32BE.bind(bytes);
	return u16(16) === 1 && u16(18) !== 0 && u32(20) === 1 && u16(elf64 ? 52 : 40) === width;
}

function machObject(bytes: Buffer, size: bigint, length: number, magic: number) {
	const width = magic === 0xfeedfacf || magic === 0xcffaedfe ? 32 : 28;
	if (length < width) {
		return false;
	}
	const u32 =
		magic === 0xcefaedfe || magic === 0xcffaedfe ? bytes.readUInt32LE.bind(bytes) : bytes.readUInt32BE.bind(bytes);
	const commands = u32(16);
	const commandBytes = u32(20);
	return (
		u32(4) !== 0 &&
		u32(12) === 1 &&
		commands > 0 &&
		commandBytes >= commands * 8 &&
		BigInt(width + commandBytes) <= size
	);
}

type RustcFileKind = "lock" | "object" | "cache" | "metadata";

function validHeader(kind: RustcFileKind, header: Buffer, length: number, size: bigint) {
	switch (kind) {
		case "lock":
			return true;
		case "object":
			return objectHeader(header, size, length);
		case "cache":
			return length >= 4 && header.readUInt32BE() === 0x52534943;
		case "metadata":
			return (
				length >= 8 &&
				header.readUInt32BE() === 0x72757374 &&
				(header.readUInt32BE(4) & 0xffffff00) === 0 &&
				header[7] !== 0
			);
	}
}

function validateEntry() {
	const header = Buffer.alloc(64);
	return (path: string, relative: string, info: BigIntStats, mount: string): boolean => {
		if (/[^A-Za-z0-9_./-]/.test(relative)) {
			return false;
		}
		const [crate, session, name, extra] = relative.split(sep);
		if (!crate || !CRATE.test(crate) || extra !== undefined) {
			return false;
		}
		if (session === undefined) {
			return info.isDirectory();
		}
		if (name === undefined && info.isDirectory()) {
			return SESSION.test(session);
		}
		if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o7000n) !== 0n) {
			return false;
		}
		const kind = fileKind(session, name, info.size);
		if (kind === undefined) {
			return false;
		}
		const length = Number(info.size < BigInt(header.length) ? info.size : BigInt(header.length));
		pinnedPrivateEntry(path, info, (fd) => {
			if (retirementMountOf(fd) !== mount) {
				throw Error(UNSAFE);
			}
			if (length && readSync(fd, header, 0, length, 0) !== length) {
				throw Error(UNSAFE);
			}
		});
		return validHeader(kind, header, length, info.size);
	};
}

function fileKind(session: string, name: string | undefined, size: bigint): RustcFileKind | undefined {
	if (name === undefined) {
		return LOCK.test(session) && size === 0n ? "lock" : undefined;
	}
	if (!SESSION.test(session)) {
		return undefined;
	}
	if (name === "metadata.rmeta") {
		return "metadata";
	}
	if (OBJECT.test(name)) {
		return "object";
	}
	return SESSION_FILES.some((file) => file === name) ? "cache" : undefined;
}

function proveLayout({ entries }: RetirementTree) {
	const crates = new Set<string>();
	let crateCount = 0;
	for (const [path, entry] of entries) {
		if (entry.kind !== "directory") {
			continue;
		}
		const [crate, session] = path.split(sep);
		if (session === undefined) {
			crateCount++;
			continue;
		}
		const short = SESSION.exec(session)?.[1];
		if (
			!crate ||
			!short ||
			(!entries.has(join(crate, `${short}.lock`)) && !entries.has(join(crate, `${session}.lock`))) ||
			!SESSION_FILES.every((file) => entries.has(join(path, file)))
		) {
			throw Error(UNKNOWN);
		}
		crates.add(crate);
	}
	if (!crates.size || crates.size !== crateCount) {
		throw Error(UNKNOWN);
	}
}

export function inspectArtifactTree(folder: RunFolder, kind: ArtifactKind, dependency?: (source: string) => string) {
	const name = basename(artifactPath(kind));
	const manual = kind.startsWith("manual-");
	const incremental = !manual && !dependency;
	const parentStamp = (profile: Profile) => (incremental ? evidence(profile) : JSON.stringify(profile.ancestry));
	try {
		const result = withProfile(folder, kind, (profile) => {
			noQuarantine(profile);
			const base = lstatSync(join(profile.pinned, name), { ...EXACT, throwIfNoEntry: false });
			if (!base) {
				return undefined;
			}
			if (base.dev !== profile.device) {
				throw Error(UNSAFE);
			}
			if (!base.isDirectory()) {
				throw Error(base.isSymbolicLink() ? UNSAFE : UNKNOWN);
			}
			const canonical = join(profile.canonical, name);
			if (realpathSync.native(canonical) !== canonical) {
				throw Error(UNSAFE);
			}
			const parent = parentStamp(profile);
			const content = dependency?.(canonical);
			let nestedGit = false;
			const manualEntry = (path: string) => {
				const leaf = basename(path).normalize("NFC").toLowerCase();
				if (leaf === ".git") {
					nestedGit = true;
				}
				return !leaf.startsWith(".retiring-");
			};
			const otherEntry = manual ? manualEntry : undefined;
			const tree = retirementSubtree(
				profile.canonical,
				name,
				(entry) => identity(entry) === identity(base),
				incremental ? validateEntry() : otherEntry,
			);
			if (incremental) {
				proveLayout(tree);
			}
			return {
				tree,
				warnings: nestedGit ? { nestedGit: true } : {},
				parent,
				stamp: JSON.stringify([parent, content]),
				recheck: () => dependency?.(canonical) === content,
			};
		});
		if (!result) {
			return undefined;
		}
		const current = () => {
			try {
				return withProfile(folder, kind, parentStamp) === result.parent;
			} catch {
				return false;
			}
		};
		if (!current()) {
			throw Error(UNSAFE);
		}
		return { ...result, current };
	} catch (error) {
		if (
			error instanceof Error &&
			[
				"quarantined",
				"inventory-limit",
				UNKNOWN,
				BAD_TAG,
				"missing-dependency-reference",
				"dependency-input-mismatch",
				"dependency-content-mismatch",
				"invalid-dependency-layout",
			].includes(error.message)
		) {
			throw error;
		}
		throw Error(UNSAFE);
	}
}

import { createHash } from "node:crypto";
import { type BigIntStats, readlinkSync, readSync } from "node:fs";
import { basename, dirname } from "node:path";
import { pinnedPrivateEntry, privateFolder } from "./private-inventory.ts";
import { retirementMountOf, retirementSubtree } from "./retirement-tree.ts";

const UNSAFE = "unsafe-tree";
const LIMIT = "inventory-limit";
const LAYOUT = "invalid-dependency-layout";
const MISMATCH = "dependency-content-mismatch";
const forbidden =
	/^(?:\.git|\.gitmodules|\.env(?:[._-].*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|\.docker|\.config|\.?(?:credentials|secrets?)(?:[._-].*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)$/i;
const badName = /[\p{Cc}\ufffd]/u;
type Entry = { mode: bigint; value: string; link?: string };
type Entries = Map<string, Entry>;

function checkLink(entries: Entries, path: string, target: string, check: () => void) {
	const current = path.split("/").slice(0, -1);
	const pending = target.split("/").reverse();
	let expanded = 0;
	while (pending.length) {
		check();
		const name = pending.pop();
		if (!name || name === ".") {
			continue;
		}
		if (name === "..") {
			if (!current.pop()) {
				throw Error(UNSAFE);
			}
			continue;
		}
		current.push(name);
		const entry = entries.get(current.join("/"));
		if (!entry) {
			throw Error(UNSAFE);
		}
		if (entry.link) {
			if (++expanded > 48) {
				throw Error(UNSAFE);
			}
			current.pop();
			for (const part of entry.link.split("/").reverse()) {
				pending.push(part);
			}
		}
	}
	if (!current.length) {
		throw Error(UNSAFE);
	}
}

function checkModules(entries: Entries, markers: Map<string, string>, check: () => void) {
	const pnpm = /^lockfileVersion:\s*['"]?\d+(?:\.\d+)?['"]?\s*$/m.test(markers.get(".pnpm/lock.yaml") ?? "");
	const npm = JSON.parse(markers.get(".package-lock.json") ?? "{}");
	if (
		pnpm === (npm?.lockfileVersion === 3 && Object.keys(npm.packages ?? {}).some((p) => p.startsWith("node_modules/")))
	) {
		throw Error(LAYOUT);
	}
	const packages = new Set<string>();
	for (const [name, text] of markers) {
		if (
			/^(?:\.pnpm\/[^/]+\/node_modules\/)?(?:@[\w.-]+\/)?[\w~-][\w.~-]*\/package\.json$/.test(name) &&
			JSON.parse(text)?.name
		) {
			packages.add(dirname(name));
		}
	}
	if (!packages.size) {
		throw Error(LAYOUT);
	}
	for (const [path, entry] of entries) {
		if (entry.link) {
			if (!pnpm) {
				throw Error(UNSAFE);
			}
			checkLink(entries, path, entry.link, check);
		}
		if (!modulePath(path, entries, packages, pnpm)) {
			throw Error(LAYOUT);
		}
	}
}

function modulePath(path: string, entries: Entries, packages: Set<string>, pnpm: boolean) {
	if (/^\.bin(?:\/[^/]+)?$/.test(path)) {
		return true;
	}
	if (
		pnpm &&
		/^(?:\.modules\.yaml|\.pnpm(?:\/(?:lock\.yaml|node_modules(?:\/.*)?|[^./][^/]*(?:\/node_modules(?:\/.*)?)?))?)$/.test(
			path,
		)
	) {
		return true;
	}
	if (!pnpm && path === ".package-lock.json") {
		return true;
	}
	const [top = "", name] = path.split("/");
	if (top.startsWith("@") && !name) {
		return true;
	}
	const root = top.startsWith("@") ? `${top}/${name}` : top;
	return packages.has(root) || Boolean(entries.get(root)?.link);
}

function metadataFile(path: string, directory: boolean) {
	if (directory && /^(?:v1[012]$|(?:v1[012]\/)?metadata(?:-v1\.3)?(?:\/[^./][^/]*)*$)/.test(path)) {
		return false;
	}
	if (!directory && /^(?:v1[012]\/)?metadata(?:-v1\.3)?\/[\w.%@+/-]+\.json$/.test(path)) {
		return true;
	}
	throw Error(LAYOUT);
}

function internalLink(path: string, node: boolean, info: BigIntStats) {
	const link = readlinkSync(path);
	if (!node || !link || link.startsWith("/") || badName.test(link) || info.nlink !== 1n) {
		throw Error(UNSAFE);
	}
	return { mode: info.mode, value: link, link };
}

function countFile(links: Map<string, bigint>, info: BigIntStats) {
	if (!info.isFile()) {
		throw Error(UNSAFE);
	}
	if (info.nlink > 1n) {
		const key = String(info.ino);
		links.set(key, (links.get(key) ?? info.nlink) - 1n);
	}
}

function checkPnpm(entries: Entries, cache: boolean) {
	const objects = new Set<string>();
	const indexes = new Set<string>();
	for (const [path, entry] of entries) {
		const directory = entry.value === "directory";
		const version = path.split("/")[0] ?? "";
		if (cache) {
			if (metadataFile(path, directory)) {
				objects.add("metadata");
			}
			continue;
		}
		if (directory && /^v1[01](?:\/(?:files|index)(?:\/[a-f\d]{2})?)?$/.test(path)) {
			continue;
		}
		if (!directory && /^v1[01]\/files\/[a-f\d]{2}\/[a-f\d]{126}(?:-exec)?$/.test(path)) {
			objects.add(version);
			continue;
		}
		if (!directory && /^(?:v11\/index\.db|v1[01]\/index\/[a-f\d]{2}\/[a-f\d]{62,126}(?:-[^/]+)?\.json)$/.test(path)) {
			indexes.add(version);
			continue;
		}
		throw Error(LAYOUT);
	}
	if (!objects.size || (!cache && [...objects].some((version) => !indexes.has(version)))) {
		throw Error(LAYOUT);
	}
}

function read(path: string, info: BigIntStats, mount: string, chunk: Buffer, check: () => void, marker?: Buffer) {
	const hash = createHash("sha256");
	pinnedPrivateEntry(path, info, (fd) => {
		if (retirementMountOf(fd) !== mount) {
			throw Error(UNSAFE);
		}
		for (let offset = 0; offset < Number(info.size); ) {
			check();
			const length = readSync(fd, chunk, 0, Math.min(chunk.length, Number(info.size) - offset), null);
			if (!length) {
				throw Error(UNSAFE);
			}
			hash.update(chunk.subarray(0, length));
			marker?.set(chunk.subarray(0, length), offset);
			offset += length;
		}
	});
	return hash.digest("hex");
}

function scan(root: string, node: boolean, check: () => void, chunk: Buffer) {
	const base = privateFolder(root);
	const entries: Entries = new Map();
	const markers = new Map<string, string>();
	const links = new Map<string, bigint>();
	let bytes = 0n;
	let names = 0;
	let markerBytes = 0;
	const tree = retirementSubtree(
		dirname(root),
		basename(root),
		(info) => info.dev === base.dev && info.ino === base.ino,
		(path, name, info, mount) => {
			check();
			names += Buffer.byteLength(name);
			bytes += info.size;
			if (names > 32 * 1024 ** 2 || bytes > 8n * 1024n ** 3n) {
				throw Error(LIMIT);
			}
			if (forbidden.test(basename(name)) || badName.test(name) || info.mode & 0o7000n) {
				throw Error(UNSAFE);
			}
			const mode = info.mode;
			if (info.isDirectory()) {
				entries.set(name, { mode, value: "directory" });
				return true;
			}
			if (info.isSymbolicLink()) {
				entries.set(name, internalLink(path, node, info));
				return true;
			}
			countFile(links, info);
			const capture =
				node &&
				/^(?:\.pnpm\/lock\.yaml|\.package-lock\.json|(?:\.pnpm\/[^/]+\/node_modules\/)?(?:@[^/]+\/)?[^/]+\/package\.json)$/.test(
					name,
				);
			if (capture) {
				markerBytes += Number(info.size);
			}
			if (markerBytes > 32 * 1024 ** 2) {
				throw Error(LIMIT);
			}
			const marker = capture ? Buffer.alloc(Number(info.size)) : undefined;
			entries.set(name, { mode, value: read(path, info, mount, chunk, check, marker) });
			if (marker) {
				markers.set(name, marker.toString());
			}
			return true;
		},
	);
	if ([...links.values()].some((n) => n !== 0n)) {
		throw Error(UNSAFE);
	}
	return { entries, markers, tree, base };
}

export function dependencyEvidence(source: string, reference: string, kind: string) {
	const node = kind === "node-modules";
	const end = performance.now() + 60000;
	const check = () => {
		if (performance.now() > end) {
			throw Error(LIMIT);
		}
	};
	const chunk = Buffer.allocUnsafe(128 * 1024);
	const actual = scan(source, node, check, chunk);
	const expected = scan(reference, node, check, chunk);
	if (actual.base.ino === expected.base.ino && actual.base.dev === expected.base.dev) {
		throw Error(UNSAFE);
	}
	if (actual.base.mode !== expected.base.mode || actual.entries.size !== expected.entries.size) {
		throw Error(MISMATCH);
	}
	const digest = createHash("sha256").update(kind);
	for (const [path, entry] of [...actual.entries].sort(([a], [b]) => (a < b ? -1 : Number(a > b)))) {
		const other = expected.entries.get(path);
		if (entry.mode !== other?.mode || entry.value !== other.value) {
			throw Error(MISMATCH);
		}
		digest.update(JSON.stringify([path, String(entry.mode), entry.value]));
	}
	if (node) {
		checkModules(actual.entries, actual.markers, check);
	} else {
		checkPnpm(actual.entries, kind.endsWith("-cache"));
	}
	for (const [root, snapshot] of [
		[reference, expected],
		[source, actual],
	] as const) {
		check();
		if (retirementSubtree(dirname(root), basename(root)).stamp !== snapshot.tree.stamp) {
			throw Error(UNSAFE);
		}
	}
	return digest.digest("hex");
}

import { createHash } from "node:crypto";
import { type BigIntStats, lstatSync, opendirSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FULL_COMMIT } from "./build.ts";
import type { Answer, Call, Exec } from "./exec.ts";
import { pinnedPrivateEntry } from "./private-inventory.ts";

export const EXACT = { bigint: true } as const;

const MOST_ENTRIES = 250_000;

const MOST_DEPTH = 48;

export const MOST_CONFIG_BYTES = 64 * 1024;

const MOST_REFLOG_BYTES = 8 * 1024 * 1024;

const MOST_OUTPUT_BYTES = 8 * 1024 * 1024;

export const MOST_REFS = 4096;

export const MOST_OBJECTS = 8192;

export const MOST_ANCESTOR_CHECKS = 256;

export const MOST_COMPARES = 16;

const MOST_TOTAL_MS = 15_000;

const MOST_CALL_MS = 5_000;

const NULL_OID = "0".repeat(40);

export const ENV = {
	PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
	LC_ALL: "C",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_DIR: "/dev/null",
	GIT_NO_LAZY_FETCH: "1",
	GIT_TERMINAL_PROMPT: "0",
} as const;

export const LOCAL_ENV = { ...ENV, GIT_CONFIG_COUNT: "0", GIT_ALLOW_PROTOCOL: "" };

export const GIT_FLAGS = [
	"--no-optional-locks",
	"--no-replace-objects",
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
	"-c",
	"core.attributesFile=/dev/null",
	"-c",
	"core.excludesFile=/dev/null",
	"-c",
	"core.commitGraph=false",
	"-c",
	"core.multiPackIndex=false",
];

const GIT_FILES: Record<string, true> = {
	HEAD: true,
	config: true,
	index: true,
	description: true,
	COMMIT_EDITMSG: true,
	ORIG_HEAD: true,
	FETCH_HEAD: true,
	"packed-refs": true,
	"gc.log": true,
};

const GIT_DIRECTORIES: Record<string, true> = {
	branches: true,
	hooks: true,
	info: true,
	logs: true,
	objects: true,
	refs: true,
};

export const TYPES: Record<string, true> = { commit: true, tag: true, tree: true, blob: true };

const CONFIG_VALUES: Record<string, readonly string[]> = {
	"core.repositoryformatversion": ["0"],
	"core.bare": ["false"],
	"core.filemode": ["true"],
	"core.logallrefupdates": ["true"],
	"core.ignorecase": ["true", "false"],
	"core.precomposeunicode": ["true", "false"],
	"commit.gpgsign": ["false"],
	"tag.gpgsign": ["false"],
	"gc.auto": ["0"],
	"maintenance.auto": ["false"],
	"remote.origin.fetch": ["+refs/heads/*:refs/remotes/origin/*"],
};

export type Reason =
	| "git-unsafe"
	| "dirty"
	| "remote"
	| "unrecoverable"
	| "inventory-limit"
	| "changed"
	| "artifact-tracked";

export class CheckoutRefusal extends Error {}

export const refuse = (reason: Reason): never => {
	throw new CheckoutRefusal(reason);
};

export const stamp = (info: BigIntStats) =>
	`${info.dev}:${info.ino}:${info.birthtimeNs}:${info.ctimeNs}:${info.mtimeNs}:${info.size}:${info.mode}:${info.nlink}`;

export function boundedRead(path: string, info: BigIntStats, remaining: number) {
	if (info.size > BigInt(remaining)) {
		return refuse("inventory-limit");
	}
	const data = Buffer.allocUnsafe(Number(info.size));
	pinnedPrivateEntry(path, info, (fd) => {
		let read = 0;
		while (read < data.length) {
			const size = readSync(fd, data, read, data.length - read, read);
			if (size === 0) {
				refuse("changed");
			}
			read += size;
		}
	});
	return data;
}

export function hasControl(text: string, includingSpace = false) {
	const minimum = includingSpace ? 33 : 32;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < minimum || code === 127 || code === 0xfffd) {
			return true;
		}
	}
	return false;
}

export function refName(name: string) {
	return (
		name.startsWith("refs/") &&
		!hasControl(name, true) &&
		!/[~^:?*[\\]|\.\.|@\{|\.$/.test(name) &&
		name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
	);
}

export const forbiddenRef = (name: string) => /^refs\/(?:replace|stash)(?:\/|$)/.test(name);

function unsafeMetadata(info: BigIntStats, device: bigint, name: string, depth: number) {
	return (
		info.dev !== device ||
		(!info.isDirectory() && !info.isFile()) ||
		name.endsWith(".lock") ||
		(depth === 1 && !Object.hasOwn(info.isDirectory() ? GIT_DIRECTORIES : GIT_FILES, name)) ||
		forbiddenRef(name) ||
		(name.startsWith("logs/") && forbiddenRef(name.slice(5))) ||
		/^objects\/(?:info\/(?:http-)?alternates|pack\/[^/]+\.promisor)$/.test(name) ||
		/^info\/(?:grafts|attributes|sparse-checkout)$/.test(name)
	);
}

function addReflog(commits: Set<string>, log: Buffer) {
	for (const line of lines(log.toString("latin1"), "git-unsafe")) {
		const old = line.slice(0, 40);
		const next = line.slice(41, 81);
		if (
			line[40] !== " " ||
			line[81] !== " " ||
			![old, next].every((oid) => oid === NULL_OID || FULL_COMMIT.test(oid))
		) {
			refuse("git-unsafe");
		}
		for (const oid of [old, next]) {
			if (oid !== NULL_OID) {
				addObject(commits, oid);
			}
		}
	}
}

export function metadataOf(git: string, device: bigint, remainingMs: () => number, commits?: Set<string>) {
	let logBytes = MOST_REFLOG_BYTES;
	const stamps: [string, string][] = [];
	function collect(path: string, name: string, info: BigIntStats) {
		if (!commits) {
			return;
		}
		if (name.startsWith("logs/")) {
			const log = boundedRead(path, info, logBytes);
			logBytes -= log.length;
			addReflog(commits, log);
		} else if (name === "ORIG_HEAD") {
			const original = boundedRead(path, info, 41).toString("latin1");
			if (original.length !== 41 || original[40] !== "\n" || !FULL_COMMIT.test(original.slice(0, 40))) {
				refuse("git-unsafe");
			}
			addObject(commits, original.slice(0, 40));
		}
	}

	function walk(path: string, name: string, depth: number) {
		if (stamps.length === MOST_ENTRIES || depth > MOST_DEPTH) {
			refuse("inventory-limit");
		}
		if (stamps.length % 256 === 0) {
			remainingMs();
		}
		const info = lstatSync(path, EXACT);
		if (unsafeMetadata(info, device, name, depth)) {
			refuse("git-unsafe");
		}
		const observed = stamp(info);
		stamps.push([name, observed]);
		if (info.isDirectory()) {
			const dir = opendirSync(path);
			try {
				for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
					walk(join(path, entry.name), name ? `${name}/${entry.name}` : entry.name, depth + 1);
				}
			} finally {
				dir.closeSync();
			}
		} else {
			collect(path, name, info);
		}
		if (observed !== stamp(lstatSync(path, EXACT))) {
			refuse("changed");
		}
	}
	walk(git, "", 0);
	stamps.sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
	const digest = createHash("sha256");
	for (const [name, observed] of stamps) {
		digest.update(name).update("\0").update(observed).update("\0");
	}
	return digest.digest("hex");
}

export function lines(text: string, reason: Reason, sep = "\n") {
	if (!text) {
		return [];
	}
	if (!text.endsWith(sep)) {
		return refuse(reason);
	}
	return text.slice(0, -sep.length).split(sep);
}

export function addObject(objects: Set<string>, oid: string) {
	objects.add(oid);
	if (objects.size > MOST_OBJECTS) {
		refuse("inventory-limit");
	}
}

export function budget() {
	const expires = performance.now() + MOST_TOTAL_MS;
	return () => {
		const remaining = Math.floor(expires - performance.now());
		return remaining < 1 ? refuse("inventory-limit") : remaining;
	};
}

export function run(exec: Exec, call: Call, remainingMs: () => number, reason: Reason, allowOne = false) {
	const timeoutMs = Math.min(remainingMs(), MOST_CALL_MS);
	let answer: Answer;
	try {
		answer = exec({
			...call,
			inheritEnvironment: false,
			timeoutMs,
			onTimeout: { signal: "SIGKILL", name: "Cleanup evidence" },
		});
	} catch {
		return refuse(reason);
	}
	if (Buffer.byteLength(answer.stdout) + Buffer.byteLength(answer.stderr) > MOST_OUTPUT_BYTES) {
		return refuse("inventory-limit");
	}
	if (answer.stderr || (answer.status !== 0 && !(allowOne && answer.status === 1))) {
		return refuse(reason);
	}
	return answer;
}

function safeSetting(key: string, value: string) {
	if (Object.hasOwn(CONFIG_VALUES, key)) {
		return CONFIG_VALUES[key]?.includes(value);
	}
	if (key === "user.name" || key === "user.email" || key === "remote.origin.url") {
		return value.length > 0;
	}
	if (/^branch\..+\.remote$/.test(key)) {
		return value === "origin";
	}
	return /^branch\..+\.merge$/.test(key) && value.startsWith("refs/heads/") && refName(value);
}

export function safeConfig(fields: string) {
	const seen = new Set<string>();
	for (const field of lines(fields, "git-unsafe", "\0")) {
		const separator = field.indexOf("\n");
		const key = field.slice(0, separator);
		const value = field.slice(separator + 1);
		if (separator < 1 || seen.has(key) || hasControl(value) || !safeSetting(key, value)) {
			refuse("git-unsafe");
		}
		seen.add(key);
	}
}

export function inside(parent: string, path: string) {
	const fromParent = relative(parent, path);
	return fromParent !== ".." && !fromParent.startsWith(`..${sep}`) && !isAbsolute(fromParent);
}

export function localRemote(cloneUrl: string, cwd: string) {
	try {
		const path = cloneUrl.startsWith("file:") ? fileURLToPath(cloneUrl) : cloneUrl;
		if (isAbsolute(path) && !inside(cwd, realpathSync.native(path))) {
			return;
		}
	} catch {
		refuse("remote");
	}
	refuse("remote");
}

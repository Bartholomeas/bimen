import { createHash, hash } from "node:crypto";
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
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { FULL_COMMIT } from "./build.ts";
import type { Answer, Call, Exec } from "./exec.ts";
import { pinnedPrivateEntry, privateFolder } from "./private-inventory.ts";
import type { RunFolder } from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

const EXACT = { bigint: true } as const;
const MOST_ENTRIES = 250_000;
const MOST_DEPTH = 48;
const MOST_CONFIG_BYTES = 64 * 1024;
const MOST_REFLOG_BYTES = 8 * 1024 * 1024;
const MOST_OUTPUT_BYTES = 8 * 1024 * 1024;
const MOST_REFS = 4096;
const MOST_OBJECTS = 8192;
const MOST_ANCESTOR_CHECKS = 256;
const MOST_COMPARES = 16;
const MOST_TOTAL_MS = 15_000;
const MOST_CALL_MS = 5_000;
const NULL_OID = "0".repeat(40);
const ENV = {
	PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
	LC_ALL: "C",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_DIR: "/dev/null",
	GIT_NO_LAZY_FETCH: "1",
	GIT_TERMINAL_PROMPT: "0",
} as const;
const LOCAL_ENV = { ...ENV, GIT_CONFIG_COUNT: "0", GIT_ALLOW_PROTOCOL: "" };
const GIT_FLAGS = [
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
const TYPES: Record<string, true> = { commit: true, tag: true, tree: true, blob: true };
const CONFIG_VALUES: Record<string, readonly string[]> = {
	"core.repositoryformatversion": ["0"],
	"core.bare": ["false"],
	"core.filemode": ["true"],
	"core.logallrefupdates": ["true"],
	"core.ignorecase": ["true", "false"],
	"core.precomposeunicode": ["true", "false"],
	"commit.gpgsign": ["false"],
	"tag.gpgsign": ["false"],
	"remote.origin.fetch": ["+refs/heads/*:refs/remotes/origin/*"],
};

type Reason = "git-unsafe" | "dirty" | "remote" | "unrecoverable" | "inventory-limit" | "changed";
class CheckoutRefusal extends Error {}
const refuse = (reason: Reason): never => {
	throw new CheckoutRefusal(reason);
};

const stamp = (info: BigIntStats) =>
	`${info.dev}:${info.ino}:${info.birthtimeNs}:${info.ctimeNs}:${info.mtimeNs}:${info.size}:${info.mode}:${info.nlink}`;

function boundedRead(path: string, info: BigIntStats, remaining: number) {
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

function hasControl(text: string, includingSpace = false) {
	const minimum = includingSpace ? 33 : 32;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code < minimum || code === 127 || code === 0xfffd) {
			return true;
		}
	}
	return false;
}

function refName(name: string) {
	return (
		name.startsWith("refs/") &&
		!hasControl(name, true) &&
		!/[~^:?*[\\]|\.\.|@\{|\.$/.test(name) &&
		name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
	);
}

const forbiddenRef = (name: string) => /^refs\/(?:replace|stash)(?:\/|$)/.test(name);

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

function metadataOf(git: string, device: bigint, remainingMs: () => number, commits?: Set<string>) {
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

function lines(text: string, reason: Reason, sep = "\n") {
	if (!text) {
		return [];
	}
	if (!text.endsWith(sep)) {
		return refuse(reason);
	}
	return text.slice(0, -sep.length).split(sep);
}

function addObject(objects: Set<string>, oid: string) {
	objects.add(oid);
	if (objects.size > MOST_OBJECTS) {
		refuse("inventory-limit");
	}
}

function budget() {
	const expires = performance.now() + MOST_TOTAL_MS;
	return () => {
		const remaining = Math.floor(expires - performance.now());
		return remaining < 1 ? refuse("inventory-limit") : remaining;
	};
}

function run(exec: Exec, call: Call, remainingMs: () => number, reason: Reason, allowOne = false) {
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

function safeConfig(fields: string) {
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

function inside(parent: string, path: string) {
	const fromParent = relative(parent, path);
	return fromParent !== ".." && !fromParent.startsWith(`..${sep}`) && !isAbsolute(fromParent);
}

function localRemote(cloneUrl: string, cwd: string) {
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

type Advertisement = {
	readonly refs: ReadonlyMap<string, string>;
	readonly peeled: ReadonlyMap<string, string>;
	readonly github: boolean;
};

function advertisedRefs(host: Host, cwd: string, remainingMs: () => number): Advertisement {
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

function confirmsAncestry(host: Host, cwd: string, base: string, tip: string, remainingMs: () => number) {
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
	// An annotated tag's commit candidate is its advertised peeled target, not the tag object.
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

function inspectCheckout(
	folder: RunFolder,
	host: Host,
	head: string,
	cwd: string,
	git: string,
	device: bigint,
	[config, configInfo]: Pin,
	guard: () => void,
) {
	const remainingMs = budget();
	const reflog = new Set<string>();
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
	cleanHead(query, head);
	const local = localRefs(query);
	const remote = advertisedRefs(host, cwd, remainingMs);
	const objects = recoveryObjects(query, head, reflog, local, remote);
	const recovered = recoverCommits(
		query,
		objects,
		remote.github ? (base, tip) => confirmsAncestry(host, cwd, base, tip, remainingMs) : undefined,
	);
	guard();
	sameMetadata(git, device, remainingMs, metadata);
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
}

export function checkoutProof(folder: RunFolder, host: Host, head: string): string {
	try {
		const cwd = realpathSync.native(host.runsRoot);
		if (
			!FULL_COMMIT.test(head) ||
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
		return usingPins(pins, (guard) => inspectCheckout(folder, host, head, cwd, git, checkout.dev, pins[3], guard));
	} catch (error) {
		if (error instanceof CheckoutRefusal) {
			throw error;
		}
		return refuse("git-unsafe");
	}
}

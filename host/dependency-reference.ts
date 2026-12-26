import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { dependencyEvidence } from "./dependency-evidence.ts";
import { privateFolder } from "./private-inventory.ts";
import { type CleanupScope, digest, fileIn, identity, type Run } from "./retirement-record.ts";

function trusted(root: string, relative: string) {
	let path = root;
	for (const name of ["", ...relative.split(sep)]) {
		path = join(path, name);
		if (!lstatSync(path, { throwIfNoEntry: false })) {
			throw Error("missing-dependency-reference");
		}
		const info = privateFolder(path);
		if (info.uid !== BigInt(process.getuid?.() ?? -1) || info.mode & 0o022n || (!name && info.mode & 0o077n)) {
			throw Error("unsafe-tree");
		}
	}
	return path;
}

function input(dir: string, name: string) {
	const text = fileIn(dir, privateFolder(dir).dev, name, 8388608)?.text;
	if (!text?.trim() || text.includes("\ufffd")) {
		throw Error("dependency-input-mismatch");
	}
	return text;
}

export function dependencyReference(scope: CleanupScope, run: Run, kind: string, path: string) {
	const root = scope.referenceRoot ?? join(homedir(), ".local/share/limen/dependency-references");
	const repo = run.facts.repository;
	const relative = join(repo, path);
	const inputs = () => {
		if (
			root === scope.root ||
			root.startsWith(scope.root + sep) ||
			scope.root.startsWith(root + sep) ||
			!relative.startsWith(`${repo}/`)
		) {
			throw Error("unsafe-tree");
		}
		const code = trusted(root, join(repo, "work/code"));
		const lock =
			kind === "node-modules" && lstatSync(join(code, "package-lock.json"), { throwIfNoEntry: false })
				? "package-lock.json"
				: "pnpm-lock.yaml";
		const files = new Map<string, string>();
		for (const name of ["package.json", lock]) {
			const text = input(code, name);
			if (text !== input(run.folder.code, name)) {
				throw Error("dependency-input-mismatch");
			}
			files.set(name, text);
		}
		return files;
	};
	return {
		inputs,
		verify(source: string) {
			const files = inputs();
			const reference = trusted(root, relative);
			const info = privateFolder(reference);
			const installed = files.has("package-lock.json") ? ".package-lock.json" : ".pnpm/lock.yaml";
			if (kind === "node-modules" && !lstatSync(join(reference, installed), { throwIfNoEntry: false })?.isFile()) {
				throw Error("invalid-dependency-layout");
			}
			const content = dependencyEvidence(source, reference, kind);
			return digest([repo, kind, identity(info), [...files], content]);
		},
	};
}

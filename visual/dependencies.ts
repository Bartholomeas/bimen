import { lstat, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { limenFoldersOf } from "../host/limen-home.ts";

const resolveEntry = createRequire(import.meta.url).resolve;

export function inside(root: string, file: string): boolean {
	const path = relative(root, file);
	return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export async function visualDependency<T>(name: "pixelmatch" | "playwright" | "sharp"): Promise<T> {
	const { data } = limenFoldersOf({ home: homedir(), environment: process.env });
	const installation = join(data, "visual-deps");
	let entry: string;
	try {
		const folder = await lstat(installation);
		if (!folder.isDirectory() || folder.uid !== process.getuid?.() || (folder.mode & 0o077) !== 0) {
			throw Error("Expected a private owner-only directory");
		}
		const root = await realpath(installation);
		const modules = join(root, "node_modules");
		const packagePath = join(modules, name);
		entry = await realpath(resolveEntry(packagePath));
		if (!inside(packagePath, entry)) {
			throw Error("Dependency resolves outside its installed package");
		}
	} catch {
		throw Error(`Optional visual dependency ${name} is unavailable. See bin/visual-compare.ts --help for setup.`);
	}
	return (await import(pathToFileURL(entry).href)).default as T;
}

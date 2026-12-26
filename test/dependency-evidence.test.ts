import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { dependencyEvidence } from "../host/dependency-evidence.ts";

function trees(t: TestContext) {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dependency-evidence-")));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const source = join(root, "run-node");
	const reference = join(root, "trusted");
	for (const path of [source, reference]) {
		mkdirSync(path);
	}
	return { root, source, reference };
}

function file(root: string, name: string, contents: string) {
	const path = join(root, name);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, contents);
}

const virtual = ".pnpm/example@1.2.3/node_modules/example";
function pnpmModules(root: string, target = virtual) {
	file(root, ".pnpm/lock.yaml", "lockfileVersion: '9.0'\n\npackages:\n  example@1.2.3: {}\n");
	file(root, ".modules.yaml", "virtualStoreDir: .pnpm\n");
	file(root, `${virtual}/package.json`, '{"name":"example","version":"1.2.3","bin":"cli.js"}');
	file(root, `${virtual}/cli.js`, "#!/usr/bin/env node\nconsole.log('hello');\n");
	symlinkSync(target, join(root, "example"));
	mkdirSync(join(root, ".bin"));
	symlinkSync("../example/cli.js", join(root, ".bin/example"));
}

test("dependency evidence accepts installed pnpm packages and internal relative links", (t) => {
	const { source, reference } = trees(t);
	for (const path of [source, reference]) {
		pnpmModules(path);
	}
	const digest = dependencyEvidence(source, reference, "node-modules");
	assert.match(digest, /^[a-f0-9]{64}$/);
	assert.equal(dependencyEvidence(reference, source, "node-modules"), digest);
});

test("dependency evidence accepts installed npm packages with their hidden lock", (t) => {
	const { source, reference } = trees(t);
	for (const path of [source, reference]) {
		file(path, ".package-lock.json", '{"lockfileVersion":3,"packages":{"node_modules/example":{"version":"1.2.3"}}}');
		file(path, "example/package.json", '{"name":"example","version":"1.2.3"}');
		file(path, "example/index.js", "module.exports = 1;\n");
	}
	assert.match(dependencyEvidence(source, reference, "node-modules"), /^[a-f0-9]{64}$/);
});

for (const version of ["v10", "v11"]) {
	test(`dependency evidence accepts pnpm ${version} CAS files and index`, (t) => {
		const { source, reference } = trees(t);
		for (const path of [source, reference]) {
			const object = `${version}/files/aa/${"b".repeat(126)}`;
			file(path, object, "package content");
			linkSync(join(path, object), join(path, `${object}-exec`));
			if (version === "v10") {
				file(
					path,
					`v10/index/cc/${"d".repeat(126)}-example@1.2.3.json`,
					'{"name":"example","version":"1.2.3","files":{}}',
				);
			} else {
				file(path, "v11/index.db", "SQLite format 3\0fixture");
			}
		}
		assert.match(dependencyEvidence(source, reference, "pnpm-store"), /^[a-f0-9]{64}$/);
	});
}

test("dependency evidence recognizes pnpm registry metadata caches", (t) => {
	const { source, reference } = trees(t);
	for (const path of [source, reference]) {
		file(
			path,
			"metadata-v1.3/registry.npmjs.org/@scope/example.json",
			'{"name":"@scope/example","versions":{"1.2.3":{}}}',
		);
	}
	assert.match(dependencyEvidence(source, reference, "pnpm-mac-cache"), /^[a-f0-9]{64}$/);
	assert.throws(() => dependencyEvidence(source, reference, "pnpm-mac-store"), {
		message: "invalid-dependency-layout",
	});
});

for (const [name, change] of [
	[
		"modified contents",
		(root: string) => file(root, `${virtual}/cli.js`, "#!/usr/bin/env node\nconsole.log('world');\n"),
	],
	["modified mode", (root: string) => chmodSync(join(root, virtual, "cli.js"), 0o700)],
	["an extra file", (root: string) => file(root, `${virtual}/restore-key`, "user data")],
	["a missing file", (root: string) => rmSync(join(root, virtual, "cli.js"))],
] as const) {
	test(`dependency evidence refuses ${name}`, (t) => {
		const { source, reference } = trees(t);
		for (const path of [source, reference]) {
			pnpmModules(path);
		}
		change(source);
		assert.throws(() => dependencyEvidence(source, reference, "node-modules"), {
			message: "dependency-content-mismatch",
		});
	});
}

for (const name of [".env.production", ".git", ".npmrc"]) {
	test(`dependency evidence refuses matching ${name} files`, (t) => {
		const { source, reference } = trees(t);
		for (const path of [source, reference]) {
			pnpmModules(path);
			file(path, `${virtual}/${name}`, "secret");
		}
		assert.throws(() => dependencyEvidence(source, reference, "node-modules"), { message: "unsafe-tree" });
	});
}

for (const target of ["../outside", "/etc", "example", `${virtual}/missing`]) {
	test(`dependency evidence refuses unsafe link ${target}`, (t) => {
		const { source, reference } = trees(t);
		for (const path of [source, reference]) {
			pnpmModules(path, target);
		}
		assert.throws(() => dependencyEvidence(source, reference, "node-modules"), { message: "unsafe-tree" });
	});
}

test("dependency evidence refuses a hard link outside either tree", (t) => {
	const { root, source, reference } = trees(t);
	for (const path of [source, reference]) {
		pnpmModules(path);
	}
	linkSync(join(source, virtual, "cli.js"), join(root, "external"));
	assert.throws(() => dependencyEvidence(source, reference, "node-modules"), { message: "unsafe-tree" });
});

test("dependency evidence does not accept a dependency tree as its own reference", (t) => {
	const { source } = trees(t);
	pnpmModules(source);
	assert.throws(() => dependencyEvidence(source, source, "node-modules"), { message: "unsafe-tree" });
});

test("dependency evidence refuses unknown top-level data even when it matches", (t) => {
	const { source, reference } = trees(t);
	for (const path of [source, reference]) {
		pnpmModules(path);
		file(path, "personal-data/notes", "user data");
	}
	assert.throws(() => dependencyEvidence(source, reference, "node-modules"), { message: "invalid-dependency-layout" });
});

test("dependency evidence refuses matching installed locks without packages", (t) => {
	const { source, reference } = trees(t);
	for (const path of [source, reference]) {
		file(path, ".pnpm/lock.yaml", "lockfileVersion: '9.0'\n");
	}
	assert.throws(() => dependencyEvidence(source, reference, "node-modules"), { message: "invalid-dependency-layout" });
});

test("dependency evidence refuses unrecognized matching store contents", (t) => {
	const { source, reference } = trees(t);
	for (const path of [source, reference]) {
		file(path, `v10/files/aa/${"b".repeat(126)}`, "package content");
		file(path, `v10/index/cc/${"d".repeat(126)}-example@1.2.3.json`, '{"name":"example"}');
		file(path, "v10/files/aa/notes.txt", "user data");
	}
	assert.throws(() => dependencyEvidence(source, reference, "pnpm-store"), { message: "invalid-dependency-layout" });
});

test("dependency evidence is bounded for deeply nested packages", (t) => {
	const { source, reference } = trees(t);
	for (const path of [source, reference]) {
		pnpmModules(path);
		file(path, `${virtual}/${"child/".repeat(48)}index.js`, "package content");
	}
	assert.throws(() => dependencyEvidence(source, reference, "node-modules"), { message: "inventory-limit" });
});

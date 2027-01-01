import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
	closeSync,
	constants,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { retirementSubtree } from "../host/retirement-tree.ts";
import { runFolderOf } from "../host/run-folder.ts";
import { workProcessPresence } from "../host/work-process.ts";

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "limen-retirement-tree-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const folder = runFolderOf(root, "run");
	mkdirSync(folder.work, { recursive: true });
	mkdirSync(folder.record);
	return { root, folder };
}

const held = () => true;

test("retires symlinks and all checkout names of a hardlink without touching external targets or records", (t) => {
	const { root, folder } = fixture(t);
	const external = join(root, "keep");
	const outside = join(external, "original");
	const record = join(folder.record, "session");
	mkdirSync(external);
	writeFileSync(outside, "outside", { mode: 0o400 });
	writeFileSync(record, "record data");
	linkSync(outside, join(folder.work, "first"));
	mkdirSync(join(folder.work, "nested"));
	linkSync(outside, join(folder.work, "nested", "second"));
	symlinkSync(external, join(folder.work, "external"));
	symlinkSync("missing-target", join(folder.work, "dangling"));
	const tree = retirementSubtree(folder.root, "work");
	assert.equal(tree.entries.get("dangling")?.kind, "symlink");
	assert.equal(tree.entries.get("first")?.size, 7n);
	assert.equal(tree.remove(held, held), "removed");
	assert.equal(existsSync(folder.work), false);
	assert.deepEqual(readdirSync(folder.root), ["record"]);
	assert.equal(readFileSync(outside, "utf8"), "outside");
	assert.equal(lstatSync(outside).mode & 0o777, 0o400);
	assert.equal(lstatSync(outside).nlink, 1);
	assert.equal(readFileSync(record, "utf8"), "record data");
});

test("a changed symlink, including after preview, is not detached", (t) => {
	const { root, folder } = fixture(t);
	const target = join(root, "target");
	const link = join(folder.work, "flip");
	writeFileSync(target, "keep me");
	symlinkSync("first-target", link);
	const tree = retirementSubtree(folder.root, "work");
	unlinkSync(link);
	symlinkSync(target, link);
	assert.equal(tree.unchanged(), false);
	assert.equal(
		tree.remove(held, () => assert.fail("changed inventory reached final authorization")),
		"changed",
	);
	assert.equal(lstatSync(link).isSymbolicLink(), true);
	assert.equal(readFileSync(target, "utf8"), "keep me");
});

test("does not detach if final authorization refuses or replaces the pinned work entry", (t) => {
	const { root, folder } = fixture(t);
	const original = join(root, "original-work");
	writeFileSync(join(folder.work, "keep"), "work data");
	const tree = retirementSubtree(folder.root, "work");
	assert.equal(
		tree.remove(held, () => false),
		"changed",
	);
	assert.equal(
		tree.remove(held, () => {
			fs.renameSync(folder.work, original);
			mkdirSync(folder.work);
			return true;
		}),
		"changed",
	);
	assert.deepEqual(readdirSync(folder.work), []);
	assert.equal(readFileSync(join(original, "keep"), "utf8"), "work data");
});

test("a descendant changed while refreshing remote evidence is not detached", (t) => {
	const { folder } = fixture(t);
	const nested = join(folder.work, "nested");
	mkdirSync(nested);
	const file = join(nested, "file");
	writeFileSync(file, "old");
	const tree = retirementSubtree(folder.root, "work");
	assert.equal(
		tree.remove(held, () => {
			writeFileSync(file, "replacement");
			return true;
		}),
		"changed",
	);
	assert.ok(!readdirSync(folder.root).some((name) => name.startsWith(".retiring-")));
	assert.equal(readFileSync(file, "utf8"), "replacement");
});

test("loss of ownership after rename preserves quarantine and another inventory never resumes it", (t) => {
	const { folder } = fixture(t);
	writeFileSync(join(folder.work, "keep"), "quarantine data");
	const tree = retirementSubtree(folder.root, "work");
	assert.equal(
		tree.remove(() => existsSync(folder.work), held),
		"interrupted",
	);
	assert.equal(existsSync(folder.work), false);
	const quarantine = readdirSync(folder.root).find((name) => name.startsWith(".retiring-"));
	assert.ok(quarantine);
	assert.equal(readFileSync(join(folder.root, quarantine, "keep"), "utf8"), "quarantine data");
	assert.throws(() => retirementSubtree(folder.root, "work"), { message: "unsafe-tree" });
});

test("reports bounded inventory and unsafe entries without detaching anything", (t) => {
	const { folder } = fixture(t);
	const deep = join(folder.work, ...Array.from({ length: 49 }, () => "depth"));
	mkdirSync(deep, { recursive: true });
	assert.throws(() => retirementSubtree(folder.root, "work"), { message: "inventory-limit" });
	assert.ok(existsSync(deep));
	rmSync(join(folder.work, "depth"), { recursive: true });
	const fifo = join(folder.work, "fifo");
	assert.equal(spawnSync("/usr/bin/mkfifo", [fifo]).status, 0);
	assert.throws(() => retirementSubtree(folder.root, "work"), { message: "unsafe-tree" });
	assert.equal(lstatSync(fifo).isFIFO(), true);
});

test("inventories 10,000 entries without opening or reading ordinary files", (t) => {
	const { folder } = fixture(t);
	for (let index = 0; index < 10_000; index++) {
		writeFileSync(join(folder.work, `stats-only-${index}`), "contents", { mode: 0o000 });
	}
	const open = fs.openSync;
	const read = fs.readFileSync;
	t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
		assert.doesNotMatch(String(args[0]), /stats-only-/);
		return open(...args);
	});
	t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
		assert.doesNotMatch(String(args[0]), /stats-only-/);
		return read(...args);
	});
	syncBuiltinESMExports();
	try {
		const tree = retirementSubtree(folder.root, "work");
		assert.equal(tree.entries.size, 10_000);
		assert.equal(tree.entries.get("stats-only-9999")?.size, 8n);
		assert.ok(tree.bytes > 0n);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

test("a nested retirement ignores only its own pinned directory descriptor", {
	skip: process.platform !== "darwin" && process.platform !== "linux",
}, (t) => {
	const { folder } = fixture(t);
	const cache = join(folder.work, "cache");
	mkdirSync(cache);
	writeFileSync(join(cache, "object"), "disposable");
	const tree = retirementSubtree(folder.work, "cache");
	const other = openSync(folder.work, constants.O_DIRECTORY);
	try {
		assert.equal(
			tree.remove(held, held, (pin) => workProcessPresence(folder.work, 2 ** 31 - 1, process.platform, pin) === "gone"),
			"changed",
		);
		assert.equal(readFileSync(join(cache, "object"), "utf8"), "disposable");
	} finally {
		closeSync(other);
	}
	assert.equal(
		tree.remove(held, held, (pin) => workProcessPresence(folder.work, 2 ** 31 - 1, process.platform, pin) === "gone"),
		"removed",
	);
	assert.deepEqual(readdirSync(folder.work), []);
});

test("an open file in work counts as live even if the owner's cwd is outside work", {
	skip: process.platform !== "darwin" && process.platform !== "linux",
}, (t) => {
	const { folder } = fixture(t);
	const file = join(folder.work, "open-secret");
	writeFileSync(file, "data");
	assert.notEqual(process.cwd(), folder.work);
	const fd = openSync(file, "r");
	try {
		const unusedPid = 2 ** 31 - 1;
		const observe = () => workProcessPresence(folder.work, unusedPid, process.platform);
		let presence = observe();

		for (let remaining = 4; remaining > 0 && presence === "unknown"; remaining -= 1) {
			presence = observe();
		}
		assert.equal(presence, "live");
	} finally {
		closeSync(fd);
	}
	assert.equal(workProcessPresence(folder.work, process.pid, process.platform), "live");
});

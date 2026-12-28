import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { promisify } from "node:util";
import { crc32, deflateSync, inflateSync } from "node:zlib";
import { compareImages } from "../visual/compare.ts";

const SCRIPT = join(import.meta.dirname, "..", "bin", "visual-compare.ts");
const exec = promisify(execFile);
const VISUAL = process.env.BIMEN_TEST_VISUAL === "1";
const BROWSER = process.env.BIMEN_TEST_CHROMIUM === "1";
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];

async function scratch(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "bimen-visual-test-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

function command(cwd: string, args: string[], env = process.env) {
	return exec(process.execPath, [SCRIPT, ...args], { cwd, env, timeout: 40_000 });
}

function options(reference: string, actual: string, out = "out") {
	return ["--reference", reference, "--actual", actual, "--out", out];
}

function chunk(name: string, data: Buffer) {
	const tag = Buffer.from(name);
	const size = Buffer.alloc(4);
	const crc = Buffer.alloc(4);
	size.writeUInt32BE(data.length);
	crc.writeUInt32BE(crc32(data, crc32(tag)));
	return Buffer.concat([size, tag, data, crc]);
}

function screenshot(color: number[], width = 8, height = 6) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	header[9] = 6;
	const scanline = Buffer.from([0, ...Array.from({ length: width }, () => color).flat()]);
	const encoded = deflateSync(Buffer.concat(Array.from({ length: height }, () => scanline)));
	return Buffer.concat([PNG, chunk("IHDR", header), chunk("IDAT", encoded), chunk("IEND", Buffer.alloc(0))]);
}

function firstPixel(png: Buffer): number[] {
	assert.deepEqual(png.subarray(0, 8), PNG);
	assert.equal(png[25], 6, "output is RGBA PNG");
	const data: Buffer[] = [];
	for (let offset = 8; offset < png.length; ) {
		const size = png.readUInt32BE(offset);
		if (png.toString("ascii", offset + 4, offset + 8) === "IDAT") {
			data.push(png.subarray(offset + 8, offset + 8 + size));
		}
		offset += size + 12;
	}
	return [...inflateSync(Buffer.concat(data)).subarray(1, 5)];
}

async function loopback(t: TestContext, handler: RequestListener) {
	const server = createServer(handler).listen(0, "127.0.0.1");
	t.after(() => server.close());
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	return `http://127.0.0.1:${address.port}`;
}

test("optional command help works without dependencies and rejects non-loopback input", async (t) => {
	const root = await scratch(t);
	const env = { ...process.env, XDG_DATA_HOME: join(root, "data") };
	const { stdout } = await command(root, ["--help"], env);
	assert.match(stdout, /--reference.*--actual.*--out/);
	assert.match(stdout, /npm ci/);
	for (const url of ["https://example.invalid/", "http://user@127.0.0.1/", "file:///tmp/actual.png"]) {
		await assert.rejects(command(root, options("ref.png", url), env), { code: 2, stderr: /loopback URL/ });
	}
	await assert.rejects(command(root, [], env), { code: 2, stderr: /--reference/ });
	assert.deepEqual(await readdir(root), []);
});

test("rejects directories and links and never loads dependencies from the input checkout", async (t) => {
	const root = await scratch(t);
	const env = { ...process.env, XDG_DATA_HOME: join(root, "data"), NODE_PATH: join(root, "node_modules") };
	await mkdir(join(root, "node_modules", "sharp"), { recursive: true });
	await writeFile(join(root, "node_modules", "sharp", "index.js"), 'throw Error("Untrusted visual module loaded");');
	await writeFile(join(root, "ref.png"), screenshot(GREEN));
	await symlink("ref.png", join(root, "link.png"));
	await symlink(".", join(root, "alias"));
	await writeFile(join(root, "other.png"), screenshot(BLUE));
	await link(join(root, "other.png"), join(root, "hard.png"));
	for (const file of ["node_modules", "link.png", "alias/ref.png", "hard.png"]) {
		await assert.rejects(command(root, options(file, "ref.png"), env), { code: 1, stderr: /regular file/ });
	}
	await assert.rejects(command(root, options("ref.png", "ref.png"), env), {
		code: 1,
		stderr: /Optional visual dependency sharp is unavailable/,
	});
	await assert.rejects(lstat(join(root, "out")), { code: "ENOENT" });
});

test("raster comparison writes private artifacts and rejects a mismatch or reused output", {
	skip: !VISUAL,
}, async (t) => {
	const root = await scratch(t);
	const reference = screenshot(GREEN);
	const actual = screenshot(BLUE);
	await writeFile(join(root, "ref.png"), reference);
	await writeFile(join(root, "actual.png"), actual);
	await writeFile(join(root, "wrong-size.png"), screenshot(BLUE, 9));
	await assert.rejects(command(root, options("ref.png", "wrong-size.png")), { code: 1, stderr: /8×6.*9×6/ });
	await assert.rejects(lstat(join(root, "out")), { code: "ENOENT" });
	const { stdout } = await command(root, options("ref.png", "actual.png"));
	assert.match(stdout, /Wrote visual comparison/);
	const out = join(root, "out");
	assert.equal((await lstat(out)).mode & 0o777, 0o700);
	assert.deepEqual(await readdir(out), ["actual.png", "diff.png", "overlay.png", "pair.png", "reference.png"]);
	for (const name of await readdir(out)) {
		assert.equal((await lstat(join(out, name))).mode & 0o777, 0o600);
	}
	const pair = await readFile(join(out, "pair.png"));
	assert.equal(pair.readUInt32BE(16), 16);
	assert.equal(pair.readUInt32BE(20), 6);
	assert.deepEqual(firstPixel(pair), GREEN);
	assert.deepEqual(firstPixel(await readFile(join(out, "overlay.png"))), [0, 128, 128, 255]);
	assert.deepEqual(firstPixel(await readFile(join(out, "diff.png"))), [255, 0, 0, 255]);
	await assert.rejects(command(root, options("ref.png", "actual.png")), { code: 1, stderr: /new directory/ });
	assert.deepEqual(await readFile(join(out, "pair.png")), pair);
	const native = await compareImages(reference, actual);
	assert.deepEqual(native.pair, pair);
	assert.deepEqual(await compareImages(reference, reference).then(({ overlay }) => firstPixel(overlay)), GREEN);
});

test("sandboxed Chromium captures local assets and denies cross-origin requests including redirects", {
	skip: !BROWSER,
}, async (t) => {
	const root = await scratch(t);
	let foreignRequests = 0;
	const foreign = await loopback(t, (_request, response) => {
		foreignRequests++;
		response.end("unexpected");
	});
	const css = "html { background: #00ff00; }";
	const html = `<link rel="stylesheet" href="./style.css"><img hidden src="${foreign}/blocked">`;
	await writeFile(join(root, "style.css"), css);
	await writeFile(join(root, "prototype.html"), html);
	await writeFile(join(root, "expected.png"), screenshot(GREEN));
	await command(root, options("prototype.html", "expected.png", "prototype-out"));
	const prototype = await readFile(join(root, "prototype-out", "reference.png"));
	assert.deepEqual(firstPixel(prototype), GREEN);
	assert.equal(prototype.readUInt32BE(16), 8);
	assert.equal(prototype.readUInt32BE(20), 6);
	const local = await loopback(t, (request, response) => {
		if (request.url === "/style.css") {
			response.setHeader("Content-Type", "text/css");
			response.end(css);
		} else if (request.url === "/redirect") {
			response.writeHead(302, { Location: `${foreign}/redirected` }).end();
		} else {
			response.setHeader("Content-Type", "text/html");
			response.end(`${html}<img hidden src="/redirect">`);
		}
	});
	await command(root, options("expected.png", local, "loopback-out"));
	const captured = await readFile(join(root, "loopback-out", "actual.png"));
	assert.deepEqual(captured, prototype);
	await command(root, options("prototype.html", "prototype.html", "both"));
	assert.deepEqual(firstPixel(await readFile(join(root, "both", "actual.png"))), GREEN);
	assert.equal(foreignRequests, 0);
});

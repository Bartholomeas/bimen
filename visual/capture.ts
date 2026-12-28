import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import type { Viewport } from "./compare.ts";
import { inside, visualDependency } from "./dependencies.ts";
import { readRegular } from "./files.ts";

export type RenderSource = { path: string; html: Buffer } | { url: URL };
type Route = {
	request(): { url(): string; method(): string };
	continue(): Promise<void>;
	abort(code: string): Promise<void>;
	fulfill(response: { body: Buffer; contentType: string }): Promise<void>;
};
type Browser = {
	newContext(options: {
		viewport: Viewport;
		deviceScaleFactor: number;
		colorScheme: "light";
		reducedMotion: "reduce";
		locale: string;
		timezoneId: string;
		serviceWorkers: "block";
		offline: boolean;
	}): Promise<{
		route(pattern: string, handler: (route: Route) => Promise<void>): Promise<void>;
		routeWebSocket(pattern: string, handler: (socket: { close(): void }) => void): Promise<void>;
		newPage(): Promise<{
			goto(url: string, options: { waitUntil: "load"; timeout: number }): Promise<{ status(): number } | null>;
			url(): string;
			screenshot(options: { scale: "css"; animations: "disabled"; caret: "hide"; timeout: number }): Promise<Buffer>;
		}>;
	}>;
};
type BrowserServer = { wsEndpoint(): string; kill(): Promise<void> };
type Playwright = {
	chromium: {
		connect(endpoint: string, options: { timeout: number }): Promise<Browser>;
		launchServer(options: {
			host: string;
			executablePath?: string;
			headless: boolean;
			chromiumSandbox: boolean;
			timeout: number;
			proxy: { server: string; bypass: string };
			env: Record<string, string>;
			args: string[];
		}): Promise<BrowserServer>;
	};
};

const PROTOTYPE_ORIGIN = "http://bimen-prototype.invalid";
const CONTENT_TYPE: Readonly<Record<string, string | undefined>> = {
	".avif": "image/avif",
	".css": "text/css",
	".gif": "image/gif",
	".htm": "text/html",
	".html": "text/html",
	".ico": "image/x-icon",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".js": "text/javascript",
	".json": "application/json",
	".mjs": "text/javascript",
	".otf": "font/otf",
	".png": "image/png",
	".svg": "image/svg+xml",
	".ttf": "font/ttf",
	".webp": "image/webp",
	".woff": "font/woff",
	".woff2": "font/woff2",
};
const DEADLINE = 15_000;

export function isLoopback(url: URL): boolean {
	return (
		(url.protocol === "http:" || url.protocol === "https:") &&
		(url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]") &&
		!url.username &&
		!url.password
	);
}

async function prototypeRoute(route: Route, root: string, entry: URL, html: Buffer): Promise<void> {
	const url = new URL(route.request().url());
	if (url.origin !== entry.origin || route.request().method() !== "GET") {
		return route.abort("blockedbyclient");
	}
	if (url.pathname === entry.pathname) {
		return route.fulfill({ body: html, contentType: "text/html; charset=utf-8" });
	}
	let asset: { body: Buffer; contentType: string } | undefined;
	try {
		const segments = decodeURIComponent(url.pathname).slice(1).split("/");
		if (segments.some((segment) => !segment || segment.startsWith(".") || segment.includes("\\"))) {
			return route.abort("blockedbyclient");
		}
		const path = join(root, ...segments);
		const contentType = CONTENT_TYPE[extname(path).toLowerCase()];
		if (inside(root, path) && contentType) {
			asset = { contentType, body: await readRegular(path, "prototype asset") };
		}
	} catch {
		return route.abort("blockedbyclient");
	}
	return asset ? route.fulfill(asset) : route.abort("blockedbyclient");
}

export async function capture(source: RenderSource, viewport: Viewport): Promise<Buffer> {
	const prototype = "path" in source ? source : undefined;
	const url = "url" in source ? source.url : new URL(encodeURIComponent(basename(source.path)), PROTOTYPE_ORIGIN);
	const root = prototype ? dirname(prototype.path) : undefined;
	const { chromium } = await visualDependency<Playwright>("playwright");
	const executablePath = process.env.BIMEN_CHROMIUM_EXECUTABLE;
	if (executablePath && !isAbsolute(executablePath)) {
		throw Error("BIMEN_CHROMIUM_EXECUTABLE must be an absolute path.");
	}
	let server: BrowserServer;
	try {
		server = await chromium.launchServer({
			host: "127.0.0.1",
			headless: true,
			chromiumSandbox: true,
			timeout: DEADLINE,
			...(executablePath ? { executablePath } : {}),
			proxy: { server: "http://127.0.0.1:1", bypass: prototype ? "<-loopback>" : `<-loopback>,${url.origin}` },
			env: { HOME: homedir(), TMPDIR: tmpdir(), PATH: "/usr/bin:/bin" },
			args: [
				"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1, EXCLUDE ::1",
				"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
				"--disable-quic",
			],
		});
	} catch {
		throw Error("Cannot launch sandboxed Chromium. See bin/visual-compare.ts --help for browser setup.");
	}
	try {
		const browser = await chromium.connect(server.wsEndpoint(), { timeout: DEADLINE });
		const context = await browser.newContext({
			viewport,
			deviceScaleFactor: 1,
			colorScheme: "light",
			reducedMotion: "reduce",
			locale: "en-US",
			timezoneId: "UTC",
			serviceWorkers: "block",
			offline: prototype !== undefined,
		});
		await context.routeWebSocket("**/*", (socket) => socket.close());
		if (prototype && root) {
			await context.route("**/*", (route) => prototypeRoute(route, root, url, prototype.html));
		} else {
			await context.route("**/*", (route) => {
				const target = new URL(route.request().url());
				return target.origin === url.origin && isLoopback(target) ? route.continue() : route.abort("blockedbyclient");
			});
		}
		const page = await context.newPage();
		const response = await page.goto(url.href, { waitUntil: "load", timeout: DEADLINE });
		const status = response?.status();
		if (new URL(page.url()).origin !== url.origin || status === undefined || status < 200 || status >= 300) {
			throw Error("Invalid navigation response");
		}
		return await page.screenshot({ scale: "css", animations: "disabled", caret: "hide", timeout: DEADLINE });
	} catch {
		throw Error("Cannot capture the page. Check that it loads with only local assets on its own origin.");
	} finally {
		await server.kill();
	}
}

import { lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { parentPort, workerData } from "node:worker_threads";
import {
	type CleanupReply,
	checkSocketDir,
	cleanupHandshake,
	cleanupSocketPath,
	type Handshake,
	MAX_REPLY_BYTES,
	MAX_REQUEST_BYTES,
	parseCleanupRequest,
	REQUEST_MS,
} from "./cleanup-protocol.ts";
import { codeOf } from "./error-facts.ts";

const port = parentPort;
if (!port) {
	throw Error("cleanup socket requires the watch transport thread");
}
const { handshake, operator } = workerData as { handshake: Handshake; operator: Int32Array };
const post = (message: object) => port.postMessage(message);
const { dir, path } = cleanupSocketPath(handshake.root);
const checkGeneration = () => {
	if (cleanupHandshake(handshake.root, handshake.scope, handshake.pid).generation !== handshake.generation) {
		throw Error("unverifiable-watch-lock");
	}
};
checkGeneration();
try {
	mkdirSync(dir, { mode: 0o700 });
} catch (error) {
	if (codeOf(error) !== "EEXIST") {
		throw error;
	}
}
checkSocketDir(handshake.root, dir);
checkGeneration();
const old = lstatSync(path, { throwIfNoEntry: false });
if (old) {
	if (!old.isSocket() || old.uid !== process.getuid?.()) {
		throw Error("unsafe-cleanup-socket");
	}
	unlinkSync(path);
}

const REFUSAL_MS = 5_000;

let serial = 0;
let scope = handshake.scope;
let active: { id: number; reply: (reply: CleanupReply) => void; socket: Socket } | undefined;
const server = createServer((socket) => {
	socket.on("error", () => socket.destroy());
	if (active) {
		const limit = setTimeout(() => socket.destroy(), REFUSAL_MS);
		socket.once("close", () => clearTimeout(limit));
		socket.setEncoding("utf8");
		socket.on("data", (text: string) => {
			if (text.endsWith("\n")) {
				socket.end(`${JSON.stringify({ error: "cleanup-request-in-progress" })}\n`, () => socket.destroy());
			}
		});
		return;
	}
	const id = ++serial;
	const live = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	let buffer = "";
	let size = 0;
	let accepted = false;
	let done = false;
	const timer = setTimeout(() => socket.destroy(), REQUEST_MS);
	const clear = () => {
		Atomics.store(live, 0, 0);
		clearTimeout(timer);
		if (active?.id === id) {
			Atomics.store(operator, 0, 0);
			active = undefined;
		}
	};
	const reply = (response: CleanupReply) => {
		done = true;
		clear();
		const line = JSON.stringify(response);
		socket.end(
			`${Buffer.byteLength(line) <= MAX_REPLY_BYTES ? line : JSON.stringify({ error: "cleanup-response-too-large" })}\n`,
			() => socket.destroy(),
		);
	};
	active = { id, reply, socket };
	socket.once("end", clear);
	socket.once("close", clear);
	socket.setEncoding("utf8");
	socket.on("data", (text: string) => {
		size += Buffer.byteLength(text);
		if (accepted || done || size > MAX_REQUEST_BYTES) {
			clear();
			socket.destroy();
			return;
		}
		buffer += text;
		const end = buffer.indexOf("\n");
		if (end < 0) {
			return;
		}
		try {
			if (end !== buffer.length - 1) {
				throw Error("invalid-cleanup-request");
			}
			const request = parseCleanupRequest(buffer.slice(0, end), { ...handshake, scope });
			accepted = true;
			Atomics.store(live, 0, 1);
			Atomics.store(operator, 0, 1);
			post({ request, live, id, scope, deadline: performance.now() + REQUEST_MS });
		} catch (error) {
			reply({ error: error instanceof SyntaxError ? "invalid-cleanup-request" : (error as Error).message });
		}
	});
});
server.on("error", () => {
	post({ error: "cleanup-socket-unavailable" });
	port.close();
});
server.listen(path, () => post({ ready: true }));
port.on("message", (message: { id: number; reply: CleanupReply } | { close: true } | { scope: string }) => {
	if ("close" in message) {
		active?.socket.destroy();
		server.close(() => port.close());
	} else if ("scope" in message) {
		scope = message.scope;
	} else if (active?.id === message.id) {
		active.reply(message.reply);
	}
});

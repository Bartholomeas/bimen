import { constants } from "node:fs";
import { resolve } from "node:path";
import { openWithNoLinkOn } from "../extension/open-no-link.ts";

const open = openWithNoLinkOn(process.platform);

const MAX_FILE_BYTES = 64 * 1024 * 1024;

export async function readBounded(path: string, limit: number) {
	const absolute = resolve(path);
	const name = process.platform === "darwin" ? absolute.replace(/^\/(var|tmp)\//, "/private/$1/") : absolute;
	const file = await open(name, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > limit) {
			throw Error("Invalid evidence file");
		}
		const bytes = Buffer.alloc(stat.size);
		for (let offset = 0; offset < bytes.length; ) {
			const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
			if (!bytesRead) {
				throw Error("Incomplete evidence");
			}
			offset += bytesRead;
		}
		return bytes;
	} finally {
		await file.close();
	}
}

export async function readRegular(path: string, label: string): Promise<Buffer> {
	try {
		return await readBounded(path, MAX_FILE_BYTES);
	} catch {
		throw Error(`Cannot read ${label} as a regular file (64 MiB limit).`);
	}
}

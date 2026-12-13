// The issue socket still uses the filesystem guard; Chord v2 uses kernel locks instead.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenSocket } from "../../../../scripts/issues/socket.ts";

const [mode, value] = process.argv.slice(2);
if (mode === "stale") {
	createServer().listen(value, () => process.exit(0));
} else {
	const key = createHash("sha256").update(value).digest("hex").slice(0, 32);
	const address = join(tmpdir(), `chord2-${key}.sock`);
	const remove = fs.unlink;
	const rename = fs.rename;
	if (mode === "race") {
		fs.unlink = async (path) => {
			process.send?.("stale");
			await new Promise<void>((resolve) => process.once("message", () => resolve()));
			return remove(path);
		};
	} else if (mode === "recover-race" || mode === "recover-crash") {
		fs.rename = async (from, to) => {
			if (mode === "recover-race" ? String(from).includes(".candidate-") : String(from).endsWith(".lock")) {
				process.send?.("stale");
				await new Promise<void>((resolve) => process.once("message", () => resolve()));
			}
			return rename(from, to);
		};
	}
	syncBuiltinESMExports();
	try {
		const server = createServer((socket) => socket.end());
		await listenSocket(server, address);
		process.send?.("held");
		if (mode === "crash") await new Promise<void>(() => {});
		process.once("message", () => {
			server.close(() => process.exit(0));
		});
	} catch {
		process.send?.("locked");
		process.exit(0);
	}
}

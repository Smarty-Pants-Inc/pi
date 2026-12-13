/**
 * Output files: files pi writes so the model can use output it was not shown in full, such as the
 * full text of truncated tool output, binary MCP resources, and images shown by codemode scripts.
 * Every output file is created here, in one directory this process owns, which is bounded in size
 * and removed when the process exits.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createWriteStream, mkdtempSync, openSync, rmSync, unlinkSync, type WriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Bytes the files in the owned output directory may hold together. */
export const MAX_OUTPUT_DIRECTORY_BYTES = 512 * 1024 * 1024;

/**
 * Only writes through this module count toward the bound, so the owned files are read-only: an
 * append to a returned path fails with EACCES. The directory stays 0700 so its owner (and any
 * cleanup after a killed process, such as a test runner's rm -rf) can always remove it.
 * ponytail: a tool running as the same user can chmod a file back or move a file in on purpose.
 * This stops accidental growth through the returned paths, not a hostile process.
 */
const READ_ONLY_FILE_MODE = 0o400;

let ownedDirectory: string | undefined;
let ownedBytes = 0;

/** Bytes counted toward {@link MAX_OUTPUT_DIRECTORY_BYTES}. Exported for tests. */
export function getOutputDirectoryBytes(): number {
	return ownedBytes;
}

function limitError(): Error {
	return new Error(`output files would exceed ${MAX_OUTPUT_DIRECTORY_BYTES} bytes for this session`);
}

/** A prefix or extension that could leave the owned directory, or that the filesystem rejects. */
function checkNamePart(part: string): void {
	if (/[\\/\0]|\.\./.test(part)) throw new Error(`Invalid output file name part ${JSON.stringify(part)}`);
}

/** Remove the owned output directory. Runs on process exit; exported for tests. */
export function removeOutputDirectory(): void {
	if (ownedDirectory === undefined) return;
	rmSync(ownedDirectory, { recursive: true, force: true });
	ownedDirectory = undefined;
	ownedBytes = 0;
}

/**
 * The owned output directory, created on first use. `mkdtemp` creates it exclusively with mode 0700,
 * so other accounts cannot list it or read its files, and it is never a directory someone else made.
 */
export function getOutputDirectory(): string {
	if (ownedDirectory === undefined) {
		ownedDirectory = mkdtempSync(join(tmpdir(), "pi-output-"));
		// `exit` also runs after an uncaught error and after pi's signal and abort handlers call process.exit().
		process.once("exit", removeOutputDirectory);
	}
	return ownedDirectory;
}

/**
 * Write `data` to a new output file and return its path. Throws, writing nothing, when the directory
 * would exceed {@link MAX_OUTPUT_DIRECTORY_BYTES}; a failed write leaves no file.
 */
export async function writeOutputFile(prefix: string, extension: string, data: string | Uint8Array): Promise<string> {
	const bytes = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
	if (ownedBytes + bytes > MAX_OUTPUT_DIRECTORY_BYTES) throw limitError();
	const { path, stream } = createOwnedStream(prefix, extension);
	await new Promise<void>((resolve, reject) => {
		// Rejects after the stream's own close handler, which removes the file of a failed stream.
		stream.on("error", () => undefined);
		stream.once("close", () => (stream.errored ? reject(stream.errored) : resolve()));
		stream.end(data);
	});
	return path;
}

/**
 * Open a new output file synchronously. Every chunk counts toward {@link MAX_OUTPUT_DIRECTORY_BYTES}; a
 * chunk past it fails the stream with the limit error. A failed stream's file is removed and its
 * bytes are no longer counted. Other failures, such as an existing file at the path, arrive on the
 * stream like any open error.
 */
function createOwnedStream(prefix: string, extension: string): { path: string; stream: WriteStream } {
	checkNamePart(prefix);
	checkNamePart(extension);
	const name = `${prefix}-${randomBytes(8).toString("hex")}${extension}`;
	let directory: string;
	let path: string;
	let fd: number;
	try {
		directory = getOutputDirectory();
		path = join(directory, name);
		// Created read-only: this descriptor can write, later opens cannot. `wx` never follows a link
		// someone else placed at the path.
		fd = openSync(path, "wx", READ_ONLY_FILE_MODE);
	} catch (error) {
		const failOpen = (...args: unknown[]) => (args.at(-1) as (error: unknown) => void)(error);
		path ??= join(tmpdir(), name);
		return { path, stream: createWriteStream(path, { fs: { ...fs, open: failOpen } }) };
	}
	const stream = createWriteStream(path, { fd });
	let counted = 0;
	const charge = (bytes: number): Error | undefined => {
		if (ownedBytes + bytes > MAX_OUTPUT_DIRECTORY_BYTES) return limitError();
		ownedBytes += bytes;
		counted += bytes;
		return undefined;
	};
	const write = stream._write.bind(stream);
	stream._write = (chunk: Buffer, encoding, callback) => {
		const error = charge(chunk.length);
		if (error) callback(error);
		else write(chunk, encoding, callback);
	};
	const writev = stream._writev?.bind(stream);
	if (writev) {
		stream._writev = (chunks, callback) => {
			const error = charge(chunks.reduce((sum, { chunk }) => sum + (chunk as Buffer).length, 0));
			if (error) callback(error);
			else writev(chunks, callback);
		};
	}
	const created = path;
	stream.once("close", () => {
		if (!stream.errored || ownedDirectory !== directory) return;
		ownedBytes -= counted;
		try {
			unlinkSync(created);
		} catch {
			// Already gone.
		}
	});
	return { path, stream };
}

/** Where streamed output ended up: a complete file, or why it could not be saved. */
export type OutputFileResult = { kind: "saved"; path: string } | { kind: "failed"; error: string };

/**
 * An output file written while output streams in. Open and write failures (full disk, quota, unwritable
 * temp dir) never throw: they arrive later as stream events, and an unhandled one would crash the
 * process. The first failure drops the file instead, and `close()` reports why.
 */
export interface OutputFileStream {
	readonly path: string;
	readonly stream: WriteStream;
	/** `saved` while writing has not failed; the file is complete only once `close()` resolves. */
	readonly result: OutputFileResult;
	write(data: string | Uint8Array): void;
	/** Flush and close the file. Never rejects. */
	close(): Promise<OutputFileResult>;
}

/** Open a new output file for streamed output. */
export function createOutputFileStream(prefix: string, extension: string): OutputFileStream {
	const { path, stream } = createOwnedStream(prefix, extension);
	let result: OutputFileResult = { kind: "saved", path };
	stream.on("error", (cause) => {
		if (result.kind === "failed") return;
		// Redact the longest paths first without mutating the underlying stream's error.
		const paths = new Set([path]);
		for (const key of ["path", "dest"]) {
			const value: unknown = Reflect.get(cause, key);
			if (typeof value === "string" && value.length > 0) paths.add(value);
		}
		let error = cause.message;
		for (const name of [...paths].sort((a, b) => b.length - a.length)) {
			error = error.replaceAll(name, "[output log]");
		}
		result = { kind: "failed", error };
	});
	// `close`, not `finish`: closing the descriptor can still fail (delayed ENOSPC or EDQUOT on quota,
	// NFS or FUSE file systems), and that error comes after `finish`. It always comes before `close`.
	const closed = new Promise<void>((resolve) => stream.once("close", resolve));
	return {
		path,
		stream,
		get result() {
			return result;
		},
		write(data) {
			// Not after a failure, and not after `close()`: a write after `end()` would fail the file.
			if (result.kind === "saved" && stream.writable) stream.write(data);
		},
		async close() {
			// A stream destroyed by an error is already closing; `end()` would do nothing.
			if (!stream.destroyed) stream.end();
			await closed;
			return result;
		},
	};
}

import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * Serialize a single strict JSONL record.
 *
 * Framing is LF-only. Payload strings may contain other Unicode separators such as
 * U+2028 and U+2029. Clients must split records on `\n` only.
 */
export function serializeJsonLine(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

type JsonlLineReaderOptions = {
	getMaxBufferedBytes?: () => number | undefined;
	onBufferOverflow?: () => void;
};

/**
 * Attach an LF-only JSONL reader to a stream.
 *
 * This intentionally does not use Node readline. Readline splits on additional
 * Unicode separators that are valid inside JSON strings and therefore does not
 * implement strict JSONL framing. A buffer limit drops unframed input before
 * invoking its overflow callback.
 *
 * The optional second `onLine` argument is the raw frame byte length, including a
 * terminating LF when present. It avoids charging decoded replacement text.
 */
export function attachJsonlLineReader(
	stream: Readable,
	onLine: (line: string, rawFramedByteLength?: number) => void,
	options: JsonlLineReaderOptions = {},
): () => void {
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	let bufferedBytes = 0;
	let stopped = false;

	const resetBuffer = () => {
		buffer = "";
		bufferedBytes = 0;
	};

	const exceedsBufferLimit = () => {
		const maxBufferedBytes = options.getMaxBufferedBytes?.();
		if (maxBufferedBytes === undefined || bufferedBytes <= maxBufferedBytes) return false;
		stopped = true;
		resetBuffer();
		options.onBufferOverflow?.();
		return true;
	};

	const onData = (chunk: string | Buffer) => {
		if (stopped) return;

		// Scan only the new chunk, counting raw bytes before decoding malformed UTF-8.
		let start = 0;
		while (true) {
			const newlineIndex = chunk.indexOf("\n", start);
			if (newlineIndex === -1) break;
			const end = newlineIndex + 1;
			const frame = typeof chunk === "string" ? chunk.slice(start, end) : chunk.subarray(start, end);
			const rawFramedByteLength = bufferedBytes + Buffer.byteLength(frame);
			// Decode through LF to flush any partial character before the delimiter.
			const line = buffer + (typeof frame === "string" ? frame : decoder.write(frame)).slice(0, -1);
			resetBuffer();
			start = end;
			onLine(line.endsWith("\r") ? line.slice(0, -1) : line, rawFramedByteLength);
		}
		const tail = typeof chunk === "string" ? chunk.slice(start) : chunk.subarray(start);
		bufferedBytes += Buffer.byteLength(tail);
		buffer += typeof tail === "string" ? tail : decoder.write(tail);
		exceedsBufferLimit();
	};

	const onEnd = () => {
		if (stopped) return;
		buffer += decoder.end();
		if (exceedsBufferLimit()) return;
		if (buffer.length > 0) {
			const line = buffer;
			const rawFramedByteLength = bufferedBytes;
			resetBuffer();
			onLine(line.endsWith("\r") ? line.slice(0, -1) : line, rawFramedByteLength);
		}
	};

	stream.on("data", onData);
	stream.on("end", onEnd);

	return () => {
		stream.off("data", onData);
		stream.off("end", onEnd);
	};
}

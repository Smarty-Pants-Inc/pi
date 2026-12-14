/**
 * Bash command execution with streaming support and cancellation.
 *
 * This module provides a unified bash execution implementation used by:
 * - AgentSession.executeBash() for interactive and RPC modes
 * - Direct calls from modes that need bash execution
 */

import { splitIncompleteAnsiSuffix, stripAnsi } from "../utils/ansi.ts";
import { sanitizeBinaryOutput } from "../utils/shell.ts";
import { appendErrorNotice, type BashOperations } from "./tools/bash.ts";
import { type FullOutputTruncation, OutputAccumulator } from "./tools/output-accumulator.ts";
import { DEFAULT_MAX_BYTES, truncateTail } from "./tools/truncate.ts";

// ============================================================================
// Types
// ============================================================================

export interface BashExecutorOptions {
	/** Callback for streaming output chunks (already sanitized) */
	onChunk?: (chunk: string) => void;
	/** AbortSignal for cancellation */
	signal?: AbortSignal;
}

export interface BashResult {
	/** Combined stdout + stderr output (sanitized, possibly truncated) */
	output: string;
	/** Process exit code (undefined if killed/cancelled) */
	exitCode: number | undefined;
	/** Whether the command was cancelled via signal */
	cancelled: boolean;
	/** Whether the output was truncated */
	truncated: boolean;
	/** Path to temp file containing full output (if output exceeded truncation threshold and the file could be saved) */
	fullOutputPath?: string;
	/** Present only when the full-output log omits part of the output. */
	fullOutputTruncation?: FullOutputTruncation;
	/** The log could not be saved; command output and status are still valid. */
	fullOutputError?: string;
}

// ============================================================================
// Implementation
// ============================================================================

/**
 * Execute a bash command using custom BashOperations.
 * Used for remote execution (SSH, containers, etc.).
 */
export async function executeBashWithOperations(
	command: string,
	cwd: string,
	operations: BashOperations,
	options?: BashExecutorOptions,
): Promise<BashResult> {
	// The accumulator receives sanitized text, so its display tail and its capped log both hold
	// the sanitized output, as before.
	const output = new OutputAccumulator({ tempFilePrefix: "pi-bash" });

	// User bash rolls at chunk boundaries (#10164). A line spanning a discarded chunk
	// must not hide the start of a retained chunk that fits in the display.
	const maxOutputBytes = DEFAULT_MAX_BYTES * 2;
	let outputChunks: string[] = [];
	let firstChunk = 0;
	let outputBytes = 0;
	let acceptingOutput = true;
	const decoder = new TextDecoder();
	// Unfinished escape sequence at the end of the previous chunk, completed by the next chunk.
	let pendingAnsi = "";

	const appendText = (rawText: string) => {
		// Sanitize: strip ANSI, replace binary garbage, normalize newlines
		const text = sanitizeBinaryOutput(stripAnsi(rawText)).replace(/\r/g, "");
		if (!text) return;
		output.append(Buffer.from(text, "utf-8"));
		outputChunks.push(text);
		outputBytes += text.length;
		// The accumulator itself retains a bounded tail for a single oversized chunk.
		while (outputBytes > maxOutputBytes) {
			outputBytes -= outputChunks[firstChunk].length;
			outputChunks[firstChunk++] = "";
		}
		// Compact in batches instead of shifting the whole window for each tiny chunk.
		if (firstChunk * 2 >= outputChunks.length) {
			outputChunks = outputChunks.slice(firstChunk);
			firstChunk = 0;
		}
		options?.onChunk?.(text);
	};

	const onData = (data: Buffer) => {
		if (!acceptingOutput) return;
		const { complete, pending } = splitIncompleteAnsiSuffix(pendingAnsi + decoder.decode(data, { stream: true }));
		pendingAnsi = pending;
		appendText(complete);
	};

	let bashResult: BashResult | undefined;
	let execError: { error: unknown } | undefined;
	try {
		let exitCode: number | null = null;
		try {
			({ exitCode } = await operations.exec(command, cwd, { onData, signal: options?.signal }));
		} catch (error) {
			// An aborted command still returns the output it produced so far. Other errors are rethrown
			// after the log is closed, carrying the cap notice when the log omits output.
			if (!options?.signal?.aborted) execError = { error };
		}
		// Descendant output after the command ends stays out of the result and the log.
		acceptingOutput = false;
		const rest = pendingAnsi + decoder.decode();
		pendingAnsi = "";
		appendText(rest);
		output.finish();
		output.snapshot({ persistIfTruncated: true });
		await output.closeTempFile();
		// PR #102: an abort during the final log flush reports cancellation, not a successful exit.
		const cancelled = options?.signal?.aborted ?? false;
		const snapshot = output.snapshot();
		let text = outputBytes ? truncateTail(outputChunks.join("")).content : snapshot.content;
		const logTruncation = snapshot.fullOutputTruncation;
		let notice: string | undefined;
		if (snapshot.fullOutputError) {
			notice = `[Output log unavailable: ${snapshot.fullOutputError}]`;
			// Truncated output already carries a warning through bashTruncationNote. A log
			// opened for the chunk-count limit can fail even when the output fits.
			if (!snapshot.truncation.truncated) {
				text += `\n\n${notice}`;
				options?.onChunk?.(`\n\n${notice}`);
			}
		} else if (logTruncation && snapshot.fullOutputPath) {
			// Session and RPC copies keep only the output text, so the notice must live in it.
			notice = `[Output log capped: ${logTruncation.omittedBytes} of ${logTruncation.totalBytes} bytes omitted from ${snapshot.fullOutputPath}]`;
			text += `\n\n${notice}`;
		}
		if (execError) {
			if (notice) execError.error = appendErrorNotice(execError.error, notice);
		} else {
			bashResult = {
				output: text,
				exitCode: cancelled ? undefined : (exitCode ?? undefined),
				cancelled,
				truncated: snapshot.truncation.truncated,
				fullOutputPath: snapshot.fullOutputPath,
				...(notice && logTruncation ? { fullOutputTruncation: logTruncation } : {}),
				...(snapshot.fullOutputError ? { fullOutputError: snapshot.fullOutputError } : {}),
			};
		}
	} finally {
		// Always flush and close the log, also after errors and cancellation.
		await output.closeTempFile();
	}
	if (execError) throw execError.error;
	if (!bashResult) throw new Error("Bash execution produced no result");
	return bashResult;
}

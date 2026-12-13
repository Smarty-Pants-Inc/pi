/**
 * Shared command execution utilities for extensions and custom tools.
 */

import { constants as bufferConstants } from "node:buffer";
import { spawn } from "node:child_process";
import { constants as osConstants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { waitForChildProcess } from "../utils/child-process.ts";
import type { OwnedProcessRequest } from "./owner-effects.ts";
import { currentSessionOwnership, ownershipOf, type SessionOwnership } from "./session-ownership.ts";

const DEFAULT_EXEC_MAX_BUFFER = Math.min(256 * 1024 * 1024, bufferConstants.MAX_STRING_LENGTH);
const FORCE_KILL_DELAY_MS = 5000;

/**
 * Options for executing shell commands.
 */
export interface ExecOptions {
	/** AbortSignal to cancel the command */
	signal?: AbortSignal;
	/** Timeout in milliseconds */
	timeout?: number;
	/** Working directory */
	cwd?: string;
	/**
	 * Combined stdout/stderr byte limit; exceeding it terminates the command with `truncated: true`.
	 * Nonnegative integer up to the runtime string limit. Default: 256 MiB, capped by that limit.
	 */
	maxBuffer?: number;
}

/**
 * Result of executing a shell command.
 */
export interface ExecResult {
	stdout: string;
	stderr: string;
	/** Exit code, or 128 + signal number when a signal terminated the command (143 for SIGTERM). */
	code: number;
	/** The command was terminated by pi: timeout, abort, or output over `maxBuffer`. */
	killed: boolean;
	/** Output exceeded `maxBuffer`; stdout and stderr are incomplete and `code` is nonzero. */
	truncated: boolean;
}

/** Private host request scope, not an extension option or a permission grant. */
export type OwnedExecScope = Pick<OwnedProcessRequest, "roots" | "environment" | "readOnly">;

/** Capture the original owner during construction. Missing scope never falls
 * back to an unowned process. Native admission checks every request. */
export function createExecCommand(owner: SessionOwnership | undefined, scope?: OwnedExecScope): typeof execCommand {
	if (!owner) {
		if (scope) throw new Error("OWNER_PROCESS_SCOPE_REQUIRED");
		return execCommand;
	}
	if (ownershipOf(owner.manager) !== owner) throw new Error("OWNER_NATIVE_CONSTRUCTION");
	owner.assertActive();
	const requestScope = scope && {
		roots: [...scope.roots],
		environment: [...scope.environment],
		readOnly: scope.readOnly,
	};
	owner.assertActive();
	return async (command, args, cwd, options) => {
		owner.assertActive();
		if (!requestScope) throw new Error("OWNER_PROCESS_SCOPE_REQUIRED");
		const maxBuffer = resolveMaxBuffer(options);
		const overflow = new Error("exec maxBuffer exceeded");
		const stdout = new StringDecoder("utf8");
		const stderr = new StringDecoder("utf8");
		const output = { stdout: "", stderr: "" };
		let remaining = maxBuffer;
		try {
			const result = await owner.runProcess(
				{ ...requestScope, command, argv0: command, args, cwd },
				{
					signal: options?.signal,
					timeoutMs: options?.timeout,
					capture: false,
					onData(stream, chunk) {
						const decoder = stream === "stdout" ? stdout : stderr;
						output[stream] += decoder.write(chunk.subarray(0, remaining));
						remaining -= chunk.length;
						// A failed callback stops the native process and joins its retirement.
						if (remaining < 0) throw overflow;
					},
				},
			);
			return {
				stdout: output.stdout + stdout.end(),
				stderr: output.stderr + stderr.end(),
				code: result.signal ? 128 + result.signal : result.code,
				killed: result.signal !== 0,
				truncated: false,
			};
		} catch (error) {
			// Never mask a timeout, failed retirement or unknown custody.
			if (!(error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === overflow))
				throw error;
			return { ...output, code: 1, killed: true, truncated: true };
		}
	};
}

function resolveMaxBuffer(options?: ExecOptions): number {
	const maxBuffer = options?.maxBuffer ?? DEFAULT_EXEC_MAX_BUFFER;
	if (!Number.isInteger(maxBuffer) || maxBuffer < 0 || maxBuffer > bufferConstants.MAX_STRING_LENGTH) {
		throw new RangeError(`maxBuffer must be an integer between 0 and ${bufferConstants.MAX_STRING_LENGTH} bytes`);
	}
	return maxBuffer;
}

/**
 * Execute a shell command and return stdout/stderr/code.
 * Supports timeout, abort signal, and an output cap (`maxBuffer`).
 */
export async function execCommand(
	command: string,
	args: string[],
	cwd: string,
	options?: ExecOptions,
): Promise<ExecResult> {
	if (currentSessionOwnership()) throw new Error("OWNER_PROCESS_SCOPE_REQUIRED");
	const maxBuffer = resolveMaxBuffer(options);
	// Refuse before spawn: an already-cancelled caller creates no process (#132 R1-S7).
	if (options?.signal?.aborted) return { stdout: "", stderr: "", code: 1, killed: true, truncated: false };

	const proc = spawn(command, args, {
		cwd,
		shell: false,
		stdio: ["ignore", "pipe", "pipe"],
	});

	let stdout = "";
	let stderr = "";
	// Decode across chunks: a multi-byte UTF-8 character can be split between two chunks,
	// and decoding each chunk separately would corrupt it (earendil-works/pi#11312).
	const stdoutDecoder = new StringDecoder("utf8");
	const stderrDecoder = new StringDecoder("utf8");
	let outputBytes = 0;
	let truncated = false;
	let killed = false;
	let timeoutId: NodeJS.Timeout | undefined;
	let forceKillId: NodeJS.Timeout | undefined;

	const killProcess = () => {
		if (killed) return;
		killed = true;
		proc.kill("SIGTERM");
		forceKillId = setTimeout(() => {
			// `proc.killed` only says a signal was sent, so check whether the child actually exited.
			if (proc.exitCode === null && proc.signalCode === null) {
				proc.kill("SIGKILL");
			}
		}, FORCE_KILL_DELAY_MS);
	};

	if (options?.signal) {
		if (options.signal.aborted) {
			killProcess();
		} else {
			options.signal.addEventListener("abort", killProcess, { once: true });
		}
	}

	if (options?.timeout && options.timeout > 0) {
		timeoutId = setTimeout(killProcess, options.timeout);
	}

	// Keep only bytes within the combined cap (#11360). Close both pipes on overflow so writing
	// descendants cannot keep waitForChildProcess busy after the child exits. Pausing is not
	// enough: Node resumes the child's stdio on exit.
	const takeWithinCap = (data: Buffer): Buffer | undefined => {
		if (truncated) return undefined;
		const remaining = maxBuffer - outputBytes;
		if (data.length <= remaining) {
			outputBytes += data.length;
			return data;
		}
		truncated = true;
		proc.stdout?.destroy();
		proc.stderr?.destroy();
		killProcess();
		return remaining > 0 ? data.subarray(0, remaining) : undefined;
	};

	proc.stdout?.on("data", (data: Buffer) => {
		const chunk = takeWithinCap(data);
		if (chunk) stdout += stdoutDecoder.write(chunk);
	});

	proc.stderr?.on("data", (data: Buffer) => {
		const chunk = takeWithinCap(data);
		if (chunk) stderr += stderrDecoder.write(chunk);
	});

	let code: number | null;
	try {
		// Do not hang on inherited stdio handles held open by detached descendants.
		code = await waitForChildProcess(proc);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		// Child-process errors (e.g. ENOENT) are failed executions, not host failures.
		code = 1;
		if (!stderr) stderr = error.message;
	} finally {
		clearTimeout(timeoutId);
		clearTimeout(forceKillId);
		options?.signal?.removeEventListener("abort", killProcess);
	}

	// On truncation, discard any incomplete UTF-8 suffix buffered by either decoder.
	// Flushing it would append a replacement character that was not in the accepted output.
	if (!truncated) {
		stdout += stdoutDecoder.end();
		stderr += stderrDecoder.end();
	}

	// A signal-killed command has no exit code. Use the shell convention, as the bash tool does, so a
	// timeout, an abort or a crash does not read as success (#12088).
	const exitCode = code ?? (proc.signalCode ? 128 + (osConstants.signals[proc.signalCode] ?? 0) : 1);
	return {
		stdout,
		stderr,
		// A truncated result must never read as success.
		code: truncated && exitCode === 0 ? 1 : exitCode,
		killed,
		truncated,
	};
}

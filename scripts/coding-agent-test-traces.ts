// Test-only storage shared by the coding-agent Vitest project and the installed-package smoke test.
import fs, { type NoParamCallback, type PathLike, type RmOptions } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// No exit hook or final copy: a killed worker must already be writing to the kept path.
export function createTestTraceRoot(prefix: string): string {
	const base = resolve(process.env.PI_TEST_TRACE_DIR || tmpdir());
	fs.mkdirSync(base, { recursive: true, mode: 0o700 });
	const root = fs.mkdtempSync(join(fs.realpathSync(base), prefix));
	console.warn(`Pi test trace root: ${root}`);
	return root;
}

// Pi records pi.unsent-input entries in the session itself. Also keep standalone journals,
// including empty files, interrupted .jsonl.<pid>.tmp rewrites and opaque follow-up records.
const traceFile = /\.(?:jsonl|delivered)\b|(?:^|[._-])(?:unsent-inputs?|journals?|follow-?ups?)(?:$|\b.*\.(?:json|tmp|log))/i;
const traceDirectory = /^(?:pi\.|main-)?(?:unsent-inputs?|journals?|follow-?ups?)$/i;

function containsTrace(input: PathLike, runRoot?: string): boolean {
	const path = typeof input === "string" ? input : Buffer.isBuffer(input) ? input.toString() : fileURLToPath(input);
	if (path.includes("\uFFFD")) throw new Error("Undecodable cleanup path");
	const root = fs.lstatSync(path, { throwIfNoEntry: false });
	if (!root) return false;
	if (!root.isDirectory()) return traceFile.test(basename(path));
	const physical = fs.realpathSync.native(path);
	if (physical.includes("\uFFFD")) throw new Error("Undecodable cleanup path");
	// An inner cleanup can start below a mailbox. Do not count the caller's own directory names.
	const scope = runRoot ? relative(runRoot, physical) : basename(physical);
	if (scope.split(sep).some((part) => traceDirectory.test(part))) return true;
	const pending = [physical];
	while (pending.length) {
		const directory = pending.pop()!;
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			if (entry.name.includes("\uFFFD")) throw new Error("Undecodable directory entry");
			// Dirents do not follow symlinks into unrelated trees.
			if (entry.isDirectory()) {
				if (traceDirectory.test(entry.name)) return true;
				pending.push(join(directory, entry.name));
			} else if (traceFile.test(entry.name)) return true;
		}
	}
	return false;
}

function keepTraceTree(path: PathLike, runRoot?: string): boolean {
	try {
		if (!containsTrace(path, runRoot)) return false;
		console.warn(`TEST_TRACE_KEPT: ${path}`);
		return true;
	} catch (cause) {
		throw new Error(`Refusing recursive cleanup: cannot rule out Pi test traces in ${path}`, { cause });
	}
}

/** Standalone scripts use the same decision without patching the caller's fs. */
export function cleanupTestTree(path: string): void {
	if (!keepTraceTree(path)) fs.rmSync(path, { recursive: true, force: true });
}

const installed = Symbol.for("pi.coding-agent.test-trace-guard");

/** Install before test modules import fs. Preserve ordinary single-file operations under test. */
export function installTestTraceGuard(): void {
	const owner = fs as typeof fs & { [installed]?: boolean };
	if (owner[installed]) return;
	const root = tmpdir();
	for (const name of ["rm", "rmdir"] as const) {
		const syncName = `${name}Sync` as const;
		const sync = fs[syncName];
		fs[syncName] = (path, options) => {
			if (options?.recursive && keepTraceTree(path, root)) return;
			return sync(path, options);
		};
		const promise = fs.promises[name];
		fs.promises[name] = async (path, options) => {
			if (options?.recursive && keepTraceTree(path, root)) return;
			return promise(path, options);
		};
		fs[name] = new Proxy(fs[name], {
			apply(original, receiver, args: [PathLike, RmOptions | NoParamCallback, NoParamCallback?]) {
				const [path, options, done] = args;
				if (typeof options !== "function" && options?.recursive && done) {
					try {
						if (keepTraceTree(path, root)) return process.nextTick(done, null);
					} catch (error) {
						return process.nextTick(done, error);
					}
				}
				return Reflect.apply(original, receiver, args);
			},
		});
	}
	syncBuiltinESMExports();
	owner[installed] = true;
}

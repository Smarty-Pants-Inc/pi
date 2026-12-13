/**
 * Host budgets for one execution (pi#131 round-1 P1-3 and P2-4, smarty-dev#4506).
 * The hostile-worker fixture posts supplied messages without creating a VM or evaluating a script,
 * checking that the host enforces its own budgets independently of guest validation.
 */
import { Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import {
	CodemodeLimitError,
	CodemodeSandbox,
	type CodemodeSandboxBaseOptions,
	DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES,
	InlineCodemodeSandbox,
	loadQuickJSWasm,
	MAX_CODEMODE_MEMORY_LIMIT_BYTES,
	resolveMemoryLimit,
} from "../src/index.ts";
import { Execution } from "../src/runtime/execution.ts";
import {
	BridgeBudget,
	type CodemodeLimits,
	checkCodemodeStoreQuota,
	resolveCodemodeLimits,
} from "../src/runtime/limits.ts";
import { MAX_STORE_TOTAL_CHARS, MAX_STORE_VALUE_CHARS } from "../src/runtime/prelude-source.ts";
import type { WorkerToHostMessage } from "../src/runtime/protocol.ts";
import type { CodemodeResult, CodemodeTool } from "../src/types.ts";

const RAW_WORKER = new URL("./fixtures/raw-worker.ts", import.meta.url);

function run(
	messages: WorkerToHostMessage[],
	options: {
		limits?: Partial<CodemodeLimits>;
		tools?: CodemodeTool[];
		timeoutMs?: number;
		snapshot?: Record<string, unknown>;
	} = {},
): Promise<CodemodeResult> {
	const tools = options.tools ?? [];
	return new Execution({
		code: JSON.stringify(messages),
		tools,
		globals: [],
		pendingNamespaces: [],
		executors: { tools: new Map(tools.map((tool) => [tool.name, tool])), globals: new Map() },
		timeoutMs: options.timeoutMs ?? 10_000,
		signal: undefined,
		// Omission remains valid input: Execution resolves the host default before launching.
		memoryLimitBytes: undefined,
		limits: resolveCodemodeLimits(options.limits),
		snapshot: options.snapshot ?? {},
		store: {},
		launch: (data, events) => {
			const worker = new Worker(RAW_WORKER, { workerData: data });
			worker.on("message", events.message);
			worker.on("error", (error) => events.failure({ kind: "sandbox", message: error.message }));
			worker.on("exit", (code) => events.failure({ kind: "sandbox", message: `Worker exited: ${code}` }));
			return {
				post: (message) => worker.postMessage(message),
				stop: async () => {
					await worker.terminate();
				},
			};
		},
	}).promise;
}

const call = (id: number, args?: string): WorkerToHostMessage => ({
	type: "call",
	id,
	target: "tool",
	name: "t",
	args,
});
const text = (chars: number): WorkerToHostMessage => ({
	type: "output",
	item: { type: "text", text: "x".repeat(chars) },
});
const hang: CodemodeTool = { name: "t", execute: () => new Promise(() => {}) };

// pi#267 review/astra P1: the public API is a trust boundary for model-written scripts.
describe("host-owned memory limits", () => {
	const localBackends = [
		[
			"inline",
			(options: CodemodeSandboxBaseOptions = {}) =>
				new InlineCodemodeSandbox({ wasm: loadQuickJSWasm(), interruptBudget: 1e9, ...options }),
		],
		["worker", (options: CodemodeSandboxBaseOptions = {}) => new CodemodeSandbox(options)],
	] as const;

	it("defaults, preserves tighter values, and clamps oversized requests like the other budgets", () => {
		expect(resolveMemoryLimit(undefined)).toBe(DEFAULT_CODEMODE_MEMORY_LIMIT_BYTES);
		expect(resolveMemoryLimit(8 * 1024 * 1024)).toBe(8 * 1024 * 1024);
		expect(resolveMemoryLimit(MAX_CODEMODE_MEMORY_LIMIT_BYTES)).toBe(MAX_CODEMODE_MEMORY_LIMIT_BYTES);
		expect(resolveMemoryLimit(MAX_CODEMODE_MEMORY_LIMIT_BYTES * 8)).toBe(MAX_CODEMODE_MEMORY_LIMIT_BYTES);
	});

	it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
		"refuses invalid memory %s",
		(value) => {
			expect(() => resolveMemoryLimit(value)).toThrow(CodemodeLimitError);
			for (const [, create] of localBackends) {
				expect(() => create({ memoryLimitBytes: value })).toThrow(/positive finite/);
			}
		},
	);

	it.each(localBackends)(
		"%s has an OOM default and recovers in the same process",
		async (_name, create) => {
			const sandbox = create(); // Deliberately NO memoryLimitBytes.
			try {
				const bomb = await sandbox.execute(
					"const parts = []; for (;;) parts.push('x'.repeat(1 << 20) + parts.length);",
				);
				expect(bomb).toMatchObject({ ok: false, error: { message: expect.stringContaining("out of memory") } });
				expect(await sandbox.execute("return 42")).toMatchObject({ ok: true, value: 42 });
			} finally {
				await sandbox.close();
			}
		},
		30_000,
	);

	it.each(localBackends)("%s clamps a request above the ceiling before QuickJS starts", async (_name, create) => {
		const sandbox = create({ memoryLimitBytes: MAX_CODEMODE_MEMORY_LIMIT_BYTES * 8 });
		let fingerprint = "";
		try {
			const run = sandbox.start("return 42", {
				startedAt: 0,
				seed: 1,
				onCall: () => {},
				onStarted: (value) => {
					fingerprint = value;
				},
			});
			expect(await run.result).toMatchObject({ ok: true, value: 42 });
			expect(fingerprint).toContain(`heap ${MAX_CODEMODE_MEMORY_LIMIT_BYTES},`);
		} finally {
			await sandbox.close();
		}
	});

	it.each([undefined, 8 * 1024 * 1024, MAX_CODEMODE_MEMORY_LIMIT_BYTES * 8])(
		"creates a worker with memory-derived V8 limits for request %s",
		async (requested) => {
			const sandbox = new CodemodeSandbox({
				memoryLimitBytes: requested,
				workerUrl: new URL("./fixtures/resource-limits-worker.ts", import.meta.url),
			});
			try {
				const resolved = resolveMemoryLimit(requested);
				expect(await sandbox.execute("return 1")).toMatchObject({
					ok: true,
					value: {
						memoryLimitBytes: resolved,
						resourceLimits: {
							maxOldGenerationSizeMb: Math.ceil(resolved / (1024 * 1024)) + 48,
							maxYoungGenerationSizeMb: 16,
						},
					},
				});
			} finally {
				await sandbox.close();
			}
		},
	);
});

describe("bridge deadline", () => {
	it("clamps an infinite timeout to the host maximum, so a call that never settles cannot hang the run", async () => {
		const started = performance.now();
		const result = await run([call(1)], {
			tools: [hang],
			timeoutMs: Number.POSITIVE_INFINITY,
			limits: { maxTimeoutMs: 100 },
		});
		expect(result).toMatchObject({
			ok: false,
			error: { kind: "timeout", message: expect.stringContaining("100 ms") },
		});
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it("does not let options raise the hard deadline or bridge ceilings", () => {
		const limits = resolveCodemodeLimits({ maxTimeoutMs: 60 * 60_000, maxCalls: 20_000 });
		expect(limits.maxTimeoutMs).toBe(30 * 60_000);
		expect(limits.maxCalls).toBe(10_000);
	});

	it("rejects limits that are not finite", () => {
		expect(() => resolveCodemodeLimits({ maxTimeoutMs: Number.POSITIVE_INFINITY })).toThrow(/maxTimeoutMs/);
		expect(() => resolveCodemodeLimits({ maxPendingCalls: 0 })).toThrow(/maxPendingCalls/);
	});
});

describe("bridge budgets", () => {
	it("fails a message over the per-message limit before keeping it", async () => {
		const result = await run([text(101)], { limits: { maxMessageChars: 100 } });
		expect(result).toMatchObject({ ok: false, error: { kind: "limit" }, output: [] });
	});

	it("fails when all messages together pass the total limit", async () => {
		const result = await run([text(60), text(60), text(60)], { limits: { maxTotalChars: 100 } });
		expect(result).toMatchObject({ ok: false, error: { kind: "limit" } });
		expect(result.output).toHaveLength(1);
	});

	it("counts call arguments against the byte budget", async () => {
		const result = await run([call(1, "1".repeat(200))], { tools: [hang], limits: { maxMessageChars: 100 } });
		expect(result).toMatchObject({ ok: false, error: { kind: "limit" }, calls: [] });
	});

	it("fails a script that starts more calls than the call budget", async () => {
		const echo: CodemodeTool = { name: "t", execute: () => 1 };
		const result = await run([call(1), call(2), call(3), call(4)], { tools: [echo], limits: { maxCalls: 3 } });
		expect(result).toMatchObject({
			ok: false,
			error: { kind: "limit", message: expect.stringContaining("3 calls") },
		});
		expect(result.calls).toHaveLength(3);
	});

	it("fails a script with more calls in flight than the waiter budget, and cancels the waiting calls", async () => {
		const signals: AbortSignal[] = [];
		const waiting: CodemodeTool = {
			name: "t",
			execute: (_args, { signal }) => {
				signals.push(signal);
				return new Promise(() => {});
			},
		};
		const result = await run([call(1), call(2), call(3)], { tools: [waiting], limits: { maxPendingCalls: 2 } });
		expect(result).toMatchObject({
			ok: false,
			error: { kind: "limit", message: expect.stringContaining("in flight") },
		});
		expect(signals).toHaveLength(2);
		expect(signals.every((signal) => signal.aborted)).toBe(true);
	});

	it("fails a tool reply over the per-message limit instead of posting it", async () => {
		const big: CodemodeTool = { name: "t", execute: () => "y".repeat(200) };
		const result = await run([call(1)], { tools: [big], limits: { maxMessageChars: 100 } });
		expect(result).toMatchObject({ ok: false, error: { kind: "limit" } });
	});

	// pi#203 R4: replies count toward the total, not only the per-message limit.
	it("fails when replies, each under the message limit, together pass the total limit", async () => {
		const reply: CodemodeTool = { name: "t", execute: () => "y".repeat(80) };
		const limits = { maxMessageChars: 100, maxTotalChars: 250 };
		const result = await run([call(1), call(2), call(3), call(4)], { tools: [reply], limits });
		expect(result).toMatchObject({ ok: false, error: { kind: "limit", message: expect.stringContaining("250") } });
		// The same check the worker runs on each reply it receives: 3 call chars + 82 + 82, then 82 more passes 200.
		const budget = new BridgeBudget(resolveCodemodeLimits({ maxMessageChars: 100, maxTotalChars: 200 }));
		for (let id = 1; id <= 3; id++) budget.charge(call(id));
		budget.settle(82);
		budget.settle(82);
		expect(() => budget.settle(82)).toThrow(/200 characters/);
	});

	it("passes a single reply under both limits", async () => {
		const reply: CodemodeTool = { name: "t", execute: () => "y".repeat(80) };
		// The stand-in worker never finishes, so the run ends at the deadline once the reply was posted.
		const result = await run([call(1)], {
			tools: [reply],
			limits: { maxMessageChars: 100, maxTotalChars: 250, maxTimeoutMs: 200 },
		});
		expect(result).toMatchObject({ ok: false, error: { kind: "timeout" }, calls: [{ name: "t", status: "ok" }] });
	});

	it("maps a worker-side limit report to a limit error", async () => {
		const result = await run([{ type: "limit", message: "over" }]);
		expect(result).toMatchObject({ ok: false, error: { kind: "limit", message: "over" } });
	});

	it("is the same check the worker runs before it posts", () => {
		const budget = new BridgeBudget(resolveCodemodeLimits({ maxPendingCalls: 1 }));
		budget.charge(call(1));
		expect(() => budget.charge(call(2))).toThrow(/in flight/);
		budget.settle(0);
		budget.settle(0);
		expect(() => budget.charge(call(3))).not.toThrow();
	});
});

describe("host store quotas", () => {
	const writesJson = (entries: [string, string?][]) => JSON.stringify(entries);

	it("fails a run whose store writes pass the value quota, whatever the guest checked", async () => {
		const value = JSON.stringify("v".repeat(MAX_STORE_VALUE_CHARS));
		const result = await run([{ type: "done", ok: true, value: undefined, writes: writesJson([["k", value]]) }]);
		expect(result).toMatchObject({
			ok: false,
			error: { kind: "limit", message: expect.stringContaining("store quota") },
		});
	});

	// Four values just under the value quota fill the store just under the total quota.
	const big = "v".repeat(MAX_STORE_VALUE_CHARS - 10);
	const full = { a: big, b: big, c: big, d: big };

	it("fails a run whose writes fit alone but overflow the snapshot it started from", async () => {
		const result = await run(
			[{ type: "done", ok: true, value: undefined, writes: writesJson([["e", JSON.stringify(big)]]) }],
			{ snapshot: full },
		);
		expect(result).toMatchObject({ ok: false, error: { kind: "limit" } });
	});

	it("bounds deletion keys (tombstones) like writes", () => {
		const keys = Array.from({ length: 200 }, (_, index) => `${index}`.padEnd(10_000, "k"));
		expect(() => checkCodemodeStoreQuota({}, { set: {}, delete: keys })).toThrow(/writes exceed/);
	});

	it("checks the merged state, so two disjoint commits that each fit an old snapshot cannot both persist", () => {
		expect(JSON.stringify(full).length).toBeLessThan(MAX_STORE_TOTAL_CHARS);
		expect(() => checkCodemodeStoreQuota({}, { set: { e: big }, delete: [] })).not.toThrow();
		expect(() => checkCodemodeStoreQuota(full, { set: { e: big }, delete: [] })).toThrow(/store would exceed/);
		expect(() => checkCodemodeStoreQuota(full, { set: { e: big }, delete: ["a"] })).not.toThrow();
	});

	it("keeps writes within the quotas", async () => {
		const result = await run([{ type: "done", ok: true, value: "1", writes: writesJson([["k", '"v"'], ["gone"]]) }]);
		expect(result).toMatchObject({ ok: true, value: 1, storeWrites: { set: { k: "v" }, delete: ["gone"] } });
	});
});

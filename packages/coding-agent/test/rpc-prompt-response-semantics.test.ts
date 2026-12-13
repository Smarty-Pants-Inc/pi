import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getModel,
	type Model,
} from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentSession } from "../src/core/agent-session.ts";
import type { AgentSessionRuntime } from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { ExtensionFactory, LoadExtensionsResult } from "../src/core/extensions/index.ts";
import type { ReceivedInput } from "../src/core/received-input.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runRpcMode } from "../src/modes/rpc/rpc-mode.ts";
import type * as Shell from "../src/utils/shell.ts";
import { killTrackedDetachedChildren } from "../src/utils/shell.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

const rpcIo = vi.hoisted(() => ({
	outputLines: [] as string[],
	lineHandler: undefined as ((line: string) => void) | undefined,
	onOutputLine: undefined as ((line: string) => void) | undefined,
}));

vi.mock("../src/core/output-guard.js", () => ({
	flushRawStdout: vi.fn(async () => {}),
	takeOverStdout: vi.fn(),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: (line: string) => {
		rpcIo.outputLines.push(line);
		rpcIo.onOutputLine?.(line);
	},
}));

vi.mock("../src/modes/interactive/theme/theme.js", () => ({ theme: {} }));

vi.mock("../src/utils/shell.js", async (importOriginal) => {
	const actual = await importOriginal<typeof Shell>();
	return { ...actual, killTrackedDetachedChildren: vi.fn(actual.killTrackedDetachedChildren) };
});

vi.mock("../src/modes/rpc/jsonl.js", () => ({
	attachJsonlLineReader: vi.fn((_stream: NodeJS.ReadableStream, onLine: (line: string) => void) => {
		rpcIo.lineHandler = onLine;
		return () => {};
	}),
	serializeJsonLine: (value: unknown) => `${JSON.stringify(value)}\n`,
}));

function createAssistantMessage(text: string, overrides?: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

type ParsedOutputLine = Record<string, unknown>;

function parseOutputLines(outputLines: string[]): ParsedOutputLine[] {
	return outputLines
		.flatMap((line) => line.split("\n"))
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as ParsedOutputLine);
}

function getPromptResponses(outputLines: string[], id: string): ParsedOutputLine[] {
	return parseOutputLines(outputLines).filter(
		(record) => record.id === id && record.type === "response" && record.command === "prompt",
	);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createRuntimeHost(options: {
	withAuth: boolean;
	responseDelayMs: number;
	model?: Model<any>;
	failFirstResponse?: boolean;
	retry?: boolean;
	extensionFactories?: ExtensionFactory[];
	extensionsResult?: LoadExtensionsResult;
}): Promise<{
	runtimeHost: AgentSessionRuntime;
	session: AgentSession;
	sessionManager: SessionManager;
	rebind: () => Promise<void>;
	cleanup: () => Promise<void>;
}> {
	const signals: NodeJS.Signals[] = process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"];
	const previousSignals = signals.map((signal) => ({ signal, listeners: process.listeners(signal) }));
	const previousEnd = process.stdin.listeners("end");
	const tempDir = join(tmpdir(), `pi-rpc-prompt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });

	const model = options.model ?? getModel("anthropic", "claude-sonnet-4-6");
	if (!model) {
		throw new Error("Test model not found");
	}

	let streamCount = 0;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: {
			model,
			systemPrompt: "Test",
			tools: [],
		},
		streamFn: (_model, _context, _options) => {
			const stream = createAssistantMessageEventStream();
			const shouldFail = options.failFirstResponse === true && streamCount === 0;
			streamCount++;
			queueMicrotask(() => {
				stream.push({ type: "start", partial: createAssistantMessage("") });
				setTimeout(() => {
					if (shouldFail) {
						const message = createAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error" });
						stream.push({ type: "error", reason: "error", error: message });
					} else {
						stream.push({ type: "done", reason: "stop", message: createAssistantMessage("done") });
					}
				}, options.responseDelayMs);
			});
			return stream;
		},
	});

	const sessionManager = SessionManager.inMemory();
	const settingsManager = SettingsManager.create(tempDir, tempDir);
	if (options.retry) {
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
	}
	const authStorage = AuthStorage.create(join(tempDir, "auth.json"));
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	if (options.withAuth) {
		await authStorage.modify("anthropic", async () => ({ type: "api_key", key: "test-key" }));
	}
	const resourceLoader = createTestResourceLoader({
		extensionsResult:
			options.extensionsResult ??
			(options.extensionFactories
				? await createTestExtensionsResult(options.extensionFactories, tempDir)
				: undefined),
	});

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: tempDir,
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader,
	});

	let rebindSession: (() => Promise<void>) | undefined;
	const runtimeHost = {
		session,
		newSession: vi.fn(async () => ({ cancelled: true })),
		switchSession: vi.fn(async () => ({ cancelled: true })),
		fork: vi.fn(async () => ({ cancelled: true, selectedText: "" })),
		dispose: vi.fn(async () => {}),
		setLifecycleCompleteHandler: vi.fn(),
		takeUnreportedDiagnostics: () => [],
		setRebindSession: (callback: () => Promise<void>) => {
			rebindSession = callback;
		},
	} as unknown as AgentSessionRuntime;

	return {
		session,
		sessionManager,
		runtimeHost,
		rebind: async () => {
			if (!rebindSession) {
				throw new Error("RPC rebind callback was not registered");
			}
			await rebindSession();
		},
		cleanup: async () => {
			// Remove only listeners installed by this test's RPC host.
			for (const { signal, listeners } of previousSignals) {
				for (const listener of process.listeners(signal)) {
					if (!listeners.includes(listener)) process.off(signal, listener);
				}
			}
			for (const listener of process.stdin.listeners("end") as Array<Parameters<typeof process.on>[1]>) {
				if (!previousEnd.includes(listener)) process.stdin.off("end", listener);
			}
			try {
				await session.abort();
			} catch {
				// ignore test cleanup failures
			}
			// smarty-dev#3048: queued input must be explicitly recovered, never silently dropped by dispose.
			session.clearQueue();
			session.dispose();
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true });
			}
		},
	};
}

async function startRpcMode(options: Parameters<typeof createRuntimeHost>[0]): Promise<{
	lineHandler: (line: string) => void;
	session: AgentSession;
	sessionManager: SessionManager;
	runtimeHost: AgentSessionRuntime;
	cleanup: () => Promise<void>;
}> {
	rpcIo.outputLines = [];
	rpcIo.lineHandler = undefined;

	const { runtimeHost, session, sessionManager, cleanup } = await createRuntimeHost(options);
	void runRpcMode(runtimeHost);
	await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());

	return { lineHandler: rpcIo.lineHandler!, runtimeHost, session, sessionManager, cleanup };
}

describe("RPC prompt response semantics", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		rpcIo.onOutputLine = undefined;
	});

	it("emits one failure response when prompt preflight rejects", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			model: {
				id: "fake-model",
				name: "Fake Model",
				api: "openai-completions",
				provider: "fake-provider",
				baseUrl: "https://example.invalid",
				reasoning: false,
				input: [],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
			},
		});

		try {
			lineHandler(JSON.stringify({ id: "b1", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b1");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b1",
					type: "response",
					command: "prompt",
					success: false,
					error: expect.stringContaining(
						"No API key found for fake-provider.\n\nUse /login to log into a provider via OAuth or API key. See:",
					),
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("serializes a string prompt rejection as failure text", async () => {
		const { lineHandler, session, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 0 });
		// PR #145: mode input keeps its receipt through the package-private prompt route.
		const prompt = vi
			.spyOn(session as unknown as { _promptReceived(input: ReceivedInput): Promise<void> }, "_promptReceived")
			.mockRejectedValue("plain rejection");

		try {
			lineHandler(JSON.stringify({ id: "string-rejection", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "string-rejection")).toEqual([
					{
						id: "string-rejection",
						type: "response",
						command: "prompt",
						success: false,
						error: "plain rejection",
					},
				]);
			});
		} finally {
			prompt.mockRestore();
			await cleanup();
		}
	});

	it("shuts down after an extension command requests it without an agent run", async () => {
		const outputOrder: string[] = [];
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {
			outputOrder.push("exit");
			return undefined;
		}) as never);
		const { lineHandler, runtimeHost, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
			extensionFactories: [
				(pi) => {
					pi.registerCommand("shutdown", {
						description: "Request shutdown",
						handler: async (_args, ctx) => {
							await Promise.resolve();
							ctx.shutdown();
						},
					});
				},
			],
		});
		rpcIo.onOutputLine = (line) => {
			const record = JSON.parse(line) as Record<string, unknown>;
			if (record.id === "extension-shutdown" && record.type === "response" && record.success === true) {
				outputOrder.push("response");
			}
		};

		try {
			lineHandler(JSON.stringify({ id: "extension-shutdown", type: "prompt", message: "/shutdown" }));

			await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
			expect(outputOrder.slice(0, 2)).toEqual(["response", "exit"]);
			expect(parseOutputLines(rpcIo.outputLines).some((record) => record.type === "agent_start")).toBe(false);
			expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
		} finally {
			exit.mockRestore();
			await cleanup();
		}
	});

	it("defers an extension-requested shutdown until the active agent run settles", async () => {
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		const { lineHandler, runtimeHost, session, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 500,
			extensionFactories: [
				(pi) => {
					pi.registerCommand("shutdown", {
						description: "Request shutdown",
						handler: async (_args, ctx) => {
							ctx.shutdown();
						},
					});
				},
			],
		});

		try {
			lineHandler(JSON.stringify({ id: "active-run", type: "prompt", message: "Start" }));
			await vi.waitFor(() => expect(session.isStreaming).toBe(true));

			lineHandler(JSON.stringify({ id: "live-shutdown", type: "prompt", message: "/shutdown" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "live-shutdown")).toMatchObject([{ success: true }]);
			});
			expect(exit).not.toHaveBeenCalled();
			expect(runtimeHost.dispose).not.toHaveBeenCalled();

			await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 2_000 });
			expect(session.isStreaming).toBe(false);
			expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
		} finally {
			exit.mockRestore();
			await cleanup();
		}
	});

	it("reports RPC input provenance for steering and follow-up commands", async () => {
		const inputs: Array<{ text: string; source: string }> = [];
		const { lineHandler, session, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
			extensionFactories: [
				(pi) => {
					pi.on("input", async (event) => {
						inputs.push({ text: event.text, source: event.source });
					});
				},
			],
		});

		try {
			for (const type of ["steer", "follow_up"] as const) {
				lineHandler(JSON.stringify({ id: type, type, message: `${type} input` }));
				await vi.waitFor(() => {
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
						id: type,
						type: "response",
						command: type,
						success: true,
						data: { disposition: "queued" },
					});
				});
			}
			expect(inputs).toEqual([
				{ text: "steer input", source: "rpc" },
				{ text: "follow_up input", source: "rpc" },
			]);
			expect(session.getSteeringMessages()).toEqual(["steer input"]);
			expect(session.getFollowUpMessages()).toEqual(["follow_up input"]);
		} finally {
			await cleanup();
		}
	});

	it.each(["compaction", "tree"] as const)(
		"defers extension-requested shutdown until non-streaming %s work completes",
		async (work) => {
			let releaseStartup = () => {};
			const startupReleased = new Promise<void>((resolve) => {
				releaseStartup = resolve;
			});
			let workStarted = false;
			let releaseWork = () => {};
			const workReleased = new Promise<void>((resolve) => {
				releaseWork = resolve;
			});
			let targetId = "";
			const order: string[] = [];
			const exit = vi.spyOn(process, "exit").mockImplementation((() => {
				order.push("exit");
				return undefined;
			}) as never);
			const { lineHandler, runtimeHost, session, sessionManager, cleanup } = await startRpcMode({
				withAuth: true,
				responseDelayMs: 0,
				extensionFactories: [
					(pi) => {
						pi.on("session_start", () => startupReleased);
						pi.on("session_before_compact", async (event) => {
							workStarted = true;
							await workReleased;
							return {
								compaction: {
									summary: "completed compaction",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
								},
							};
						});
						pi.on("session_before_tree", async () => {
							workStarted = true;
							await workReleased;
							return { summary: { summary: "completed tree summary" } };
						});
						pi.registerCommand("tree-work", {
							handler: async (_args, ctx) => {
								await ctx.navigateTree(targetId, { summarize: true });
							},
						});
						pi.registerCommand("shutdown", {
							handler: async (_args, ctx) => ctx.shutdown(),
						});
					},
				],
			});
			session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
			targetId = sessionManager.appendMessage({ role: "user", content: "history", timestamp: Date.now() });
			sessionManager.appendMessage(createAssistantMessage("prior answer"));
			session.agent.state.messages = sessionManager.buildSessionContext().messages;
			vi.mocked(runtimeHost.dispose).mockImplementation(async (options) => {
				await options?.beforeShutdown?.();
				expect(session.isIdle).toBe(true);
				order.push("dispose");
			});
			rpcIo.onOutputLine = (line) => {
				const record = JSON.parse(line) as Record<string, unknown>;
				if (record.type === "response" && record.id === "held-work" && record.success === true) {
					order.push("work response");
				}
			};

			try {
				lineHandler(
					JSON.stringify(
						work === "compaction"
							? { id: "held-work", type: "compact" }
							: { id: "held-work", type: "prompt", message: "/tree-work" },
					),
				);
				// Dispatch the held operation from the startup backlog, not an already-idle RPC loop.
				releaseStartup();
				await vi.waitFor(() => expect(workStarted).toBe(true));
				expect(session.isStreaming).toBe(false);
				expect(session.isCompacting).toBe(true);
				expect(session.isIdle).toBe(false);

				lineHandler(JSON.stringify({ id: "shutdown-held-work", type: "prompt", message: "/shutdown" }));
				await vi.waitFor(() => {
					expect(getPromptResponses(rpcIo.outputLines, "shutdown-held-work")).toMatchObject([{ success: true }]);
				});
				await sleep(0);
				expect(exit).not.toHaveBeenCalled();
				expect(runtimeHost.dispose).not.toHaveBeenCalled();

				releaseWork();
				await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
				expect(order).toEqual(["work response", "dispose", "exit"]);
				expect(getPromptResponses(rpcIo.outputLines, "shutdown-held-work")).toHaveLength(1);
				expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
				expect(session.isIdle).toBe(true);
				expect(sessionManager.getEntries()).toContainEqual(
					expect.objectContaining({
						type: work === "compaction" ? "compaction" : "branch_summary",
						summary: work === "compaction" ? "completed compaction" : "completed tree summary",
					}),
				);
			} finally {
				releaseStartup();
				releaseWork();
				await session.abort();
				await sleep(0);
				await cleanup();
				exit.mockRestore();
			}
		},
	);

	// pi#132 R5-S3: the success response carries whether a run (and so agent_settled) follows.
	it("reports the handled or started disposition on the prompt response", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
			extensionFactories: [
				(pi) => {
					pi.on("input", (event) => (event.text === "consume" ? { action: "handled" } : undefined));
				},
			],
		});
		try {
			lineHandler(JSON.stringify({ id: "h1", type: "prompt", message: "consume" }));
			await vi.waitFor(() =>
				expect(getPromptResponses(rpcIo.outputLines, "h1")).toEqual([
					expect.objectContaining({ success: true, data: { disposition: "handled" } }),
				]),
			);
			lineHandler(JSON.stringify({ id: "r1", type: "prompt", message: "Hello" }));
			await vi.waitFor(() =>
				expect(getPromptResponses(rpcIo.outputLines, "r1")).toEqual([
					expect.objectContaining({ success: true, data: { disposition: "started" } }),
				]),
			);
		} finally {
			await cleanup();
		}
	});

	// #9098: a successful prompt may start an agent run or be consumed by an extension.
	it("emits one started response when prompt preflight succeeds", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 0 });

		try {
			lineHandler(JSON.stringify({ id: "b2", type: "prompt", message: "Hello" }));

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b2");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b2",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "started" },
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("emits each live message_end after persistence with its history entry ID", async () => {
		const { lineHandler, session, sessionManager, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
		});
		const observedEntryIds: Array<{ entryId: unknown; historyId: string | undefined }> = [];
		rpcIo.onOutputLine = (line) => {
			const event = JSON.parse(line) as Record<string, unknown>;
			if (event.type !== "message_end") return;

			const entryId = event.entryId;
			const entry = typeof entryId === "string" ? sessionManager.getEntry(entryId) : undefined;
			const customMessage =
				typeof event.message === "object" && event.message !== null
					? (event.message as Record<string, unknown>)
					: undefined;
			const matchingEntry =
				(entry?.type === "message" && JSON.stringify(entry.message) === JSON.stringify(event.message)) ||
				(entry?.type === "custom_message" &&
					customMessage?.role === "custom" &&
					entry.customType === customMessage.customType &&
					entry.display === customMessage.display &&
					JSON.stringify(entry.content) === JSON.stringify(customMessage.content));
			observedEntryIds.push({ entryId, historyId: matchingEntry && entry ? entry.id : undefined });
		};

		try {
			lineHandler(JSON.stringify({ id: "entry-id", type: "prompt", message: "Check message entry IDs" }));
			// v0.87 persists the initial SYSTEM transcript message before the user prompt.
			await vi.waitFor(() => expect(observedEntryIds).toHaveLength(3));
			await vi.waitFor(() => expect(session.isStreaming).toBe(false));
			await session.sendCustomMessage({ customType: "test", content: "Custom message", display: true });
			await vi.waitFor(() => expect(observedEntryIds).toHaveLength(4));

			for (const { entryId, historyId } of observedEntryIds) {
				expect(typeof entryId).toBe("string");
				expect(entryId).toBe(historyId);
			}
		} finally {
			await cleanup();
		}
	});

	it("does not expose persisted message IDs outside RPC capture", async () => {
		const { session, sessionManager, cleanup } = await createRuntimeHost({ withAuth: true, responseDelayMs: 0 });
		const messages: AgentMessage[] = [];
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "message_end") {
				messages.push(event.message);
			}
		});

		try {
			await session.prompt("Persist without RPC capture");

			expect(messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
			expect(sessionManager.getEntries()).toHaveLength(3);
			expect(messages.map((message) => session.takeMessageEntryId(message))).toEqual([
				undefined,
				undefined,
				undefined,
			]);
		} finally {
			unsubscribe();
			await cleanup();
		}
	});

	it("does not let a session_start message poison a later RPC ID", async () => {
		const sessionStartMessages: AgentMessage[] = [];
		const { runtimeHost, session, sessionManager, cleanup } = await createRuntimeHost({
			withAuth: true,
			responseDelayMs: 50,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async () => {
						pi.sendMessage({
							customType: "session-start-reused",
							content: "Session start message",
							display: true,
						});
						await Promise.resolve();
					});
				},
			],
		});
		const unsubscribe = session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "custom") {
				if (event.message.customType === "session-start-reused") {
					sessionStartMessages.push(event.message);
				}
			}
		});

		try {
			void runRpcMode(runtimeHost);
			await vi.waitFor(() => {
				expect(rpcIo.lineHandler).toBeDefined();
				expect(sessionStartMessages).toHaveLength(1);
			});

			const sessionStartMessage = sessionStartMessages[0];
			if (!sessionStartMessage || sessionStartMessage.role !== "custom") {
				throw new Error("Expected the session_start custom message");
			}
			const sessionStartEntry = sessionManager
				.getEntries()
				.find((entry) => entry.type === "custom_message" && entry.customType === "session-start-reused");
			if (!sessionStartEntry) {
				throw new Error("Expected the persisted session_start message");
			}

			rpcIo.outputLines = [];
			rpcIo.lineHandler!(JSON.stringify({ id: "reuse-session-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => expect(session.isStreaming).toBe(true));
			session.agent.steer(sessionStartMessage);
			await vi.waitFor(() => {
				const customEvents = parseOutputLines(rpcIo.outputLines).filter((event) => {
					const message = event.message as Record<string, unknown> | undefined;
					return event.type === "message_end" && message?.customType === "session-start-reused";
				});
				expect(customEvents).toHaveLength(1);
			});

			const customEvent = parseOutputLines(rpcIo.outputLines).find((event) => {
				const message = event.message as Record<string, unknown> | undefined;
				return event.type === "message_end" && message?.customType === "session-start-reused";
			});
			if (!customEvent) {
				throw new Error("Expected the rerouted custom message event");
			}
			const matchingEntries = sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom_message" && entry.customType === "session-start-reused");

			expect(matchingEntries).toHaveLength(2);
			expect(customEvent.entryId).toBe(matchingEntries[1]!.id);
			expect(customEvent.entryId).not.toBe(sessionStartEntry.id);
		} finally {
			unsubscribe();
			await cleanup();
		}
	});

	it("clears prior capture state when rebinding to a new RPC session", async () => {
		const first = await createRuntimeHost({ withAuth: true, responseDelayMs: 0 });
		const second = await createRuntimeHost({ withAuth: true, responseDelayMs: 0 });
		let staleMessage: AgentMessage | undefined;
		const unsubscribe = second.session.subscribe((event) => {
			if (event.type === "message_end" && event.message.role === "custom") {
				if (event.message.customType === "prior-rebind") {
					staleMessage = event.message;
				}
			}
		});

		try {
			second.session.startMessageEntryIdCapture();
			await second.session.sendCustomMessage({
				customType: "prior-rebind",
				content: "Captured before rebind",
				display: true,
			});
			if (!staleMessage) {
				throw new Error("Expected the pre-rebind custom message");
			}

			void runRpcMode(first.runtimeHost);
			await vi.waitFor(() => expect(rpcIo.lineHandler).toBeDefined());
			(first.runtimeHost as unknown as { session: AgentSession }).session = second.session;
			await first.rebind();

			expect(second.session.takeMessageEntryId(staleMessage)).toBeUndefined();
		} finally {
			unsubscribe();
			await second.cleanup();
			await first.cleanup();
		}
	});

	it("does not scan long session history for live message entry IDs", async () => {
		const { lineHandler, sessionManager, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
		});
		for (let index = 0; index < 4096; index++) {
			sessionManager.appendMessage({ role: "user", content: `history ${index}`, timestamp: index });
		}
		const getEntries = vi.spyOn(sessionManager, "getEntries");
		// v0.87 builds the canonical request and compaction context from the session projection.
		const buildSessionProjection = vi.spyOn(sessionManager, "buildSessionProjection");

		try {
			lineHandler(JSON.stringify({ id: "long-history", type: "prompt", message: "Live message IDs" }));
			await vi.waitFor(() => {
				const messageEnds = parseOutputLines(rpcIo.outputLines).filter((event) => event.type === "message_end");
				expect(messageEnds).toHaveLength(3);
			});
			// smarty-dev#2177: neither live IDs nor canonical projections scan the full entry array.
			expect(buildSessionProjection).toHaveBeenCalled();
			expect(getEntries).not.toHaveBeenCalled();
		} finally {
			buildSessionProjection.mockRestore();
			getEntries.mockRestore();
			await cleanup();
		}
	});

	it("emits a persisted ID for a custom message queued during streaming", async () => {
		const { lineHandler, session, sessionManager, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 50,
		});
		const customEvents: Record<string, unknown>[] = [];
		rpcIo.onOutputLine = (line) => {
			const event = JSON.parse(line) as Record<string, unknown>;
			if (
				event.type === "message_end" &&
				typeof event.message === "object" &&
				event.message !== null &&
				(event.message as Record<string, unknown>).role === "custom"
			) {
				customEvents.push(event);
			}
		};

		try {
			lineHandler(JSON.stringify({ id: "stream-custom", type: "prompt", message: "Start" }));
			await vi.waitFor(() => expect(session.isStreaming).toBe(true));
			await session.sendCustomMessage({ customType: "queued", content: "Queued custom message", display: true });
			await vi.waitFor(() => expect(customEvents).toHaveLength(1));

			const entryId = customEvents[0]!.entryId;
			if (typeof entryId !== "string") {
				throw new Error("Expected the custom message_end event to include an entryId");
			}
			expect(sessionManager.getEntry(entryId)).toMatchObject({
				type: "custom_message",
				customType: "queued",
				content: "Queued custom message",
			});
		} finally {
			await cleanup();
		}
	});

	it("keeps a successful retry's persisted assistant message_end before auto_retry_end", async () => {
		const { lineHandler, sessionManager, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
			failFirstResponse: true,
			retry: true,
		});

		try {
			lineHandler(JSON.stringify({ id: "retry-order", type: "prompt", message: "Retry" }));
			await vi.waitFor(() => {
				expect(
					parseOutputLines(rpcIo.outputLines).some(
						(event) => event.type === "auto_retry_end" && event.success === true,
					),
				).toBe(true);
			});

			const events = parseOutputLines(rpcIo.outputLines);
			const assistantMessageEndIndex = events.findIndex((event) => {
				if (event.type !== "message_end") return false;
				const message = event.message as Record<string, unknown> | undefined;
				return (
					message?.role === "assistant" && JSON.stringify(message.content) === '[{"type":"text","text":"done"}]'
				);
			});
			if (assistantMessageEndIndex === -1) {
				throw new Error("Expected the successful assistant message_end event");
			}
			const autoRetryEndIndex = events.findIndex(
				(event) => event.type === "auto_retry_end" && event.success === true,
			);
			expect(autoRetryEndIndex).toBeGreaterThan(assistantMessageEndIndex);

			const entryId = events[assistantMessageEndIndex]!.entryId;
			if (typeof entryId !== "string") {
				throw new Error("Expected the successful assistant message_end event to include an entryId");
			}
			expect(sessionManager.getEntry(entryId)).toMatchObject({
				type: "message",
				message: { role: "assistant", content: [{ type: "text", text: "done" }] },
			});
		} finally {
			await cleanup();
		}
	});

	it("maps identical queued custom message_end events to distinct entries", async () => {
		const { lineHandler, session, sessionManager, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 50,
		});
		const customMessage = { customType: "duplicate", content: "Queued custom message", display: true };

		try {
			lineHandler(JSON.stringify({ id: "duplicate-custom", type: "prompt", message: "Start" }));
			await vi.waitFor(() => expect(session.isStreaming).toBe(true));
			await session.sendCustomMessage(customMessage, { triggerTurn: false });
			await session.sendCustomMessage(customMessage, { triggerTurn: false });
			await vi.waitFor(() => {
				const customEvents = parseOutputLines(rpcIo.outputLines).filter((event) => {
					const message = event.message as Record<string, unknown> | undefined;
					return event.type === "message_end" && message?.role === "custom" && message.customType === "duplicate";
				});
				expect(customEvents).toHaveLength(2);
			});

			const customEvents = parseOutputLines(rpcIo.outputLines).filter((event) => {
				const message = event.message as Record<string, unknown> | undefined;
				return event.type === "message_end" && message?.role === "custom" && message.customType === "duplicate";
			});
			const entryIds = customEvents.map((event) => event.entryId);
			for (const entryId of entryIds) {
				expect(typeof entryId).toBe("string");
			}
			expect(new Set(entryIds)).toHaveLength(2);

			const matchingEntries = sessionManager
				.getEntries()
				.filter(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === customMessage.customType &&
						entry.content === customMessage.content &&
						entry.display === customMessage.display,
				);
			expect(entryIds).toEqual(matchingEntries.map((entry) => entry.id));
		} finally {
			await cleanup();
		}
	});
	it("maps two emissions of the same agent-routed custom object to distinct entries", async () => {
		const { lineHandler, session, sessionManager, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 50,
		});
		const customMessage = {
			role: "custom" as const,
			customType: "agent-routed-duplicate",
			content: "Same custom message",
			display: true,
			timestamp: Date.now(),
		};

		try {
			lineHandler(JSON.stringify({ id: "agent-routed-duplicate", type: "prompt", message: "Start" }));
			await vi.waitFor(() => expect(session.isStreaming).toBe(true));
			session.agent.steer(customMessage);
			session.agent.steer(customMessage);
			await vi.waitFor(() => {
				const customEvents = parseOutputLines(rpcIo.outputLines).filter((event) => {
					const message = event.message as Record<string, unknown> | undefined;
					return (
						event.type === "message_end" &&
						message?.role === "custom" &&
						message.customType === customMessage.customType
					);
				});
				expect(customEvents).toHaveLength(2);
			});

			const customEvents = parseOutputLines(rpcIo.outputLines).filter((event) => {
				const message = event.message as Record<string, unknown> | undefined;
				return (
					event.type === "message_end" &&
					message?.role === "custom" &&
					message.customType === customMessage.customType
				);
			});
			const entryIds = customEvents.map((event) => event.entryId);
			const matchingEntries = sessionManager
				.getEntries()
				.filter(
					(entry) =>
						entry.type === "custom_message" &&
						entry.customType === customMessage.customType &&
						entry.content === customMessage.content &&
						entry.display === customMessage.display,
				);
			expect(entryIds).toEqual(matchingEntries.map((entry) => entry.id));
			expect(new Set(entryIds)).toHaveLength(2);
		} finally {
			await cleanup();
		}
	});

	it("writes sendMessage message_end before a following UI notification", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: true,
			responseDelayMs: 0,
			extensionFactories: [
				(pi) => {
					pi.registerCommand("send-and-notify", {
						description: "Send a custom message and notify",
						handler: async (_args, ctx) => {
							pi.sendMessage({
								customType: "send-before-notify",
								content: "Custom message",
								display: true,
							});
							ctx.ui.notify("After custom message");
						},
					});
				},
			],
		});

		try {
			lineHandler(JSON.stringify({ id: "send-and-notify", type: "prompt", message: "/send-and-notify" }));
			await vi.waitFor(() => {
				const records = parseOutputLines(rpcIo.outputLines);
				const messageEndIndex = records.findIndex((record) => {
					const message = record.message as Record<string, unknown> | undefined;
					return (
						record.type === "message_end" &&
						message?.role === "custom" &&
						message.customType === "send-before-notify"
					);
				});
				const notifyIndex = records.findIndex(
					(record) =>
						record.type === "extension_ui_request" &&
						record.method === "notify" &&
						record.message === "After custom message",
				);
				expect(messageEndIndex).toBeGreaterThanOrEqual(0);
				expect(notifyIndex).toBeGreaterThan(messageEndIndex);
			});
		} finally {
			await cleanup();
		}
	});

	it("reports extension commands and intercepted input as handled without starting a run", async () => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("handled", { handler: async () => {} });
					pi.on("input", (event) => {
						if (event.text === "handled input") return { action: "handled" };
					});
				},
			]),
		});

		try {
			for (const [id, message] of [
				["command", "/handled"],
				["input", "handled input"],
			]) {
				lineHandler(JSON.stringify({ id, type: "prompt", message }));
				await vi.waitFor(() => {
					expect(getPromptResponses(rpcIo.outputLines, id)).toEqual([
						{ id, type: "response", command: "prompt", success: true, data: { disposition: "handled" } },
					]);
				});
			}
			expect(parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "agent_start")).toHaveLength(0);
		} finally {
			await cleanup();
		}
	});

	it("emits one success response when prompt is queued during streaming", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 100 });

		try {
			lineHandler(JSON.stringify({ id: "b3-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "b3-start")).toHaveLength(1);
			});

			rpcIo.outputLines = [];
			lineHandler(
				JSON.stringify({
					id: "b3",
					type: "prompt",
					message: "Queue this",
					streamingBehavior: "followUp",
				}),
			);

			await vi.waitFor(() => {
				const responses = getPromptResponses(rpcIo.outputLines, "b3");
				expect(responses).toHaveLength(1);
				expect(responses[0]).toMatchObject({
					id: "b3",
					type: "response",
					command: "prompt",
					success: true,
					data: { disposition: "queued" },
				});
			});

			await sleep(150);
		} finally {
			await cleanup();
		}
	});

	// #9803: a handler can consume A while independently queueing B; report A's outcome.
	it.each(["steer", "follow_up"] as const)(
		"reports %s as handled even when an extension queues another message",
		async (type) => {
			const { lineHandler, cleanup } = await startRpcMode({
				withAuth: true,
				responseDelayMs: 500,
				extensionsResult: await createTestExtensionsResult([
					(pi) => {
						pi.on("input", (event) => {
							if (event.text === "A" && event.source === "rpc") {
								pi.sendUserMessage("B", { deliverAs: type === "steer" ? "steer" : "followUp" });
								return { action: "handled" };
							}
						});
					},
				]),
			});

			try {
				lineHandler(JSON.stringify({ id: "start", type: "prompt", message: "Start" }));
				await vi.waitFor(() => expect(getPromptResponses(rpcIo.outputLines, "start")).toHaveLength(1));

				lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
				await vi.waitFor(() => {
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
						id: "A",
						type: "response",
						command: type,
						success: true,
						data: { disposition: "handled" },
					});
					expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
						type: "queue_update",
						steering: type === "steer" ? ["B"] : [],
						followUp: type === "follow_up" ? ["B"] : [],
					});
				});
				await vi.waitFor(() => {
					expect(
						parseOutputLines(rpcIo.outputLines).filter((line) => line.type === "response" && line.id === "A"),
					).toHaveLength(1);
				});
			} finally {
				await cleanup();
			}
		},
	);

	it.each(["steer", "follow_up"] as const)("reports %s as queued after input transformation", async (type) => {
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("input", (event) => {
						if (event.text === "A") return { action: "transform", text: "B" };
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "A", type, message: "A" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "A",
					type: "response",
					command: type,
					success: true,
					data: { disposition: "queued" },
				});
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					type: "queue_update",
					steering: type === "steer" ? ["B"] : [],
					followUp: type === "follow_up" ? ["B"] : [],
				});
			});
		} finally {
			await cleanup();
		}
	});

	it("returns and clears queued steering and follow-up messages", async () => {
		const { lineHandler, cleanup } = await startRpcMode({ withAuth: true, responseDelayMs: 500 });

		try {
			lineHandler(JSON.stringify({ id: "clear-start", type: "prompt", message: "Start" }));
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-start")).toHaveLength(1);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-steering",
					type: "prompt",
					message: "Change direction",
					streamingBehavior: "steer",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-steering")).toMatchObject([
					{ data: { disposition: "queued" } },
				]);
			});

			lineHandler(
				JSON.stringify({
					id: "clear-follow-up",
					type: "prompt",
					message: "Summarize when finished",
					streamingBehavior: "followUp",
				}),
			);
			await vi.waitFor(() => {
				expect(getPromptResponses(rpcIo.outputLines, "clear-follow-up")).toHaveLength(1);
			});

			lineHandler(JSON.stringify({ id: "clear", type: "clear_queue" }));
			await vi.waitFor(() => {
				expect(parseOutputLines(rpcIo.outputLines)).toContainEqual({
					id: "clear",
					type: "response",
					command: "clear_queue",
					success: true,
					data: {
						steering: ["Change direction"],
						followUp: ["Summarize when finished"],
					},
				});
			});

			await sleep(600);
			expect(parseOutputLines(rpcIo.outputLines).filter((record) => record.type === "agent_start")).toHaveLength(1);
		} finally {
			await cleanup();
		}
	});
});

describe("RPC extension shutdown requests", () => {
	afterEach(() => {
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		vi.restoreAllMocks();
	});

	// #11599: an async ctx.shutdown() while idle must not wait for another stdin command.
	it("shuts down an idle session when an extension requests shutdown asynchronously", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		let requestShutdown: (() => void) | undefined;
		const { cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
				},
			]),
		});

		try {
			await vi.waitFor(() => expect(requestShutdown).toBeDefined());
			expect(exitSpy).not.toHaveBeenCalled();
			requestShutdown!();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(exitSpy).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("writes the command response before shutting down for a shutdown requested by an extension command", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.registerCommand("quit-now", {
						handler: async (_args, ctx) => {
							ctx.shutdown();
							await sleep(10);
						},
					});
				},
			]),
		});

		try {
			lineHandler(JSON.stringify({ id: "q", type: "prompt", message: "/quit-now" }));
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(1));
			const types = parseOutputLines(rpcIo.outputLines).map((line) => (line.id === "q" ? "response" : line.type));
			expect(types.indexOf("response")).toBeGreaterThanOrEqual(0);
			expect(types.indexOf("response")).toBeLessThan(types.indexOf("exit"));
		} finally {
			await cleanup();
		}
	});

	it("waits for a command that arrives before an idle shutdown request is processed", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {
			rpcIo.outputLines.push(`${JSON.stringify({ type: "exit" })}\n`);
		}) as never);
		let requestShutdown: (() => void) | undefined;
		const { lineHandler, cleanup } = await startRpcMode({
			withAuth: false,
			responseDelayMs: 0,
			extensionsResult: await createTestExtensionsResult([
				(pi) => {
					pi.on("session_start", (_event, ctx) => {
						requestShutdown = () => ctx.shutdown();
					});
					pi.registerCommand("slow", {
						handler: async () => {
							await sleep(50);
						},
					});
				},
			]),
		});

		try {
			await vi.waitFor(() => expect(requestShutdown).toBeDefined());
			// The idle check is scheduled for the next tick; the command starts before it runs.
			requestShutdown!();
			lineHandler(JSON.stringify({ id: "s", type: "prompt", message: "/slow" }));
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledTimes(1));
			const types = parseOutputLines(rpcIo.outputLines).map((line) => (line.id === "s" ? "response" : line.type));
			expect(types.filter((type) => type === "response" || type === "exit")).toEqual(["response", "exit"]);
		} finally {
			await cleanup();
		}
	});
});

describe("RPC shutdown triggers", () => {
	// Earlier tests leave RPC instances listening (process.exit never runs). Detach every signal and
	// stdin "end" listener so emitted triggers reach only this test's instance, then restore them.
	const signals: NodeJS.Signals[] = ["SIGTERM", "SIGHUP"];
	let savedSignalListeners: Array<[NodeJS.Signals, NodeJS.SignalsListener[]]> = [];
	let savedEndListeners: Array<() => void> = [];

	beforeEach(() => {
		savedSignalListeners = signals.map((signal) => [signal, process.listeners(signal)]);
		savedEndListeners = process.stdin.listeners("end") as Array<() => void>;
		for (const signal of signals) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("end");
	});

	afterEach(() => {
		for (const signal of signals) process.removeAllListeners(signal);
		process.stdin.removeAllListeners("end");
		for (const [signal, listeners] of savedSignalListeners) {
			for (const listener of listeners) process.on(signal, listener);
		}
		for (const listener of savedEndListeners) process.stdin.on("end", listener);
		rpcIo.outputLines = [];
		rpcIo.lineHandler = undefined;
		vi.restoreAllMocks();
	});

	async function startWithSlowDispose() {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		vi.spyOn(process.stdin, "pause").mockImplementation(() => process.stdin);
		const started = await startRpcMode({ withAuth: false, responseDelayMs: 0 });
		let finishDispose = () => {};
		const disposeFinished = new Promise<void>((resolve) => {
			finishDispose = resolve;
		});
		vi.mocked(started.runtimeHost.dispose).mockImplementation(() => disposeFinished);
		return { ...started, exitSpy, finishDispose };
	}

	// fcatuhe's report on #11599: Paseo closes stdin and sends SIGTERM together.
	it("lets a shutdown started by stdin EOF finish when one SIGTERM follows", async () => {
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			// Without a listener, a real SIGTERM would kill the process mid-dispose.
			expect(process.listenerCount("SIGTERM")).toBe(1);
			process.emit("SIGTERM");
			await sleep(10);
			expect(exitSpy).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(exitSpy).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("lets a shutdown started by SIGTERM finish when stdin EOF follows", async () => {
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.emit("SIGTERM");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			process.stdin.emit("end");
			await sleep(10);
			expect(exitSpy).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(143));
			expect(exitSpy).toHaveBeenCalledTimes(1);
			expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	// On Windows, dispose() kills a running `bash` command with an asynchronous taskkill, which lost the
	// race with process.exit and left the command's processes running.
	it("kills tracked shell trees after dispose on stdin EOF", async () => {
		vi.mocked(killTrackedDetachedChildren).mockClear();
		const { runtimeHost, exitSpy, finishDispose, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			expect(killTrackedDetachedChildren).not.toHaveBeenCalled();

			finishDispose();
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
			expect(killTrackedDetachedChildren).toHaveBeenCalledTimes(1);
		} finally {
			await cleanup();
		}
	});

	it("exits at once on a repeated signal during shutdown", async () => {
		const { runtimeHost, exitSpy, cleanup } = await startWithSlowDispose();
		try {
			process.stdin.emit("end");
			await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
			process.emit("SIGTERM");
			process.emit("SIGTERM");
			expect(exitSpy).toHaveBeenCalledTimes(1);
			expect(exitSpy).toHaveBeenCalledWith(143);
		} finally {
			await cleanup();
		}
	});
});

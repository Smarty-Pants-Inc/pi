import { readFileSync } from "node:fs";
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type FauxProviderState,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type ImageContent,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateProjectedContextTokens, estimateTokens } from "../../src/core/compaction/index.ts";
import type { ContextEditEntryDraft, SessionBeforePrepareCompactEvent } from "../../src/index.ts";
import { createHarness, getMessageText, getUserTexts, type Harness } from "./harness.ts";

// #11738: steering and explicit resubmission must carry a decodable image through normalization.
const tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

type SessionWithCompactionInternals = {
	_checkCompaction: (
		assistantMessage: AssistantMessage,
		skipAbortedCheck?: boolean,
	) => Promise<boolean | "failed" | "aborted">;
	_runAutoCompaction: (
		reason: "overflow" | "threshold",
		willRetry: boolean,
	) => Promise<boolean | "failed" | "aborted">;
};

function createUsage(totalTokens: number) {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function createAssistant(
	harness: Harness,
	options: {
		stopReason?: AssistantMessage["stopReason"];
		errorMessage?: string;
		totalTokens?: number;
		timestamp?: number;
	},
): AssistantMessage {
	const model = harness.getModel();
	return {
		...fauxAssistantMessage("", {
			stopReason: options.stopReason,
			errorMessage: options.errorMessage,
			timestamp: options.timestamp,
		}),
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createUsage(options.totalTokens ?? 0),
	};
}

function useSummaryStreamFn(
	harness: Harness,
	summary: string,
	onRequest?: (context: TranscriptContext, options: SimpleStreamOptions | undefined) => void,
): () => number {
	let callCount = 0;
	harness.session.agent.streamFunction = (model, context, options) => {
		callCount++;
		onRequest?.(context, options);
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => {
			const message: AssistantMessage = {
				...fauxAssistantMessage(summary),
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: createUsage(10),
			};
			stream.push({ type: "done", reason: "stop", message });
		});
		return stream;
	};
	return () => callCount;
}

function seedCompactableSession(harness: Harness): void {
	harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
	const now = Date.now();
	harness.sessionManager.appendMessage({
		role: "user",
		content: [{ type: "text", text: "message to compact" }],
		timestamp: now - 1000,
	});
	const assistant = createAssistant(harness, {
		stopReason: "stop",
		totalTokens: 100,
		timestamp: now - 500,
	});
	assistant.content = [{ type: "text", text: "assistant response to compact" }];
	harness.sessionManager.appendMessage(assistant);
	harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
}

async function createAbortableCompactionHarness(persistSession = false): Promise<{
	harness: Harness;
	compactionStarted: Promise<void>;
}> {
	let markCompactionStarted = () => {};
	const compactionStarted = new Promise<void>((resolve) => {
		markCompactionStarted = resolve;
	});
	const harness = await createHarness({
		persistSession,
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			(pi) => {
				pi.on("session_before_compact", async (event) => {
					return await new Promise<{ cancel: true }>((resolve) => {
						event.signal.addEventListener("abort", () => resolve({ cancel: true }), { once: true });
						markCompactionStarted();
					});
				});
			},
		],
	});
	seedCompactableSession(harness);
	return { harness, compactionStarted };
}

describe("AgentSession compaction characterization", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("manually compacts using an extension-provided summary", async () => {
		const summaryUsage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
		};
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "summary from extension",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							usage: summaryUsage,
							details: { source: "extension" },
						},
					}));
				},
			],
		});
		harnesses.push(harness);

		await harness.session.prompt("one");
		await harness.session.prompt("two");
		const statsBefore = harness.session.getSessionStats();

		const result = await harness.session.compact();
		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		const estimatedTokensAfter = harness.session.messages.reduce((sum, message) => sum + estimateTokens(message), 0);

		expect(result.summary).toBe("summary from extension");
		expect(result.usage).toEqual(summaryUsage);
		expect(result.estimatedTokensAfter).toBe(estimatedTokensAfter);
		expect(compactionEntries).toHaveLength(1);
		const compactionEntry = compactionEntries[0];
		if (compactionEntry?.type === "compaction") {
			expect(compactionEntry.usage).toEqual(summaryUsage);
		}
		const statsAfter = harness.session.getSessionStats();
		expect(statsAfter.tokens.input).toBe(statsBefore.tokens.input + summaryUsage.input);
		expect(statsAfter.tokens.output).toBe(statsBefore.tokens.output + summaryUsage.output);
		expect(statsAfter.tokens.cacheRead).toBe(statsBefore.tokens.cacheRead + summaryUsage.cacheRead);
		expect(statsAfter.tokens.cacheWrite).toBe(statsBefore.tokens.cacheWrite + summaryUsage.cacheWrite);
		expect(statsAfter.cost).toBe(statsBefore.cost + summaryUsage.cost.total);
		expect(harness.session.messages[0]?.role).toBe("system");
		expect(harness.session.messages[1]?.role).toBe("compactionSummary");
	});

	it("repairs over-window context before preflight compaction and preserves the prompt", async () => {
		let largeResultEntryId = "";
		const preparationEvents: SessionBeforePrepareCompactEvent[] = [];
		const harness = await createHarness({
			persistSession: true,
			settings: { compaction: { reserveTokens: 99_990, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_prepare_compact", (event) => {
						preparationEvents.push(event);
						if (preparationEvents.length > 1) return;
						return {
							entries: [
								{
									type: "context_edit",
									targetId: largeResultEntryId,
									replacement: { content: [{ type: "text", text: "[omitted old tool result]" }] },
								},
							],
						};
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.setModel({ ...harness.getModel(), contextWindow: 100_000, maxTokens: 100 });

		const manager = harness.sessionManager;
		const now = Date.now() - 10_000;
		manager.appendMessage({ role: "user", content: [{ type: "text", text: "old request" }], timestamp: now });
		const toolCall = createAssistant(harness, { stopReason: "toolUse", totalTokens: 20, timestamp: now + 1 });
		const readCall = fauxToolCall("read", { path: "old.txt" });
		toolCall.content = [readCall];
		manager.appendMessage(toolCall);
		const largeResult = `LARGE-OLD-TOOL-RESULT ${"old-data ".repeat(60_000)}`;
		largeResultEntryId = manager.appendMessage({
			role: "toolResult",
			toolCallId: readCall.id,
			toolName: "read",
			content: [{ type: "text", text: largeResult }],
			isError: false,
			timestamp: now + 2,
		});
		const previousAssistant = createAssistant(harness, { totalTokens: 1_200, timestamp: now + 3 });
		previousAssistant.content = [{ type: "text", text: "previous response" }];
		manager.appendMessage(previousAssistant);
		harness.session.agent.state.messages = manager.buildSessionProjection().messages;

		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const originalEntries = structuredClone(manager.getEntries());
		const originalBytes = readFileSync(file);
		expect(harness.session.getContextUsage()).toMatchObject({ tokens: 1_200, contextWindow: 100_000 });
		const summaryRequests: string[] = [];
		const promptRequests: string[] = [];
		const responseFactory = (context: TranscriptContext): AssistantMessage => {
			const serialized = JSON.stringify(context) ?? "";
			const includesPrompt = context.messages.some(
				(message) => message.role === "user" && getMessageText(message) === "retained prompt",
			);
			if (includesPrompt) {
				promptRequests.push(serialized);
				return fauxAssistantMessage("retained prompt answer");
			}
			summaryRequests.push(serialized);
			harness.appendResponses([responseFactory]);
			return fauxAssistantMessage("repaired summary");
		};
		harness.setResponses([responseFactory]);

		await harness.session.prompt("retained prompt");
		await harness.session.agent.waitForIdle();

		expect(preparationEvents.length).toBeGreaterThanOrEqual(harness.eventsOfType("compaction_start").length);
		expect(preparationEvents[0]?.reason).toBe("threshold");
		expect(preparationEvents[0]?.signal.aborted).toBe(false);
		expect(summaryRequests.length).toBeGreaterThan(0);
		expect(summaryRequests.every((request) => !request.includes(largeResult))).toBe(true);
		expect(promptRequests.length).toBeGreaterThan(0);
		expect(promptRequests.every((request) => request.includes("retained prompt"))).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.session.getLastAssistantText()).toBe("retained prompt answer");
		expect(manager.getEntries().filter((entry) => entry.type === "context_edit")).toHaveLength(1);
		expect(manager.getEntries().slice(0, originalEntries.length)).toEqual(originalEntries);
		expect(readFileSync(file).subarray(0, originalBytes.length)).toEqual(originalBytes);
	});

	it.each([
		{ reason: "threshold" as const, reserveTokens: 3_000, previousUsage: 0 },
		{ reason: "overflow" as const, reserveTokens: 0, previousUsage: 1_200 },
	])(
		"skips $reason compaction when preparation edits bring over-window context under its limit",
		async ({ reason, reserveTokens, previousUsage }) => {
			let largeResultEntryId = "";
			const preparationEvents: SessionBeforePrepareCompactEvent[] = [];
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 5_000, maxTokens: 100 }],
				settings: { compaction: { reserveTokens, keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_prepare_compact", (event) => {
							preparationEvents.push(event);
							if (preparationEvents.length > 1) return;
							return {
								entries: [
									{
										type: "context_edit",
										targetId: largeResultEntryId,
										replacement: { content: [{ type: "text", text: "[omitted old tool result]" }] },
									},
								],
							};
						});
					},
				],
			});
			harnesses.push(harness);

			const manager = harness.sessionManager;
			const now = Date.now() - 10_000;
			manager.appendMessage({ role: "user", content: [{ type: "text", text: "old request" }], timestamp: now });
			const toolCall = createAssistant(harness, { stopReason: "toolUse", totalTokens: 20, timestamp: now + 1 });
			const readCall = fauxToolCall("read", { path: "old.txt" });
			toolCall.content = [readCall];
			manager.appendMessage(toolCall);
			const largeResult = `LARGE-OLD-TOOL-RESULT ${"old-data ".repeat(60_000)}`;
			largeResultEntryId = manager.appendMessage({
				role: "toolResult",
				toolCallId: readCall.id,
				toolName: "read",
				content: [{ type: "text", text: largeResult }],
				isError: false,
				timestamp: now + 2,
			});
			const previousAssistant = createAssistant(harness, { totalTokens: previousUsage, timestamp: now + 3 });
			previousAssistant.content = [{ type: "text", text: "previous response" }];
			manager.appendMessage(previousAssistant);
			harness.session.agent.state.messages = manager.buildSessionProjection().messages;

			const contextWindow = harness.getModel().contextWindow;
			const threshold = contextWindow - reserveTokens;
			expect(
				manager.buildSessionProjection().messages.reduce((total, message) => total + estimateTokens(message), 0),
			).toBeGreaterThan(contextWindow);
			let summaryRequests = 0;
			let promptRequests = 0;
			harness.setResponses([
				(context: TranscriptContext) => {
					const includesPrompt = context.messages.some(
						(message) => message.role === "user" && getMessageText(message) === "retained prompt",
					);
					if (includesPrompt) {
						promptRequests++;
						return fauxAssistantMessage("retained prompt answer");
					}
					summaryRequests++;
					throw new Error("summary provider must not be called after context repair");
				},
			]);

			await harness.session.prompt("retained prompt");
			await harness.session.agent.waitForIdle();

			expect(preparationEvents).toHaveLength(1);
			expect(preparationEvents[0]?.reason).toBe(reason);
			expect(summaryRequests).toBe(0);
			expect(promptRequests).toBe(1);
			expect(harness.faux.state.callCount).toBe(1);
			expect(harness.session.getLastAssistantText()).toBe("retained prompt answer");
			expect(manager.getEntries().filter((entry) => entry.type === "context_edit")).toHaveLength(1);
			expect(manager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(0);
			expect(harness.eventsOfType("compaction_start")).toEqual([]);
			expect(harness.eventsOfType("compaction_end")).toEqual([]);
			expect(
				estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch()).tokens,
			).toBeLessThanOrEqual(reason === "overflow" ? contextWindow : threshold);
		},
	);

	it("rejects invalid pre-compaction drafts without committing them", async () => {
		const preparationEvents: SessionBeforePrepareCompactEvent[] = [];
		const invalidDraft = {
			type: "context_edit",
			targetId: "missing-entry",
			replacement: null,
		} satisfies ContextEditEntryDraft;
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_prepare_compact", (event) => {
						preparationEvents.push(event);
						return { entries: [invalidDraft] };
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.prompt("before invalid draft");
		await harness.session.prompt("second prompt for compaction");
		harness.setResponses([fauxAssistantMessage("normal summary")]);

		await harness.session.compact();

		expect(preparationEvents).toHaveLength(1);
		expect(preparationEvents[0]?.reason).toBe("manual");
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "context_edit")).toHaveLength(0);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("emits the pre-compaction boundary once for threshold compaction", async () => {
		const preparationEvents: SessionBeforePrepareCompactEvent[] = [];
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_prepare_compact", (event) => {
						preparationEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.prompt("first threshold turn");
		await harness.session.prompt("second threshold turn");
		useSummaryStreamFn(harness, "threshold summary");
		const internals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(internals._runAutoCompaction("threshold", false)).resolves.toBe(false);

		expect(preparationEvents).toHaveLength(1);
		expect(preparationEvents[0]?.reason).toBe("threshold");
		expect(harness.eventsOfType("compaction_start")).toHaveLength(1);
	});

	it("emits the pre-compaction boundary for overflow recovery", async () => {
		const preparationEvents: SessionBeforePrepareCompactEvent[] = [];
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_prepare_compact", (event) => {
						preparationEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.prompt("before overflow");
		await harness.session.prompt("second prompt before overflow");
		const overflow = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "context window exceeded",
			totalTokens: 0,
		});
		overflow.recovery = { recovery: "context_length_exceeded", retryable: false };
		harness.sessionManager.appendMessage(overflow);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionProjection().messages;
		harness.setResponses([fauxAssistantMessage("overflow summary")]);
		const internals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(internals._checkCompaction(overflow, false)).resolves.toBe(true);

		expect(preparationEvents).toHaveLength(1);
		expect(preparationEvents[0]?.reason).toBe("overflow");
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("checkpoints the replayed system state and folds summarized and retained system patches into it", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("declared")]);
		await harness.session.prompt("declare the prompt");
		const declared = harness.session.messages[0];
		if (declared?.role !== "system") throw new Error("expected declared system message");

		harness.sessionManager.appendMessage({
			role: "system",
			content: "summarized instruction",
			sections: { early: "<early>1</early>" },
			toolsRemoved: [{ name: "bash" }],
			timestamp: Date.now(),
		});
		const firstKeptEntryId = harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept before patch" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({
			role: "system",
			content: "retained instruction",
			sections: { extra: "<extra>late</extra>" },
			toolsRemoved: [{ name: "read" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "kept after patch" }],
			timestamp: Date.now(),
		});
		harness.sessionManager.appendCompaction("compacted", firstKeptEntryId, 100);

		const messages = harness.sessionManager.buildSessionContext().messages;
		expect(messages.map((message) => message.role)).toEqual(["system", "compactionSummary", "user", "user"]);
		const checkpoint = messages[0];
		if (checkpoint?.role !== "system") throw new Error("expected checkpoint system message");
		expect(checkpoint.content).toBe("summarized instruction\n\nretained instruction");
		expect(checkpoint.sections).toEqual({
			...declared.sections,
			early: "<early>1</early>",
			extra: "<extra>late</extra>",
		});
		expect(checkpoint.toolsAdded?.map((tool) => tool.name)).toEqual(
			harness.session.getActiveToolNames().filter((name) => name !== "read" && name !== "bash"),
		);
	});

	it("public compact preserves persisted history and continues on the same manager", async () => {
		const harness = await createHarness({
			persistSession: true,
			settings: { compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		expect(harness.getPendingResponseCount()).toBe(0);
		const manager = harness.sessionManager;
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const header = structuredClone(manager.getHeader());
		const originalId = manager.getSessionId();
		const cwd = manager.getCwd();
		const labelTarget = manager.getEntries()[0]!.id;
		manager.appendLabelChange(labelTarget, "retained label");
		// Reference text only: this does not qualify artifact contents or custody.
		manager.appendCustomEntry("artifact-reference-fixture", { path: "kept-artifact.txt" });
		const prefix = structuredClone(manager.getEntries());
		const beforeBytes = readFileSync(file);
		// This fixture splits the second turn: one history and one turn-prefix summary.
		harness.setResponses([fauxAssistantMessage("history summary"), fauxAssistantMessage("turn prefix summary")]);

		const result = await harness.session.compact();

		expect(harness.getPendingResponseCount()).toBe(0);
		expect(result.summary).toBe("history summary\n\n---\n\n**Turn Context (split turn):**\n\nturn prefix summary");
		expect(manager.getEntries().filter((entry) => entry.type === "context_edit")).toHaveLength(0);
		expect(harness.session.sessionManager).toBe(manager);
		expect(manager.getSessionId()).toBe(originalId);
		expect(manager.getSessionFile()).toBe(file);
		expect(manager.getCwd()).toBe(cwd);
		expect(manager.getHeader()).toEqual(header);
		expect(manager.getEntries().slice(0, prefix.length)).toEqual(prefix);
		expect(manager.getEntries()).toHaveLength(prefix.length + 1);
		const compactedBytes = readFileSync(file);
		expect(compactedBytes.subarray(0, beforeBytes.length)).toEqual(beforeBytes);
		expect(
			compactedBytes
				.toString("utf8")
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual(JSON.parse(JSON.stringify([header, ...manager.getEntries()])));
		const compactions = manager.getEntries().filter((entry) => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		expect(compactions[0]).toMatchObject({
			parentId: prefix.at(-1)?.id,
			summary: result.summary,
			firstKeptEntryId: result.firstKeptEntryId,
			tokensBefore: result.tokensBefore,
			usage: result.usage,
		});
		expect(prefix.find((entry) => entry.id === result.firstKeptEntryId)).toMatchObject({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "second reply" }] },
		});
		expect(manager.getLeafId()).toBe(compactions[0]?.id);
		expect(manager.getLabel(labelTarget)).toBe("retained label");
		expect(harness.session.messages).toEqual(manager.buildSessionContext().messages);
		expect(harness.session.messages[0]?.role).toBe("system");
		expect(harness.session.messages[1]).toMatchObject({ role: "compactionSummary", summary: result.summary });
		expect(harness.session.getLastAssistantText()).toBe("second reply");
		const compacted = structuredClone(manager.getEntries());
		const controlId = manager.appendCustomEntry("control-fixture", { phase: "after-compaction" });
		expect(manager.getEntry(controlId)?.parentId).toBe(compactions[0]?.id);
		harness.setResponses([fauxAssistantMessage("continued")]);

		await harness.session.prompt("continue explicitly");

		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.session.sessionManager).toBe(manager);
		expect(manager.getSessionId()).toBe(originalId);
		expect(manager.getSessionFile()).toBe(file);
		expect(manager.getCwd()).toBe(cwd);
		expect(manager.getHeader()).toEqual(header);
		expect(manager.getEntries().slice(0, compacted.length)).toEqual(compacted);
		expect(harness.session.getLastAssistantText()).toBe("continued");
		expect(manager.getEntries().slice(compacted.length + 1)).toMatchObject([
			{
				type: "message",
				parentId: controlId,
				message: { role: "user", content: [{ text: "continue explicitly" }] },
			},
			{ type: "message", message: { role: "assistant", content: [{ text: "continued" }] } },
		]);
		const bytes = readFileSync(file);
		const rows = bytes
			.toString("utf8")
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rows).toEqual(JSON.parse(JSON.stringify([header, ...manager.getEntries()])));
		expect(bytes.subarray(0, compactedBytes.length)).toEqual(compactedBytes);
		expect(manager.getLeafId()).toBe(manager.getEntries().at(-1)?.id);
	});

	it("public compact can reject after persisting when a completion observer throws", async () => {
		const harness = await createHarness({
			persistSession: true,
			settings: { compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } },
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");
		expect(harness.getPendingResponseCount()).toBe(0);
		const manager = harness.sessionManager;
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const header = structuredClone(manager.getHeader());
		const originalId = manager.getSessionId();
		const prefix = structuredClone(manager.getEntries());
		const beforeBytes = readFileSync(file);
		harness.setResponses([fauxAssistantMessage("history summary"), fauxAssistantMessage("turn prefix summary")]);
		let thrown = false;
		const unsubscribe = harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.reason === "manual" && event.result && !thrown) {
				thrown = true;
				throw new Error("post-write observer failure");
			}
		});

		try {
			await expect(harness.session.compact()).rejects.toThrow("post-write observer failure");
		} finally {
			unsubscribe();
		}

		expect(thrown).toBe(true);
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(harness.session.sessionManager).toBe(manager);
		expect(manager.getSessionId()).toBe(originalId);
		expect(manager.getSessionFile()).toBe(file);
		expect(manager.getHeader()).toEqual(header);
		expect(manager.getEntries().slice(0, prefix.length)).toEqual(prefix);
		expect(manager.getEntries()).toHaveLength(prefix.length + 1);
		const compactions = manager.getEntries().filter((entry) => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		expect(compactions[0]).toMatchObject({
			parentId: prefix.at(-1)?.id,
			summary: "history summary\n\n---\n\n**Turn Context (split turn):**\n\nturn prefix summary",
		});
		const bytes = readFileSync(file);
		expect(bytes.subarray(0, beforeBytes.length)).toEqual(beforeBytes);
		expect(
			bytes
				.toString("utf8")
				.trimEnd()
				.split("\n")
				.map((line) => JSON.parse(line)),
		).toEqual(JSON.parse(JSON.stringify([header, ...manager.getEntries()])));
		expect(manager.getLeafId()).toBe(compactions[0]?.id);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(2);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			result: undefined,
			aborted: false,
			willRetry: false,
			errorMessage: "Compaction failed: post-write observer failure",
		});
		expect(harness.session.isIdle).toBe(true);
		// Rejection is not proof of no effect; do not retry or replay the prompt.
	});

	it("allows a queued prompt to start when manual compaction ends", async () => {
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "manual compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		seedCompactableSession(harness);
		harness.setResponses([fauxAssistantMessage("queued response")]);

		let queuedPrompt: Promise<void> | undefined;
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.reason === "manual" && event.result) {
				expect(harness.session.isCompacting).toBe(false);
				queuedPrompt = harness.session.prompt("queued after compaction");
			}
		});

		await harness.session.compact();
		if (!queuedPrompt) throw new Error("compaction_end did not start the queued prompt");
		await queuedPrompt;

		expect(getUserTexts(harness)).toContain("queued after compaction");
		expect(harness.session.getLastAssistantText()).toBe("queued response");
	});

	it("throws when compacting without a model", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		harness.session.agent.state.model = undefined as unknown as Model<any>;

		await expect(harness.session.compact()).rejects.toThrow("No model selected");
	});

	it("throws when compacting without configured auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		// Auth is resolved only when Pi summarizes itself, after checking there is something to compact.
		seedCompactableSession(harness);

		await expect(harness.session.compact()).rejects.toThrow(`No API key found for ${harness.getModel().provider}.`);
	});

	it("manually compacts with a custom streamFn when registry auth is absent", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		const getStreamCallCount = useSummaryStreamFn(harness, "summary from custom stream");

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary from custom stream");
		expect(getStreamCallCount()).toBe(1);
	});

	it("manually compacts with provider-resolved bearer auth", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		const model = harness.getModel();
		harness.session.modelRuntime.registerNativeProvider({
			id: model.provider,
			name: "Faux bearer provider",
			auth: {
				apiKey: {
					name: "Faux bearer token",
					resolve: async () => ({
						auth: { headers: { Authorization: "Bearer ambient-token" } },
						source: "ambient bearer token",
					}),
				},
			},
			getModels: () => harness.models,
			stream: () => createAssistantMessageEventStream(),
			streamSimple: () => createAssistantMessageEventStream(),
		});
		seedCompactableSession(harness);
		const summaryResponse = (_context: TranscriptContext, options: SimpleStreamOptions | undefined) => {
			expect(options?.apiKey).toBeUndefined();
			expect(options?.headers).toEqual({ Authorization: "Bearer ambient-token" });
			return fauxAssistantMessage("summary with bearer auth");
		};
		harness.setResponses([summaryResponse]);

		const result = await harness.session.compact();

		expect(result.summary).toContain("summary with bearer auth");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("uses the standalone compaction request context", async () => {
		const harness = await createHarness({ settings: { compaction: { keepRecentTokens: 1 } } });
		harnesses.push(harness);
		seedCompactableSession(harness);

		const transformContext = vi.fn(async (messages: AgentMessage[]) => messages);
		harness.session.agent.transformContext = transformContext;
		harness.session.agent.sessionId = "active-routing-session";
		harness.session.agent.transport = "websocket";

		let requestContext: TranscriptContext | undefined;
		let requestOptions: SimpleStreamOptions | undefined;
		useSummaryStreamFn(harness, "standalone summary", (context, options) => {
			requestContext = context;
			requestOptions = options;
		});

		await harness.session.compact();

		expect(transformContext).not.toHaveBeenCalled();
		expect(getCurrentSystemPrompt(requestContext?.messages ?? [])).not.toBe(harness.session.agent.state.systemPrompt);
		expect(getCurrentTools(requestContext?.messages ?? [])).toEqual([]);
		// Regression test for #9652: split-turn summaries use a clear Markdown conversation boundary.
		expect(JSON.stringify(requestContext?.messages)).toContain("# Conversation\\n[User]: message to compact");
		expect(requestOptions).toMatchObject({ cacheRetention: "none" });
		expect(requestOptions?.sessionId).not.toBe("active-routing-session");
		expect(requestOptions?.transport).toBeUndefined();
	});

	it("persists usage from pi-generated manual compaction", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		useSummaryStreamFn(harness, "summary from custom stream");

		const result = await harness.session.compact();

		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		expect(result.usage).toEqual(createUsage(10));
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEntries[0]?.type === "compaction" ? compactionEntries[0].usage : undefined).toEqual(
			createUsage(10),
		);
	});

	it("auto-compacts with a custom streamFn when registry auth is absent", async () => {
		const harness = await createHarness({ withConfiguredAuth: false });
		harnesses.push(harness);
		seedCompactableSession(harness);
		const getStreamCallCount = useSummaryStreamFn(harness, "auto summary from custom stream");
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await sessionInternals._runAutoCompaction("threshold", false);

		const compactionEntries = harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction");
		const compactionEnd = harness.eventsOfType("compaction_end").at(-1);
		expect(compactionEntries).toHaveLength(1);
		expect(compactionEnd?.result?.estimatedTokensAfter).toBeGreaterThan(0);
		expect(getStreamCallCount()).toBe(1);
	});

	it("notifies extensions when auto-compaction fails", async () => {
		const failedEvents: Array<{
			reason: "manual" | "threshold" | "overflow";
			errorMessage?: string;
			aborted: boolean;
			willRetry: boolean;
			fromExtension: boolean;
		}> = [];
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_compact_failed", async (event) => {
						failedEvents.push(event);
					});
				},
			],
		});
		harnesses.push(harness);
		seedCompactableSession(harness);
		harness.session.agent.streamFunction = () => {
			throw new Error("summary generator blew up");
		};
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(sessionInternals._runAutoCompaction("threshold", false)).resolves.toBe("failed");

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "threshold",
			aborted: false,
			willRetry: false,
			errorMessage: "Auto-compaction failed: summary generator blew up",
		});
		expect(failedEvents).toEqual([
			expect.objectContaining({
				type: "session_compact_failed",
				reason: "threshold",
				aborted: false,
				willRetry: false,
				fromExtension: false,
				errorMessage: "Auto-compaction failed: summary generator blew up",
			}),
		]);
	});

	it("compacts and resumes after a length stop below the desired output limit", async () => {
		const harness = await createHarness({
			// #2742: the initial input must fit; this test exercises output truncation recovery.
			models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("partial response", { stopReason: "length" }),
			fauxAssistantMessage("completed response"),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: true,
		});
		expect(harness.session.getLastAssistantText()).toBe("completed response");
	});

	// Regression coverage for #8133: model overrides must also apply between assistant turns.
	// Regression coverage for #9740: an oversized trailing tool result must still produce a cut point.
	it.each([false, true])(
		"compacts after an oversized tool result in the same run (model override: %s)",
		async (modelOverride) => {
			const toolResult = `large-tool-result:${"x".repeat(8000)}`;
			const largeTool: AgentTool = {
				name: "large_result",
				label: "Large result",
				description: "Returns enough content to cross the compaction threshold",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: toolResult }], details: {} }),
			};
			const order: string[] = [];
			const observedSettings: unknown[] = [];
			const harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
				settings: {
					compaction: modelOverride
						? {
								enabled: true,
								reserveTokens: 0,
								keepRecentTokens: 20000,
								modelOverrides: { "faux/faux-1": { reserveTokens: 400, keepRecentTokens: 1750 } },
							}
						: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 },
				},
				tools: [largeTool],
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							order.push("compaction");
							observedSettings.push(event.preparation.settings);
							return {
								compaction: {
									summary: "compacted history",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
									details: {},
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			let resumedRequest = "";
			harness.setResponses([
				fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
				fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
				// #19998: the result is now capped before planning. Retained call arguments keep
				// this fixture above threshold so it still exercises summary/override behavior.
				fauxAssistantMessage(fauxToolCall("large_result", { retainedArgument: "r".repeat(8000) }), {
					stopReason: "toolUse",
				}),
				(context) => {
					order.push("provider");
					resumedRequest = JSON.stringify(context.messages);
					return fauxAssistantMessage("finished after compaction");
				},
			]);

			await harness.session.prompt("seed old history");
			await harness.session.prompt("seed recent history");
			const agentStartsBefore = harness.eventsOfType("agent_start").length;
			await harness.session.prompt("run the large tool");

			expect(order.slice(0, 2)).toEqual(["compaction", "provider"]);
			expect(observedSettings[0]).toEqual({
				enabled: true,
				reserveTokens: 400,
				keepRecentTokens: 1750,
				primaryTimeoutMs: 300000,
				fallbackTimeoutMs: 240000,
			});
			expect(harness.eventsOfType("agent_start")).toHaveLength(agentStartsBefore + 1);
			expect(harness.eventsOfType("compaction_start").at(-1)).toEqual({
				type: "compaction_start",
				reason: "threshold",
			});
			expect(resumedRequest).toContain("compacted history");
			expect(resumedRequest).toContain("Tool result omitted from model context");
			expect(resumedRequest).not.toContain(toolResult);
			expect(harness.session.getLastAssistantText()).toBe("finished after compaction");
		},
	);

	it("includes steering queued during compaction in the resumed assistant request", async () => {
		const largeTool: AgentTool = {
			name: "large_result",
			label: "Large result",
			description: "Returns enough content to cross the compaction threshold",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
				details: {},
			}),
		};
		let markCompactionStarted = () => {};
		const compactionStarted = new Promise<void>((resolve) => {
			markCompactionStarted = resolve;
		});
		let releaseCompaction = () => {};
		const compactionReleased = new Promise<void>((resolve) => {
			releaseCompaction = resolve;
		});
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 } },
			tools: [largeTool],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => {
						markCompactionStarted();
						await compactionReleased;
						return {
							compaction: {
								summary: "compacted history",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harnesses.push(harness);
		let resumedRequest = "";
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			// #19998: force summary work independently of the newly capped result.
			fauxAssistantMessage(fauxToolCall("large_result", { retainedArgument: "r".repeat(8000) }), {
				stopReason: "toolUse",
			}),
			(context) => {
				resumedRequest = JSON.stringify(context.messages);
				return fauxAssistantMessage("finished after compaction");
			},
			fauxAssistantMessage("finished after delayed steering"),
		]);

		await harness.session.prompt("seed old history");
		await harness.session.prompt("seed recent history");
		const promptPromise = harness.session.prompt("run the large tool");
		await compactionStarted;
		await harness.session.steer("change direction");
		releaseCompaction();
		await promptPromise;

		expect(resumedRequest).toContain("change direction");
		expect(harness.faux.state.callCount).toBe(4);
	});

	it.each(["failed", "aborted"] as const)(
		"retains ordered image-bearing steering across %s between-turn compaction",
		async (outcome) => {
			const queuedTexts = [
				"queued image before compaction",
				"queued second before compaction",
				"queued during compaction",
			];
			const images: ImageContent[] = [{ type: "image", data: tinyPng, mimeType: "image/png" }];
			let queueOwnedAtPreparation = false;
			let recovering = false;
			let requestedAfterFailure = false;
			const largeTool: AgentTool = {
				name: "large_result",
				label: "Large result",
				description: "Returns enough content to cross the compaction threshold",
				parameters: Type.Object({}),
				execute: async () => {
					// The loop selects this batch after the tool turn, before preparation.
					await harness.session.steer(queuedTexts[0], images);
					await harness.session.steer(queuedTexts[1]);
					return {
						content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
						details: {},
					};
				},
			};
			const harness: Harness = await createHarness({
				// Keep the same 2200-token trigger, with room for the retained call plus replayed image.
				models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 100 }],
				settings: { compaction: { enabled: true, reserveTokens: 1800, keepRecentTokens: 1750 } },
				tools: [largeTool],
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async (event) => {
							if (recovering) {
								return {
									compaction: {
										summary: "recovered history",
										firstKeptEntryId: event.preparation.firstKeptEntryId,
										tokensBefore: event.preparation.tokensBefore,
										details: {},
									},
								};
							}
							queueOwnedAtPreparation = harness.session.agent.hasQueuedMessages();
							await harness.session.steer(queuedTexts[2]);
							return outcome === "aborted" ? { cancel: true } : undefined;
						});
						// smarty-dev#217: settlement hooks must not restart failed compaction.
						pi.on("agent_before_settle", () => {
							if (!queueOwnedAtPreparation || recovering || requestedAfterFailure) return;
							requestedAfterFailure = true;
							return {
								entries: [
									{ type: "custom_message", customType: "unsafe-retry", content: "retry", display: false },
								],
								continue: true,
							};
						});
					},
				],
			});
			harnesses.push(harness);
			harness.session.setSteeringMode("all");
			const steer = vi.spyOn(harness.session.agent, "steer");
			harness.setResponses([
				fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
				fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
				// #19998: failure/abort must still exercise a real summary after result repair.
				fauxAssistantMessage(fauxToolCall("large_result", { retainedArgument: "r".repeat(8000) }), {
					stopReason: "toolUse",
				}),
				...(outcome === "failed"
					? [fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota" })]
					: []),
			]);
			await harness.session.prompt("seed old history");
			await harness.session.prompt("seed recent history");
			await harness.session.prompt("run the large tool");

			const callsBeforeRecovery = outcome === "failed" ? 4 : 3;
			const queuedMessages = steer.mock.calls.map(([message]) => message);
			expect(queuedMessages.map(getMessageText)).toEqual(queuedTexts);
			expect(queuedMessages[0]).toMatchObject({ content: [{ type: "text", text: queuedTexts[0] }, ...images] });
			expect(queueOwnedAtPreparation).toBe(true);
			expect(requestedAfterFailure).toBe(false);
			expect(harness.session.agent.hasQueuedMessages()).toBe(true);
			expect(harness.session.getSteeringMessages()).toEqual(queuedTexts);
			expect(getUserTexts(harness).filter((text) => queuedTexts.includes(text))).toEqual([]);
			expect(
				harness.eventsOfType("message_start").filter((event) => queuedMessages.includes(event.message)),
			).toEqual([]);
			expect(harness.faux.state.callCount).toBe(callsBeforeRecovery);
			expect(harness.eventsOfType("compaction_start")).toHaveLength(1);
			expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
				aborted: outcome === "aborted",
				result: undefined,
			});
			expect(harness.eventsOfType("auto_retry_start")).toHaveLength(0);
			expect(harness.session.isIdle).toBe(true);

			// Supported recovery: compact successfully, then explicitly start a prompt.
			recovering = true;
			expect((await harness.session.compact()).summary).toBe("recovered history");
			expect(harness.faux.state.callCount).toBe(callsBeforeRecovery);
			expect(harness.session.agent.hasQueuedMessages()).toBe(true);
			let recoveredRequest: TranscriptContext["messages"] = [];
			harness.appendResponses([
				(context) => {
					recoveredRequest = structuredClone(context.messages);
					return fauxAssistantMessage("recovered queued input");
				},
			]);
			await harness.session.prompt("resume retained input");

			expect(recoveredRequest.filter((message) => queuedTexts.includes(getMessageText(message)))).toEqual(
				queuedMessages,
			);
			const starts = harness.eventsOfType("message_start").filter((event) => queuedMessages.includes(event.message));
			expect(starts).toHaveLength(queuedMessages.length);
			for (const [index, event] of starts.entries()) {
				expect(event.message).toBe(queuedMessages[index]);
			}
			expect(getUserTexts(harness).filter((text) => queuedTexts.includes(text))).toEqual(queuedTexts);
			expect(harness.session.getSteeringMessages()).toEqual([]);
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			expect(harness.session.steeringMode).toBe("all");
			expect(harness.faux.state.callCount).toBe(callsBeforeRecovery + 1);
			expect(harness.getPendingResponseCount()).toBe(0);
			expect(harness.session.isIdle).toBe(true);
		},
	);

	it.each(["steer", "followUp"] as const)(
		"invalidates cleared %s reservations during successful preparation and assistant-tail continuation",
		async (queue) => {
			const clearedTexts = ["clear image", "clear second", "clear preparation arrival"];
			const laterTexts = ["keep later first", "keep later second"];
			const images: ImageContent[] = [{ type: "image", data: tinyPng, mimeType: "image/png" }];
			let markPreparationStarted = () => {};
			const preparationStarted = new Promise<void>((resolve) => {
				markPreparationStarted = resolve;
			});
			let releasePreparation = () => {};
			const preparationReleased = new Promise<void>((resolve) => {
				releasePreparation = resolve;
			});
			let pauseNextPreparation = false;
			const harness = await createHarness({
				// #2742: trigger threshold compaction without requiring an over-window request.
				models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 100 }],
				settings: { compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 1 } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", async (event) => {
							if (pauseNextPreparation) {
								pauseNextPreparation = false;
								markPreparationStarted();
								await preparationReleased;
							}
							return {
								compaction: {
									summary: "successful delayed compaction",
									firstKeptEntryId: event.preparation.firstKeptEntryId,
									tokensBefore: event.preparation.tokensBefore,
									details: {},
								},
							};
						});
					},
				],
			});
			harnesses.push(harness);
			harness.session.setSteeringMode("all");
			harness.session.setFollowUpMode("all");
			const enqueue = vi.spyOn(harness.session.agent, queue);
			let resumedRequest: TranscriptContext["messages"] = [];
			harness.setResponses([
				fauxAssistantMessage("seed response"),
				async () => {
					await harness.session[queue](clearedTexts[0], images);
					await harness.session[queue](clearedTexts[1]);
					// Seed/pre-prompt compaction must finish without waiting for this
					// test's release. Arm the pause only after the target input is queued.
					pauseNextPreparation = true;
					// A completed assistant turn selects either queue before preparation.
					return fauxAssistantMessage(`large-response:${"x".repeat(10_000)}`);
				},
				(context) => {
					resumedRequest = structuredClone(context.messages);
					return fauxAssistantMessage("finished with later input");
				},
			]);
			await harness.session.prompt("seed history");
			const prompt = harness.session.prompt("start the large response");
			let restoredEditorText = "";
			let clearedMessages: AgentMessage[] = [];
			try {
				await preparationStarted;
				expect(harness.faux.state.callCount).toBe(2);
				expect(enqueue).toHaveBeenCalledTimes(2);
				expect(harness.session.agent.hasQueuedMessages()).toBe(true);
				await harness.session[queue](clearedTexts[2]);
				clearedMessages = enqueue.mock.calls.map(([message]) => message);
				const restored = harness.session.clearQueue();
				expect(restored).toEqual({
					steering: queue === "steer" ? clearedTexts : [],
					followUp: queue === "followUp" ? clearedTexts : [],
				});
				// This is the editor text returned by the real dequeue/restore path.
				restoredEditorText = [...restored.steering, ...restored.followUp].join("\n\n");
				expect(harness.session.agent.hasQueuedMessages()).toBe(false);
				await harness.session[queue](laterTexts[0]);
				await harness.session[queue](laterTexts[1]);
			} finally {
				releasePreparation();
				await prompt;
			}

			expect(harness.eventsOfType("compaction_end")).toContainEqual(
				expect.objectContaining({
					aborted: false,
					result: expect.objectContaining({ summary: "successful delayed compaction" }),
				}),
			);
			expect(
				harness.eventsOfType("message_start").filter((event) => clearedMessages.includes(event.message)),
			).toEqual([]);
			const journalMessages = harness.sessionManager
				.getEntries()
				.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
			expect(journalMessages.filter((message) => clearedTexts.includes(getMessageText(message)))).toEqual([]);
			expect(resumedRequest.filter((message) => clearedTexts.includes(getMessageText(message)))).toEqual([]);
			expect(JSON.stringify(resumedRequest)).not.toContain(images[0].data);
			expect(resumedRequest.map(getMessageText).filter((text) => laterTexts.includes(text))).toEqual(laterTexts);
			expect(journalMessages.map(getMessageText).filter((text) => laterTexts.includes(text))).toEqual(laterTexts);
			expect(harness.faux.state.callCount).toBe(3);
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			expect(harness.session.pendingMessageCount).toBe(0);

			// Only an explicit submission now delivers the restored editor input.
			harness.appendResponses([
				(context) => {
					resumedRequest = structuredClone(context.messages);
					return fauxAssistantMessage("handled restored input");
				},
			]);
			await harness.session.prompt(restoredEditorText, { images });
			expect(resumedRequest.filter((message) => getMessageText(message) === restoredEditorText)).toHaveLength(1);
			expect(harness.faux.state.callCount).toBe(4);

			// continue() selects its initial prompts before awaited agent_start listeners.
			const continueText = "clear assistant-tail continuation";
			await harness.session[queue](continueText, images);
			let markContinueStarted = () => {};
			const continueStarted = new Promise<void>((resolve) => {
				markContinueStarted = resolve;
			});
			let releaseContinue = () => {};
			const continueReleased = new Promise<void>((resolve) => {
				releaseContinue = resolve;
			});
			const unsubscribe = harness.session.agent.subscribe(async (event) => {
				if (event.type === "agent_start") {
					markContinueStarted();
					await continueReleased;
				}
			});
			const continuation = harness.session.agent.continue();
			try {
				await continueStarted;
				const restored = harness.session.clearQueue();
				expect([...restored.steering, ...restored.followUp]).toEqual([continueText]);
			} finally {
				releaseContinue();
				await continuation;
				unsubscribe();
			}
			expect(
				harness.eventsOfType("message_start").some((event) => getMessageText(event.message) === continueText),
			).toBe(false);
			expect(
				harness.sessionManager
					.getEntries()
					.some((entry) => entry.type === "message" && getMessageText(entry.message) === continueText),
			).toBe(false);
			expect(harness.faux.state.callCount).toBe(4);
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			expect(harness.session.isIdle).toBe(true);
		},
	);

	it("does not compact after a terminating tool result", async () => {
		const terminatingTool: AgentTool = {
			name: "terminate_with_large_result",
			label: "Terminate with large result",
			description: "Returns enough content to cross the compaction threshold, then terminates",
			parameters: Type.Object({}),
			execute: async () => ({
				content: [{ type: "text", text: `large-tool-result:${"x".repeat(6800)}` }],
				details: {},
				terminate: true,
			}),
		};
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 2600, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 400, keepRecentTokens: 1750 } },
			tools: [terminatingTool],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "unexpected compaction",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage(`old-history:${"a".repeat(800)}`),
			fauxAssistantMessage(`recent-history:${"b".repeat(800)}`),
			fauxAssistantMessage(fauxToolCall("terminate_with_large_result", {}), { stopReason: "toolUse" }),
		]);

		await harness.session.prompt("seed old history");
		await harness.session.prompt("seed recent history");
		await harness.session.prompt("run the terminating tool");

		expect(harness.eventsOfType("compaction_start")).toEqual([]);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("does not compact when a length stop reaches the desired output limit", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("x".repeat(400), { stopReason: "length" })]);

		await harness.session.prompt("hello");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("compaction_start")).toHaveLength(0);
	});

	it("stops after one compact-and-retry when a second response is also truncated", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 1_000_000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			() => fauxAssistantMessage("x".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
			() => fauxAssistantMessage("y".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
		]);

		await harness.session.prompt("x".repeat(5000));

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("compaction_start").filter((event) => event.reason === "overflow")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toBe(
			"Truncated response recovery failed after one compact-and-retry attempt.",
		);
	});

	it("keeps overflow wording when a repeated length stop fills the context window", async () => {
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 100, maxTokens: 100 }],
		});
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const lengthOverflowMessage = createAssistant(harness, {
			stopReason: "length",
			totalTokens: 100,
			timestamp: Date.now(),
		});
		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await sessionInternals._checkCompaction(lengthOverflowMessage);
		await sessionInternals._checkCompaction({ ...lengthOverflowMessage, timestamp: Date.now() + 1 });

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(1);
		expect(compactionErrors).toContain(
			"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		);
	});

	it("cancels in-progress manual compaction while preserving prior history and recording receipts", async () => {
		const { harness, compactionStarted } = await createAbortableCompactionHarness(true);
		harnesses.push(harness);
		const manager = harness.sessionManager;
		const file = manager.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		const beforeBytes = readFileSync(file);
		const header = structuredClone(manager.getHeader());
		const entries = structuredClone(manager.getEntries());
		const revision = manager.revision();
		const messages = structuredClone(harness.session.messages);
		const leaf = manager.getLeafId();
		const originalId = manager.getSessionId();

		const compactPromise = harness.session.compact();
		const compactExpectation = expect(compactPromise).rejects.toThrow("Compaction cancelled");
		await compactionStarted;
		expect(readFileSync(file)).toEqual(beforeBytes);
		expect(manager.getEntries()).toEqual(entries);
		expect(manager.revision()).toBe(revision);
		harness.session.abortCompaction();
		await compactExpectation;

		const currentBytes = readFileSync(file);
		const currentEntries = manager.getEntries();
		expect(currentBytes.subarray(0, beforeBytes.length)).toEqual(beforeBytes);
		expect(currentEntries.slice(0, entries.length)).toEqual(entries);
		const suffix = currentEntries.slice(entries.length);
		expect(suffix).toHaveLength(2);
		const [outcomeEntry, queueEntry] = suffix;
		if (outcomeEntry?.type !== "custom" || queueEntry?.type !== "custom") {
			throw new Error("missing compaction outcome and queue entries");
		}
		expect(outcomeEntry).toEqual({
			type: "custom",
			id: expect.any(String),
			parentId: leaf,
			timestamp: expect.any(String),
			customType: "pi.compaction-outcome",
			data: {
				version: 1,
				reason: "manual",
				outcome: "aborted",
				observedAt: expect.any(Number),
				queued: { steer: 0, followUp: 0 },
				held: { steer: 0, followUp: 0 },
			},
		});
		expect(queueEntry).toEqual({
			type: "custom",
			id: expect.any(String),
			parentId: outcomeEntry.id,
			timestamp: expect.any(String),
			customType: "pi.compaction-queue",
			data: {
				version: 1,
				outcomeId: outcomeEntry.id,
				phase: "idle",
				queued: { steer: 0, followUp: 0 },
				pendingSince: null,
			},
		});
		expect(manager.revision()).toBeGreaterThan(revision);
		expect(manager.getHeader()).toEqual(header);
		expect(manager.getLeafId()).toBe(queueEntry.id);
		expect(manager.getSessionId()).toBe(originalId);
		expect(manager.getSessionFile()).toBe(file);
		expect(harness.session.sessionManager).toBe(manager);
		expect(harness.session.messages).toEqual(messages);
		expect(harness.faux.state.callCount).toBe(0);
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end")[0]).toMatchObject({
			result: undefined,
			aborted: true,
			willRetry: false,
		});
		expect(harness.session.isIdle).toBe(true);
	});

	// Regression test for #8920.
	it("aborts an in-progress manual compaction and waits until the session is idle", async () => {
		const { harness, compactionStarted } = await createAbortableCompactionHarness();
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("continued")]);

		const compactPromise = harness.session.compact();
		const compactExpectation = expect(compactPromise).rejects.toThrow("Compaction cancelled");
		await compactionStarted;
		await harness.session.abort();
		await compactExpectation;

		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "manual",
			aborted: true,
		});
		expect(harness.session.isCompacting).toBe(false);
		expect(harness.session.isIdle).toBe(true);

		await expect(harness.session.prompt("next prompt")).resolves.toBeUndefined();
		expect(harness.session.getLastAssistantText()).toBe("continued");
	});

	it("resumes after threshold compaction when only agent-level queued messages exist", async () => {
		vi.useFakeTimers();
		const harness = await createHarness({
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "auto compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		harness.session.agent.followUp({
			role: "custom",
			customType: "test",
			content: [{ type: "text", text: "queued custom" }],
			display: false,
			timestamp: Date.now(),
		});

		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(sessionInternals._runAutoCompaction("threshold", false)).resolves.toBe(true);
	});

	it("does not retry overflow recovery more than once", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const overflowMessage = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "prompt is too long",
			timestamp: Date.now(),
		});
		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);
		const compactionErrors: string[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "compaction_end" && event.errorMessage) {
				compactionErrors.push(event.errorMessage);
			}
		});

		await sessionInternals._checkCompaction(overflowMessage);
		await sessionInternals._checkCompaction({ ...overflowMessage, timestamp: Date.now() + 1 });

		expect(runAutoCompactionSpy).toHaveBeenCalledTimes(1);
		expect(compactionErrors).toContain(
			"Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model.",
		);
	});

	it("compacts successful overflow responses without retrying", async () => {
		const harness = await createHarness({
			settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 0 } },
			// #2742: a valid input can still produce provider-reported silent overflow.
			models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 100 }],
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "successful overflow compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);
		seedCompactableSession(harness);
		const completed = harness.session.messages.at(-1) as AssistantMessage;
		completed.usage = createUsage(10_001);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;

		await expect(sessionInternals._checkCompaction(completed)).resolves.toBe(false);

		const compactionEnd = harness.eventsOfType("compaction_end").at(-1);
		expect(compactionEnd).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: false,
		});
		expect(harness.faux.state.callCount).toBe(0);
	});

	// Regression test for #334.
	it("compacts and retries provider-reported overflow after pre-prepare edits", async () => {
		let largeResultEntryId = "";
		const preparationEvents: SessionBeforePrepareCompactEvent[] = [];
		const harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 10_000, maxTokens: 100 }],
			settings: { compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 1 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_prepare_compact", (event) => {
						preparationEvents.push(event);
						return {
							entries: [
								{
									type: "context_edit",
									targetId: largeResultEntryId,
									replacement: { content: [{ type: "text", text: "[old result repaired]" }] },
								},
							],
						};
					});
					pi.on("session_before_compact", (event) => ({
						compaction: {
							summary: "edited context compacted",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
							details: {},
						},
					}));
				},
			],
		});
		harnesses.push(harness);

		const manager = harness.sessionManager;
		const now = Date.now() - 10_000;
		manager.appendMessage({ role: "user", content: [{ type: "text", text: "old request" }], timestamp: now });
		const toolCall = createAssistant(harness, { stopReason: "toolUse", totalTokens: 20, timestamp: now + 1 });
		const readCall = fauxToolCall("read", { path: "old.txt" });
		toolCall.content = [readCall];
		manager.appendMessage(toolCall);
		largeResultEntryId = manager.appendMessage({
			role: "toolResult",
			toolCallId: readCall.id,
			toolName: "read",
			content: [{ type: "text", text: `old-data ${"x".repeat(20_000)}` }],
			isError: false,
			timestamp: now + 2,
		});
		const previousAssistant = createAssistant(harness, { totalTokens: 20, timestamp: now + 3 });
		previousAssistant.content = [{ type: "text", text: "previous response" }];
		manager.appendMessage(previousAssistant);
		harness.session.agent.state.messages = manager.buildSessionProjection().messages;
		const contextWindow = harness.getModel().contextWindow;
		expect(
			manager.buildSessionProjection().messages.reduce((total, message) => total + estimateTokens(message), 0),
		).toBeLessThan(contextWindow);

		const overflow = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "provider reported context overflow",
		});
		overflow.recovery = { recovery: "context_length_exceeded", retryable: false };
		harness.setResponses([overflow, fauxAssistantMessage("prompt answered after compaction")]);

		await harness.session.prompt("answer this after compaction");
		await harness.session.agent.waitForIdle();

		expect(preparationEvents).toHaveLength(1);
		expect(preparationEvents[0]?.reason).toBe("overflow");
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "context_edit")).toHaveLength(2);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "overflow",
			aborted: false,
			willRetry: true,
		});
		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.session.getLastAssistantText()).toBe("prompt answered after compaction");
		expect(harness.getPendingResponseCount()).toBe(0);
	});

	it("ignores stale pre-compaction assistant usage on pre-prompt checks", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const staleTimestamp = Date.now() - 10_000;
		const staleAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 610_000,
			timestamp: staleTimestamp,
		});

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: staleTimestamp - 1000,
		});
		harness.sessionManager.appendMessage(staleAssistant);
		const firstKeptEntryId = harness.sessionManager.getEntries()[0]!.id;
		harness.sessionManager.appendCompaction(
			"summary",
			firstKeptEntryId,
			staleAssistant.usage.totalTokens,
			undefined,
			false,
		);
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "after compaction" }],
			timestamp: Date.now(),
		});

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(staleAssistant, false);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("triggers threshold compaction for error messages using the last successful usage", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const successfulAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 190_000,
			timestamp: Date.now(),
		});
		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now() + 1000,
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() - 1000 },
			successfulAssistant,
			{ role: "user", content: [{ type: "text", text: "retry" }], timestamp: Date.now() + 500 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).toHaveBeenCalledWith("threshold", false);
	});

	it("does not trigger threshold compaction for error messages when no prior usage exists", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() - 1000 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	it("does not trigger threshold compaction when only kept pre-compaction usage exists", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
		const preCompactionTimestamp = Date.now() - 10_000;
		const keptAssistant = createAssistant(harness, {
			stopReason: "stop",
			totalTokens: 190_000,
			timestamp: preCompactionTimestamp,
		});

		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "before compaction" }],
			timestamp: preCompactionTimestamp - 1000,
		});
		harness.sessionManager.appendMessage(keptAssistant);
		const firstKeptEntryId = harness.sessionManager.getEntries()[0]!.id;
		harness.sessionManager.appendCompaction(
			"summary",
			firstKeptEntryId,
			keptAssistant.usage.totalTokens,
			undefined,
			false,
		);

		const errorAssistant = createAssistant(harness, {
			stopReason: "error",
			errorMessage: "529 overloaded",
			timestamp: Date.now(),
		});
		harness.session.agent.state.messages = [
			{ role: "user", content: [{ type: "text", text: "kept user" }], timestamp: preCompactionTimestamp - 1000 },
			keptAssistant,
			{ role: "user", content: [{ type: "text", text: "new prompt" }], timestamp: Date.now() - 500 },
			errorAssistant,
		];

		const runAutoCompactionSpy = vi.spyOn(sessionInternals, "_runAutoCompaction").mockResolvedValue(false);

		await sessionInternals._checkCompaction(errorAssistant);

		expect(runAutoCompactionSpy).not.toHaveBeenCalled();
	});

	// Regression test for #17478.
	it.each(["manual", "automatic"] as const)(
		"allows two built-in compaction retries with exponential backoff (%s)",
		async (mode) => {
			const harness = await createHarness({
				settings: { retry: { enabled: false } },
			});
			harnesses.push(harness);
			seedCompactableSession(harness);
			const error = fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" });
			harness.setResponses([
				error,
				error,
				fauxAssistantMessage("recovered summary"),
				fauxAssistantMessage("unexpected fourth summary call"),
			]);
			const sessionInternals = harness.session as unknown as SessionWithCompactionInternals;
			vi.useFakeTimers();
			const operation =
				mode === "manual" ? harness.session.compact() : sessionInternals._runAutoCompaction("threshold", false);

			try {
				await vi.advanceTimersByTimeAsync(2000);
				expect(harness.faux.state.callCount).toBe(2);
				expect(harness.eventsOfType("summarization_retry_scheduled")).toMatchObject([
					{ attempt: 1, maxAttempts: 2, delayMs: 2000 },
					{ attempt: 2, maxAttempts: 2, delayMs: 4000 },
				]);
				await vi.advanceTimersByTimeAsync(3999);
				expect(harness.faux.state.callCount).toBe(2);
				await vi.advanceTimersByTimeAsync(1);
				await operation;

				expect(harness.faux.state.callCount).toBe(3);
				expect(harness.getPendingResponseCount()).toBe(1);
				expect(harness.eventsOfType("summarization_retry_finished")).toHaveLength(1);
			} finally {
				harness.session.abortCompaction();
			}
		},
	);

	// Regression test for #17478.
	it("shares the two-retry allowance across history and turn-prefix summaries", async () => {
		const harness = await createHarness({
			settings: { retry: { enabled: false } },
		});
		harnesses.push(harness);
		seedCompactableSession(harness);
		harness.sessionManager.appendMessage({ role: "user", content: "split turn", timestamp: Date.now() - 200 });
		const retainedAssistant = createAssistant(harness, { stopReason: "stop", timestamp: Date.now() - 100 });
		retainedAssistant.content = [{ type: "text", text: "retained assistant response" }];
		harness.sessionManager.appendMessage(retainedAssistant);
		harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
		const error = fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" });
		harness.setResponses([
			error,
			fauxAssistantMessage("history summary"),
			error,
			error,
			fauxAssistantMessage("must not exceed the shared retry allowance"),
		]);
		vi.useFakeTimers();
		const compaction = expect(harness.session.compact()).rejects.toThrow("terminated");
		await vi.advanceTimersByTimeAsync(4000);
		await compaction;

		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "compaction")).toEqual([]);
		expect(harness.eventsOfType("summarization_retry_scheduled")).toMatchObject([
			{ attempt: 1, maxAttempts: 2, delayMs: 2000 },
			{ attempt: 1, maxAttempts: 1, delayMs: 2000 },
		]);
		expect(harness.eventsOfType("summarization_retry_finished")).toHaveLength(2);
	});

	// Regression test for #17478.
	it.each(["provider abort", "length stop", "quota exhaustion"] as const)(
		"does not retry a terminal summary response: %s",
		async (failure) => {
			const harness = await createHarness();
			harnesses.push(harness);
			seedCompactableSession(harness);
			const response =
				failure === "provider abort"
					? fauxAssistantMessage("", { stopReason: "aborted" })
					: failure === "length stop"
						? fauxAssistantMessage("incomplete summary", { stopReason: "length" })
						: fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota" });
			harness.setResponses([response, fauxAssistantMessage("must not be requested")]);

			await expect(harness.session.compact()).rejects.toThrow();

			expect(harness.faux.state.callCount).toBe(1);
			expect(harness.eventsOfType("summarization_retry_scheduled")).toEqual([]);
		},
	);

	// Regression test for #17478.
	it("cancels a summarization retry during backoff", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		seedCompactableSession(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" }),
			fauxAssistantMessage("must not be retried after cancellation"),
		]);
		let unsubscribe = () => {};
		const retryScheduled = new Promise<void>((resolve) => {
			unsubscribe = harness.session.subscribe((event) => {
				if (event.type !== "summarization_retry_scheduled") return;
				unsubscribe();
				resolve();
			});
		});
		vi.useFakeTimers();
		const compaction = harness.session.compact();
		try {
			await retryScheduled;
			harness.session.abortCompaction();
			await expect(compaction).rejects.toThrow("Compaction cancelled");

			expect(harness.faux.state.callCount).toBe(1);
			expect(harness.eventsOfType("summarization_retry_finished")).toHaveLength(1);
			expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({ aborted: true });
		} finally {
			unsubscribe();
			harness.session.abortCompaction();
		}
	});

	// Regression test for #17478: history, prefix, retry, and backoff share the primary phase budget.
	it.each(["manual", "pre-prompt"] as const)(
		"shares the primary deadline across %s compaction stages",
		async (mode) => {
			for (const phase of ["history", "prefix", "retry", "backoff"] as const) {
				const harness = await createHarness({
					models: [
						{ id: "faux-1", contextWindow: 1000, maxTokens: 100 },
						{ id: "faux-fallback", contextWindow: 1000, maxTokens: 100 },
					],
					settings: {
						compaction: {
							enabled: true,
							keepRecentTokens: 1,
							reserveTokens: 100,
							fallbackModel: "faux/faux-fallback",
							primaryTimeoutMs: 300000,
							fallbackTimeoutMs: 240000,
						},
						retry: { enabled: true, maxRetries: 5, baseDelayMs: 30_000 },
					},
				});
				harnesses.push(harness);
				seedCompactableSession(harness);
				harness.sessionManager.appendMessage({ role: "user", content: "split turn", timestamp: Date.now() - 200 });
				harness.sessionManager.appendMessage({
					...createAssistant(harness, { totalTokens: 1001, timestamp: Date.now() - 100 }),
					content: [{ type: "text", text: "retained assistant response" }],
				});
				harness.session.agent.state.messages = harness.sessionManager.buildSessionContext().messages;
				const before = structuredClone(harness.sessionManager.getEntries());
				const signals: (AbortSignal | undefined)[] = [];
				const requestModels: string[] = [];
				let releaseLate = (_message: AssistantMessage) => {};
				const late = new Promise<AssistantMessage>((resolve) => {
					releaseLate = resolve;
				});
				let releaseFirst = () => {};
				let firstTimer: ReturnType<typeof setTimeout> | undefined;
				const step = (
					_context: TranscriptContext,
					options: SimpleStreamOptions | undefined,
					_state: FauxProviderState,
					requestModel: Model<string>,
				) => {
					signals.push(options?.signal);
					requestModels.push(requestModel.id);
					if (requestModel.id !== "faux-1") return late;
					const primaryCalls = requestModels.filter((model) => model === "faux-1").length;
					if (primaryCalls === 1 && phase !== "history") {
						const response =
							phase === "prefix"
								? fauxAssistantMessage("history summary")
								: fauxAssistantMessage("", { stopReason: "error", errorMessage: "terminated" });
						const delay = phase === "prefix" ? 240_000 : phase === "backoff" ? 299_000 : 0;
						if (delay === 0) return response;
						return new Promise<AssistantMessage>((resolve) => {
							releaseFirst = () => resolve(response);
							firstTimer = setTimeout(releaseFirst, delay);
						});
					}
					// Intentionally ignores abort until released: timeout must reject late results.
					return late;
				};
				harness.setResponses([step, step, step]);
				vi.useFakeTimers();
				const operation =
					mode === "manual" ? harness.session.compact() : harness.session.prompt("pending after timeout");
				const outcome = operation.then(
					() => undefined,
					(error: unknown) => error,
				);
				try {
					await vi.advanceTimersByTimeAsync(299_999);
					const primaryCalls = phase === "prefix" || phase === "retry" ? 2 : 1;
					expect(requestModels).toEqual(Array(primaryCalls).fill("faux-1"));
					expect(signals).toHaveLength(primaryCalls);
					expect(signals.every((signal) => signal === signals[0])).toBe(true);
					expect(signals[0]?.aborted).toBe(false);
					expect(harness.session.isCompacting).toBe(true);
					const retryEvents = harness.eventsOfType("summarization_retry_scheduled");
					expect(retryEvents).toHaveLength(phase === "retry" || phase === "backoff" ? 1 : 0);
					if (retryEvents.length > 0) {
						expect(retryEvents[0]).toMatchObject({ attempt: 1, maxAttempts: 2, delayMs: 2000 });
					}

					await vi.advanceTimersByTimeAsync(1);
					expect(requestModels).toEqual([...Array(primaryCalls).fill("faux-1"), "faux-fallback"]);
					const primarySignal = signals[0];
					const fallbackSignal = signals[primaryCalls];
					expect(signals.slice(0, primaryCalls).every((signal) => signal === primarySignal)).toBe(true);
					expect(primarySignal?.aborted).toBe(true);
					expect(primarySignal?.reason).toMatchObject({
						name: "TimeoutError",
						message: "Primary compaction exceeded its 300000ms deadline",
					});
					expect(fallbackSignal).not.toBe(primarySignal);
					expect(fallbackSignal?.aborted).toBe(false);
					expect(harness.eventsOfType("compaction_end")).toEqual([]);
					await vi.advanceTimersByTimeAsync(239_999);
					expect(fallbackSignal?.aborted).toBe(false);
					expect(harness.eventsOfType("compaction_end")).toEqual([]);
					await vi.advanceTimersByTimeAsync(1);
					const terminalError = await outcome;
					const stageFailure =
						"Primary compaction failed: Primary compaction exceeded its 300000ms deadline; fallback compaction failed: Fallback compaction exceeded its 240000ms deadline";
					expect(terminalError).toBeInstanceOf(Error);
					if (mode === "manual") {
						if (!(terminalError instanceof AggregateError)) {
							throw new Error("Manual compaction should expose the primary and fallback failures");
						}
						expect(terminalError.message).toBe(stageFailure);
					}
					expect(fallbackSignal?.aborted).toBe(true);
					expect(fallbackSignal?.reason).toMatchObject({
						name: "TimeoutError",
						message: "Fallback compaction exceeded its 240000ms deadline",
					});
					expect(harness.session.isIdle).toBe(true);
					expect(harness.sessionManager.getEntries()).toEqual(before);
					expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
					expect(harness.eventsOfType("compaction_end")[0]).toMatchObject({
						result: undefined,
						aborted: false,
						errorMessage: expect.stringContaining(stageFailure),
					});
					if (mode === "pre-prompt") {
						expect(harness.session.getSteeringMessages()).toEqual(["pending after timeout"]);
					}
					releaseLate(fauxAssistantMessage("late summary must not be persisted"));
					await vi.advanceTimersByTimeAsync(60_000);
					expect(harness.faux.state.callCount).toBe(primaryCalls + 1);
					expect(harness.sessionManager.getEntries()).toEqual(before);
					expect(harness.eventsOfType("summarization_retry_finished")).toHaveLength(
						phase === "retry" || phase === "backoff" ? 1 : 0,
					);
				} finally {
					harness.session.abortCompaction();
					clearTimeout(firstTimer);
					releaseFirst();
					releaseLate(fauxAssistantMessage("fixture cleanup"));
					await outcome;
					await vi.advanceTimersByTimeAsync(0);
					vi.useRealTimers();
				}
			}
		},
	);

	it("does not trigger threshold compaction below the threshold or when disabled", async () => {
		const belowThresholdHarness = await createHarness({
			settings: { compaction: { enabled: true, reserveTokens: 1000 } },
			models: [{ id: "faux-1", contextWindow: 200_000 }],
		});
		harnesses.push(belowThresholdHarness);
		const disabledHarness = await createHarness({ settings: { compaction: { enabled: false } } });
		harnesses.push(disabledHarness);

		const belowThresholdInternals = belowThresholdHarness.session as unknown as SessionWithCompactionInternals;
		const disabledInternals = disabledHarness.session as unknown as SessionWithCompactionInternals;
		const belowThresholdSpy = vi.spyOn(belowThresholdInternals, "_runAutoCompaction").mockResolvedValue(false);
		const disabledSpy = vi.spyOn(disabledInternals, "_runAutoCompaction").mockResolvedValue(false);

		await belowThresholdInternals._checkCompaction(
			createAssistant(belowThresholdHarness, { stopReason: "stop", totalTokens: 1_000, timestamp: Date.now() }),
		);
		await disabledInternals._checkCompaction(
			createAssistant(disabledHarness, { stopReason: "stop", totalTokens: 1_000_000, timestamp: Date.now() }),
		);

		expect(belowThresholdSpy).not.toHaveBeenCalled();
		expect(disabledSpy).not.toHaveBeenCalled();
	});
});

import { hostname, userInfo } from "node:os";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { UNSENT_INPUT_TYPE } from "../../../src/core/unsent-input.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const channel = "pi:native-overflow-eligible:v1";
const marker = "Tool result omitted from model context";

function overflow() {
	const message = fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
	message.recovery = { recovery: "context_length_exceeded", retryable: false };
	return message;
}

// Generic context edits used to erase tool evidence before the native compactor saw it.
describe("native tool-group compaction eligibility", () => {
	let harness: Harness;
	afterEach(async () => {
		await harness?.cleanup();
	});

	it.each([
		["overflow", "claim"],
		["overflow", "none"],
		["overflow", "decline"],
		["overflow", "late"],
		["overflow", "throw"],
		["overflow", "claim then throw"],
		["overflow", "claim then reject"],
		["overflow", "unsubscribed"],
		["overflow", "independent claim"],
		["threshold", "claim"],
		["threshold", "none"],
		["manual", "claim"],
		["manual", "none"],
	] as const)("%s with %s", async (reason, mode) => {
		// The provider rejects a fitting result, below the proactive cap. Threshold and manual
		// instead have a result larger than the cap but smaller than the model window in tokens.
		const evidence = `evidence:${"x".repeat(reason === "overflow" ? 2048 : 44_000)}`;
		const calls: string[] = [];
		const queries: unknown[] = [];
		const errors: string[] = [];
		const plans: string[][] = [];
		const requests: string[][] = [];
		harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 32_000, maxTokens: 100 }],
			settings: {
				compaction: { keepRecentTokens: 1, reserveTokens: reason === "threshold" ? 22_000 : 0 },
				retry: { enabled: false },
			},
			tools: ["evidence", "sibling"].map((name) => ({
				name,
				label: name,
				description: "Read evidence",
				parameters: Type.Object({}),
				async execute() {
					calls.push(name);
					return {
						content: [{ type: "text", text: name === "evidence" ? evidence : "sibling result" }],
						details: {},
					};
				},
			})),
			extensionFactories: [
				(pi) => {
					if (mode !== "none") {
						const unsubscribe = pi.events.on(channel, (data) => {
							queries.push(data);
							const { claim } = data as { claim(): void };
							if (mode === "decline") return;
							if (mode === "late") return queueMicrotask(claim);
							if (mode === "throw") throw new Error("declined");
							claim();
							if (mode === "claim then throw") throw new Error("failed claim");
							if (mode === "claim then reject") return Promise.reject(new Error("rejected claim"));
						});
						if (mode === "unsubscribed") unsubscribe();
						if (mode === "independent claim") {
							pi.events.on(channel, () => {
								throw new Error("other listener failed");
							});
						}
					}
					// Keep a small tail after the group so the checkpoint actually summarizes the
					// tools instead of retaining the oversized group and triggering another threshold.
					pi.on("turn_end", ({ toolResults }) => {
						if (!toolResults.length) return;
						return {
							entries: [{ type: "custom_message", customType: "next", content: "Continue", display: false }],
						};
					});
					pi.on("session_before_compact", (event, ctx) => {
						const { messages } = ctx.sessionManager.buildSessionProjection();
						plans.push([event.reason, ...messages.filter((m) => m.role === "toolResult").map(getMessageText)]);
						return {
							compaction: {
								summary: "checkpoint",
								firstKeptEntryId: event.preparation.firstKeptEntryId,
								tokensBefore: event.preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		harness.session.extensionRunner.onError((error) => errors.push(error.event));
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("evidence", {}), fauxToolCall("sibling", {})], { stopReason: "toolUse" }),
			(context) => {
				requests.push(context.messages.filter((m) => m.role === "toolResult").map(getMessageText));
				return reason === "overflow" ? overflow() : fauxAssistantMessage("done");
			},
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("Read both results and answer.");
		if (reason === "manual") await harness.session.compact();

		const claimed = mode === "claim" || mode === "independent claim";
		const entries = harness.sessionManager.getEntries();
		const edits = entries.filter((entry) => entry.type === "context_edit");
		const toolEdits = edits.filter((entry) => entry.replacement !== null);
		expect(toolEdits.map((entry) => getMessageText(entry.replacement))).toEqual(
			claimed ? [] : [expect.stringContaining(marker)],
		);
		expect(calls.sort()).toEqual(["evidence", "sibling"]);
		expect(harness.faux.state.callCount).toBe(reason === "overflow" ? 3 : 2);
		if (reason === "overflow") {
			expect(requests).toEqual([[evidence, "sibling result"]]);
			const failed = entries.find(
				(e) => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "error",
			);
			expect(failed).toBeDefined();
			expect(edits.filter((edit) => edit.replacement === null).map((edit) => edit.targetId)).toEqual([failed?.id]);
		}
		if (claimed) expect(plans).toEqual([[reason, evidence, "sibling result"]]);
		if (mode === "none" || mode === "unsubscribed") expect(queries).toEqual([]);
		else {
			expect(queries).toHaveLength(1);
			expect(queries[0]).toEqual({
				model: harness.getModel(),
				signal: expect.any(AbortSignal),
				reason,
				claim: expect.any(Function),
			});
		}
		if (["throw", "claim then throw", "claim then reject", "independent claim"].includes(mode)) {
			expect(errors).toEqual([`events:${channel}`]);
		}
	});

	it("still omits a failed assistant and its matching failed result when claimed", async () => {
		let claimed = false;
		harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 32_000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 } },
			extensionFactories: [
				(pi) => {
					pi.events.on(channel, (data) => {
						(data as { claim(): void }).claim();
						claimed = true;
					});
				},
			],
		});
		// #11227: resume after a truncated tool call, before any later assistant response.
		const manager = harness.sessionManager;
		const model = harness.getModel();
		manager.appendMessage({ role: "user", content: "Read the evidence.", timestamp: Date.now() });
		const assistant = manager.appendMessage({
			...fauxAssistantMessage(fauxToolCall("read", {}, { id: "incomplete" }), { stopReason: "length" }),
			provider: model.provider,
			model: model.id,
			api: model.api,
		});
		const result = manager.appendMessage({
			role: "toolResult",
			toolCallId: "incomplete",
			toolName: "read",
			isError: true,
			content: [{ type: "text", text: "Not executed: output token limit reached." }],
			timestamp: Date.now(),
		});
		harness.session.refreshContext();
		harness.setResponses([fauxAssistantMessage("summary"), fauxAssistantMessage("answered")]);
		await harness.session.prompt("Continue.");
		const omissions = manager
			.getBranch()
			.flatMap((entry) => (entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : []));
		expect(omissions).toEqual([assistant, result]);
		expect(claimed).toBe(true);
	});

	it("still repairs the recovered user on provider overflow with a native claim", async () => {
		const sessionManager = SessionManager.inMemory();
		const content = "saved input ".repeat(200);
		const outbox = sessionManager.appendCustomEntry(UNSENT_INPUT_TYPE, {
			origin: { sessionId: sessionManager.getSessionId(), host: hostname(), uid: userInfo().uid },
			mode: "steer",
			message: { role: "user", content, timestamp: Date.now() },
		});
		let claimed = false;
		harness = await createHarness({
			sessionManager,
			extensionFactories: [
				(pi) => {
					pi.events.on(channel, (data) => {
						(data as { claim(): void }).claim();
						claimed = true;
					});
				},
			],
		});
		harness.setResponses([overflow(), fauxAssistantMessage("answered")]);
		await harness.session.resumeUnsentInputs();
		const entries = sessionManager.getBranch();
		const delivered = entries.filter((entry) => entry.unsentInputId === outbox);
		expect(delivered).toHaveLength(1);
		const edits = entries.filter((entry) => entry.type === "context_edit");
		const repair = edits.find((edit) => edit.targetId === delivered[0].id);
		expect(getMessageText(repair?.replacement)).toContain("Saved user input omitted");
		expect(harness.session.getLastAssistantText()).toBe("answered");
		expect(claimed).toBe(true);
	});
});

import { createServer } from "node:http";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../../ai/src/api/anthropic-messages.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { estimateProjectedContextTokens, estimateTokens } from "../src/core/compaction/compaction.ts";
import { type SessionEntry, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

const contextWindow = 10_000;
const reserveTokens = 1000;
// The local estimate is chars/4. The provider counts this dense content at 2.4 chars per token.
const defaultCharsPerToken = 2.4;
const summaryText = "CHECKPOINT_OF_DENSE_HISTORY";
const answerText = "ANSWERED_AFTER_COMPACTION";
const cleanups: Array<() => void | Promise<void>> = [];

type Exchange = { kind: "summary" | "turn"; status: number; tokens: number };
type WireBlock = { type: string; text?: string; input?: unknown; content?: string | WireBlock[] };
type WireBody = { system?: string | WireBlock[]; messages: { content: string | WireBlock[] }[] };

/** The text the provider counts: text blocks, tool inputs and tool results. */
function wireChars(content: string | WireBlock[] | undefined): number {
	if (content === undefined) return 0;
	if (typeof content === "string") return content.length;
	return content.reduce(
		(sum, block) =>
			sum +
			(block.text?.length ?? 0) +
			(block.input === undefined ? 0 : JSON.stringify(block.input).length) +
			wireChars(block.content),
		0,
	);
}

/** A streamed answer that reports the provider's own count of the request as its input usage. */
function sse(answer: string, inputTokens: number): string {
	const usage = {
		input_tokens: inputTokens,
		output_tokens: 5,
		cache_read_input_tokens: 0,
		cache_creation_input_tokens: 0,
	};
	const events = [
		{ type: "message_start", message: { id: "msg_local", usage: { ...usage, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: answer } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage },
		{ type: "message_stop" },
	];
	return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

/**
 * Real TCP/HTTP/SSE through the Anthropic SDK and the Messages adapter. Like the live provider, it
 * counts every request itself and refuses one over the window with its own count.
 */
async function localAnthropic(providerCharsPerToken = defaultCharsPerToken) {
	const fixture = { baseUrl: "", exchanges: [] as Exchange[], errors: [] as string[] };
	const server = createServer((request, response) => {
		void (async () => {
			if (request.method !== "POST" || request.url?.split("?")[0] !== "/v1/messages") {
				throw new Error(`Unexpected local request: ${request.method} ${request.url}`);
			}
			let raw = "";
			for await (const chunk of request) raw += chunk;
			const body = JSON.parse(raw) as WireBody;
			const kind = JSON.stringify(body.system ?? "").includes("context summarization assistant")
				? "summary"
				: "turn";
			const chars =
				wireChars(body.system) + body.messages.reduce((sum, message) => sum + wireChars(message.content), 0);
			const tokens = Math.ceil(chars / providerCharsPerToken);
			if (tokens > contextWindow) {
				fixture.exchanges.push({ kind, status: 400, tokens });
				response.writeHead(400, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						type: "error",
						error: {
							type: "invalid_request_error",
							message: `prompt is too long: ${tokens} tokens > ${contextWindow} maximum`,
						},
					}),
				);
				return;
			}
			fixture.exchanges.push({ kind, status: 200, tokens });
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			response.end(sse(kind === "summary" ? summaryText : answerText, tokens));
		})().catch((error: unknown) => {
			fixture.errors.push(String(error));
			response.destroy(error instanceof Error ? error : new Error(String(error)));
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing local server address");
	fixture.baseUrl = `http://127.0.0.1:${address.port}`;
	cleanups.push(
		() =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
				server.closeAllConnections();
			}),
	);
	return fixture;
}

/**
 * A session whose history of `turns` dense exchanges, each with a tool result of `resultChars`, ends
 * with `lastUsage` provider input tokens.
 */
async function denseSession(
	baseUrl: string,
	turns: number,
	keepRecentTokens: number,
	lastUsage = 0,
	resultChars = 3200,
) {
	const model: Model<"anthropic-messages"> = {
		id: "local-overflow-probe",
		name: "Local overflow probe",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens: 1024,
	};
	// Every request of this session (turns and summaries) goes to this one model.
	const streamFn: StreamFn = (_requested, context, options) =>
		streamAnthropic(model, context, {
			...options,
			apiKey: "local-fixture-key",
			env: {},
			maxRetries: 0,
		});
	const auth = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "local-fixture-key" } });
	const registry = await createInMemoryModelRegistry(auth);
	registry.registerProvider(model.provider, { baseUrl, api: model.api, apiKey: "local-fixture-key", models: [model] });
	const manager = SessionManager.inMemory();
	const settings = SettingsManager.inMemory({
		compaction: { enabled: true, keepRecentTokens, reserveTokens },
		retry: { enabled: false },
	});
	const session = new AgentSession({
		agent: new Agent({ streamFn, initialState: { model, systemPrompt: "Local probe", tools: [] } }),
		sessionManager: manager,
		settingsManager: settings,
		cwd: process.cwd(),
		modelRuntime: getModelRuntime(registry),
		resourceLoader: createTestResourceLoader(),
	});
	const now = Date.now() - 100_000;
	const userIds: string[] = [];
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	const reply = { api: model.api, provider: model.provider, model: model.id };
	for (let turn = 0; turn < turns; turn++) {
		const at = now + turn * 4;
		userIds.push(manager.appendMessage({ role: "user", content: `task ${turn}`, timestamp: at }));
		const call = { type: "toolCall" as const, id: `call_${turn}`, name: "read", arguments: { path: `file-${turn}` } };
		manager.appendMessage({
			role: "assistant",
			content: [call],
			...reply,
			stopReason: "toolUse",
			usage: { ...zero, cost },
			timestamp: at + 1,
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: "x".repeat(resultChars) }],
			isError: false,
			timestamp: at + 2,
		});
		const input = turn === turns - 1 ? lastUsage : 0;
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: `done ${turn}` }],
			...reply,
			stopReason: "stop",
			usage: { ...zero, input, totalTokens: input, cost },
			timestamp: at + 3,
		});
	}
	session.agent.state.messages = manager.buildSessionContext().messages;
	cleanups.push(() => session.dispose());
	return { session, manager, userIds };
}

function estimate(manager: SessionManager): number {
	return estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch()).tokens;
}

/** The index of the latest answer. */
function indexOfAnswer(entries: SessionEntry[]): number {
	return entries.findLastIndex(
		(entry) =>
			entry.type === "message" &&
			entry.message.role === "assistant" &&
			JSON.stringify(entry.message.content).includes(answerText),
	);
}

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

describe("provider-counted context over the real local Anthropic Messages boundary", () => {
	// Live fault: 'prompt is too long: 1,191,032 > 1,000,000'; the local estimate fit, so the one
	// recovery retried without a summary and the provider refused it again.
	it("compacts before the one overflow retry when the local estimate of the kept tail fits", async () => {
		const fixture = await localAnthropic();
		// The keep budget covers the whole estimated history, so the ordinary plan summarizes nothing.
		const { session, manager } = await denseSession(fixture.baseUrl, 9, 8000);
		expect(estimate(manager)).toBeLessThan(contextWindow - reserveTokens);

		await session.prompt("new request after dense history");

		expect(fixture.errors).toEqual([]);
		const entries = manager.getEntries();
		const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
		expect(compactionIndex).toBeGreaterThanOrEqual(0);
		// One refusal, the summary (one request per summarized part), then the accepted retry.
		expect(fixture.exchanges.map(({ kind, status }) => `${kind}:${status}`)).toEqual([
			"turn:400",
			...fixture.exchanges.slice(1, -1).map(() => "summary:200"),
			"turn:200",
		]);
		expect(fixture.exchanges.length).toBeGreaterThan(2);
		expect(fixture.exchanges[0].tokens).toBeGreaterThan(contextWindow);
		expect(session.getLastAssistantText()).toBe(answerText);
		expect(indexOfAnswer(entries)).toBeGreaterThan(compactionIndex);
	});

	// Review of #378: at the 2x calibration cap, a keep budget of half the calibrated total is the whole
	// unscaled history in the planner's units, so the re-plan stayed empty and the retry was refused again.
	it("summarizes before the overflow retry when calibrated usage hits the density cap", async () => {
		// 1.5 chars per token: the provider counts 2.67x the chars/4 estimate, beyond the 2x cap.
		const fixture = await localAnthropic(1.5);
		const { session, manager, userIds } = await denseSession(fixture.baseUrl, 8, 8000, 0, 1200);
		// The provider measures the history and reports its count as usage.
		await session.prompt("warm up");
		expect(fixture.exchanges).toEqual([{ kind: "turn", status: 200, tokens: expect.any(Number) }]);
		const measured = fixture.exchanges[0].tokens;
		expect(measured).toBeLessThan(contextWindow - reserveTokens);
		// A repair edit after the measured response: the estimate is now calibrated, at the 2x cap.
		manager.appendContextEdit(userIds[0], { content: [{ type: "text", text: "task 0 (edited)" }] });
		session.agent.state.messages = manager.buildSessionContext().messages;
		const charsOver4 = manager
			.buildSessionProjection()
			.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		expect(estimate(manager)).toBe(2 * charsOver4);
		expect(estimate(manager)).toBeLessThan(contextWindow - reserveTokens);
		fixture.exchanges.length = 0;

		// The new input takes the provider's count over the window. Omitting the largest tool result
		// does not bring it back under, so only a summary can.
		await session.prompt(`new request ${"y".repeat(7600)}`);

		expect(fixture.errors).toEqual([]);
		// One refusal, a real summary, then the accepted retry: no second refusal.
		expect(fixture.exchanges.map(({ kind, status }) => `${kind}:${status}`)).toEqual([
			"turn:400",
			...fixture.exchanges.slice(1, -1).map(() => "summary:200"),
			"turn:200",
		]);
		expect(fixture.exchanges.length).toBeGreaterThan(2);
		const entries = manager.getEntries();
		const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
		expect(compactionIndex).toBeGreaterThanOrEqual(0);
		const compaction = entries[compactionIndex];
		if (compaction.type !== "compaction") throw new Error("expected a compaction entry");
		expect(compaction.summary).toContain(summaryText);
		// The new input alone exceeds the keep budget, so the kept tail starts at it (or the context-only
		// entries just before it): every earlier message is summarized.
		const firstKeptIndex = entries.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
		const newInputIndex = entries.findLastIndex((entry) => entry.type === "message" && entry.message.role === "user");
		expect(firstKeptIndex).toBeGreaterThan(0);
		expect(firstKeptIndex).toBeLessThanOrEqual(newInputIndex);
		expect(entries.slice(firstKeptIndex, newInputIndex).every((entry) => entry.type !== "message")).toBe(true);
		expect(session.getLastAssistantText()).toBe(answerText);
		expect(indexOfAnswer(entries)).toBeGreaterThan(compactionIndex);
	});

	it("still compacts an ordinary history after an explicit overflow", async () => {
		const fixture = await localAnthropic();
		const { session, manager } = await denseSession(fixture.baseUrl, 9, 200);

		await session.prompt("new request after dense history");

		expect(fixture.errors).toEqual([]);
		// One refusal, the summary (one request per summarized part), then the accepted retry.
		expect(fixture.exchanges.map(({ kind, status }) => `${kind}:${status}`)).toEqual([
			"turn:400",
			...fixture.exchanges.slice(1, -1).map(() => "summary:200"),
			"turn:200",
		]);
		expect(fixture.exchanges.length).toBeGreaterThan(2);
		expect(session.getLastAssistantText()).toBe(answerText);
		expect(indexOfAnswer(manager.getEntries())).toBeGreaterThan(
			manager.getEntries().findIndex((entry) => entry.type === "compaction"),
		);
	});

	// Live: seats at 820-985k by provider usage never compacted at an ~872k threshold.
	it("compacts at threshold by provider usage when a context edit follows it and the estimate is under", async () => {
		const fixture = await localAnthropic();
		// 6 dense tool exchanges: the provider counts ~9.1k (over the 9k threshold), chars/4 gives ~5.5k.
		const providerTokens = 9300;
		const { session, manager, userIds } = await denseSession(fixture.baseUrl, 6, 200, providerTokens);
		expect(providerTokens).toBeGreaterThan(contextWindow - reserveTokens);
		expect(estimate(manager)).toBeGreaterThan(contextWindow - reserveTokens);
		// A repair edit after the measured response (as tool-result caps and omissions append them).
		manager.appendContextEdit(userIds[0], { content: [{ type: "text", text: "history 0 (edited)" }] });
		session.agent.state.messages = manager.buildSessionContext().messages;
		const charsOver4 = manager
			.buildSessionProjection()
			.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		expect(charsOver4).toBeLessThan(contextWindow - reserveTokens);

		await session.prompt("next request");

		expect(fixture.errors).toEqual([]);
		const entries = manager.getEntries();
		const compactionIndex = entries.findIndex((entry) => entry.type === "compaction");
		expect(compactionIndex).toBeGreaterThanOrEqual(0);
		// No refusal: the summary (one request per summarized part) precedes the only turn request.
		expect(fixture.exchanges.map(({ kind, status }) => `${kind}:${status}`)).toEqual([
			...fixture.exchanges.slice(0, -1).map(() => "summary:200"),
			"turn:200",
		]);
		expect(fixture.exchanges.length).toBeGreaterThan(1);
		expect(indexOfAnswer(entries)).toBeGreaterThan(compactionIndex);
	});
});

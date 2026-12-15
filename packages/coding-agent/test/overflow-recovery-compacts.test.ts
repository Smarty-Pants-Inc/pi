import { createServer } from "node:http";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../../ai/src/api/anthropic-messages.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import {
	estimateProjectedContextTokens,
	estimateProjectedMessagesTokens,
	estimateTokens,
} from "../src/core/compaction/compaction.ts";
import { convertToLlm } from "../src/core/messages.ts";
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
type WireBody = { system?: string | WireBlock[]; messages: { role: string; content: string | WireBlock[] }[] };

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
	const fixture = {
		baseUrl: "",
		exchanges: [] as Exchange[],
		errors: [] as string[],
		/** The turn requests the fixture answered, as sent. */
		answered: [] as WireBody[],
		/** The text of every summary answer. */
		summary: summaryText,
		/** Runs before the fixture answers a turn request, after it has counted it. */
		beforeTurn: undefined as (() => Promise<void>) | undefined,
	};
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
			if (kind === "turn") {
				fixture.answered.push(body);
				await fixture.beforeTurn?.();
			}
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			response.end(sse(kind === "summary" ? fixture.summary : answerText, tokens));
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
 * with `lastUsage` provider input tokens. Without `systemPrompt`, pi builds its default system prompt.
 */
async function denseSession(
	baseUrl: string,
	turns: number,
	keepRecentTokens: number,
	lastUsage = 0,
	resultChars = 3200,
	options: { systemPrompt?: string; reserveTokens?: number } = {},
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
		compaction: { enabled: true, keepRecentTokens, reserveTokens: options.reserveTokens ?? reserveTokens },
		retry: { enabled: false },
	});
	const session = new AgentSession({
		// The session's converter, as in sdk.ts: the Agent's default drops session roles such as compactionSummary.
		agent: new Agent({ streamFn, convertToLlm, initialState: { model, systemPrompt: "Local probe", tools: [] } }),
		sessionManager: manager,
		settingsManager: settings,
		cwd: process.cwd(),
		modelRuntime: getModelRuntime(registry),
		resourceLoader: { ...createTestResourceLoader(), getSystemPrompt: () => options.systemPrompt },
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

/** The calibrated estimate the compaction decisions use. */
function decisionEstimate(manager: SessionManager): number {
	return estimateProjectedContextTokens(manager.buildSessionProjection(), manager.getBranch(), { calibrate: true })
		.tokens;
}

/** Every text block of the user messages in a request, as sent. */
function userTextBlocks(body: WireBody | undefined): string[] {
	return (body?.messages ?? []).flatMap((message) =>
		message.role !== "user"
			? []
			: typeof message.content === "string"
				? [message.content]
				: message.content.flatMap((block) =>
						block.type === "text" && block.text !== undefined ? [block.text] : [],
					),
	);
}

/** Holds the next turn answer: `turn` settles once the fixture has it, `release` lets it answer. */
function holdNextTurn(fixture: Awaited<ReturnType<typeof localAnthropic>>) {
	let release = () => {};
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let turnReceived = () => {};
	const turn = new Promise<void>((resolve) => {
		turnReceived = resolve;
	});
	fixture.beforeTurn = async () => {
		fixture.beforeTurn = undefined;
		turnReceived();
		await released;
	};
	return { turn, release };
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
		// A repair edit after the measured response: the decision estimate is now calibrated, at the 2x cap.
		manager.appendContextEdit(userIds[0], { content: [{ type: "text", text: "task 0 (edited)" }] });
		session.agent.state.messages = manager.buildSessionContext().messages;
		const charsOver4 = manager
			.buildSessionProjection()
			.messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		expect(decisionEstimate(manager)).toBe(2 * charsOver4);
		expect(decisionEstimate(manager)).toBeLessThan(contextWindow - reserveTokens);
		// Reported usage stays plain.
		expect(estimate(manager)).toBe(charsOver4);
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

	// Review 3/5 of #378: the re-plan counted a large earlier checkpoint toward its keep budget. The
	// planner cannot cut that summary, so the budget covered all of the history it can cut, the re-plan
	// stayed empty, and the one retry went out unsummarized and was refused again.
	it("summarizes the history after a large earlier checkpoint before the overflow retry", async () => {
		const fixture = await localAnthropic(2.6);
		const { session, manager } = await denseSession(fixture.baseUrl, 4, 8000, 0, 1200);
		await session.prompt("warm up");
		expect(fixture.exchanges.map(({ kind, status }) => `${kind}:${status}`)).toEqual(["turn:200"]);
		fixture.exchanges.length = 0;
		// The earlier checkpoint summarized everything before the warm-up exchange, including the
		// system prompt entry. Its summary dwarfs the history after it, which is all the planner can cut.
		const warmUp = manager
			.getEntries()
			.findLast((entry) => entry.type === "message" && entry.message.role === "user");
		if (!warmUp) throw new Error("expected the warm-up prompt");
		manager.appendCompaction(`EARLIER_CHECKPOINT ${"s".repeat(20_000)}`, warmUp.id, 20_000);
		session.agent.state.messages = manager.buildSessionContext().messages;
		const input = `new request ${"y".repeat(4400)}`;
		// Under the threshold by estimate (no compaction before the request), over half the usable window
		// (the overflow re-plan applies); the provider counts it over the window.
		expect(estimate(manager) + input.length / 4).toBeLessThan(contextWindow - reserveTokens);
		expect(estimate(manager) + input.length / 4).toBeGreaterThan((contextWindow - reserveTokens) / 2);

		await session.prompt(input);

		expect(fixture.errors).toEqual([]);
		// One refusal, a new summary, then the accepted retry: no second refusal.
		expect(fixture.exchanges.map(({ kind, status }) => `${kind}:${status}`)).toEqual([
			"turn:400",
			...fixture.exchanges.slice(1, -1).map(() => "summary:200"),
			"turn:200",
		]);
		expect(fixture.exchanges.length).toBeGreaterThan(2);
		const entries = manager.getEntries();
		const compactions = entries.filter((entry) => entry.type === "compaction");
		expect(compactions).toHaveLength(2);
		const latest = compactions[1];
		if (latest.type !== "compaction") throw new Error("expected a compaction entry");
		expect(latest.summary).toContain(summaryText);
		// The new checkpoint summarizes post-checkpoint history: it keeps less than the earlier one did.
		const firstKeptIndex = entries.findIndex((entry) => entry.id === latest.firstKeptEntryId);
		expect(firstKeptIndex).toBeGreaterThan(entries.indexOf(warmUp));
		expect(session.getLastAssistantText()).toBe(answerText);
		expect(indexOfAnswer(entries)).toBeGreaterThan(entries.indexOf(latest));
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

// Live: a Main received 96 follow-ups at once. The pre-request threshold check estimated the context
// without them, so the request went to the provider over its window and spent the one overflow recovery.
describe("pre-request threshold check counts the fresh input", () => {
	const threshold = contextWindow - reserveTokens;

	function turnsAndSummaries(fixture: { exchanges: Exchange[] }): string[] {
		return fixture.exchanges.map(({ kind, status }) => `${kind}:${status}`);
	}

	/**
	 * A session with 4 dense exchanges, warmed up by one answered prompt: the system prompt is in the
	 * history and the provider's count of it is the latest usage.
	 */
	async function warmSession(fixture: Awaited<ReturnType<typeof localAnthropic>>) {
		const dense = await denseSession(fixture.baseUrl, 4, 2000);
		await dense.session.prompt("warm up");
		expect(turnsAndSummaries(fixture)).toEqual(["turn:200"]);
		fixture.exchanges.length = 0;
		return dense;
	}

	/** Chars of input that take `history` (estimated tokens) 300 tokens over the threshold. */
	function overThreshold(history: number): number {
		return (threshold - history + 300) * 4;
	}

	/** Asserts one compaction whose kept tail ends with `inputs`, the newest messages, answered after it. */
	function expectCompactedBeforeInput(manager: SessionManager, inputs: string[]): void {
		const entries = manager.getEntries();
		const compactions = entries.filter((entry) => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		const userTexts = manager
			.buildSessionProjection()
			.messages.flatMap((message) =>
				message.role === "user" && Array.isArray(message.content)
					? [message.content.map((block) => (block.type === "text" ? block.text : "")).join("")]
					: [],
			);
		expect(userTexts.slice(-inputs.length)).toEqual(inputs);
		expect(indexOfAnswer(entries)).toBeGreaterThan(entries.indexOf(compactions[0]));
	}

	/** Asserts that `added` (the entries of one prompt) holds an answer and no checkpoint before it. */
	function expectNoCheckpointBeforeAnswer(added: SessionEntry[]): void {
		const answer = added.findIndex((entry) => entry.type === "message" && entry.message.role === "assistant");
		expect(answer).toBeGreaterThan(0);
		expect(added.slice(0, answer).some((entry) => entry.type === "compaction")).toBe(false);
	}

	it("compacts before sending a prompt whose new input takes the context over the threshold", async () => {
		const fixture = await localAnthropic();
		const { session, manager } = await warmSession(fixture);
		const history = estimate(manager);
		expect(history).toBeLessThan(threshold);
		// Over the threshold by estimate, under the window (so the local admission check passes); the
		// provider counts denser than chars/4 and would refuse it.
		const input = `new request ${"y".repeat(overThreshold(history))}`;
		expect(history + input.length / 4).toBeGreaterThan(threshold);
		expect(history + input.length / 4).toBeLessThan(contextWindow);

		await session.prompt(input);

		expect(fixture.errors).toEqual([]);
		// The summary (one request per summarized part) precedes the only turn request: no refusal.
		expect(turnsAndSummaries(fixture)).toEqual([
			...fixture.exchanges.slice(0, -1).map(() => "summary:200"),
			"turn:200",
		]);
		expect(fixture.exchanges.length).toBeGreaterThan(1);
		expect(fixture.exchanges.at(-1)?.tokens).toBeLessThanOrEqual(threshold);
		expectCompactedBeforeInput(manager, [input]);
		expect(session.getLastAssistantText()).toBe(answerText);
	});

	it.each(["followUp", "steer"] as const)(
		"compacts before sending a %s batch that takes the context over the threshold",
		async (mode) => {
			const fixture = await localAnthropic();
			const { session, manager } = await warmSession(fixture);
			if (mode === "followUp") session.setFollowUpMode("all");
			else session.setSteeringMode("all");
			// Hold the next answer until the whole batch is queued, as when 96 follow-ups arrive at once.
			const { turn, release } = holdNextTurn(fixture);
			const run = session.prompt("short request");
			await turn;
			const history = estimate(manager);
			expect(history).toBeLessThan(threshold);
			const batchSize = 8;
			const each = Math.ceil(overThreshold(history) / batchSize);
			const batch = Array.from({ length: batchSize }, (_, index) => `${mode} ${index} ${"z".repeat(each)}`);
			const batchTokens = batch.reduce((sum, text) => sum + text.length / 4, 0);
			expect(history + batchTokens).toBeGreaterThan(threshold);
			expect(history + batchTokens).toBeLessThan(contextWindow);
			// The whole batch fits the keep budget, so the kept tail holds all of it.
			session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: Math.ceil(batchTokens) + 100 } });
			for (const text of batch) await session[mode](text);
			release();
			await run;
			await session.waitForIdle();

			expect(fixture.errors).toEqual([]);
			// The held answer, the summary, then the batch's only turn request: no refusal.
			expect(turnsAndSummaries(fixture)).toEqual([
				"turn:200",
				...fixture.exchanges.slice(1, -1).map(() => "summary:200"),
				"turn:200",
			]);
			expect(fixture.exchanges.length).toBeGreaterThan(2);
			expect(fixture.exchanges.at(-1)?.tokens).toBeLessThanOrEqual(threshold);
			expectCompactedBeforeInput(manager, batch);
			expect(session.getLastAssistantText()).toBe(answerText);
		},
	);

	// Review 3/5 of #382: the fresh-input compaction cut inside a batch larger than the keep budget, so
	// the answering model saw only a summary of most of the batch it was answering.
	it.each(["followUp", "steer"] as const)(
		"keeps a fitting %s batch larger than the keep budget verbatim in the answered request",
		async (mode) => {
			// The provider's count of this content is close to chars/4: the whole batch with a summary fits
			// its window.
			const fixture = await localAnthropic(3.6);
			// 8 dense exchanges: the history is under the threshold, and the keep budget is small.
			const { session, manager } = await denseSession(fixture.baseUrl, 8, 300);
			if (mode === "followUp") session.setFollowUpMode("all");
			else session.setSteeringMode("all");
			const { turn, release } = holdNextTurn(fixture);
			const run = session.prompt("short request");
			await turn;
			const history = estimate(manager);
			const batchSize = 8;
			const each = Math.ceil(overThreshold(history) / batchSize);
			const batch = Array.from({ length: batchSize }, (_, index) => `${mode} ${index} ${"z".repeat(each)}`);
			const batchTokens = batch.reduce((sum, text) => sum + text.length / 4, 0);
			try {
				expect(history).toBeLessThan(threshold);
				expect(history + batchTokens).toBeGreaterThan(threshold);
				expect(history + batchTokens).toBeLessThan(contextWindow);
				// The ordinary plan keeps only the last part of the batch.
				expect(batchTokens).toBeGreaterThan(3 * 300);
				for (const text of batch) await session[mode](text);
			} finally {
				release();
			}
			await run;
			await session.waitForIdle();

			expect(fixture.errors).toEqual([]);
			expect(turnsAndSummaries(fixture)).toEqual([
				"turn:200",
				...fixture.exchanges.slice(1, -1).map(() => "summary:200"),
				"turn:200",
			]);
			expect(fixture.exchanges.length).toBeGreaterThan(2);
			// The request the model answers holds every batch message verbatim, each as its own text block,
			// not only inside the summary.
			const answeredTexts = userTextBlocks(fixture.answered.at(-1));
			for (const text of batch) expect(answeredTexts).toContain(text);
			expectCompactedBeforeInput(manager, batch);
			expect(session.getLastAssistantText()).toBe(answerText);
		},
	);

	it("summarizes only the older history when the fresh batch alone is over the threshold", async () => {
		const fixture = await localAnthropic(4);
		// A short system prompt, one small exchange and a lower threshold: a batch alone over the threshold
		// still fits the window.
		const lowThreshold = contextWindow - 2000;
		const { session, manager } = await denseSession(fixture.baseUrl, 1, 300, 0, 400, {
			systemPrompt: "Local probe",
			reserveTokens: 2000,
		});
		session.setFollowUpMode("all");
		const { turn, release } = holdNextTurn(fixture);
		const run = session.prompt("short request");
		await turn;
		const history = estimate(manager);
		const batchSize = 8;
		const each = Math.ceil((lowThreshold + 200) / batchSize) * 4;
		const batch = Array.from({ length: batchSize }, (_, index) => `followUp ${index} ${"z".repeat(each)}`);
		const batchTokens = batch.reduce((sum, text) => sum + text.length / 4, 0);
		try {
			expect(batchTokens).toBeGreaterThan(lowThreshold);
			expect(history + batchTokens).toBeLessThan(contextWindow);
			for (const text of batch) await session.followUp(text);
		} finally {
			release();
		}
		await run;
		await session.waitForIdle();

		expect(fixture.errors).toEqual([]);
		// The held answer, a summary of the older history, then the batch's turn request: no refusal.
		const exchanges = turnsAndSummaries(fixture);
		const batchTurn = exchanges.lastIndexOf("turn:200");
		expect(batchTurn).toBeGreaterThan(1);
		expect(exchanges.slice(0, batchTurn + 1)).toEqual([
			"turn:200",
			...exchanges.slice(1, batchTurn).map(() => "summary:200"),
			"turn:200",
		]);
		// Still over the threshold once answered: the ordinary check after the run may then summarize it.
		expect(exchanges.slice(batchTurn + 1).every((exchange) => exchange === "summary:200")).toBe(true);
		expect(fixture.answered).toHaveLength(2);
		const answeredTexts = userTextBlocks(fixture.answered[1]);
		for (const text of batch) expect(answeredTexts).toContain(text);
		// The checkpoint before the answer keeps the batch from its first message on.
		const entries = manager.getEntries();
		const compaction = entries.find((entry) => entry.type === "compaction");
		if (compaction?.type !== "compaction") throw new Error("expected a compaction entry");
		const firstKept = entries.find((entry) => entry.id === compaction.firstKeptEntryId);
		expect(firstKept?.type === "message" && JSON.stringify(firstKept.message)).toContain("followUp 0 ");
		expect(session.getLastAssistantText()).toBe(answerText);
	});

	it("sends the first large prompt of an empty session without a summary", async () => {
		const fixture = await localAnthropic(4);
		const { session, manager } = await denseSession(fixture.baseUrl, 0, 300, 0, 3200, {
			systemPrompt: "Local probe",
		});
		// With the system prompt entry, over the threshold and under the window.
		const input = `new request ${"y".repeat((threshold - 500) * 4)}`;

		await session.prompt(input);

		expect(fixture.errors).toEqual([]);
		// Only the input is over the threshold, and it is never summarized: nothing to compact.
		expect(turnsAndSummaries(fixture)).toEqual(["turn:200"]);
		expect(userTextBlocks(fixture.answered.at(-1))).toContain(input);
		expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
		expect(session.getLastAssistantText()).toBe(answerText);
	});

	// Review 3/5 of #382 (7964a789): with very little history, the summary plus its wrapper is larger than
	// what it replaces. The checkpoint was saved first, then admission refused the larger projection, and
	// the fitting prompt was never sent.
	it("sends a fitting prompt unsummarized when a checkpoint would not shrink the request", async () => {
		const fixture = await localAnthropic(4);
		const { session, manager } = await denseSession(fixture.baseUrl, 0, 300);
		await session.prompt("warm up");
		expect(turnsAndSummaries(fixture)).toEqual(["turn:200"]);
		fixture.exchanges.length = 0;
		const input = `new request ${"y".repeat(34_400)}`;
		const before = manager.getEntries().length;

		await session.prompt(input);

		expect(fixture.errors).toEqual([]);
		expect(fixture.exchanges.filter((exchange) => exchange.kind === "turn")).toEqual([
			{ kind: "turn", status: 200, tokens: expect.any(Number) },
		]);
		expect(userTextBlocks(fixture.answered.at(-1))).toContain(input);
		expect(session.getLastAssistantText()).toBe(answerText);
		expectNoCheckpointBeforeAnswer(manager.getEntries().slice(before));
	});

	// Review 3/5 of #382 (7964a789), second form: the history is larger than an empty checkpoint, so the
	// summary is requested, but the summary it returns is larger than the history it would replace.
	it("discards a summary that would take a fitting prompt over the window", async () => {
		const fixture = await localAnthropic(4);
		fixture.summary = "s".repeat(2400);
		const { session, manager } = await denseSession(fixture.baseUrl, 1, 300, 0, 800);
		await session.prompt("warm up");
		fixture.exchanges.length = 0;
		// The plain estimate admission uses, with the system prompt.
		const history = estimateProjectedMessagesTokens(convertToLlm(manager.buildSessionProjection().messages));
		// Over the threshold and 50 tokens under the window; the 600-token summary replaces about 200.
		const input = `new request ${"y".repeat((contextWindow - 50 - history) * 4 - 12)}`;
		const before = manager.getEntries().length;

		await session.prompt(input);

		expect(fixture.errors).toEqual([]);
		// The summary was requested, then the request was sent unsummarized. After the answer, the ordinary
		// post-run threshold check may summarize the answered history.
		expect(turnsAndSummaries(fixture).slice(0, 2)).toEqual(["summary:200", "turn:200"]);
		expect(userTextBlocks(fixture.answered.at(-1))).toContain(input);
		expect(session.getLastAssistantText()).toBe(answerText);
		expectNoCheckpointBeforeAnswer(manager.getEntries().slice(before));
	});

	// Review 3/5 of #382: after a context edit the threshold total is calibrated by the provider's density,
	// but the fresh input was subtracted in plain chars/4. The calibrated excess of a large prompt counted
	// as history, the check read "history alone over the threshold" and skipped, and the provider refused.
	it("compacts before a large prompt that follows a context edit, without a refusal", async () => {
		// 2 chars per token: the calibration ratio is at its 2x cap.
		const fixture = await localAnthropic(2);
		const { session, manager, userIds } = await warmSession(fixture);
		manager.appendContextEdit(userIds[0], { content: [{ type: "text", text: "task 0 (edited)" }] });
		session.agent.state.messages = manager.buildSessionContext().messages;
		const history = decisionEstimate(manager);
		const plainHistory = estimate(manager);
		expect(history).toBeGreaterThan(plainHistory);
		expect(history).toBeLessThan(threshold);
		// The calibrated excess of the input alone (ratio - 1 times its plain size) takes the history over
		// the threshold. Under the window by the plain estimate, so admission passes it; over the window by
		// the provider's count. The input alone with a summary fits the provider's window.
		const input = `new request ${"y".repeat(16_000)}`;
		const ratio = history / plainHistory;
		expect(history + (ratio - 1) * (input.length / 4)).toBeGreaterThan(threshold);
		expect(plainHistory + input.length / 4).toBeLessThan(contextWindow);
		expect((plainHistory * 4 + input.length) / 2).toBeGreaterThan(contextWindow);
		expect(input.length / 2).toBeLessThan(threshold);

		await session.prompt(input);

		expect(fixture.errors).toEqual([]);
		// The summary precedes the only turn request: no refusal, the overflow retry is not spent.
		expect(turnsAndSummaries(fixture)).toEqual([
			...fixture.exchanges.slice(0, -1).map(() => "summary:200"),
			"turn:200",
		]);
		expect(fixture.exchanges.length).toBeGreaterThan(1);
		expect(userTextBlocks(fixture.answered.at(-1))).toContain(input);
		expectCompactedBeforeInput(manager, [input]);
		expect(session.getLastAssistantText()).toBe(answerText);
	});

	it("sends a prompt that fits under the threshold without compacting", async () => {
		// The provider counts chars/4 here, so a context under the threshold by estimate fits its window.
		const fixture = await localAnthropic(4);
		const { session, manager } = await warmSession(fixture);
		const history = estimate(manager);
		const input = `new request ${"y".repeat(overThreshold(history) - 2400)}`;
		expect(history + input.length / 4).toBeLessThan(threshold);
		expect(history + input.length / 4).toBeGreaterThan(threshold - 400);

		await session.prompt(input);

		expect(fixture.errors).toEqual([]);
		expect(turnsAndSummaries(fixture)).toEqual(["turn:200"]);
		expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
		expect(session.getLastAssistantText()).toBe(answerText);
	});
});

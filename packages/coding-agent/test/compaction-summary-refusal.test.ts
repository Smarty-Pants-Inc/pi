import { createServer } from "node:http";
import { Agent, type StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { stream as streamResponses } from "../../ai/src/api/openai-responses.ts";
import { AgentSession } from "../src/core/agent-session.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createTestResourceLoader } from "./utilities.ts";

type WireEvent = { type: string; [key: string]: unknown };
type Answer = { kind: "text"; text: string } | { kind: "refusal"; text: string };
const refusalText = "REFUSAL_MUST_NOT_BECOME_A_SUMMARY";
const summaryText = "COMPLETE_SUMMARY_TEXT";
const cleanups: Array<() => void | Promise<void>> = [];

function answerEvents(answer: Answer): WireEvent[] {
	const part =
		answer.kind === "refusal"
			? { type: "refusal", refusal: answer.text }
			: { type: "output_text", text: answer.text, annotations: [] };
	return [
		{ type: "response.created", sequence_number: 0, response: { id: "resp-local", status: "in_progress" } },
		{
			type: "response.output_item.added",
			sequence_number: 1,
			output_index: 0,
			item: { type: "message", id: "msg-local", role: "assistant", status: "in_progress", content: [] },
		},
		answer.kind === "refusal"
			? { type: "response.refusal.delta", sequence_number: 2, output_index: 0, content_index: 0, delta: answer.text }
			: {
					type: "response.output_text.delta",
					sequence_number: 2,
					output_index: 0,
					content_index: 0,
					delta: answer.text,
				},
		{
			type: "response.output_item.done",
			sequence_number: 3,
			output_index: 0,
			item: { type: "message", id: "msg-local", role: "assistant", status: "completed", content: [part] },
		},
		{
			type: "response.completed",
			sequence_number: 4,
			response: {
				id: "resp-local",
				status: "completed",
				usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
			},
		},
	];
}

/** Real TCP/HTTP/SSE through the OpenAI SDK and the Responses adapter; every request gets `answer`. */
async function localSse(answer: Answer) {
	const fixture = { baseUrl: "", requests: 0, errors: [] as string[] };
	const server = createServer((request, response) => {
		void (async () => {
			if (request.method !== "POST" || request.url !== "/v1/responses") {
				throw new Error(`Unexpected local request: ${request.method} ${request.url}`);
			}
			for await (const _chunk of request);
			fixture.requests++;
			response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
			for (const event of answerEvents(answer)) {
				response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			}
			response.end();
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
	if (!address || typeof address === "string") throw new Error("Missing local SSE server address");
	fixture.baseUrl = `http://127.0.0.1:${address.port}/v1`;
	cleanups.push(
		() =>
			new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
				server.closeAllConnections();
			}),
	);
	return fixture;
}

async function compactableSession(baseUrl: string, turns: number) {
	const model: Model<"openai-responses"> = {
		id: "local-summary-probe",
		name: "Local summary probe",
		api: "openai-responses",
		provider: "openai",
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
	const streamFn: StreamFn = (requested, context, options) =>
		streamResponses({ ...requested, api: "openai-responses" }, context, {
			...options,
			apiKey: "local-fixture-key",
			env: {},
			maxRetries: 0,
		});
	const auth = AuthStorage.inMemory({ openai: { type: "api_key", key: "local-fixture-key" } });
	const registry = await createInMemoryModelRegistry(auth);
	registry.registerProvider(model.provider, { baseUrl, api: model.api, apiKey: "local-fixture-key", models: [model] });
	const manager = SessionManager.inMemory();
	const settings = SettingsManager.inMemory({
		compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1024 },
		retry: { enabled: true, maxRetries: 2, baseDelayMs: 0 },
	});
	const session = new AgentSession({
		agent: new Agent({ streamFn, initialState: { model, systemPrompt: "Local probe", tools: [] } }),
		sessionManager: manager,
		settingsManager: settings,
		cwd: process.cwd(),
		modelRuntime: getModelRuntime(registry),
		resourceLoader: createTestResourceLoader(),
	});
	for (let turn = turns; turn > 0; turn--) {
		manager.appendMessage({ role: "user", content: "history to summarize", timestamp: Date.now() - 2000 * turn });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "previous answer" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			stopReason: "stop",
			usage: {
				input: 7500,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 7510,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now() - 1000 * turn,
		});
	}
	session.agent.state.messages = manager.buildSessionContext().messages;
	cleanups.push(() => session.dispose());
	return { session, manager };
}

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

// Both histories compact a split turn: headings would make an empty generation look non-blank.
// One turn summarizes only the turn prefix; two turns summarize earlier history first.
const shapes = [
	{ turns: 1, label: "Turn prefix summarization" },
	{ turns: 2, label: "Summarization" },
] as const;

describe("compaction summary acceptance over the real local Responses SSE boundary", () => {
	it.each(shapes)("fails a refused summary and saves no checkpoint ($turns turns)", async ({ turns, label }) => {
		const fixture = await localSse({ kind: "refusal", text: refusalText });
		const { session, manager } = await compactableSession(fixture.baseUrl, turns);
		await expect(session.compact()).rejects.toThrow(`${label} failed: The model refused to complete the request`);
		expect(fixture.errors).toEqual([]);
		// A refusal is final: it is not replayed as a transient failure.
		expect(fixture.requests).toBe(1);
		expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
	});

	it.each(shapes.flatMap((shape) => ["", " \n\t "].map((text) => ({ ...shape, text }))))(
		"fails an empty summary generation $text and saves no checkpoint ($turns turns)",
		async ({ turns, label, text }) => {
			const fixture = await localSse({ kind: "text", text });
			const { session, manager } = await compactableSession(fixture.baseUrl, turns);
			await expect(session.compact()).rejects.toThrow(`${label} failed: the model returned an empty summary`);
			expect(fixture.errors).toEqual([]);
			expect(fixture.requests).toBe(1);
			expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
		},
	);

	it.each(shapes)("saves a normal summary unchanged ($turns turns)", async ({ turns }) => {
		const fixture = await localSse({ kind: "text", text: summaryText });
		const { session, manager } = await compactableSession(fixture.baseUrl, turns);
		const result = await session.compact();
		expect(result.summary).toContain(summaryText);
		expect(fixture.requests).toBe(turns);
		const saved = manager.getEntries().filter((entry) => entry.type === "compaction");
		expect(saved).toHaveLength(1);
		expect(saved[0]?.summary).toBe(result.summary);
	});
});

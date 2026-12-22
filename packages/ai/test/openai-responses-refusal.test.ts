import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { afterEach, describe, expect, it } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	stream as streamOpenAICodexResponses,
} from "../src/api/openai-codex-responses.ts";
import { stream as streamOpenAIResponses } from "../src/api/openai-responses.ts";
import type { AssistantMessage, AssistantMessageEvent, Model } from "../src/types.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// The real client, over HTTP, against a local server that sends a scripted Responses SSE stream.

const DEFAULT_REFUSAL_MESSAGE = "The model refused to complete the request";

let server: Server | undefined;

afterEach(async () => {
	closeOpenAICodexWebSocketSessions();
	const current = server;
	server = undefined;
	if (!current) return;
	current.closeAllConnections();
	await new Promise<void>((resolve) => current.close(() => resolve()));
});

async function run(events: unknown[]): Promise<{ message: AssistantMessage; events: AssistantMessageEvent[] }> {
	server = createServer((request, response) => {
		request.resume();
		request.on("end", () => {
			response.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of events as ResponseStreamEvent[]) {
				response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			}
			response.end();
		});
	});
	await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
	const model: Model<"openai-responses"> = {
		id: "gpt-5-mini",
		name: "GPT-5 Mini",
		api: "openai-responses",
		provider: "openai",
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400000,
		maxTokens: 128000,
	};
	const stream = streamOpenAIResponses(
		model,
		normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
		{ apiKey: "test", maxRetries: 0 },
	);
	const seen: AssistantMessageEvent[] = [];
	for await (const event of stream) seen.push(event);
	return { message: await stream.result(), events: seen };
}

type Part = { type: "output_text"; text: string; annotations: [] } | { type: "refusal"; refusal: string };

const text = (value: string): Part => ({ type: "output_text", text: value, annotations: [] });
const refusal = (value: string): Part => ({ type: "refusal", refusal: value });

function messageItem(content: Part[], status = "completed") {
	return { type: "message", id: "msg_1", role: "assistant", status, content };
}

const added = { type: "response.output_item.added", output_index: 0, item: messageItem([], "in_progress") };
const done = (...content: Part[]) => ({
	type: "response.output_item.done",
	output_index: 0,
	item: messageItem(content),
});
const delta = (type: "output_text" | "refusal", value: string) => ({
	type: `response.${type}.delta`,
	output_index: 0,
	content_index: 0,
	item_id: "msg_1",
	delta: value,
});
const refusalDone = (value: string) => ({
	type: "response.refusal.done",
	output_index: 0,
	content_index: 0,
	item_id: "msg_1",
	refusal: value,
});
const completed = { type: "response.completed", response: { id: "resp_1", status: "completed" } };

const textOf = (message: AssistantMessage): string =>
	message.content.map((block) => (block.type === "text" ? block.text : "")).join("");

function expectRefusal(result: Awaited<ReturnType<typeof run>>, errorMessage: string, visible: string): void {
	const { message, events } = result;
	expect(message.rawStopReason).toBe("refusal");
	expect(message.stopReason).toBe("error");
	expect(message.errorMessage).toBe(errorMessage);
	expect(textOf(message)).toBe(visible);
	expect(events.at(-1)?.type).toBe("error");
}

describe("OpenAI Responses refusal", () => {
	it("types a streamed refusal", async () => {
		const result = await run([
			added,
			delta("refusal", "I cannot "),
			delta("refusal", "help with that."),
			refusalDone("I cannot help with that."),
			done(refusal("I cannot help with that.")),
			completed,
		]);

		expectRefusal(result, "I cannot help with that.", "I cannot help with that.");
	});

	it("types a refusal that arrives only in output_item.done", async () => {
		const result = await run([added, done(refusal("I cannot help with that.")), completed]);

		expectRefusal(result, "I cannot help with that.", "I cannot help with that.");
	});

	it("uses the default message for an empty refusal", async () => {
		const result = await run([added, done(refusal("")), completed]);

		expectRefusal(result, DEFAULT_REFUSAL_MESSAGE, "");
	});

	it("types a message mixing output text and a refusal part", async () => {
		const result = await run([
			added,
			delta("output_text", "Part one. "),
			delta("refusal", "I will not do the rest."),
			done(text("Part one. "), refusal("I will not do the rest.")),
			completed,
		]);

		expectRefusal(result, "I will not do the rest.", "Part one. I will not do the rest.");
	});

	it("does not run a tool call that comes with a refusal", async () => {
		const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "{}" };
		const result = await run([
			added,
			done(refusal("No.")),
			{ type: "response.output_item.added", output_index: 1, item: call },
			{ type: "response.output_item.done", output_index: 1, item: call },
			completed,
		]);

		expectRefusal(result, "No.", "No.");
	});

	it.each([
		"I will not disable the network timeout.",
		"I cannot help get around the rate limit.",
		"I will not explain why the prompt is too long.",
	])("is neither retried nor read as a context overflow: %s", async (words) => {
		const { message } = await run([added, done(refusal(words)), completed]);

		expect(message.errorMessage).toBe(words);
		expect(isRetryableAssistantError(message)).toBe(false);
		expect(isContextOverflow(message)).toBe(false);
	});
});

// Just enough of the WebSocket protocol: accept the upgrade, answer each request frame with the events.
function webSocketTextFrame(value: unknown): Buffer {
	const payload = Buffer.from(JSON.stringify(value));
	if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
	const header = Buffer.from([0x81, 126, 0, 0]);
	header.writeUInt16BE(payload.length, 2);
	return Buffer.concat([header, payload]);
}

describe("OpenAI Codex Responses refusal over WebSocket", () => {
	it("types the refusal and keeps the session on the WebSocket", async () => {
		const events = [added, done(refusal("I cannot help with that.")), completed];
		const transports: string[] = [];
		server = createServer((request, response) => {
			transports.push("sse");
			request.resume();
			request.on("end", () => response.writeHead(500).end());
		});
		server.on("upgrade", (request, socket) => {
			const accept = createHash("sha1")
				.update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			socket.on("data", (frame: Buffer) => {
				// 0x81 is a text frame; the client's close frame is not a request.
				if (frame[0] !== 0x81) return socket.end();
				transports.push("websocket");
				for (const event of events) socket.write(webSocketTextFrame(event));
			});
		});
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const model: Model<"openai-codex-responses"> = {
			id: "gpt-5-mini",
			name: "GPT-5 Mini",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/backend-api`,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 400000,
			maxTokens: 128000,
		};
		const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acc_test" } };
		const apiKey = `aaa.${Buffer.from(JSON.stringify(claims)).toString("base64")}.bbb`;
		const ask = () =>
			streamOpenAICodexResponses(
				model,
				normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
				{ apiKey, maxRetries: 0, sessionId: "refusal-websocket" },
			).result();

		for (const message of [await ask(), await ask()]) {
			expect(message.rawStopReason).toBe("refusal");
			expect(message.stopReason).toBe("error");
			expect(message.errorMessage).toBe("I cannot help with that.");
			expect(message.diagnostics).toBeUndefined();
		}
		expect(transports).toEqual(["websocket", "websocket"]);
	});
});

describe("OpenAI Responses without a refusal (control)", () => {
	it("keeps a normal answer as completed", async () => {
		const { message } = await run([added, delta("output_text", "Sure."), done(text("Sure.")), completed]);

		expect(message.rawStopReason).toBe("completed");
		expect(message.stopReason).toBe("stop");
		expect(message.errorMessage).toBeUndefined();
		expect(textOf(message)).toBe("Sure.");
	});

	it("keeps a tool call as toolUse", async () => {
		const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: "{}" };
		const { message } = await run([
			{ type: "response.output_item.added", output_index: 0, item: call },
			{ type: "response.output_item.done", output_index: 0, item: call },
			completed,
		]);

		expect(message.rawStopReason).toBe("completed");
		expect(message.stopReason).toBe("toolUse");
	});

	it("keeps max_output_tokens as length", async () => {
		const { message } = await run([
			added,
			delta("output_text", "Su"),
			{
				type: "response.incomplete",
				response: { id: "resp_1", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
			},
		]);

		expect(message.rawStopReason).toBe("incomplete.max_output_tokens");
		expect(message.stopReason).toBe("length");
	});
});

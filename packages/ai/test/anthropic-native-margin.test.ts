import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import type { AssistantMessage, Message, Model } from "../src/types.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// Opus 5.5 as both fleets render it: anthropic-messages, 1,000,000 window, 128,000 output.
const WINDOW = 1_000_000;
const MAX_OUTPUT = 128_000;

function claude(provider: string, baseUrl = "http://127.0.0.1:9"): Model<"anthropic-messages"> {
	return {
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5",
		api: "anthropic-messages",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: WINDOW,
		maxTokens: MAX_OUTPUT,
	};
}

function reply(provider: string, usageTokens: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider,
		model: "claude-opus-5-5",
		usage: {
			input: usageTokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: usageTokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
}

/** A turn the provider counted at `usageTokens`, followed by a short prompt. */
function turn(provider: string, usageTokens: number) {
	const messages: Message[] = [
		{ role: "user", content: "hi", timestamp: 1 },
		reply(provider, usageTokens),
		{ role: "user", content: "next", timestamp: 3 },
	];
	return normalizeContext({ messages });
}

/** max_tokens as sent on the wire. */
async function wireMaxTokens(model: Model<"anthropic-messages">, usageTokens: number): Promise<number | undefined> {
	let payload: { max_tokens?: number } | undefined;
	await streamSimple(model, turn(model.provider, usageTokens), {
		apiKey: "fake-key",
		onPayload: (body: unknown) => {
			payload = body as { max_tokens?: number };
			throw new Error("captured");
		},
	}).result();
	return payload?.max_tokens;
}

describe("native Claude keeps only the fixed 4,096 margin", () => {
	// v2 resolves Claude as provider "anthropic"; v1 routes it through "cliproxyapi-anthropic".
	for (const provider of ["anthropic", "cliproxyapi-anthropic"]) {
		it(`${provider}: full output at 800k and 850k, window - input - 4,096 near the edge`, async () => {
			expect(await wireMaxTokens(claude(provider), 800_000)).toBe(MAX_OUTPUT);
			expect(await wireMaxTokens(claude(provider), 850_000)).toBe(MAX_OUTPUT);
			const near = await wireMaxTokens(claude(provider), 870_000);
			expect(near).toBeGreaterThan(125_000);
			expect(near).toBeLessThanOrEqual(WINDOW - 870_000 - 4096);
		});
	}

	it("keeps the 15% margin for other anthropic-messages providers, such as OpenRouter (#10497)", async () => {
		expect(await wireMaxTokens(claude("openrouter", "https://openrouter.ai/api"), 850_000)).toBe(32_768);
	});

	it("treats Anthropic's input + max_tokens rejection as a context overflow", () => {
		const message: AssistantMessage = {
			...reply("anthropic", 0),
			stopReason: "error",
			errorMessage:
				'400 {"type":"error","error":{"type":"invalid_request_error","message":"input length and `max_tokens` exceed context limit: 879806 + 128000 > 1000000, decrease input length or `max_tokens` and try again"}}',
		};
		expect(isContextOverflow(message, WINDOW)).toBe(true);
	});
});

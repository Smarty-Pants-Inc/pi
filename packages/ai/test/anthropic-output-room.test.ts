import { describe, expect, it } from "vitest";
import { clampMaxTokensToContext } from "../src/api/simple-options.ts";
import { streamSimple } from "../src/compat.ts";
import type { AssistantMessage, Message, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

// A typical render of Opus 5.5: anthropic-messages, 1,000,000 window, 128,000 output and a
// 128,000 compaction reserve, so coding-agent's trigger fires once its count passes 872,000.
const WINDOW = 1_000_000;
const MAX_OUTPUT = 128_000;
const TRIGGER = WINDOW - 128_000;
const INPUTS = [700_000, 800_000, 841_000, 850_000, 870_000];

function fleetOpus(overrides: Partial<Model<"anthropic-messages">> = {}): Model<"anthropic-messages"> {
	return {
		id: "claude-opus-5-5",
		name: "Claude Opus 5.5",
		api: "anthropic-messages",
		provider: "cliproxyapi-anthropic",
		baseUrl: "http://127.0.0.1:9",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: WINDOW,
		maxTokens: MAX_OUTPUT,
		...overrides,
	};
}

/** The fixed 4,096 margin: never more than the window minus the input minus 4,096. */
function expected(input: number): number {
	return Math.min(MAX_OUTPUT, WINDOW - input - 4096);
}

/** Text the compaction trigger (`estimateTokens`, chars/4) counts as exactly `tokens`. */
function text(tokens: number): string {
	return "x".repeat(tokens * 4);
}

function reply(usageTokens: number, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "cliproxyapi-anthropic",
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
		timestamp,
	};
}

/** A normal turn: the provider counted `usageTokens`; `tailTokens` of new input follow. */
function withUsage(usageTokens: number, tailTokens = 0) {
	const messages: Message[] = [{ role: "user", content: "hi", timestamp: 1 }, reply(usageTokens, 2)];
	if (tailTokens > 0) messages.push({ role: "user", content: text(tailTokens), timestamp: 3 });
	return normalizeContext({ messages });
}

/**
 * Right after a compaction, or a resume of that session: the compaction's system message and summary are
 * newer than the kept turns, so the kept reply's usage (990,000, from before the compaction) no longer
 * applies and no reply has counted the new prefix. The trigger counts `tokens` (chars/4) for these messages.
 */
function afterCompaction(tokens: number) {
	const system = 1_000;
	const summary = 20_000;
	const kept = 2;
	const prompt = tokens - system - summary - kept;
	return normalizeContext({
		messages: [
			{ role: "system", content: text(system), timestamp: 10 },
			{ role: "user", content: text(summary), timestamp: 10 },
			{ role: "user", content: text(1), timestamp: 1 },
			{ ...reply(990_000, 2), content: [{ type: "text", text: text(1) }] },
			{ role: "user", content: text(prompt), timestamp: 11 },
		],
	});
}

describe("anthropic-messages output allowance near the window edge", () => {
	it.each(INPUTS)("keeps the fixed 4,096 margin with provider usage at %i input", (input) => {
		const allowance = clampMaxTokensToContext(fleetOpus(), withUsage(input), MAX_OUTPUT);
		expect(allowance).toBe(expected(input));
		expect(allowance).toBeGreaterThan(32_768);
	});

	it.each(INPUTS)("keeps the fixed 4,096 margin with new input after the usage at %i input", (input) => {
		const allowance = clampMaxTokensToContext(fleetOpus(), withUsage(input - 20_000, 20_000), MAX_OUTPUT);
		expect(allowance).toBe(expected(input));
	});

	it.each(INPUTS)("counts no more than the compaction trigger without usage at %i input", (input) => {
		const context = normalizeContext({ messages: [{ role: "user", content: text(input), timestamp: 1 }] });
		expect(clampMaxTokensToContext(fleetOpus(), context, MAX_OUTPUT)).toBe(expected(input));
	});

	it.each([...INPUTS, TRIGGER])("keeps the output right after a compaction or resume at %i input", (input) => {
		const allowance = clampMaxTokensToContext(fleetOpus(), afterCompaction(input), MAX_OUTPUT);
		// Up to the trigger, the clamp never counts more input than the trigger does.
		expect(allowance).toBe(expected(input));
		expect(allowance).toBeGreaterThan(32_768);
	});

	it("sends the full output on the wire just before the trigger after a compaction", async () => {
		let payload: { max_tokens?: number } | undefined;
		await streamSimple(fleetOpus(), afterCompaction(850_000), {
			apiKey: "fake-key",
			onPayload: (body: unknown) => {
				payload = body as { max_tokens?: number };
				throw new Error("captured");
			},
		}).result();
		expect(payload?.max_tokens).toBe(MAX_OUTPUT);
	});

	it("keeps the 15% margin through OpenRouter, whose own tokenizer counts higher (#10497)", () => {
		const openRouter = fleetOpus({ provider: "openrouter", baseUrl: "https://openrouter.ai/api" });
		expect(clampMaxTokensToContext(openRouter, withUsage(850_000), MAX_OUTPUT)).toBe(32_768);
	});
});

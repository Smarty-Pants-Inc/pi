import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { clampMaxTokensToContext } from "../../ai/src/api/simple-options.ts";
import { normalizeContext } from "../../ai/src/utils/transcript.ts";
import { estimateProjectedContextTokens, shouldCompact } from "../src/core/compaction/compaction.ts";
import { COMPACTION_SUMMARY_PREFIX, COMPACTION_SUMMARY_SUFFIX, convertToLlm } from "../src/core/messages.ts";
import { SessionManager } from "../src/core/session-manager.ts";

// A typical render of Opus 5.5 (anthropic-messages, 1,000,000 window, 128,000 output, 128,000
// reserve). After a compaction, and after a resume of that session, no reply has counted the new prefix,
// so the trigger counts chars/4. The output clamp must not count more, or it starves output before the
// trigger fires.
const WINDOW = 1_000_000;
const MAX_OUTPUT = 128_000;
const SETTINGS = { enabled: true, reserveTokens: 128_000, keepRecentTokens: 20_000 };
// The summary wrapper the request carries but the trigger does not count (a fixed few dozen tokens).
const WRAPPER = Math.ceil((COMPACTION_SUMMARY_PREFIX.length + COMPACTION_SUMMARY_SUFFIX.length) / 4);

const opus: Model<"anthropic-messages"> = {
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
};

function text(tokens: number): string {
	return "x".repeat(tokens * 4);
}

function reply(usageTokens: number, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "done" }],
		api: opus.api,
		provider: opus.provider,
		model: opus.id,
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

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A session just compacted at about 990k, then given a prompt that brings the trigger's count to `tokens`. */
function compactedSession(tokens: number): SessionManager {
	const dir = mkdtempSync(join(tmpdir(), "pi-b2-"));
	dirs.push(dir);
	const session = SessionManager.create(dir, dir);
	session.appendMessage({ role: "system", content: text(2_000), timestamp: 1 });
	session.appendMessage({ role: "user", content: text(10), timestamp: 2 });
	session.appendMessage(reply(500_000, 3));
	const keptId = session.appendMessage({ role: "user", content: text(10_000), timestamp: 4 });
	session.appendMessage(reply(990_000, 5));
	session.appendCompaction(text(20_000), keptId, 990_000);
	const base = estimateProjectedContextTokens(session.buildSessionProjection(), session.getBranch()).tokens;
	session.appendMessage({ role: "user", content: text(tokens - base), timestamp: Date.now() + 1 });
	return session;
}

function check(session: SessionManager, tokens: number): number {
	const projection = session.buildSessionProjection();
	const counted = estimateProjectedContextTokens(projection, session.getBranch()).tokens;
	expect(counted).toBe(tokens);
	expect(shouldCompact(counted, WINDOW, SETTINGS)).toBe(false);
	const context = normalizeContext({ messages: convertToLlm(projection.messages) });
	const allowance = clampMaxTokensToContext(opus, context, MAX_OUTPUT);
	// The clamp counts what the trigger counts, plus only the summary wrapper the trigger leaves out.
	expect(allowance).toBe(Math.min(MAX_OUTPUT, WINDOW - counted - WRAPPER - 4096));
	expect(allowance).toBeGreaterThan(32_768);
	expect(allowance).toBeLessThanOrEqual(WINDOW - counted - 4096);
	return allowance;
}

describe("anthropic-messages output allowance after compaction and resume", () => {
	it.each([700_000, 800_000, 841_000, 850_000, 870_000, 871_999])(
		"keeps the output right after a compaction and after a resume at %i counted input",
		(tokens) => {
			const session = compactedSession(tokens);
			const afterCompaction = check(session, tokens);
			const resumed = SessionManager.open(session.getSessionFile()!);
			expect(check(resumed, tokens)).toBe(afterCompaction);
		},
	);
});

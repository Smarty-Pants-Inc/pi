import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

// Issue #9409: a peer wake or prompt used to fail preflight forever after the retry also truncated.
describe("new input after exhausted overflow recovery", () => {
	let harness: Harness;
	const wake = (content: string) =>
		harness.session.sendCustomMessage({ customType: "peer", content, display: false }, { triggerTurn: true });

	afterEach(async () => {
		await harness?.cleanup();
	});

	async function exhaustRecovery(preflight?: "failed" | "aborted") {
		const attempts: boolean[] = [];
		harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 100_000, maxTokens: 100 }],
			settings: { compaction: { keepRecentTokens: 10, reserveTokens: 0 }, retry: { enabled: false } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", ({ preparation, willRetry }) => {
						attempts.push(willRetry);
						if (preflight && attempts.length === 2) return preflight === "aborted" ? { cancel: true } : undefined;
						return {
							compaction: {
								summary: "checkpoint",
								firstKeptEntryId: preparation.firstKeptEntryId,
								tokensBefore: preparation.tokensBefore,
								details: {},
							},
						};
					});
				},
			],
		});
		// Keep the short prompt in the first checkpoint's tail, so the second length stop
		// leaves a real prefix to compact when the next input arrives.
		harness.setResponses([
			fauxAssistantMessage("older answer".repeat(20)),
			() => fauxAssistantMessage("x".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
			() => fauxAssistantMessage("y".repeat(64), { stopReason: "length", timestamp: Date.now() + 10_000 }),
		]);
		await harness.session.prompt("earlier");
		await harness.session.prompt("short");
		expect(harness.faux.state.callCount).toBe(3);
		expect(attempts).toEqual([true]);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toContain(
			"Truncated response recovery failed",
		);
		return attempts;
	}

	it.each(["peer", "user"])("admits a %s input without retrying the old response", async (kind) => {
		const attempts = await exhaustRecovery();
		const requests: string[] = [];
		harness.appendResponses([
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("new answer");
			},
		]);
		if (kind === "peer") await wake("new input");
		else await harness.session.prompt("new input");
		expect(attempts).toEqual([true, false]);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.match(/new input/g)).toHaveLength(1);
		expect(requests[0]).not.toContain("x".repeat(64));
		expect(harness.sessionManager.getEntries().filter((entry) => entry.type === "context_edit")).toHaveLength(1);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
	});

	it.each(["failed", "aborted"] as const)("retains a peer wake once after %s preflight", async (outcome) => {
		const attempts = await exhaustRecovery(outcome);
		if (outcome === "failed") {
			harness.appendResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota" }),
			]);
		}
		await expect(wake("retained peer")).rejects.toThrow(`compaction ${outcome}; input retained`);
		expect(attempts).toEqual([true, false]);
		expect(harness.faux.state.callCount).toBe(outcome === "failed" ? 4 : 3);
		expect(harness.session.agent.getQueuedMessages("steer")).toMatchObject([{ content: "retained peer" }]);
		const requests: string[] = [];
		harness.appendResponses([
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("done");
			},
		]);
		await wake("different peer");
		expect(attempts).toEqual([true, false, false]);
		expect(requests).toHaveLength(1);
		expect(requests[0]?.match(/retained peer/g)).toHaveLength(1);
		expect(requests[0]?.match(/different peer/g)).toHaveLength(1);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
	});

	it("gives the next peer one recovery attempt of its own, not an unlimited retry", async () => {
		const attempts = await exhaustRecovery();
		const overflow = () => {
			const message = fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "context window exceeded",
				timestamp: Date.now() + 10_000,
			});
			message.recovery = { recovery: "context_length_exceeded", retryable: false };
			return message;
		};
		harness.appendResponses([overflow, overflow, fauxAssistantMessage("must not run")]);
		await wake("fresh work".repeat(100));
		expect(attempts).toEqual([true, false, true]);
		expect(harness.faux.state.callCount).toBe(5);
		expect(harness.getPendingResponseCount()).toBe(1);
		expect(harness.eventsOfType("compaction_end").at(-1)?.errorMessage).toContain("Context overflow recovery failed");
	});
});

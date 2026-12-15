import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// A threshold veto at the end of a turn can repeat before every later input.
describe("threshold compaction before a new input", () => {
	let harness: Harness;
	afterEach(async () => {
		await harness?.cleanup();
	});

	async function prepare(
		action: "decline" | "abortCompaction" | "abort" | "abort-and-cancel" | "abort-and-decline" | "mismatch" | "fail",
	) {
		const attempts: boolean[] = [];
		const observed: number[] = [];
		harness = await createHarness({
			models: [{ id: "faux-1", contextWindow: 32_000, maxTokens: 1000 }],
			tools: [],
			settings: {
				compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 31_000 },
				retry: { enabled: false },
			},
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event, ctx) => {
						if (event.reason !== "threshold") return;
						attempts.push(event.willRetry);
						if (attempts.length === 2) {
							if (action === "abortCompaction") harness.session.abortCompaction();
							if (action === "abort" || action === "abort-and-cancel" || action === "abort-and-decline")
								ctx.abort();
							if (action === "fail" || action === "abort") return;
							// A model mismatch can veto a summary without aborting the operation signal.
							if (action === "mismatch" || action === "abort-and-cancel") return { cancel: true };
						}
						return { cancel: true, decline: "threshold" };
					});
				},
			],
		});
		// The second answer takes the context over the threshold, so the first veto is at the end of that turn.
		// (Input that takes it over is compacted before its request instead.)
		harness.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage(`second ${"x".repeat(8000)}`)]);
		await harness.session.prompt("first question");
		await harness.session.prompt("second question");
		expect(attempts).toEqual([false]);
		expect(harness.faux.state.callCount).toBe(2);
		if (action === "fail") {
			harness.appendResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "insufficient_quota" }),
			]);
		}
		harness.appendResponses([
			(context) => {
				observed.push(context.messages.filter((message) => getMessageText(message) === "next input").length);
				return fauxAssistantMessage("handled");
			},
		]);
		return { attempts, observed };
	}

	function submit(kind: "peer" | "user", content: string) {
		return kind === "peer"
			? harness.session.sendCustomMessage(
					{ customType: "peer", content, display: true },
					{ triggerTurn: true, deliverAs: "followUp" },
				)
			: harness.session.prompt(content);
	}

	it.each(["peer", "user"] as const)("delivers a fitting %s input once after repeated declines", async (kind) => {
		const { attempts, observed } = await prepare("decline");
		await submit(kind, "next input");
		await harness.session.waitForIdle();
		expect(harness.eventsOfType("agent_start")).toHaveLength(3);
		expect(harness.faux.state.callCount).toBe(3);
		expect(observed).toEqual([1]);
		expect(harness.session.agent.hasQueuedMessages()).toBe(false);
		expect(attempts).toEqual([false, false, false]);
		expect(harness.eventsOfType("compaction_end")[1]).toMatchObject({
			reason: "threshold",
			aborted: true,
			willRetry: false,
			result: undefined,
		});
	});

	it.each(["peer", "user"] as const)(
		"reports a threshold summary failure but sends fitting %s input once",
		async (kind) => {
			const { observed } = await prepare("fail");
			await submit(kind, "next input");
			expect(observed).toEqual([1]);
			expect(harness.session.agent.hasQueuedMessages()).toBe(false);
			expect(harness.faux.state.callCount).toBe(4);
			expect(harness.eventsOfType("compaction_end")[1]).toMatchObject({
				reason: "threshold",
				aborted: false,
				errorMessage: expect.stringContaining("insufficient_quota"),
			});
		},
	);

	it.each(
		(["peer", "user"] as const).flatMap((kind) => (["decline", "fail"] as const).map((action) => ({ kind, action }))),
	)("retains over-window $kind input after $action", async ({ kind, action }) => {
		const { attempts, observed } = await prepare(action);
		const input = "x".repeat(124_000);
		await expect(submit(kind, input)).rejects.toThrow(/retain/i);
		expect(harness.session.agent.getQueuedMessages("steer").map(getMessageText)).toEqual([input]);
		expect(attempts).toEqual([false, false]);
		expect(observed).toEqual([]);
		expect(harness.faux.state.callCount).toBe(action === "fail" ? 3 : 2);
	});

	it.each(
		(["peer", "user"] as const).flatMap((kind) =>
			(["abortCompaction", "abort", "abort-and-cancel", "abort-and-decline", "mismatch"] as const).map((action) => ({
				kind,
				action,
			})),
		),
	)("retains $kind after $action during preflight", async ({ kind, action }) => {
		const { attempts } = await prepare(action);
		await expect(submit(kind, "next input")).rejects.toThrow(/retain/i);
		await harness.session.waitForIdle();
		expect(harness.session.agent.getQueuedMessages("steer").map(getMessageText)).toEqual(["next input"]);
		expect(attempts).toEqual([false, false]);
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
		expect(harness.eventsOfType("compaction_end").at(-1)).toMatchObject({
			reason: "threshold",
			aborted: true,
			willRetry: false,
		});
		expect(harness.faux.state.callCount).toBe(2);
	});

	it.each(["peer", "user"] as const)(
		"does not accept a threshold decline for actual overflow before %s",
		async (kind) => {
			const reasons: string[] = [];
			harness = await createHarness({
				models: [{ id: "faux-1", contextWindow: 32_000, maxTokens: 1000 }],
				settings: { compaction: { keepRecentTokens: 1, reserveTokens: 0 }, retry: { enabled: false } },
				extensionFactories: [
					(pi) => {
						pi.on("session_before_compact", (event) => {
							reasons.push(event.reason);
							return { cancel: true, decline: "threshold" };
						});
					},
				],
			});
			const model = harness.getModel();
			const answer = fauxAssistantMessage("previous answer");
			harness.sessionManager.appendMessage({ role: "user", content: "old request", timestamp: 1 });
			harness.sessionManager.appendMessage({
				...answer,
				model: model.id,
				api: model.api,
				provider: model.provider,
				usage: { ...answer.usage, input: model.contextWindow + 1, totalTokens: model.contextWindow + 1 },
			});
			harness.session.refreshContext();
			await expect(submit(kind, "next input")).rejects.toThrow(/retain/i);
			expect(reasons).toEqual(["overflow"]);
			expect(harness.session.agent.getQueuedMessages("steer").map(getMessageText)).toEqual(["next input"]);
			expect(harness.faux.state.callCount).toBe(0);
		},
	);
});

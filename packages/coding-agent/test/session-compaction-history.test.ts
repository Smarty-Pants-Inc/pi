import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { SessionBeforeCompactEvent } from "../src/core/extensions/types.ts";
import { createHarness } from "./suite/harness.ts";

// smarty-dev#11897: real manual compaction, faux provider, native history isolation.
describe("compaction observer history isolation", () => {
	it("shares only frozen detached history, not mutable preparation or observer flags", async () => {
		const held: SessionBeforeCompactEvent[] = [];
		const errors: string[] = [];
		let customId = "";
		let originalLength = 0;
		const h = await createHarness({
			persistSession: true,
			settings: { compaction: { enabled: true, keepRecentTokens: 16, reserveTokens: 1024 } },
			extensionFactories: [
				(pi) => {
					pi.on("session_before_compact", (event) => {
						const revisionBeforeObserver = h.sessionManager.revision();
						held.push(event);
						originalLength = event.branchEntries.length;
						const entry = event.branchEntries.find((item) => item.id === customId);
						if (entry?.type !== "custom") throw new Error("missing custom entry");
						const data = entry.data as { nested: number[] };
						expect(Object.isFrozen(event.branchEntries)).toBe(true);
						expect(Object.isFrozen(entry)).toBe(true);
						expect(() => data.nested.push(2)).toThrow(TypeError);
						expect(() => {
							event.branchEntries.length = 0;
						}).toThrow(TypeError);
						expect(Reflect.set(event, "_fabricCompaction", true)).toBe(true);
						event.preparation.fileOps.read.add("observer-only");
						expect(h.sessionManager.revision()).toBe(revisionBeforeObserver);
					});
				},
				(pi) => {
					pi.on("session_before_compact", (event) => {
						const revisionBeforeObserver = h.sessionManager.revision();
						held.push(event);
						expect(event.branchEntries).toBe(held[0].branchEntries);
						expect(event.branchEntries.length).toBe(originalLength);
						expect(event.preparation).not.toBe(held[0].preparation);
						expect(event.preparation.fileOps.read.has("observer-only")).toBe(false);
						expect(Reflect.has(event, "_fabricCompaction")).toBe(false);
						expect(h.sessionManager.revision()).toBe(revisionBeforeObserver);
						return { cancel: true };
					});
				},
			],
		});
		try {
			h.sessionManager.appendMessage({ role: "user", content: "old content ".repeat(1000), timestamp: 1 });
			customId = h.sessionManager.appendCustomEntry("state", { nested: [1] });
			h.sessionManager.appendMessage({ role: "user", content: "recent content ".repeat(100), timestamp: 2 });
			await h.session.bindExtensions({ onError: (error) => errors.push(error.error) });
			const file = h.sessionManager.getSessionFile()!;
			const bytes = readFileSync(file);
			const originalEntries = structuredClone(h.sessionManager.getEntries());
			const revision = h.sessionManager.revision();
			await expect(h.session.compact()).rejects.toThrow("Compaction cancelled");
			expect(errors).toEqual([]);
			expect(held).toHaveLength(2);
			expect(held[0].signal).toBe(held[1].signal);
			const entry = held[0].branchEntries.find((item) => item.id === customId);
			if (entry?.type !== "custom") throw new Error("missing retained entry");
			expect(() => {
				entry.data = "late mutation";
			}).toThrow(TypeError);
			const entries = h.sessionManager.getEntries();
			expect(entries.slice(0, originalEntries.length)).toEqual(originalEntries);
			const suffix = entries.slice(originalEntries.length);
			expect(suffix).toHaveLength(2);
			const [outcomeEntry, queueEntry] = suffix;
			if (outcomeEntry?.type !== "custom" || queueEntry?.type !== "custom") {
				throw new Error("missing compaction outcome and queue entries");
			}
			expect(outcomeEntry).toEqual({
				type: "custom",
				id: expect.any(String),
				parentId: originalEntries.at(-1)?.id ?? null,
				timestamp: expect.any(String),
				customType: "pi.compaction-outcome",
				data: {
					version: 1,
					reason: "manual",
					outcome: "aborted",
					observedAt: expect.any(Number),
					queued: { steer: 0, followUp: 0 },
					held: { steer: 0, followUp: 0 },
				},
			});
			expect(queueEntry).toEqual({
				type: "custom",
				id: expect.any(String),
				parentId: outcomeEntry.id,
				timestamp: expect.any(String),
				customType: "pi.compaction-queue",
				data: {
					version: 1,
					outcomeId: outcomeEntry.id,
					phase: "idle",
					queued: { steer: 0, followUp: 0 },
					pendingSince: null,
				},
			});
			expect(h.sessionManager.revision()).toBeGreaterThan(revision);
			expect(readFileSync(file).subarray(0, bytes.length)).toEqual(bytes);
			expect(h.getPendingResponseCount()).toBe(0);
		} finally {
			await h.cleanup();
		}
	});
});

// A provider refusal must reach the user, not be answered by another model. This runs the real
// print/agent/runtime path with built-in Claude models as pi's model runtime loads them from the
// catalog (no fallback setting in models.json) and synthetic HTTP only. The stand-in behaves like
// the server: when a request asks for a server-side fallback, a fallback model answers in place of
// the refusal; when it does not, the requested model refuses with stop_reason "refusal".
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../src/core/agent-session.ts";
import { AgentSessionRuntime, type CreateAgentSessionRuntimeFactory } from "../src/core/agent-session-runtime.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { writeRawStdout } from "../src/core/output-guard.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { createTestResourceLoader } from "./utilities.ts";

// Capture what print mode would write to stdout: the user must not read another model's answer.
vi.mock("../src/core/output-guard.ts", () => ({
	writeRawStdout: vi.fn(),
	flushRawStdout: async () => {},
	waitForRawStdoutBackpressure: async () => {},
}));

type SentRequest = { beta: string | null; body: { model?: string; fallbacks?: { model: string }[] } };

let session: AgentSession | undefined;
let directory: string | undefined;
afterEach(async () => {
	await session?.abort();
	session?.dispose();
	session = undefined;
	if (directory) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	vi.mocked(writeRawStdout).mockClear();
});

function sse(events: object[]): Response {
	return new Response(
		events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{ status: 200, headers: { "content-type": "text/event-stream" } },
	);
}

function refused(model: string): Response {
	return sse([
		{ type: "message_start", message: { id: "msg_refused", model, usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 0 } },
		{ type: "message_stop" },
	]);
}

function answeredBy(model: string): Response {
	return sse([
		{ type: "message_start", message: { id: "msg_fallback", model, usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `replacement answer by ${model}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
		{ type: "message_stop" },
	]);
}

function standIn(sent: SentRequest[]) {
	return vi.fn(async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
		const request = input instanceof Request ? input : new Request(input, init);
		const body = (await request.json()) as SentRequest["body"];
		sent.push({ beta: request.headers.get("anthropic-beta"), body });
		const fallback = body.fallbacks?.[0]?.model;
		return fallback ? answeredBy(fallback) : refused(body.model ?? "unknown");
	});
}

async function host(modelId: "claude-fable-5-2" | "claude-fable-5") {
	directory = mkdtempSync(join(tmpdir(), "pi-print-refusal-"));
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("anthropic", async () => ({ type: "api_key", key: "synthetic-key" }));
	const createRuntime: CreateAgentSessionRuntimeFactory = async (options) => {
		const modelRuntime = await ModelRuntime.create({
			credentials,
			modelsPath: null,
			refreshOnCreate: false,
			allowModelNetwork: false,
		});
		const created = await createAgentSession({
			...options,
			modelRuntime,
			model: modelRuntime.getModel("anthropic", modelId),
			thinkingLevel: "off",
			noTools: "all",
			settingsManager: SettingsManager.inMemory({
				cacheWarming: "off",
				compaction: { enabled: false },
				retry: { enabled: false },
			}),
			resourceLoader: createTestResourceLoader(),
		});
		session = created.session;
		return {
			...created,
			services: {
				cwd: options.cwd,
				agentDir: options.agentDir,
				modelRuntime,
				settingsManager: session.settingsManager,
				resourceLoader: session.resourceLoader,
				diagnostics: [],
			},
			diagnostics: [],
		};
	};
	const created = await createRuntime({
		cwd: directory,
		agentDir: directory,
		sessionManager: SessionManager.inMemory(),
	});
	return new AgentSessionRuntime(created.session, created.services, createRuntime);
}

describe("print mode: a refusal from a built-in Claude model", () => {
	it.each(["claude-fable-5-2", "claude-fable-5"] as const)(
		"%s: the user gets the refusal error, and no other model answers",
		async (modelId) => {
			const sent: SentRequest[] = [];
			vi.stubGlobal("fetch", standIn(sent));
			const errors = vi.spyOn(console, "error").mockImplementation(() => {});
			const runtime = await host(modelId);
			const turn = session;

			const exitCode = await runPrintMode(runtime, { mode: "text", initialMessage: "Say hello." });

			// What the user sees: nothing on stdout, the refusal error on stderr, a failing exit code.
			expect(vi.mocked(writeRawStdout)).not.toHaveBeenCalled();
			expect(errors).toHaveBeenCalledWith("The model refused to complete the request");
			expect(exitCode).toBe(1);
			// What pi asked for: the requested model only, with no server-side fallback.
			expect(sent).toHaveLength(1);
			expect(sent[0].body.model).toBe(modelId);
			expect(sent[0].body.fallbacks).toBeUndefined();
			expect(String(sent[0].beta)).not.toContain("server-side-fallback");
			expect(turn?.state.messages.at(-1)).toMatchObject({
				role: "assistant",
				stopReason: "error",
				errorMessage: "The model refused to complete the request",
				content: [],
			});
		},
	);
});

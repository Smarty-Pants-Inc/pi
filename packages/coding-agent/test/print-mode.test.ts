import type { AssistantMessage, ImageContent } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession, PromptOptions } from "../src/core/agent-session.ts";
import { bindReceivedInputSession } from "../src/core/received-input.ts";
import type { SessionShutdownEvent } from "../src/index.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";

type EmitEvent = SessionShutdownEvent;

type FakeExtensionRunner = {
	hasHandlers: (eventType: string) => boolean;
	emit: ReturnType<typeof vi.fn<(event: EmitEvent) => Promise<void>>>;
};

type FakeSession = {
	sessionManager: { getHeader: () => object | undefined };
	agent: { waitForIdle: () => Promise<void>; subscribe: ReturnType<typeof vi.fn> };
	state: { messages: AssistantMessage[] };
	extensionRunner: FakeExtensionRunner;
	bindExtensions: ReturnType<typeof vi.fn>;
	subscribe: ReturnType<typeof vi.fn>;
	prompt: ReturnType<typeof vi.fn<(text: string, options?: PromptOptions) => Promise<void>>>;
	reload: ReturnType<typeof vi.fn>;
};

type FakeRuntimeHost = {
	session: FakeSession;
	newSession: ReturnType<typeof vi.fn>;
	fork: ReturnType<typeof vi.fn>;
	switchSession: ReturnType<typeof vi.fn>;
	dispose: ReturnType<typeof vi.fn>;
	setRebindSession: ReturnType<typeof vi.fn>;
};

function createAssistantMessage(options?: {
	text?: string;
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: options?.text ? [{ type: "text", text: options.text }] : [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options?.stopReason ?? "stop",
		errorMessage: options?.errorMessage,
		timestamp: Date.now(),
	};
}

function createRuntimeHost(assistantMessage: AssistantMessage): FakeRuntimeHost {
	const extensionRunner: FakeExtensionRunner = {
		hasHandlers: (eventType: string) => eventType === "session_shutdown",
		emit: vi.fn(async () => {}),
	};

	const state = { messages: [assistantMessage] };

	const session: FakeSession = {
		sessionManager: { getHeader: () => undefined },
		agent: { waitForIdle: async () => {}, subscribe: vi.fn(() => () => {}) },
		state,
		extensionRunner,
		bindExtensions: vi.fn(async () => {}),
		subscribe: vi.fn(() => () => {}),
		prompt: vi.fn(async (_text: string, _options?: PromptOptions) => {}),
		reload: vi.fn(async () => {}),
	};
	// Mode-only output/settlement fixture. Real ingress/persistence is covered by
	// test/suite/turn-provenance-mode-print.test.ts using the faux harness.
	bindReceivedInputSession(session as unknown as AgentSession, {
		prompt: async (input, options) => {
			if (input.images) await session.prompt(input.text, { ...options, images: input.images });
			else if (options) await session.prompt(input.text, options);
			else await session.prompt(input.text);
		},
		steer: async () => {
			throw new Error("Print mode does not steer");
		},
		followUp: async () => {
			throw new Error("Print mode does not follow up");
		},
	});

	return {
		session,
		newSession: vi.fn(async () => undefined),
		fork: vi.fn(async () => ({ selectedText: "" })),
		switchSession: vi.fn(async () => undefined),
		dispose: vi.fn(async () => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}),
		setRebindSession: vi.fn(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runPrintMode", () => {
	it("emits session_shutdown in text mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc" }];

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
			initialImages: images,
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("Say done", { images });
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	it("emits session_shutdown in json mode", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const { session } = runtimeHost;

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(0);
		expect(session.prompt).toHaveBeenCalledWith("hello");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	// smarty-dev#3200 / PR #114 round 4: settlement is authoritative even with a tool-result tail or length stop.
	it.each([false, true])("returns failure for settled error with tool-result tail: %s", async (toolTail) => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "truncated", stopReason: "length" }));
		if (toolTail)
			Object.assign(runtimeHost.session.state, {
				messages: [
					...runtimeHost.session.state.messages,
					{
						role: "toolResult",
						toolCallId: "partial",
						toolName: "read",
						content: [{ type: "text", text: "not executed" }],
						isError: true,
						timestamp: 0,
					},
				],
			});
		runtimeHost.session.subscribe.mockImplementation((listener) => {
			runtimeHost.session.prompt.mockImplementation(async () => {
				listener({ type: "agent_settled", outcome: "error" });
			});
			return () => {};
		});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "test",
		});
		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("Request error");
	});

	// pi#132 R4-9: a progressing reader slower than the 1000 ms shutdown drain still gets complete successful output.
	it("joins slow successful text output before the forced-shutdown drain budget", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		const written: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(((
			chunk: string | Uint8Array,
			callback?: (error?: Error | null) => void,
		) => {
			written.push(String(chunk));
			setTimeout(() => callback?.(), String(chunk).length > 0 ? 1500 : 0);
			return true;
		}) as typeof process.stdout.write);
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
		});
		expect(errorSpy).not.toHaveBeenCalled();
		expect(exitCode).toBe(0);
		expect(written.join("")).toBe("done\n");
	}, 10_000);

	it("emits session_shutdown and returns non-zero on assistant error", async () => {
		const runtimeHost = createRuntimeHost(
			createAssistantMessage({ stopReason: "error", errorMessage: "provider failure" }),
		);
		const { session } = runtimeHost;
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("provider failure");
		expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
		expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
	});

	// #10799
	it("warns on stderr and returns non-zero when the response was truncated", async () => {
		const runtimeHost = createRuntimeHost(createAssistantMessage({ stopReason: "length" }));
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalled();
	});

	// A signal during the final disposal used to hit no handler and kill pi mid-dispose.
	it("waits for the final disposal when SIGTERM arrives during it, and exits on a repeated SIGTERM", async () => {
		const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
		let finishDispose = () => {};
		runtimeHost.dispose.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					finishDispose = resolve;
				}),
		);
		const listenersBefore = process.listenerCount("SIGTERM");

		const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
			mode: "text",
			initialMessage: "Say done",
		});
		await vi.waitFor(() => expect(runtimeHost.dispose).toHaveBeenCalledTimes(1));
		expect(process.listenerCount("SIGTERM")).toBe(listenersBefore + 1);

		process.emit("SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(exitSpy).not.toHaveBeenCalled();
		expect(runtimeHost.dispose).toHaveBeenCalledTimes(1);

		process.emit("SIGTERM");
		expect(exitSpy).toHaveBeenCalledWith(143);

		finishDispose();
		await run;
		expect(process.listenerCount("SIGTERM")).toBe(listenersBefore);
	});

	// Windows emits SIGHUP when the console window is closed. pi used to listen for it only on POSIX,
	// so closing the window skipped session_shutdown and left the bash tool's processes running.
	it("disposes and exits on SIGHUP on Windows", async () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		try {
			const exitSpy = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
			const runtimeHost = createRuntimeHost(createAssistantMessage({ text: "done" }));
			let finishPrompt = () => {};
			runtimeHost.session.prompt.mockImplementation(
				() =>
					new Promise<void>((resolve) => {
						finishPrompt = resolve;
					}),
			);
			const listenersBefore = process.listenerCount("SIGHUP");

			const run = runPrintMode(runtimeHost as unknown as Parameters<typeof runPrintMode>[0], {
				mode: "text",
				initialMessage: "Say done",
			});
			await vi.waitFor(() => expect(runtimeHost.session.prompt).toHaveBeenCalledTimes(1));
			expect(process.listenerCount("SIGHUP")).toBe(listenersBefore + 1);

			process.emit("SIGHUP");
			await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(129));
			expect(runtimeHost.session.extensionRunner.emit).toHaveBeenCalledWith({
				type: "session_shutdown",
				reason: "quit",
			});

			finishPrompt();
			await run;
			expect(process.listenerCount("SIGHUP")).toBe(listenersBefore);
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});
});

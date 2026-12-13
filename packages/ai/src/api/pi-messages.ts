/**
 * pi-messages API implementation.
 *
 * Streams pi's own message protocol directly to a backend: the request is a
 * single POST of `{ model, context, options }` to `<baseUrl>/messages`, the
 * response is an SSE stream of serialized assistant-message events plus a
 * terminal `done`/`error` event. This is the wire protocol spoken by the
 * Radius gateway, but any backend implementing it can be used, e.g. via a
 * models.json custom provider with `"api": "pi-messages"`.
 */

import { getRequestDiagnosticSecrets } from "../auth/oauth/credential-response.ts";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	AssistantRecovery,
	CacheRetention,
	Model,
	ProviderEnv,
	SimpleStreamOptions,
	StreamFunction,
	StreamOptions,
	ThinkingLevel,
	ToolCall,
	TranscriptContext,
} from "../types.ts";
import { appendAssistantMessageDiagnostic, createAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { formatProviderError } from "../utils/error-body.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { providerHeadersToRecord } from "../utils/headers.ts";
import { getIdentityHeaders } from "../utils/identity.ts";
import { getProviderEnvValue } from "../utils/provider-env.ts";
import {
	markProviderStreamObserverFailure,
	PROVIDER_STREAM_OBSERVER_FAILED,
	providerResponse,
	providerStreamNotification,
} from "../utils/provider-observation.ts";
import { checkProviderRequest } from "../utils/provider-retry.ts";
import { classifyProviderFailure, validHttpStatus } from "../utils/recovery.ts";
import { SseDecoder } from "../utils/sse.ts";
import { ToolCallArgumentsStream } from "../utils/streaming-json.ts";

export interface PiMessagesOptions extends StreamOptions {
	reasoning?: ThinkingLevel;
	toolChoice?: "auto" | "none" | "required" | { type: "function"; function: { name: string } };
	/** Ask the backend for debug metadata (e.g. routing response headers). */
	debug?: boolean;
}

type PiMessagesUsage = AssistantMessage["usage"];
type PiMessagesStopReason = AssistantMessage["stopReason"];

/** Impact summary of a server-side message rewrite (e.g. a gateway policy). */
export type PiMessagesRewriteImpact = {
	policyId: string;
	policyVersion: number;
	changed: boolean;
	tokenCountChange: number;
	messageCountChange: number;
	systemPromptChanged: boolean;
};

/** Serialized assistant-message event as sent by a pi-messages backend. */
export type PiMessagesEvent =
	| { type: "start" }
	| { type: "text_start"; contentIndex: number }
	| { type: "text_delta"; contentIndex: number; delta: string }
	| { type: "text_end"; contentIndex: number; content: string; contentSignature?: string }
	| { type: "thinking_start"; contentIndex: number }
	| { type: "thinking_delta"; contentIndex: number; delta: string }
	| {
			type: "thinking_end";
			contentIndex: number;
			content: string;
			contentSignature?: string;
			redacted?: boolean;
	  }
	| { type: "toolcall_start"; contentIndex: number; id: string; toolName: string }
	| { type: "toolcall_delta"; contentIndex: number; delta: string }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall }
	| {
			type: "done";
			reason: Extract<PiMessagesStopReason, "stop" | "length" | "toolUse">;
			usage: PiMessagesUsage;
			responseId?: string;
			responseModel?: string;
			providerThinkingLevel?: string;
			rewrite?: PiMessagesRewriteImpact;
	  }
	| {
			type: "error";
			reason: Extract<PiMessagesStopReason, "aborted" | "error">;
			usage: PiMessagesUsage;
			errorMessage?: string;
			responseId?: string;
			responseModel?: string;
			providerThinkingLevel?: string;
			rewrite?: PiMessagesRewriteImpact;
	  };

type PiMessagesErrorBody = {
	error?: {
		message?: unknown;
		code?: unknown;
		details?: unknown;
		[key: string]: unknown;
	};
};

/**
 * Closed categories of a pi-messages error response. A backend `error.code` contributes only through this
 * exact allow-list; any other code is not published.
 */
export type PiMessagesErrorCategory =
	| "unauthorized"
	| "forbidden"
	| "not_found"
	| "rate_limited"
	| "quota_exceeded"
	| "overloaded"
	| "context_length_exceeded"
	| "invalid_request"
	| "server_error"
	| "timeout";

const PI_MESSAGES_ERROR_CATEGORIES: Readonly<Record<string, PiMessagesErrorCategory>> = {
	unauthorized: "unauthorized",
	authentication_error: "unauthorized",
	invalid_api_key: "unauthorized",
	forbidden: "forbidden",
	permission_denied: "forbidden",
	not_found: "not_found",
	model_not_found: "not_found",
	rate_limited: "rate_limited",
	rate_limit: "rate_limited",
	rate_limit_exceeded: "rate_limited",
	too_many_requests: "rate_limited",
	quota_exceeded: "quota_exceeded",
	insufficient_quota: "quota_exceeded",
	overloaded: "overloaded",
	busy: "overloaded",
	server_busy: "overloaded",
	unavailable: "overloaded",
	context_length_exceeded: "context_length_exceeded",
	invalid_request: "invalid_request",
	invalid_request_error: "invalid_request",
	bad_request: "invalid_request",
	server_error: "server_error",
	internal_error: "server_error",
	api_error: "server_error",
	timeout: "timeout",
};

/**
 * A non-2xx pi-messages response, as owned values only (smarty-dev#5822, pi#202 round 2): the validated HTTP
 * status, an allow-listed category and the recovery decision classified privately from the original body. The
 * backend's message, code, body and status text are never kept on the error, its message or any diagnostic.
 */
export class PiMessagesResponseError extends Error {
	readonly status: number | undefined;
	readonly category: PiMessagesErrorCategory | undefined;
	readonly recovery: AssistantRecovery;

	constructor(status: number | undefined, category: PiMessagesErrorCategory | undefined, recovery: AssistantRecovery) {
		const detail = [status === undefined ? undefined : `HTTP ${status}`, category].filter(Boolean).join(", ");
		super(detail ? `Provider request failed (${detail})` : "Provider request failed");
		this.name = "PiMessagesResponseError";
		this.status = status;
		this.category = category;
		this.recovery = recovery;
	}
}

function parsePiMessagesErrorBody(body: string): PiMessagesErrorBody | undefined {
	try {
		const parsed = JSON.parse(body) as PiMessagesErrorBody | null;
		const error = parsed?.error;
		return parsed && typeof error === "object" && error !== null && !Array.isArray(error) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Classify a non-2xx response privately and keep only owned values. The original message, code and body are read
 * here for classification and then dropped.
 */
function createPiMessagesResponseError(
	model: Model<"pi-messages">,
	response: Response,
	body: string,
): PiMessagesResponseError {
	const error = parsePiMessagesErrorBody(body)?.error;
	const code = typeof error?.code === "string" ? error.code : undefined;
	const category =
		code !== undefined && Object.hasOwn(PI_MESSAGES_ERROR_CATEGORIES, code)
			? PI_MESSAGES_ERROR_CATEGORIES[code]
			: undefined;
	const status = validHttpStatus(response.status);
	const recovery = classifyProviderFailure({
		text: [typeof error?.message === "string" ? error.message : undefined, code, body].filter(Boolean).join("\n"),
		status,
		provider: model.provider,
	});
	return new PiMessagesResponseError(status, category, recovery);
}

function createEmptyUsage(): PiMessagesUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** A wire count or cost: finite, non-negative and bounded, so summed totals stay finite. */
function boundUsageNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? Math.min(value, Number.MAX_SAFE_INTEGER)
		: 0;
}

/**
 * Copy only the known usage fields from a terminal wire event. The backend is untrusted: a
 * missing, negative, string or overflowing value would otherwise corrupt token and cost totals
 * (smarty-dev#5443 T-F6-usage).
 */
function boundUsage(value: unknown): PiMessagesUsage {
	const wire =
		typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	const wireCost =
		typeof wire.cost === "object" && wire.cost !== null && !Array.isArray(wire.cost)
			? (wire.cost as Record<string, unknown>)
			: {};
	const usage: PiMessagesUsage = {
		input: boundUsageNumber(wire.input),
		output: boundUsageNumber(wire.output),
		cacheRead: boundUsageNumber(wire.cacheRead),
		cacheWrite: boundUsageNumber(wire.cacheWrite),
		totalTokens: boundUsageNumber(wire.totalTokens),
		cost: {
			input: boundUsageNumber(wireCost.input),
			output: boundUsageNumber(wireCost.output),
			cacheRead: boundUsageNumber(wireCost.cacheRead),
			cacheWrite: boundUsageNumber(wireCost.cacheWrite),
			total: boundUsageNumber(wireCost.total),
		},
	};
	if (typeof wire.reasoning === "number" && wire.reasoning >= 0) usage.reasoning = boundUsageNumber(wire.reasoning);
	if (typeof wire.cacheWrite1h === "number" && wire.cacheWrite1h >= 0)
		usage.cacheWrite1h = boundUsageNumber(wire.cacheWrite1h);
	return usage;
}

function isWireObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize an untrusted wire `toolcall_end` tool call to the declared `ToolCall` fields. A missing or mistyped
 * field falls back to `fallback`, the block `toolcall_start` and the deltas built. This only validates: the values
 * come from this stream's own `JSON.parse`, and the stream's publication projector copies every published value,
 * so no second copy is taken here.
 */
function normalizeWireToolCall(value: unknown, fallback: ToolCall | undefined): ToolCall {
	const source = isWireObject(value) ? value : {};
	const text = (key: "id" | "name" | "thoughtSignature" | "namespace"): string | undefined => {
		const field = source[key];
		return typeof field === "string" ? field : typeof fallback?.[key] === "string" ? fallback[key] : undefined;
	};
	const thoughtSignature = text("thoughtSignature");
	const namespace = text("namespace");
	return {
		type: "toolCall",
		id: text("id") ?? "",
		name: text("name") ?? "",
		arguments: isWireObject(source.arguments)
			? (source.arguments as ToolCall["arguments"])
			: isWireObject(fallback?.arguments)
				? fallback.arguments
				: {},
		...(thoughtSignature === undefined ? {} : { thoughtSignature }),
		...(namespace === undefined ? {} : { namespace }),
	};
}

function appendRewriteDiagnostic(message: AssistantMessage, rewrite: PiMessagesRewriteImpact | undefined): void {
	if (!rewrite) {
		return;
	}
	// The owned type only, never the wire `rewrite` fields (smarty-dev#5822 N5682).
	appendAssistantMessageDiagnostic(message, createAssistantMessageDiagnostic("pi_messages_rewrite"));
}

function createEventConverter(model: Model<"pi-messages">) {
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: "pending",
		timestamp: Date.now(),
	};
	const toolArguments = new Map<number, ToolCallArgumentsStream>();

	return (event: PiMessagesEvent): AssistantMessageEvent => {
		if ("contentIndex" in event) {
			// The index comes from the wire and keys the content array: `__proto__` would reach Array.prototype, and a huge
			// index would make a sparse array of billions of holes. A start adds the next block; other events need one.
			const index: unknown = event.contentIndex;
			const limit = event.type.endsWith("_start") ? partial.content.length : partial.content.length - 1;
			if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index > limit) {
				throw new Error(`Invalid contentIndex ${JSON.stringify(index)} in pi-messages ${event.type} event`);
			}
		}
		switch (event.type) {
			case "done":
				Object.assign(partial, {
					stopReason: event.reason,
					usage: boundUsage(event.usage),
					responseId: event.responseId,
				});
				if (event.responseModel !== undefined) {
					partial.responseModel = event.responseModel;
				}
				if (event.providerThinkingLevel !== undefined) {
					partial.providerThinkingLevel = event.providerThinkingLevel;
				}
				appendRewriteDiagnostic(partial, event.rewrite);
				return { type: "done", reason: event.reason, message: partial };
			case "error": {
				// The wire error text only classifies; the published text is owned (smarty-dev#5822, pi#202 round 3).
				const recovery = classifyProviderFailure({
					text: typeof event.errorMessage === "string" ? event.errorMessage : undefined,
					provider: model.provider,
				});
				Object.assign(partial, {
					stopReason: event.reason,
					usage: boundUsage(event.usage),
					errorMessage: formatProviderError({ recovery }),
					recovery,
					responseId: event.responseId,
				});
				if (event.responseModel !== undefined) {
					partial.responseModel = event.responseModel;
				}
				if (event.providerThinkingLevel !== undefined) {
					partial.providerThinkingLevel = event.providerThinkingLevel;
				}
				appendRewriteDiagnostic(partial, event.rewrite);
				return { type: "error", reason: event.reason, error: partial };
			}
			case "start":
				break;
			case "text_start":
				partial.content[event.contentIndex] = { type: "text", text: "" };
				break;
			case "text_delta":
				(partial.content[event.contentIndex] as { text: string }).text += event.delta;
				break;
			case "text_end":
				Object.assign(partial.content[event.contentIndex]!, {
					text: event.content,
					textSignature: event.contentSignature,
				});
				break;
			case "thinking_start":
				partial.content[event.contentIndex] = { type: "thinking", thinking: "" };
				break;
			case "thinking_delta":
				(partial.content[event.contentIndex] as { thinking: string }).thinking += event.delta;
				break;
			case "thinking_end":
				Object.assign(partial.content[event.contentIndex]!, {
					thinking: event.content,
					thinkingSignature: event.contentSignature,
					redacted: event.redacted,
				});
				break;
			case "toolcall_start":
				partial.content[event.contentIndex] = {
					type: "toolCall",
					id: event.id,
					name: event.toolName,
					arguments: {},
				};
				toolArguments.set(event.contentIndex, new ToolCallArgumentsStream());
				break;
			case "toolcall_delta": {
				const args = toolArguments.get(event.contentIndex);
				if (args !== undefined)
					(partial.content[event.contentIndex] as ToolCall).arguments = args.append(event.delta);
				break;
			}
			case "toolcall_end":
				// The wire object is untrusted: admit only the declared ToolCall fields.
				partial.content[event.contentIndex] = normalizeWireToolCall(
					event.toolCall,
					partial.content[event.contentIndex] as ToolCall | undefined,
				);
				toolArguments.delete(event.contentIndex);
				return {
					type: "toolcall_end",
					contentIndex: event.contentIndex,
					toolCall: partial.content[event.contentIndex] as ToolCall,
					partial,
				};
		}

		return { ...event, partial } as AssistantMessageEvent;
	};
}

async function* readPiMessagesEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<PiMessagesEvent> {
	const reader = stream.getReader();
	const sse = new SseDecoder();

	try {
		while (true) {
			const { done, value } = await reader.read();
			const events = done ? sse.end() : sse.push(value);

			for (const { data } of events) {
				const text = data.trim();
				const event = text && text !== "[DONE]" ? (JSON.parse(text) as PiMessagesEvent | null) : undefined;
				if (event) {
					yield event;
				}
			}

			if (done) {
				break;
			}
		}
	} finally {
		reader.releaseLock();
	}
}

function createErrorEvent(model: Model<"pi-messages">, error: unknown, aborted: boolean): AssistantMessageEvent {
	const reason = aborted ? "aborted" : "error";
	const assistantMessage: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: reason,
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};

	if (!aborted && error instanceof PiMessagesResponseError) {
		// Classified privately from the status and original body before the error was built (smarty-dev#5822 C3).
		assistantMessage.recovery = error.recovery;
		// The owned type only; the URL, status and body stay private (smarty-dev#5822 N5682).
		appendAssistantMessageDiagnostic(
			assistantMessage,
			createAssistantMessageDiagnostic("pi_messages_response_failure"),
		);
	}

	return { type: "error", reason, error: assistantMessage };
}

function resolveCacheRetention(cacheRetention?: CacheRetention, env?: ProviderEnv): CacheRetention | undefined {
	if (cacheRetention) {
		return cacheRetention;
	}
	// Backend defaults apply when unset; only the legacy env opt-in is mapped.
	return getProviderEnvValue("PI_CACHE_RETENTION", env) === "long" ? "long" : undefined;
}

export const stream: StreamFunction<"pi-messages", PiMessagesOptions> = (
	model: Model<"pi-messages">,
	context: TranscriptContext,
	options?: PiMessagesOptions,
): AssistantMessageEventStream => {
	const diagnosticSecrets = getRequestDiagnosticSecrets(model, options);
	const eventStream = new AssistantMessageEventStream(diagnosticSecrets);
	const convertEvent = createEventConverter(model);
	let observerFailed = false;

	void (async () => {
		try {
			const apiKey = options?.apiKey;
			if (!apiKey) {
				throw new Error(`No API key provided for provider "${model.provider}"`);
			}

			const url = new URL(`${model.baseUrl.replace(/\/+$/u, "")}/messages`);
			if (options?.debug) {
				url.searchParams.set("debug", "1");
			}

			let payload: unknown = {
				model: model.id,
				context,
				options: {
					temperature: options?.temperature,
					maxTokens: options?.maxTokens,
					reasoning: options?.reasoning,
					cacheRetention: resolveCacheRetention(options?.cacheRetention, options?.env),
					sessionId: options?.sessionId,
					toolChoice: options?.toolChoice,
				},
			};
			const nextPayload = await options?.onPayload?.(payload, model);
			if (nextPayload !== undefined) {
				payload = nextPayload;
			}

			checkProviderRequest(options);
			const response = await (options?.fetch ?? globalThis.fetch)(url, {
				method: "POST",
				headers: providerHeadersToRecord(
					getIdentityHeaders(model, options?.identity),
					{
						authorization: `Bearer ${apiKey}`,
						accept: "text/event-stream",
						"content-type": "application/json",
					},
					options?.headers,
				),
				body: JSON.stringify(payload),
				signal: options?.signal,
			});

			await options?.onResponse?.(providerResponse(response.status));

			if (!response.ok) {
				const body = await response.text();
				throw createPiMessagesResponseError(model, response, body);
			}
			if (!response.body) {
				throw new Error(`${model.provider} response has no body`);
			}

			for await (const piEvent of readPiMessagesEvents(response.body)) {
				try {
					await options?.onProviderStreamEvent?.(providerStreamNotification());
				} catch {
					// The observer's thrown value is dropped, not kept as `cause` (smarty-dev#5822, pi#202 round 2).
					observerFailed = true;
					throw new Error(PROVIDER_STREAM_OBSERVER_FAILED);
				}
				const event = convertEvent(piEvent);
				eventStream.push(event);
				if (event.type === "done" || event.type === "error") {
					return;
				}
			}

			throw new Error(`${model.provider} stream ended without a terminal event`);
		} catch (error) {
			const event = createErrorEvent(model, error, options?.signal?.aborted ?? false);
			// An observer rejection is never retried, whatever its text or status (smarty-dev#5822 C1).
			if (observerFailed && event.type === "error") markProviderStreamObserverFailure(event.error);
			eventStream.push(event);
		}
	})();

	return eventStream;
};

export const streamSimple: StreamFunction<"pi-messages", SimpleStreamOptions> = (
	model: Model<"pi-messages">,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream => {
	const extra = options as PiMessagesOptions | undefined;
	return stream(model, context, {
		...options,
		reasoning: options?.reasoning,
		toolChoice: options?.toolChoice,
		debug: extra?.debug,
	});
};

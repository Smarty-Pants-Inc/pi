// The assistant-message publication projector (smarty-dev#5822 C2) and its owned diagnostics (N5682).
//
// A published diagnostic is rebuilt from a closed list of Pi-owned types and a locally generated timestamp. No
// provider error, name, stack, cause, error code, nested details or provider timestamp has an output path, so
// neither a numeric `.code` nor any nested value can carry a credential equivalent into an event, result,
// callback or session file through diagnostics. The separate rawStopDetails and fallback fields below are
// explicit, bounded, untrusted record-only exceptions; neither is an owned diagnostic or a recovery input.

import type { AssistantMessage, TextContent, ThinkingContent, ToolCall } from "../types.ts";
import { isolateValue } from "./assistant-message-snapshot.ts";

/** Diagnostic types Pi publishes. A type outside this list is dropped. */
export const ASSISTANT_DIAGNOSTIC_TYPES = [
	"provider_limit",
	"provider_stream_observer_error",
	"provider_transport_failure",
	"pi_messages_response_failure",
	"pi_messages_rewrite",
	"anthropic_input_transformations",
	"anthropic_strict_tools_fallback",
	"anthropic_thread_fallback",
	"bedrock_strict_tools_fallback",
	"openai_input_transformations",
	"anthropic_model_fallback",
	"request_images_omitted",
] as const;

export type AssistantMessageDiagnosticType = (typeof ASSISTANT_DIAGNOSTIC_TYPES)[number];

export interface AssistantMessageDiagnostic {
	type: AssistantMessageDiagnosticType;
	/** Local time Pi recorded the diagnostic. */
	timestamp: number;
	/** Input transformations: number of thinking blocks the provider dropped from the input. */
	thinkingBlocksDropped?: number;
	/** `anthropic_model_fallback` only: Pi's count of observed fallback markers, including start markers. */
	fallbackCount?: number;
	/** `request_images_omitted` only: Pi's count of image blocks omitted from the final request. */
	imagesOmitted?: number;
	/** `request_images_omitted` only: UTF-8 JSON bytes saved, including omission notices. */
	bytesSaved?: number;
}

const DIAGNOSTIC_TYPES: ReadonlySet<string> = new Set(ASSISTANT_DIAGNOSTIC_TYPES);

/** Bounds of the owned counts; provider-supplied numeric values are never published. */
const MAX_THINKING_BLOCKS_DROPPED = 100_000;
const MAX_FALLBACK_COUNT = 100_000;
const MAX_IMAGES_OMITTED = 100_000;
const MAX_REQUEST_BYTES_SAVED = 1024 * 1024 * 1024;

/** Diagnostics Pi created or rebuilt; re-projection keeps their local timestamps. */
const ownedDiagnostics = new WeakSet<object>();

export function formatThrownValue(value: unknown): string {
	if (value instanceof Error) return value.message || value.name;
	if (typeof value === "string") return value;
	return String(value);
}

/** A new owned diagnostic of `type`, recorded now. */
export function createAssistantMessageDiagnostic(type: AssistantMessageDiagnosticType): AssistantMessageDiagnostic {
	const diagnostic: AssistantMessageDiagnostic = { type, timestamp: Date.now() };
	ownedDiagnostics.add(diagnostic);
	return diagnostic;
}

function boundedRequestCount(value: unknown, maximum: number): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, maximum) : undefined;
}

/** Build Pi's owned request-image omission summary; never pass provider counts to this helper. */
export function createRequestImagesOmittedDiagnostic(
	imagesOmitted: number,
	bytesSaved: number,
): AssistantMessageDiagnostic {
	const diagnostic = createAssistantMessageDiagnostic("request_images_omitted");
	const images = boundedRequestCount(imagesOmitted, MAX_IMAGES_OMITTED);
	const bytes = boundedRequestCount(bytesSaved, MAX_REQUEST_BYTES_SAVED);
	if (images !== undefined) diagnostic.imagesOmitted = images;
	if (bytes !== undefined) diagnostic.bytesSaved = bytes;
	return diagnostic;
}

export function appendAssistantMessageDiagnostic<T extends { diagnostics?: AssistantMessageDiagnostic[] }>(
	message: T,
	diagnostic: AssistantMessageDiagnostic,
): void {
	message.diagnostics = [...(message.diagnostics ?? []), diagnostic];
}

/**
 * Rebuild a message's diagnostics for publication: closed types only, local timestamps, and bounded owned
 * counts. Everything else on a diagnostic, including any `details`, `error` or provider timestamp, is
 * dropped. Returns undefined when nothing remains.
 */
export function projectAssistantMessageDiagnostics(value: unknown): AssistantMessageDiagnostic[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const projected: AssistantMessageDiagnostic[] = [];
	for (const diagnostic of value) {
		if (typeof diagnostic !== "object" || diagnostic === null) continue;
		const { type, timestamp, thinkingBlocksDropped, fallbackCount, imagesOmitted, bytesSaved } = diagnostic as Record<
			string,
			unknown
		>;
		if (typeof type !== "string" || !DIAGNOSTIC_TYPES.has(type)) continue;
		const rebuilt = createAssistantMessageDiagnostic(type as AssistantMessageDiagnosticType);
		const owned = ownedDiagnostics.has(diagnostic);
		if (owned && typeof timestamp === "number") rebuilt.timestamp = timestamp;
		// A count is Pi's only when Pi created the diagnostic; a producer-supplied number could be a credential
		// or a fragment of one, so it is dropped (smarty-dev#5822 pi#202 round 2).
		if (
			owned &&
			(type === "anthropic_input_transformations" || type === "openai_input_transformations") &&
			typeof thinkingBlocksDropped === "number" &&
			Number.isSafeInteger(thinkingBlocksDropped) &&
			thinkingBlocksDropped >= 0
		) {
			rebuilt.thinkingBlocksDropped = Math.min(thinkingBlocksDropped, MAX_THINKING_BLOCKS_DROPPED);
		}
		if (
			owned &&
			type === "anthropic_model_fallback" &&
			typeof fallbackCount === "number" &&
			Number.isSafeInteger(fallbackCount) &&
			fallbackCount >= 0
		) {
			rebuilt.fallbackCount = Math.min(fallbackCount, MAX_FALLBACK_COUNT);
		}
		if (owned && type === "request_images_omitted") {
			const images = boundedRequestCount(imagesOmitted, MAX_IMAGES_OMITTED);
			const bytes = boundedRequestCount(bytesSaved, MAX_REQUEST_BYTES_SAVED);
			if (images !== undefined) rebuilt.imagesOmitted = images;
			if (bytes !== undefined) rebuilt.bytesSaved = bytes;
		}
		projected.push(rebuilt);
	}
	return projected.length === 0 ? undefined : projected;
}

// Snapshot copies of content blocks with closed key sets: adapter scratch fields (`index`, `partialJson`,
// `partialArgs`, ...) are never copied, and later mutation of the source cannot reach the copy. Arbitrary values
// (tool arguments, usage, deferred handles, unknown blocks) are copied with `isolateValue`, which keeps Map/Set
// aliases and cycles, native Error classes and fields, own `__proto__` data keys and resizable buffers
// (smarty-dev#5443, pi#159).

export function cloneTextContent(content: TextContent): TextContent {
	return {
		type: "text",
		text: content.text,
		...(content.textSignature === undefined ? {} : { textSignature: content.textSignature }),
	};
}

export function cloneThinkingContent(content: ThinkingContent): ThinkingContent {
	return {
		type: "thinking",
		thinking: content.thinking,
		...(content.thinkingSignature === undefined ? {} : { thinkingSignature: content.thinkingSignature }),
		...(content.redacted === undefined ? {} : { redacted: content.redacted }),
	};
}

export function cloneToolCall(toolCall: ToolCall): ToolCall {
	return toolCallWithArguments(toolCall, isolateValue(toolCall.arguments));
}

/** The closed `ToolCall` key set around `args`, an already isolated copy of `toolCall.arguments`. */
function toolCallWithArguments(toolCall: ToolCall, args: ToolCall["arguments"]): ToolCall {
	return {
		type: "toolCall",
		id: toolCall.id,
		name: toolCall.name,
		arguments: args,
		...(toolCall.thoughtSignature === undefined ? {} : { thoughtSignature: toolCall.thoughtSignature }),
		...(toolCall.namespace === undefined ? {} : { namespace: toolCall.namespace }),
	};
}

type AssistantContent = TextContent | ThinkingContent | ToolCall;

/**
 * The arbitrary value of a block that the projector copies: tool arguments, or a whole block of an unknown type.
 * Text and thinking blocks have only closed scalar fields.
 */
function arbitraryContentValue(block: AssistantContent): unknown {
	switch (block.type) {
		case "text":
		case "thinking":
			return undefined;
		case "toolCall":
			return block.arguments;
		default:
			return block;
	}
}

/** Rebuild `block` around `isolated`, its arbitrary value from the message's one isolation pass. */
function cloneAssistantContent(block: AssistantContent, isolated: unknown): AssistantContent {
	switch (block.type) {
		case "text":
			return cloneTextContent(block);
		case "thinking":
			return cloneThinkingContent(block);
		case "toolCall":
			return toolCallWithArguments(block, isolated as ToolCall["arguments"]);
		default:
			// Not an assistant block type: keep a detached snapshot rather than the live object.
			return isolated as AssistantContent;
	}
}

/**
 * Provider stop values Pi publishes as `rawStopReason` (smarty-dev#5822 design rule 4). Every other value,
 * including any free-text suffix, is published as `other`.
 */
const KNOWN_RAW_STOP_REASONS: ReadonlySet<string> = new Set([
	// Anthropic and Bedrock
	"end_turn",
	"max_tokens",
	"stop_sequence",
	"tool_use",
	"pause_turn",
	"refusal",
	"model_context_window_exceeded",
	"guardrail_intervened",
	"content_filtered",
	// OpenAI-compatible Completions and Mistral
	"stop",
	"length",
	"tool_calls",
	"function_call",
	"content_filter",
	"network_error",
	"model_length",
	"error",
	"end",
	"sensitive",
	// OpenRouter reports normalized and native stop reasons together.
	"stop.MALFORMED_RESPONSE",
	"stop.end_turn",
	"stop.OTHER",
	"stop.SAFETY",
	"tool_calls.STOP",
	"error.MALFORMED_FUNCTION_CALL",
	// OpenAI Responses and Codex (`status` or `status.incompleteReason`)
	"completed",
	"failed",
	"cancelled",
	"incomplete",
	"incomplete.max_output_tokens",
	"incomplete.content_filter",
	"incomplete.server_error",
	"incomplete.max_time_limit",
	// Google Generative AI and Vertex
	"STOP",
	"MAX_TOKENS",
	"SAFETY",
	"RECITATION",
	"LANGUAGE",
	"OTHER",
	"BLOCKLIST",
	"PROHIBITED_CONTENT",
	"SPII",
	"MALFORMED_FUNCTION_CALL",
	"MALFORMED_RESPONSE",
	"CONTINUATION",
	"requires_action",
	"IMAGE_SAFETY",
	"UNEXPECTED_TOOL_CALL",
	"FINISH_REASON_UNSPECIFIED",
]);

/** A known provider stop value, else `other`; a provider can never choose free text here. */
export function closedRawStopReason(value: unknown): string {
	return typeof value === "string" && KNOWN_RAW_STOP_REASONS.has(value) ? value : "other";
}

const MAX_STOP_DETAILS_BYTES = 4096;

/** Publication phase of a message: in progress, completed successfully, or failed or aborted. */
export type PublicationPhase = "partial" | "success" | "failure";

const SUCCESS_STOP_REASONS: ReadonlySet<string> = new Set(["stop", "length", "toolUse", "deferred"]);

/** The phase of a terminal message: success only for a success stop reason; a pending result is partial. */
export function terminalPhase(message: AssistantMessage): PublicationPhase {
	if (SUCCESS_STOP_REASONS.has(message.stopReason)) return "success";
	return message.stopReason === "pending" ? "partial" : "failure";
}

/**
 * The one publication projector. It returns a new message and never changes the producer's object, which keeps
 * private protocol state such as Codex's `responseId` continuation. The copy has a closed key set and snapshot
 * content, usage and diagnostics, so a queued partial cannot pick up later mutations and a consumer cannot
 * mutate adapter state. Wire metadata (`responseId`, `responseModel`, `providerThinkingLevel`) is published only
 * with a successful result, never on a partial or a failed or aborted message, except for the record-only
 * responseId of an Anthropic refusal. The stream adds the owned recovery decision and carries the private
 * throttle wait (`AssistantMessageEventStream`).
 */
export function projectAssistantMessage(message: AssistantMessage, phase: PublicationPhase): AssistantMessage {
	const content = Array.isArray(message.content) ? message.content : [];
	// One isolation pass per published message: a value reachable from two fields (two tool calls' arguments, or
	// arguments and `deferred`) keeps one copy and its cycles, as one structuredClone of the message would. The
	// closed-key rebuild below then picks the copies; no second snapshot is taken. `map` keeps holes.
	const isolated = isolateValue({
		content: content.map(arbitraryContentValue),
		usage: message.usage,
		deferred: message.deferred,
	});
	const projected: AssistantMessage = {
		role: "assistant",
		content: content.map((block, index) => cloneAssistantContent(block, isolated.content[index])),
		api: message.api,
		provider: message.provider,
		model: message.model,
		usage: isolated.usage,
		stopReason: message.stopReason,
		timestamp: message.timestamp,
	};
	if (phase === "success") {
		if (message.responseModel !== undefined) projected.responseModel = message.responseModel;
		if (message.responseId !== undefined) projected.responseId = message.responseId;
		if (message.providerThinkingLevel !== undefined) projected.providerThinkingLevel = message.providerThinkingLevel;
	}
	if (
		phase === "failure" &&
		message.api === "anthropic-messages" &&
		message.stopReason === "error" &&
		message.rawStopReason === "refusal" &&
		typeof message.responseId === "string"
	) {
		projected.responseId = message.responseId;
	}
	// Fallback blocks are terminal-only records, not streamed content or recovery inputs. Rebuild each item
	// with closed keys so producer/consumer mutations and extra properties cannot cross publication.
	if (phase !== "partial" && message.api === "anthropic-messages" && Array.isArray(message.fallback)) {
		const fallback: NonNullable<AssistantMessage["fallback"]> = [];
		for (const record of message.fallback) {
			if (
				!record ||
				(record.position !== "start" && record.position !== "mid-output") ||
				!Number.isSafeInteger(record.blockIndex) ||
				record.blockIndex < 0
			)
				continue;
			const rebuilt: (typeof fallback)[number] = {
				position: record.position,
				blockIndex: record.blockIndex,
				blockState: "discarded",
			};
			if (
				record.blockState === "retained" &&
				typeof record.rawBlock === "string" &&
				new TextEncoder().encode(record.rawBlock).length <= MAX_STOP_DETAILS_BYTES
			) {
				rebuilt.rawBlock = record.rawBlock;
				rebuilt.blockState = "retained";
			} else if (
				record.blockState === "discarded" &&
				Number.isSafeInteger(record.blockBytes) &&
				record.blockBytes! >= 0 &&
				typeof record.blockSha256 === "string" &&
				/^[a-f0-9]{64}$/.test(record.blockSha256)
			) {
				rebuilt.blockBytes = record.blockBytes;
				rebuilt.blockSha256 = record.blockSha256;
			}
			fallback.push(rebuilt);
		}
		if (fallback.length > 0) projected.fallback = fallback;
	}
	// Replay metadata is a closed, terminal-only record, never provider content or a recovery input.
	if (phase !== "partial" && message.retry?.count === 1 && message.retry.reason === "midstream_overload") {
		projected.retry = { count: 1, reason: "midstream_overload" };
	}
	if (message.thinkingLevel !== undefined) projected.thinkingLevel = message.thinkingLevel;
	const diagnostics = projectAssistantMessageDiagnostics(message.diagnostics);
	if (diagnostics !== undefined) projected.diagnostics = diagnostics;
	if (message.deferred !== undefined) projected.deferred = isolated.deferred;
	if (message.errorMessage !== undefined) projected.errorMessage = message.errorMessage;
	// Only the two owned hints are published; anything else a producer put there is dropped.
	if (message.errorHint === "bedrock_data_retention" || message.errorHint === "chatgpt_usage") {
		projected.errorHint = message.errorHint;
	}
	if (message.rawStopReason !== undefined) projected.rawStopReason = closedRawStopReason(message.rawStopReason);
	// Keep the record-only field on refusal failures only; never merge it into error text, content or owned diagnostics.
	if (
		phase === "failure" &&
		message.api === "anthropic-messages" &&
		message.stopReason === "error" &&
		message.rawStopReason === "refusal"
	) {
		if (message.stopDetailsState === "absent") projected.stopDetailsState = "absent";
		if (
			message.stopDetailsState === "retained" &&
			typeof message.rawStopDetails === "string" &&
			new TextEncoder().encode(message.rawStopDetails).length <= MAX_STOP_DETAILS_BYTES
		) {
			projected.rawStopDetails = message.rawStopDetails;
			projected.stopDetailsState = "retained";
		}
		// Injected-client details are discarded even below the size cap.
		if (
			message.stopDetailsState === "discarded" &&
			Number.isSafeInteger(message.stopDetailsBytes) &&
			message.stopDetailsBytes! >= 0 &&
			typeof message.stopDetailsSha256 === "string" &&
			/^[a-f0-9]{64}$/.test(message.stopDetailsSha256)
		) {
			projected.stopDetailsState = "discarded";
			projected.stopDetailsBytes = message.stopDetailsBytes;
			projected.stopDetailsSha256 = message.stopDetailsSha256;
		}
	}
	if (message.endTurn !== undefined) projected.endTurn = message.endTurn;
	if (message.durationMs !== undefined) projected.durationMs = message.durationMs;
	return projected;
}

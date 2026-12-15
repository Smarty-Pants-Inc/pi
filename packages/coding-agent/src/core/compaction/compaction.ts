/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import type { AgentMessage, StreamFn, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	contentText,
	getCurrentSystemMessage,
	isRetryableAssistantError,
	normalizeContext,
	type RetryCallbacks,
	type RetryPolicy,
	retryAssistantCall,
	uuidv7,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	Model,
	SimpleStreamOptions,
	SystemMessage,
	TranscriptContext,
	Usage,
} from "@earendil-works/pi-ai/compat";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { convertToLlm } from "../messages.ts";
import {
	buildSessionProjection,
	type CompactionEntry,
	type ProjectedSessionEntry,
	type SessionEntry,
	type SessionProjection,
	sessionEntryToContextMessages,
} from "../session-manager.ts";
import { combineUsage } from "../usage-totals.ts";
import {
	computeFileLists,
	createFileOps,
	extractFileOpsFromMessage,
	type FileOperations,
	formatFileOperations,
	SUMMARIZATION_SYSTEM_PROMPT,
	serializeConversation,
} from "./utils.ts";

// ============================================================================
// File Operation Tracking
// ============================================================================

/** Details stored in CompactionEntry.details for file tracking */
export interface CompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
	/** Native summary-operation time including auth/retries/fallback; excludes checkpoint append and hooks. */
	durationMs?: number;
	/** Final checkpoint text UTF-16 code units, including the file-operation suffix. */
	summaryChars?: number;
	/** ceil(summaryChars / 4), not exact tokenizer count or provider output usage. */
	summaryTokensEstimate?: number;
}

/**
 * Extract file operations from messages and previous compaction entries.
 */
function extractFileOperations(
	messages: AgentMessage[],
	entries: SessionEntry[],
	prevCompactionIndex: number,
): FileOperations {
	const fileOps = createFileOps();

	// Collect from previous compaction's details (if pi-generated)
	if (prevCompactionIndex >= 0) {
		const prevCompaction = entries[prevCompactionIndex] as CompactionEntry;
		if (!prevCompaction.fromHook && prevCompaction.details) {
			// fromHook field kept for session file compatibility
			const details = prevCompaction.details as CompactionDetails;
			if (Array.isArray(details.readFiles)) {
				for (const f of details.readFiles) fileOps.read.add(f);
			}
			if (Array.isArray(details.modifiedFiles)) {
				for (const f of details.modifiedFiles) fileOps.edited.add(f);
			}
		}
	}

	// Extract from tool calls in messages
	for (const msg of messages) {
		extractFileOpsFromMessage(msg, fileOps);
	}

	return fileOps;
}

// ============================================================================
// Message Extraction
// ============================================================================

/**
 * Extract AgentMessage from an entry if it produces one.
 * Returns undefined for entries that don't contribute to LLM context.
 */
function getMessagesFromProjectedEntryForCompaction(entry: ProjectedSessionEntry): AgentMessage[] {
	if (entry.sourceEntry.type === "compaction") return [];
	// System messages are prompt state, not conversation; the compaction entry carries their replay.
	return entry.messages.filter((message) => message.role !== "system");
}

/** Result from compact() - SessionManager adds uuid/parentUuid when saving */
export interface CompactionResult<T = unknown> {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	estimatedTokensAfter?: number;
	/** Usage from the LLM call(s) that generated this summary, if available */
	usage?: Usage;
	/** Extension-specific data (e.g., ArtifactIndex, version markers for structured compaction) */
	details?: T;
}

// ============================================================================
// Types
// ============================================================================

/** Lazy native fallback admission. One request covers the entire prepared operation. */
export interface CompactionFallbackOptions {
	/** Operator/inherited cancellation, independent of the primary request deadline. */
	signal: AbortSignal;
	/** Start the single bounded fallback phase; its deadline survives through settlement hooks. */
	start: () => AbortSignal;
	resolve: (signal: AbortSignal) => Promise<{
		model: Model<string>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel?: ThinkingLevel;
	}>;
}

export interface CompactionSettings {
	enabled: boolean;
	reserveTokens: number;
	keepRecentTokens: number;
	/** @deprecated Ignored; summaries use the model's output limit. */
	maxSummaryTokens?: number;
	primaryTimeoutMs?: number;
	fallbackTimeoutMs?: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
};

// ============================================================================
// Token calculation
// ============================================================================

/**
 * Calculate total context tokens from usage.
 * Uses the native totalTokens field when available, falls back to computing from components.
 */
export function calculateContextTokens(usage: Usage): number {
	return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/**
 * Get usage from an assistant message if available.
 * Skips aborted, error, and all-zero usage messages as they don't have valid usage data.
 */
function getAssistantUsage(msg: AgentMessage): Usage | undefined {
	if (msg.role === "assistant" && "usage" in msg) {
		const assistantMsg = msg as AssistantMessage;
		if (
			assistantMsg.stopReason !== "aborted" &&
			assistantMsg.stopReason !== "error" &&
			assistantMsg.usage &&
			calculateContextTokens(assistantMsg.usage) > 0
		) {
			return assistantMsg.usage;
		}
	}
	return undefined;
}

/**
 * Find the last valid assistant message usage from session entries.
 */
export function getLastAssistantUsage(entries: SessionEntry[]): Usage | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type === "message") {
			const usage = getAssistantUsage(entry.message);
			if (usage) return usage;
		}
	}
	return undefined;
}

export interface ContextUsageEstimate {
	tokens: number;
	usageTokens: number;
	trailingTokens: number;
	lastUsageIndex: number | null;
}

function getLastAssistantUsageInfo(messages: AgentMessage[]): { usage: Usage; index: number } | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const usage = getAssistantUsage(messages[i]);
		if (usage) return { usage, index: i };
	}
	return undefined;
}

/**
 * Estimate context tokens from messages, using the last assistant usage when available.
 * If there are messages after the last usage, estimate their tokens with estimateTokens.
 */
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	const usageInfo = getLastAssistantUsageInfo(messages);

	if (!usageInfo) {
		let estimated = 0;
		for (const message of messages) {
			estimated += estimateTokens(message);
		}
		return {
			tokens: estimated,
			usageTokens: 0,
			trailingTokens: estimated,
			lastUsageIndex: null,
		};
	}

	const usageTokens = calculateContextTokens(usageInfo.usage);
	let trailingTokens = 0;
	for (let i = usageInfo.index + 1; i < messages.length; i++) {
		trailingTokens += estimateTokens(messages[i]);
	}

	return {
		tokens: usageTokens + trailingTokens,
		usageTokens,
		trailingTokens,
		lastUsageIndex: usageInfo.index,
	};
}

// Provider tokens per estimated (chars/4) token for the densest content Pi calibrates to: 2 chars per token.
const MAX_PROVIDER_DENSITY = 2;

/**
 * Estimate projected context without trusting usage captured before a later edit or compaction.
 * With `calibrate`, for compaction decisions only: usage captured before later context edits (and no
 * later compaction) scales the chars/4 estimate of the edited context. Reported usage stays uncalibrated.
 */
export function estimateProjectedContextTokens(
	projection: SessionProjection,
	branchEntries: SessionEntry[],
	options: { calibrate?: boolean } = {},
): ContextUsageEstimate {
	const estimate = estimateContextTokens(projection.messages);
	if (estimate.lastUsageIndex !== null) {
		let projectedMessageIndex = 0;
		let usageEntryId: string | undefined;
		for (const entry of projection.entries) {
			const nextMessageIndex = projectedMessageIndex + entry.messages.length;
			if (estimate.lastUsageIndex < nextMessageIndex) {
				usageEntryId = entry.sourceEntry.id;
				break;
			}
			projectedMessageIndex = nextMessageIndex;
		}

		const usageEntryIndex = usageEntryId ? branchEntries.findIndex((entry) => entry.id === usageEntryId) : -1;
		let latestInvalidatingEntryIndex = -1;
		let compactedAfterUsage = false;
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const entry = branchEntries[i];
			if (entry.type === "compaction" && i > usageEntryIndex) compactedAfterUsage = true;
			if ((entry.type === "context_edit" || entry.type === "compaction") && latestInvalidatingEntryIndex < 0) {
				latestInvalidatingEntryIndex = i;
			}
		}
		if (usageEntryIndex > latestInvalidatingEntryIndex) return estimate;
		if (options.calibrate && usageEntryIndex >= 0 && !compactedAfterUsage) {
			// Only context edits follow the provider's measurement. chars/4 undercounts dense content, so a
			// pure estimate can stay below the threshold while the provider counts the window full. Scale
			// the estimate by the provider's count over the estimate of the context it counted. The ratio
			// also carries the system prompt and tools, which no message estimate holds, so cap it at
			// the densest plausible content.
			const tokens = estimateProjectedMessagesTokens(projection.messages);
			const measured = estimateProjectedMessagesTokens(
				buildSessionProjection(branchEntries.slice(0, usageEntryIndex + 1)).messages,
			);
			const ratio = measured > 0 ? Math.min(MAX_PROVIDER_DENSITY, estimate.usageTokens / measured) : 0;
			const scaled = Math.ceil(tokens * ratio);
			if (scaled > tokens) {
				return { tokens: scaled, usageTokens: 0, trailingTokens: scaled, lastUsageIndex: null };
			}
			return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
		}
	}

	const tokens = estimateProjectedMessagesTokens(projection.messages);
	return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

/** chars/4 estimate of projected messages: the current system message once, then every other message. */
export function estimateProjectedMessagesTokens(messages: AgentMessage[]): number {
	const currentSystem = getCurrentSystemMessage(messages);
	let tokens = currentSystem ? estimateTokens(currentSystem) : 0;
	for (const message of messages) {
		if (message.role !== "system") tokens += estimateTokens(message);
	}
	return tokens;
}

/**
 * Check if compaction should trigger based on context usage.
 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled) return false;
	return contextTokens > contextWindow - settings.reserveTokens;
}

/** Final size-only check after request transforms; stale provider usage is not an input bound. */
export function assertContextFitsWindow(
	messages: AgentMessage[],
	model: Pick<Model<string>, "contextWindow"> | undefined,
): void {
	if (!model || model.contextWindow <= 0) return;
	const tokens = estimateProjectedMessagesTokens(messages);
	if (tokens > model.contextWindow) {
		throw new Error(
			`Context exceeds window: estimated ${tokens} input tokens, window ${model.contextWindow}. Compact or reduce input before retrying.`,
		);
	}
}

// ============================================================================
// Cut point detection
// ============================================================================

const ESTIMATED_IMAGE_CHARS = 4800;

function estimateTextAndImageContentChars(content: string | Array<{ type: string; text?: string }>): number {
	if (typeof content === "string") {
		return content.length;
	}

	let chars = 0;
	for (const block of content) {
		if (block.type === "text" && block.text) {
			chars += block.text.length;
		} else if (block.type === "image") {
			chars += ESTIMATED_IMAGE_CHARS;
		}
	}
	return chars;
}

/**
 * Estimate token count for a message using chars/4 heuristic.
 * This is conservative (overestimates tokens).
 */
export function estimateTokens(message: AgentMessage): number {
	let chars = 0;

	switch (message.role) {
		case "system": {
			const system = message as SystemMessage;
			chars = estimateTextAndImageContentChars(system.content);
			if (system.sections) {
				for (const section of Object.values(system.sections)) {
					if (section) chars += section.length;
				}
			}
			if (system.toolsAdded) chars += JSON.stringify(system.toolsAdded).length;
			return Math.ceil(chars / 4);
		}
		case "user": {
			chars = estimateTextAndImageContentChars(
				(message as { content: string | Array<{ type: string; text?: string }> }).content,
			);
			return Math.ceil(chars / 4);
		}
		case "assistant": {
			const assistant = message as AssistantMessage;
			for (const block of assistant.content) {
				if (block.type === "text") {
					chars += block.text.length;
				} else if (block.type === "thinking") {
					chars += block.thinking.length;
				} else if (block.type === "toolCall") {
					chars += block.name.length + JSON.stringify(block.arguments).length;
				}
			}
			return Math.ceil(chars / 4);
		}
		case "custom":
		case "toolResult": {
			chars = estimateTextAndImageContentChars(message.content);
			return Math.ceil(chars / 4);
		}
		case "bashExecution": {
			// !! output is excluded from the LLM context (see convertToLlm)
			if (message.excludeFromContext) return 0;
			chars = message.command.length + message.output.length;
			return Math.ceil(chars / 4);
		}
		case "branchSummary":
		case "compactionSummary": {
			chars = message.summary.length;
			return Math.ceil(chars / 4);
		}
	}

	return 0;
}

function isCutPointMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "assistant":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartMessage(message: AgentMessage): boolean {
	switch (message.role) {
		case "user":
		case "bashExecution":
		case "custom":
		case "branchSummary":
		case "compactionSummary":
			return true;
		case "assistant":
		case "toolResult":
			return false;
	}
	return false;
}

function isTurnStartEntry(entry: SessionEntry): boolean {
	if (entry.type === "compaction") {
		return false;
	}
	return sessionEntryToContextMessages(entry).some(isTurnStartMessage);
}

/**
 * Find valid cut points: indices of context-visible user-like or assistant messages.
 * Never cut at tool results (they must follow their tool call).
 * When we cut at an assistant message with tool calls, its tool results follow it
 * and will be kept.
 */
function findValidCutPoints(entries: SessionEntry[], startIndex: number, endIndex: number): number[] {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.type === "compaction") {
			continue;
		}
		if (sessionEntryToContextMessages(entry).some(isCutPointMessage)) {
			cutPoints.push(i);
		}
	}
	return cutPoints;
}

/**
 * Find the context-visible user-role message that starts the turn containing the given entry index.
 * Returns -1 if no turn start found before the index.
 */
export function findTurnStartIndex(entries: SessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isTurnStartEntry(entries[i])) {
			return i;
		}
	}
	return -1;
}

export interface CutPointResult {
	/** Index of first entry to keep */
	firstKeptEntryIndex: number;
	/** Index of user message that starts the turn being split, or -1 if not splitting */
	turnStartIndex: number;
	/** Whether this cut splits a turn (cut point is not a user message) */
	isSplitTurn: boolean;
}

/**
 * Find the cut point in session entries that keeps approximately `keepRecentTokens`.
 *
 * Algorithm: Walk backwards from newest, accumulating estimated message sizes.
 * Stop when we've accumulated >= keepRecentTokens. Cut at that point.
 *
 * Can cut at user OR assistant messages (never tool results). When cutting at an
 * assistant message with tool calls, its tool results come after and will be kept.
 *
 * Returns CutPointResult with:
 * - firstKeptEntryIndex: the entry index to start keeping from
 * - turnStartIndex: if cutting mid-turn, the user message that started that turn
 * - isSplitTurn: whether we're cutting in the middle of a turn
 *
 * Only considers entries between `startIndex` and `endIndex` (exclusive).
 */
export function findCutPoint(
	entries: SessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
): CutPointResult {
	const cutPoints = findValidCutPoints(entries, startIndex, endIndex);

	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	// Walk backwards from newest, accumulating estimated message sizes
	let accumulatedTokens = 0;
	let cutIndex = cutPoints[0]; // Default: keep from first message (not header)

	for (let i = endIndex - 1; i >= startIndex; i--) {
		const entry = entries[i];
		const messageTokens = sessionEntryToContextMessages(entry).reduce(
			(sum, message) => sum + estimateTokens(message),
			0,
		);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;

		// Check if we've exceeded the budget
		if (accumulatedTokens >= keepRecentTokens) {
			// Prefer the closest valid cut point at or after this entry. If trailing
			// tool results exceed the budget by themselves, keep their preceding
			// assistant tool call instead of falling back to the first message.
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}

	// Scan backwards from cutIndex to include adjacent metadata entries that do not affect context.
	while (cutIndex > startIndex) {
		const prevEntry = entries[cutIndex - 1];
		// Stop at compaction boundaries or context-visible entries.
		if (prevEntry.type === "compaction" || sessionEntryToContextMessages(prevEntry).length > 0) {
			break;
		}
		cutIndex--;
	}

	// Determine if this is a split turn
	const cutEntry = entries[cutIndex];
	const startsTurn = isTurnStartEntry(cutEntry);
	const turnStartIndex = startsTurn ? -1 : findTurnStartIndex(entries, cutIndex, startIndex);

	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

// ============================================================================
// Summarization
// ============================================================================

const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve every active requirement, unresolved decision, pending/in-flight task ID, exact evidence path, function name, error message, and next step. Consolidate repeated completed history with retained source references rather than repeating its narrative.`;

const UPDATE_SUMMARIZATION_INSTRUCTIONS = `Update the existing structured summary with new information. RULES:
- PRESERVE every active requirement, unresolved decision, pending/in-flight task ID, exact evidence path, and next step from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE the Progress section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Consolidate repeated completed history with retained source references; include newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

${UPDATE_SUMMARIZATION_INSTRUCTIONS}`;

/**
 * Returns an error message when a summarization response cannot safely be persisted.
 * A length stop contains partial text and must not become a session checkpoint. Neither may an empty
 * generation: headings and file lists added later would make it look like a summary.
 */
export function getSummarizationFailure(response: AssistantMessage, label: string): string | undefined {
	if (response.stopReason === "error") {
		return `${label} failed: ${response.errorMessage || "Unknown error"}`;
	}
	if (response.stopReason === "length") {
		return `${label} failed: generation hit the token cap and the summary is incomplete`;
	}
	// A tool call keeps its own, more specific rejection in the callers.
	if (
		response.stopReason === "stop" &&
		response.content.every((block) => block.type !== "toolCall") &&
		contentText(response.content).trim() === ""
	) {
		return `${label} failed: the model returned an empty summary`;
	}
	return undefined;
}

/** Retain the terminal response and its usage; never classify the formatted error text. */
class SummarizationError extends Error {
	readonly response: AssistantMessage;

	constructor(message: string, response: AssistantMessage) {
		super(message, { cause: response });
		this.response = response;
	}
}

function createSummarizationOptions(
	model: Model<any>,
	apiKey: string | undefined,
	headers: Record<string, string> | undefined,
	env: Record<string, string> | undefined,
	signal: AbortSignal | undefined,
	thinkingLevel: ThinkingLevel | undefined,
	sessionId: string | undefined,
): SimpleStreamOptions {
	const options: SimpleStreamOptions = { signal, apiKey, headers, env, sessionId };
	if (model.reasoning && thinkingLevel && thinkingLevel !== "off") {
		options.reasoning = thinkingLevel;
	}
	return options;
}

/** Reduce expensive compaction reasoning only after the existing retry classifier admits a retry. */
function getCompactionRetryThinkingLevel(
	model: Model<any>,
	thinkingLevel: ThinkingLevel | undefined,
): Exclude<ThinkingLevel, "off"> | undefined {
	if (!model.reasoning) return undefined;
	return thinkingLevel === "high" || thinkingLevel === "xhigh" || thinkingLevel === "max" ? "medium" : undefined;
}

interface SummarizationLimits {
	requestTimeoutMs?: number;
}

/** Only expiry of this phase, not an observer/auth refusal that coincides with it, admits fallback. */
export function isCompactionTimeout(error: unknown, signal: AbortSignal): boolean {
	return signal.aborted && error === signal.reason && error instanceof DOMException && error.name === "TimeoutError";
}

/**
 * Shared choke point for every compaction/branch-summary summarization call. Wraps the
 * single LLM call in {@link retryAssistantCall} so transient stream drops (e.g.
 * `terminated`, socket close) honor the configured retry policy instead of failing
 * the whole compaction on the first attempt. Deterministic errors and aborts return
 * immediately (see {@link retryAssistantCall}).
 */
export async function completeSummarization(
	model: Model<any>,
	context: TranscriptContext,
	options: SimpleStreamOptions,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	requestTimeoutMs?: number,
	retryThinkingLevel?: Exclude<ThinkingLevel, "off">,
): Promise<AssistantMessage> {
	assertContextFitsWindow(context.messages, model);
	// Avoid cache writes for one-off summaries. Reuse caller-supplied routing when available;
	// callers without a session ID, including branch summaries, receive a fresh routing ID.
	const requestOptions: SimpleStreamOptions = {
		...options,
		cacheRetention: "none",
		sessionId: options.sessionId ?? uuidv7(),
	};
	const produce = async (): Promise<AssistantMessage> => {
		const deadline = requestTimeoutMs === undefined ? undefined : new AbortController();
		const signal = deadline
			? AbortSignal.any([deadline.signal, ...(requestOptions.signal ? [requestOptions.signal] : [])])
			: requestOptions.signal;
		const attemptOptions = { ...requestOptions, signal };
		const timeout = deadline ? setTimeout(() => deadline.abort(), requestTimeoutMs) : undefined;
		// Custom streams may ignore cancellation during setup or never publish a terminal event.
		// The owner must still settle, without accepting a late result or starting another retry.
		try {
			signal?.throwIfAborted();
			if (streamFn) {
				const stream = await raceWithAbortSignal(Promise.resolve(streamFn(model, context, attemptOptions)), signal);
				return await raceWithAbortSignal(stream.result(), signal);
			}
			return await raceWithAbortSignal(completeSimple(model, context, attemptOptions), signal);
		} catch (error) {
			if (!signal?.aborted || error !== signal.reason) throw error;
			const timedOut = deadline?.signal.aborted && !requestOptions.signal?.aborted;
			// A request deadline is a retryable summary failure, not operator cancellation.
			// Optional caller bounds are separate from native phase deadlines; ordinary-turn policies are unchanged.
			return {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				stopReason: timedOut ? "error" : "aborted",
				errorMessage: timedOut
					? `Summarization request timed out after ${requestTimeoutMs}ms`
					: "Summarization cancelled",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				timestamp: Date.now(),
			};
		} finally {
			clearTimeout(timeout);
		}
	};
	// Failed summaries are never persisted or replayed as context, so their partial text/thinking
	// can be discarded. Do not grant that permission to a tool-bearing context (smarty-dev#17478).
	const discardPartialOutput = context.messages.every(
		(message) =>
			message.role !== "toolResult" &&
			(message.role !== "system" || !message.toolsAdded?.length) &&
			(message.role !== "assistant" || message.content.every((block) => block.type !== "toolCall")),
	);
	// Callback failures are not provider failures, even if their text looks transient.
	// Observe late settlement, but do not spend fallback on an unresponsive observer.
	const observe = async (invoke: () => void | Promise<void>): Promise<void> => {
		try {
			const pending = invoke();
			if (pending) await raceWithAbortSignal(pending, requestOptions.signal);
		} catch (cause) {
			throw new Error("Summarization observer failed", { cause });
		}
	};
	const observers: RetryCallbacks | undefined = callbacks && {
		onRetryScheduled: (...args) => observe(() => callbacks.onRetryScheduled?.(...args)),
		onRetryAttemptStart: () => observe(() => callbacks.onRetryAttemptStart?.()),
		onRetryFinished: (...args) => observe(() => callbacks.onRetryFinished?.(...args)),
	};
	const retryCallbacks: RetryCallbacks | undefined =
		retryThinkingLevel === undefined
			? observers
			: {
					...observers,
					onRetryScheduled: async (attempt, maxAttempts, delayMs, errorMessage) => {
						requestOptions.reasoning = retryThinkingLevel;
						await observers?.onRetryScheduled?.(attempt, maxAttempts, delayMs, errorMessage);
					},
				};
	return retryAssistantCall(produce, retry, requestOptions.signal, retryCallbacks, (response) =>
		isRetryableAssistantError(response, undefined, { discardPartialOutput }),
	);
}

/**
 * Generate a summary of the conversation using the LLM.
 * If previousSummary is provided, uses the update prompt to merge.
 */
export async function generateSummary(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Unused. Kept for existing callers; summaries use the model's output limit (#9512).
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
): Promise<string> {
	return (
		await generateSummaryWithUsage(
			currentMessages,
			model,
			_reserveTokens,
			apiKey,
			headers,
			signal,
			customInstructions,
			previousSummary,
			thinkingLevel,
			streamFn,
			env,
			retry,
			callbacks,
			sessionId,
		)
	).text;
}

/** Build the provider context for a standalone summary request. */
function buildSummarizationContext(promptText: string): TranscriptContext {
	return normalizeContext({
		systemPrompt: SUMMARIZATION_SYSTEM_PROMPT,
		messages: [
			{
				role: "user",
				content: [{ type: "text", text: promptText }],
				timestamp: Date.now(),
			},
		],
	});
}

/** Generate or update a conversation summary and return its provider usage. */
export async function generateSummaryWithUsage(
	currentMessages: AgentMessage[],
	model: Model<any>,
	// Unused. Kept for existing callers; summaries use the model's output limit (#9512).
	_reserveTokens: number | undefined,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	signal?: AbortSignal,
	customInstructions?: string,
	previousSummary?: string,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	limits?: SummarizationLimits,
): Promise<{ text: string; usage: Usage }> {
	// Use update prompt if we have a previous summary, otherwise initial prompt
	let basePrompt = previousSummary ? UPDATE_SUMMARIZATION_PROMPT : SUMMARIZATION_PROMPT;
	if (customInstructions) {
		basePrompt = `${basePrompt}\n\nAdditional focus: ${customInstructions}`;
	}

	// Serialize conversation to text so model doesn't try to continue it
	// Convert to LLM messages first (handles custom types like bashExecution, custom, etc.)
	const llmMessages = convertToLlm(currentMessages);
	const conversationText = serializeConversation(llmMessages);

	// Build the prompt with conversation wrapped in tags
	let promptText = `<conversation>\n${conversationText}\n</conversation>\n\n`;
	if (previousSummary) {
		promptText += `<previous-summary>\n${previousSummary}\n</previous-summary>\n\n`;
	}
	promptText += basePrompt;

	const completionOptions = createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId);

	const response = await completeSummarization(
		model,
		buildSummarizationContext(promptText),
		completionOptions,
		streamFn,
		retry,
		callbacks,
		limits?.requestTimeoutMs,
		getCompactionRetryThinkingLevel(model, thinkingLevel),
	);

	if (response.stopReason === "aborted") {
		signal?.throwIfAborted();
		throw new DOMException("Compaction cancelled", "AbortError");
	}
	const failure = getSummarizationFailure(response, "Summarization");
	if (failure) {
		throw new SummarizationError(failure, response);
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Summarization attempted to call a tool");
	}

	const textContent = contentText(response.content);

	return { text: textContent, usage: response.usage };
}

// ============================================================================
// Compaction Preparation (for extensions)
// ============================================================================

export interface CompactionPreparation {
	/** UUID of first entry to keep */
	firstKeptEntryId: string;
	/** Messages that will be summarized and discarded */
	messagesToSummarize: AgentMessage[];
	/** Messages that will be turned into turn prefix summary (if splitting) */
	turnPrefixMessages: AgentMessage[];
	/** Whether this is a split turn (cut point in middle of turn) */
	isSplitTurn: boolean;
	tokensBefore: number;
	/** Summary from previous compaction, for iterative update */
	previousSummary?: string;
	/** File operations extracted from messagesToSummarize */
	fileOps: FileOperations;
	/** Compaction settions from settings.jsonl	*/
	settings: CompactionSettings;
}

function isProjectedTurnStart(entry: ProjectedSessionEntry): boolean {
	if (entry.sourceEntry.type === "compaction") return false;
	return entry.messages.some(isTurnStartMessage);
}

function findProjectedTurnStartIndex(entries: ProjectedSessionEntry[], entryIndex: number, startIndex: number): number {
	for (let i = entryIndex; i >= startIndex; i--) {
		if (isProjectedTurnStart(entries[i])) return i;
	}
	return -1;
}

function findProjectedCutPoint(
	entries: ProjectedSessionEntry[],
	startIndex: number,
	endIndex: number,
	keepRecentTokens: number,
	latestCutIndex?: number,
): CutPointResult {
	const cutPoints: number[] = [];
	for (let i = startIndex; i < endIndex; i++) {
		const entry = entries[i];
		if (entry.sourceEntry.type !== "compaction" && entry.messages.some(isCutPointMessage)) cutPoints.push(i);
	}
	if (cutPoints.length === 0) {
		return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
	}

	let accumulatedTokens = 0;
	let exceededBudget = false;
	let cutIndex = cutPoints[0];
	for (let i = endIndex - 1; i >= startIndex; i--) {
		const messageTokens = entries[i].messages.reduce((sum, message) => sum + estimateTokens(message), 0);
		if (messageTokens === 0) continue;
		accumulatedTokens += messageTokens;
		if (accumulatedTokens >= keepRecentTokens) {
			exceededBudget = true;
			cutIndex = cutPoints.find((candidate) => candidate >= i) ?? cutPoints[cutPoints.length - 1];
			break;
		}
	}
	// Input the model has not answered yet stays raw, whatever its size: a summary of it is not what
	// the answering model should see. Only the history before it can be summarized.
	if (latestCutIndex !== undefined && cutIndex > latestCutIndex) {
		cutIndex = cutPoints.findLast((candidate) => candidate <= latestCutIndex) ?? startIndex;
	}

	// A recovery attempt and its omission edits are context-invisible after the last
	// visible input. Advance only for a closed suffix containing an omitted assistant
	// attempt; arbitrary metadata must not move the cut past unsent input.
	const suffix = entries.slice(cutIndex + 1, endIndex);
	const isIntrinsicallyVisible = (entry: ProjectedSessionEntry): boolean =>
		entry.sourceEntry.type !== "context_edit" && sessionEntryToContextMessages(entry.sourceEntry).length > 0;
	const isOmitted = (entry: ProjectedSessionEntry): boolean =>
		isIntrinsicallyVisible(entry) && entry.messages.length === 0;
	const omittedSuffixIds = new Set(suffix.filter(isOmitted).map((entry) => entry.sourceEntry.id));
	const hasExternalReplacement = suffix.some(
		(entry) =>
			entry.sourceEntry.type === "context_edit" &&
			entry.sourceEntry.replacement !== null &&
			!omittedSuffixIds.has(entry.sourceEntry.targetId),
	);
	const isRecoveryOmissionSuffix =
		exceededBudget &&
		!hasExternalReplacement &&
		suffix.some(
			(entry) =>
				entry.sourceEntry.type === "message" && entry.sourceEntry.message.role === "assistant" && isOmitted(entry),
		) &&
		suffix.every(
			(entry) => entry.sourceEntry.type !== "compaction" && (!isIntrinsicallyVisible(entry) || isOmitted(entry)),
		);
	if (isRecoveryOmissionSuffix) cutIndex++;

	while (cutIndex > startIndex) {
		const previous = entries[cutIndex - 1];
		if (previous.sourceEntry.type === "compaction" || previous.messages.length > 0) break;
		cutIndex--;
	}
	const startsTurn = isProjectedTurnStart(entries[cutIndex]);
	const turnStartIndex = startsTurn ? -1 : findProjectedTurnStartIndex(entries, cutIndex, startIndex);
	return {
		firstKeptEntryIndex: cutIndex,
		turnStartIndex,
		isSplitTurn: !startsTurn && turnStartIndex !== -1,
	};
}

export const COMPACTION_OUTCOME_TYPE = "pi.compaction-outcome";
export const COMPACTION_QUEUE_TYPE = "pi.compaction-queue";

function isCompactionTelemetry(entry: SessionEntry): boolean {
	return (
		entry.type === "custom" &&
		(entry.customType === COMPACTION_OUTCOME_TYPE || entry.customType === COMPACTION_QUEUE_TYPE)
	);
}

/** The branch tip for compaction, ignoring trailing compaction telemetry. */
export function getCompactionTip(pathEntries: SessionEntry[]): SessionEntry | undefined {
	return pathEntries.findLast((entry) => !isCompactionTelemetry(entry));
}

/**
 * Plan a compaction of `pathEntries`. With `keepFromEntryId`, the entry of the first input not yet
 * answered, the cut never falls after that entry: the input and everything after it stay raw.
 */
export function prepareCompaction(
	pathEntries: SessionEntry[],
	settings: CompactionSettings,
	keepFromEntryId?: string,
): CompactionPreparation | undefined {
	if (getCompactionTip(pathEntries)?.type === "compaction") return undefined;

	// Project the intact parent chain; only cut selection ignores telemetry entries.
	const projection = buildSessionProjection(pathEntries);
	const projectedEntries = projection.entries.filter(({ sourceEntry }) => !isCompactionTelemetry(sourceEntry));
	const sourceEntries = projectedEntries.map((entry) => entry.sourceEntry);
	// The newest compaction is projected first. Older compaction entries can still
	// occur in its retained raw range, but their projected contribution is empty.
	const prevCompactionIndex = projectedEntries.findIndex(
		(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
	);

	let previousSummary: string | undefined;
	let boundaryStart = 0;
	if (prevCompactionIndex >= 0) {
		previousSummary = (projectedEntries[prevCompactionIndex].sourceEntry as CompactionEntry).summary;
		// The canonical projection has already selected the previous compaction's retained tail.
		boundaryStart = prevCompactionIndex + 1;
	}
	const boundaryEnd = projectedEntries.length;
	const tokensBefore = estimateProjectedContextTokens(projection, pathEntries).tokens;
	const cutPoint = findProjectedCutPoint(
		projectedEntries,
		boundaryStart,
		boundaryEnd,
		settings.keepRecentTokens,
		keepFromEntryId === undefined
			? undefined
			: projectedEntries.findIndex((entry) => entry.sourceEntry.id === keepFromEntryId),
	);

	const firstKeptEntry = projectedEntries[cutPoint.firstKeptEntryIndex]?.sourceEntry;
	if (!firstKeptEntry?.id) return undefined;
	const firstKeptEntryId = firstKeptEntry.id;
	const historyEnd = cutPoint.isSplitTurn ? cutPoint.turnStartIndex : cutPoint.firstKeptEntryIndex;

	const messagesToSummarize = projectedEntries
		.slice(boundaryStart, historyEnd)
		.flatMap(getMessagesFromProjectedEntryForCompaction);
	const turnPrefixMessages = cutPoint.isSplitTurn
		? projectedEntries
				.slice(cutPoint.turnStartIndex, cutPoint.firstKeptEntryIndex)
				.flatMap(getMessagesFromProjectedEntryForCompaction)
		: [];

	if (messagesToSummarize.length === 0 && turnPrefixMessages.length === 0) return undefined;

	// Extract file operations from edited model-visible messages and the previous compaction.
	const fileOps = extractFileOperations(messagesToSummarize, sourceEntries, prevCompactionIndex);

	// Also extract file ops from turn prefix if splitting
	if (cutPoint.isSplitTurn) {
		for (const msg of turnPrefixMessages) {
			extractFileOpsFromMessage(msg, fileOps);
		}
	}

	return {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn: cutPoint.isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
		settings,
	};
}

// ============================================================================
// Main compaction function
// ============================================================================

const FALLBACK_SUMMARIZATION_INSTRUCTIONS = `Create a continuation checkpoint targeting approximately 6000 summary tokens. This target is advisory, not a completeness guarantee or a hard cap.
Preserve EVERY active requirement, unresolved decision, pending/in-flight task ID, exact evidence path, and next step.
Consolidate repeated completed history using retained source references rather than repeating its narrative. For completed history this consolidation takes precedence over the earlier instruction to preserve all existing information.
Later retained messages are stored separately. Do not infer, reconstruct, or summarize those later messages.`;

const TURN_PREFIX_SUMMARIZATION_PROMPT = `The messages above are earlier context from an ongoing conversation. Later messages are stored separately and do not need to be reconstructed.

Create a concise checkpoint of the user's request and the progress shown above. This checkpoint will be placed before the later messages so the conversation can continue with the necessary context.

## Original Request
[What did the user ask for?]

## Progress So Far
- [Key decisions and work completed in these messages]

## Context Needed to Continue
- [Information from these messages needed to understand the later work]

Only summarize information explicitly present above. Do not infer or recreate later messages.`;

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional custom focus for the summary
 * @param sessionId - Optional routing session ID forwarded without enabling prompt caching
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	customInstructions?: string,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	fallback?: CompactionFallbackOptions,
): Promise<CompactionResult<CompactionDetails>> {
	const startedAt = performance.now();
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
	} = preparation;
	const fileLists = computeFileLists(fileOps);
	const { readFiles, modifiedFiles } = fileLists;
	const fileSuffix = formatFileOperations(fileLists);
	const turnSeparator = "\n\n---\n\n**Turn Context (split turn):**\n\n";
	const hasPrefix = isSplitTurn && turnPrefixMessages.length > 0;
	// A prior checkpoint is history too, even when the kept boundary starts this turn.
	const split = hasPrefix && (messagesToSummarize.length > 0 || previousSummary !== undefined);

	// One retry allowance for the operation, not a fresh allowance for each
	// split summary. Do not mutate the caller's policy or retry ordinary turns.
	if (retry) {
		retry = { ...retry };
		const remaining = retry;
		const callerCallbacks = callbacks;
		callbacks = {
			...callbacks,
			onRetryScheduled: (...args) => {
				signal?.throwIfAborted();
				remaining.maxRetries = Math.max(0, remaining.maxRetries - 1);
				return callerCallbacks?.onRetryScheduled?.(...args);
			},
			onRetryAttemptStart: async () => {
				signal?.throwIfAborted();
				await callerCallbacks?.onRetryAttemptStart?.();
				signal?.throwIfAborted();
			},
		};
	}

	// Generate summaries and merge into one
	let summary: string;
	let summaryUsage: Usage;
	let completedPrimaryUsage: Usage | undefined;

	try {
		signal?.throwIfAborted();
		if (hasPrefix) {
			let historyText = previousSummary ?? "No prior history.";
			let historyUsage: Usage | undefined;
			if (split) {
				const historyResult = await generateSummaryWithUsage(
					messagesToSummarize,
					model,
					undefined,
					apiKey,
					headers,
					signal,
					customInstructions,
					previousSummary,
					thinkingLevel,
					streamFn,
					env,
					retry,
					callbacks,
					sessionId,
				);
				historyText = historyResult.text;
				historyUsage = historyResult.usage;
				completedPrimaryUsage = historyUsage;
			}
			signal?.throwIfAborted();
			const turnPrefixResult = await generateTurnPrefixSummary(
				turnPrefixMessages,
				model,
				apiKey,
				headers,
				env,
				signal,
				thinkingLevel,
				streamFn,
				retry,
				callbacks,
				sessionId,
				customInstructions,
			);
			// Merge into single summary
			summary = `${historyText}${turnSeparator}${turnPrefixResult.text}`;
			summaryUsage = historyUsage ? combineUsage(historyUsage, turnPrefixResult.usage) : turnPrefixResult.usage;
		} else {
			// Just generate history summary
			const result = await generateSummaryWithUsage(
				messagesToSummarize,
				model,
				undefined,
				apiKey,
				headers,
				signal,
				customInstructions,
				previousSummary,
				thinkingLevel,
				streamFn,
				env,
				retry,
				callbacks,
				sessionId,
			);
			summary = result.text;
			summaryUsage = result.usage;
		}
		completedPrimaryUsage = summaryUsage;
		summary += fileSuffix;
	} catch (error) {
		fallback?.signal.throwIfAborted();
		const deadlineExpired = signal !== undefined && isCompactionTimeout(error, signal);
		const primaryError = deadlineExpired ? signal.reason : error;
		const eligible =
			deadlineExpired ||
			(error instanceof SummarizationError &&
				isRetryableAssistantError(error.response, undefined, { discardPartialOutput: true }));
		if (!fallback || !eligible) throw primaryError;
		// Discard partial summaries, not original input. A split operation gets ONE
		// coalesced request, including previous history and the original turn prefix.
		const fallbackSignal = fallback.start();
		try {
			fallbackSignal.throwIfAborted();
			const request = await raceWithAbortSignal(fallback.resolve(fallbackSignal), fallbackSignal);
			fallbackSignal.throwIfAborted();
			const instructions = [
				customInstructions,
				FALLBACK_SUMMARIZATION_INSTRUCTIONS,
				isSplitTurn
					? "The conversation includes an earlier prefix of an ongoing turn. Preserve its original request, progress, and context needed to understand the later retained messages; do not reconstruct those later messages."
					: undefined,
			]
				.filter(Boolean)
				.join("\n\n");
			const result = await raceWithAbortSignal(
				generateSummaryWithUsage(
					[...messagesToSummarize, ...turnPrefixMessages],
					request.model,
					undefined,
					request.apiKey,
					request.headers,
					fallbackSignal,
					instructions,
					previousSummary,
					request.thinkingLevel,
					streamFn,
					request.env,
					undefined,
					undefined,
					sessionId,
				),
				fallbackSignal,
			);
			fallbackSignal.throwIfAborted();
			summary = result.text + fileSuffix;
			summaryUsage = completedPrimaryUsage ? combineUsage(completedPrimaryUsage, result.usage) : result.usage;
		} catch (fallbackError) {
			const failure = fallbackSignal.aborted ? fallbackSignal.reason : fallbackError;
			throw new AggregateError(
				[primaryError, failure],
				`Primary compaction failed: ${primaryError instanceof Error ? primaryError.message : String(primaryError)}; fallback compaction failed: ${failure instanceof Error ? failure.message : String(failure)}`,
				{ cause: primaryError },
			);
		}
	}

	(fallback?.signal ?? signal)?.throwIfAborted();

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no UUID - session may need migration");
	}

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		details: {
			readFiles,
			modifiedFiles,
			durationMs: performance.now() - startedAt,
			summaryChars: summary.length,
			summaryTokensEstimate: Math.ceil(summary.length / 4),
		},
	};
}

/**
 * Generate a summary for a turn prefix (when splitting a turn).
 */
async function generateTurnPrefixSummary(
	messages: AgentMessage[],
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	env?: Record<string, string>,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	customInstructions?: string,
	limits?: SummarizationLimits,
): Promise<{ text: string; usage: Usage }> {
	const llmMessages = convertToLlm(messages);
	const conversationText = serializeConversation(llmMessages);
	let promptText = `# Conversation\n${conversationText}\n\n# Instructions\n${TURN_PREFIX_SUMMARIZATION_PROMPT}`;
	if (customInstructions) {
		promptText = `${promptText}\n\nAdditional focus: ${customInstructions}`;
	}

	const response = await completeSummarization(
		model,
		buildSummarizationContext(promptText),
		createSummarizationOptions(model, apiKey, headers, env, signal, thinkingLevel, sessionId),
		streamFn,
		retry,
		callbacks,
		limits?.requestTimeoutMs,
		getCompactionRetryThinkingLevel(model, thinkingLevel),
	);

	if (response.stopReason === "aborted") {
		signal?.throwIfAborted();
		throw new DOMException("Compaction cancelled", "AbortError");
	}
	const failure = getSummarizationFailure(response, "Turn prefix summarization");
	if (failure) {
		throw new SummarizationError(failure, response);
	}
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Turn prefix summarization attempted to call a tool");
	}

	return {
		text: contentText(response.content),
		usage: response.usage,
	};
}

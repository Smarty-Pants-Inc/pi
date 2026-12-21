/**
 * AgentSession - Core abstraction for agent lifecycle and session management.
 *
 * This class is shared between all run modes (interactive, print, rpc).
 * It encapsulates:
 * - Agent state access
 * - Event subscription with automatic session persistence
 * - Model and thinking level management
 * - Compaction (manual and auto)
 * - Bash execution
 * - Session switching and branching
 *
 * Modes use this class and add their own I/O layer on top.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import fs, { readFileSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import { basename, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type AfterToolCallContext,
	type AfterToolCallResult,
	Agent,
	type AgentContext,
	type AgentEvent,
	type AgentMessage,
	type AgentState,
	type AgentTool,
	type AgentToolCall,
	type AgentToolCallOutcome,
	type BeforeToolCallContext,
	type BeforeToolCallResult,
	type PrepareNextTurnContext,
	runToolCall,
	type StreamFn,
	type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
	contentText,
	createAssistantStreamObservation,
	discardPartialReasoning,
	getCurrentSystemMessage,
	getCurrentTools,
	hasAssistantOutput,
	isPrematureStreamError,
	isRetryableAnthropicMidOutputFallback,
	isRetryableCodexStreamDisconnect,
	isRetryableMidstreamOverload,
	observeAssistantMessage,
	observeAssistantStreamEvent,
	type RetryPolicy,
	retryDelayMs,
} from "@earendil-works/pi-ai";
import type {
	AssistantMessage,
	AuthResult,
	ImageContent,
	Model,
	ProviderHeaders,
	SystemMessage,
	TextContent,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@earendil-works/pi-ai/compat";
import {
	clampThinkingLevel,
	cleanupSessionResources,
	getSupportedThinkingLevels,
	isContextOverflow,
	isRecoverableLength,
	isRetryableAssistantError,
	modelsAreEqual,
	type RetryCallbacks,
	resetApiProviders,
	streamSimple,
	throttledLimitWait,
} from "@earendil-works/pi-ai/compat";
import { getThemeByName, theme } from "../modes/interactive/theme/theme.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { stripFrontmatter } from "../utils/frontmatter.ts";
import { processImage } from "../utils/image-process.ts";
import { sleep } from "../utils/sleep.ts";
import { normalizeToolResultImages } from "../utils/tool-result-images.ts";
import { formatNoApiKeyFoundMessage, formatNoModelSelectedMessage } from "./auth-guidance.ts";
import { type BashResult, executeBashWithOperations } from "./bash-executor.ts";
import { generateBugReportSummary } from "./bug-report.ts";
import type { CacheWarmer, CacheWarmingStatus } from "./cache-warmer.ts";
import {
	assertContextFitsWindow,
	COMPACTION_OUTCOME_TYPE,
	COMPACTION_QUEUE_TYPE,
	type CompactionPreparation,
	type CompactionResult,
	type CompactionSettings,
	calculateContextTokens,
	collectEntriesForBranchSummary,
	compact,
	estimateContextTokens,
	estimateProjectedContextTokens,
	estimateProjectedMessagesTokens,
	estimateTokens,
	generateBranchSummary,
	getCompactionTip,
	isCompactionTimeout,
	prepareCompaction,
	shouldCompact,
} from "./compaction/index.ts";
import { DEFAULT_THINKING_LEVEL, THINKING_LEVEL_OPTIONS } from "./defaults.ts";
import { exportSessionToHtml, type ToolHtmlRenderer } from "./export-html/index.ts";
import { createToolHtmlRenderer } from "./export-html/tool-renderer.ts";
import {
	type AgentActivityOutcome,
	type BoundaryContextPreview,
	type ContextUsage,
	type ExecuteToolOptions,
	type ExtensionCommandContextActions,
	type ExtensionErrorListener,
	type ExtensionMode,
	ExtensionRunner,
	type ExtensionUIContext,
	type InputSource,
	type MessageEndEvent,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ReplacedSessionContext,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
	type SessionBeforeTreeResult,
	type SessionBoundaryDraft,
	type SessionCompactEvent,
	type SessionCompactFailedEvent,
	type SessionReadyEvent,
	type SessionStartEvent,
	type ShutdownHandler,
	type SubmitUserMessageOptions,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolLoadout,
	type TreePreparation,
	type TurnStartEvent,
	type UserMessageReceipt,
	wrapRegisteredTools,
} from "./extensions/index.ts";
import { type BeforeAgentStartTrigger, emitSessionShutdownEvent } from "./extensions/runner.ts";
import { HOST_CAPABILITIES } from "./host-capabilities.ts";
import { InputAdmissionError } from "./input-admission.ts";
import { createToolNameMatcher, isMcpToolName } from "./mcp-servers.ts";
import { type BashExecutionMessage, type CustomMessage, convertToLlm } from "./messages.ts";
import { ModelRegistry } from "./model-registry.ts";
import type { ModelRuntime } from "./model-runtime.ts";
import { NestedToolCallRunner } from "./nested-tool-calls.ts";
import type { OriginalAutomaticEnrollment } from "./ordinary-automatic-hold.ts";
import { assertOriginalCompactionAttempt, type OriginalCompactionAttempt } from "./ordinary-compaction.ts";
import { assertOrdinaryRuntime, type OrdinaryOwnerContext, ordinaryOwnerOf } from "./ordinary-owner-context.ts";
import { createOrdinaryToolDefinitions } from "./ordinary-tools.ts";
import { createOriginalCompactionSessionIdentity } from "./original-compaction-session-identity.ts";
import { expandPromptTemplate, type PromptTemplate } from "./prompt-templates.ts";
import { bindReceivedInputSession, getInputReceipt, type ReceivedInput, receiveInput } from "./received-input.ts";
import type { ResourceExtensionPaths, ResourceLoader } from "./resource-loader.ts";
import { exportSessionToJsonl } from "./session-export.ts";
import {
	appendOwnedTerminalCustomMessage,
	appendOwnedTerminalMessage,
	type BranchSummaryEntry,
	buildSessionProjection,
	type CompactionEntry,
	type ContextEditEntry,
	freezeDetached,
	getLatestCompactionEntry,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
} from "./session-manager.ts";
import { appendReceivedCustomMessage, appendReceivedMessage } from "./session-turn-appender.ts";
import {
	applyToolModifiers,
	type CacheWarmingMode,
	DEFAULT_TOOL_NAMES,
	type SettingsManager,
} from "./settings-manager.ts";
import type { SlashCommandInfo } from "./slash-commands.ts";
import { BUILTIN_PATH_PREFIX, createSyntheticSourceInfo, isSyntheticPath, type SourceInfo } from "./source-info.ts";
import {
	buildSystemPrompt,
	buildSystemPromptSections,
	diffSystemPromptSections,
	type NormalizedBuildSystemPromptOptions,
	normalizeBuildSystemPromptOptions,
	type SystemPromptModel,
} from "./system-prompt.ts";
import { type BashOperations, createLocalBashOperations } from "./tools/bash.ts";
import { createAllToolDefinitions } from "./tools/index.ts";
import { createToolDefinitionFromAgentTool } from "./tools/tool-definition-wrapper.ts";
import {
	captureTerminalTurnReceipt,
	receiptRecord,
	restoreTerminalTurnReceipt,
	type TurnReceipt,
	withoutAttribution,
} from "./turn-receipts.ts";
import {
	getUnsentInputTransfer,
	linkUnsentInputTransfer,
	readUnsentInput,
	UNSENT_INPUT_REPLAY_MAX_BYTES,
	UNSENT_INPUT_REPLAY_MAX_COUNT,
	UNSENT_INPUT_TYPE,
	type UnsentInput,
} from "./unsent-input.ts";
import { addUsageToTotals, combineUsage, createUsageTotals } from "./usage-totals.ts";
import { type UserMessageAdmission, UserMessageIngress } from "./user-message-ingress.ts";
import {
	bindExtensionMetadataSender,
	getUserMessageMetadataSource,
	type SendUserMessageOptions,
	type SendUserMessageResult,
	snapshotUserMessageMetadata,
	type UserMessageMetadata,
	type UserMessageMetadataSource,
} from "./user-message-metadata.ts";
import {
	findLatestResponse,
	getBranchSelection,
	getVirtualModelState,
	isVirtualModel,
	VIRTUAL_MODEL_STATE_ENTRY,
	type VirtualModelStateData,
} from "./virtual-models.ts";

/**
 * Stream functions that resolve auth through a given ModelRuntime themselves, such as the one
 * createAgentSession installs. Summaries sent through them must not pass pre-resolved credentials:
 * the runtime would take them as an explicit API key instead of the stored OAuth login (#11520).
 */
const runtimeStreamFunctions = new WeakMap<StreamFn, ModelRuntime>();

/** Mark `streamFn` as resolving auth through `modelRuntime` on its own. */
export function markRuntimeStreamFunction(streamFn: StreamFn, modelRuntime: ModelRuntime): void {
	runtimeStreamFunctions.set(streamFn, modelRuntime);
}

const appendOriginalCompaction = SessionManager.prototype.appendCompaction;
const appendOriginalContextEdit = SessionManager.prototype.appendContextEdit;
const appendCompactionTelemetry = SessionManager.prototype.appendCustomEntry;
const originalCompactionSessions = new WeakMap<
	AgentSession,
	{
		attempt: OriginalCompactionAttempt;
		check(): void;
		afterAppend(): void;
	}
>();
export let runOriginalSessionCompaction: (
	session: AgentSession,
	attempt: OriginalCompactionAttempt,
) => Promise<CompactionResult>;
export function checkOriginalSessionCompaction(session: AgentSession, attempt: OriginalCompactionAttempt): void {
	const state = originalCompactionSessions.get(session);
	if (!state) return;
	if (state.attempt !== attempt) throw new Error("OPS_COMPACTION_ORIGINAL_ATTEMPT_REQUIRED");
	state.check();
}
export function clearOriginalSessionCompaction(session: AgentSession, attempt: OriginalCompactionAttempt): void {
	const state = originalCompactionSessions.get(session);
	if (!state) return;
	if (state.attempt !== attempt) throw new Error("OPS_COMPACTION_ORIGINAL_ATTEMPT_REQUIRED");
	originalCompactionSessions.delete(session);
}

// Read the original active-run boundary, not a replaceable instance accessor or mutable state flag.
const originalAgentSignal = Object.getOwnPropertyDescriptor(Agent.prototype, "signal")!.get! as (
	this: Agent,
) => AbortSignal | undefined;

// ============================================================================
// Skill Block Parsing
// ============================================================================

/** Parsed skill block from a user message */
export interface ParsedSkillBlock {
	name: string;
	location: string;
	content: string;
	userMessage: string | undefined;
}

/**
 * Parse a skill block from message text.
 * Returns null if the text doesn't contain a skill block.
 */
export function parseSkillBlock(text: string): ParsedSkillBlock | null {
	const match = text.match(/^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n([\s\S]+))?$/);
	if (!match) return null;
	return {
		name: match[1],
		location: match[2],
		content: match[3],
		userMessage: match[4]?.trim() || undefined,
	};
}

/** Tool execution events of calls a tool made through `ctx.executeTool()` carry `parentToolCallId`. */
type WithParentToolCallId<E> = E extends {
	type: "tool_execution_start" | "tool_execution_update" | "tool_execution_end";
}
	? E & { parentToolCallId?: string }
	: E;

/** Session-specific events that extend the core AgentEvent */
export type AgentSessionEvent =
	| WithParentToolCallId<Exclude<AgentEvent, { type: "agent_end" }>>
	| {
			type: "agent_end";
			messages: AgentMessage[];
			willRetry: boolean;
	  }
	| { type: "agent_settled"; outcome: AgentActivityOutcome; aborted: boolean }
	| {
			type: "queue_update";
			steering: readonly string[];
			followUp: readonly string[];
	  }
	| { type: "compaction_start"; reason: "manual" | "threshold" | "overflow" }
	| { type: "entry_appended"; entry: SessionEntry }
	| { type: "session_info_changed"; name: string | undefined }
	| { type: "thinking_level_changed"; level: ThinkingLevel }
	| {
			type: "compaction_end";
			reason: "manual" | "threshold" | "overflow";
			result: CompactionResult | undefined;
			aborted: boolean;
			willRetry: boolean;
			errorMessage?: string;
	  }
	| {
			type: "auto_retry_start";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
			/** Set for the one-shot wait on a throttled provider limit: show `Waiting Ns: <waitMessage>`. */
			waitMessage?: string;
	  }
	| { type: "auto_retry_end"; success: boolean; attempt: number; finalError?: string }
	| { type: "auto_retry_fallback"; fromModel: string; toModel: string; attempt: number; errorMessage: string }
	| {
			type: "summarization_retry_scheduled";
			attempt: number;
			maxAttempts: number;
			delayMs: number;
			errorMessage: string;
	  }
	| { type: "summarization_retry_attempt_start"; source: "branchSummary" }
	| {
			type: "summarization_retry_attempt_start";
			source: "compaction";
			reason: "manual" | "threshold" | "overflow";
	  }
	| { type: "summarization_retry_finished" }
	| { type: "bash_execution_update"; id?: string; delta: string };

/** Listener function for agent session events */
export type AgentSessionEventListener = (event: AgentSessionEvent) => void;

// ============================================================================
// Types
// ============================================================================

/** Keep the effective UID even in POSIX sandboxes without a passwd entry. */
function unsentInputUid(): number {
	return process.geteuid?.() ?? process.getuid?.() ?? userInfo().uid;
}

/** User content as blocks, so `"x"` and `[{ type: "text", text: "x" }]` compare as the same text. */
function userContentBlocks(content: string | readonly (TextContent | ImageContent)[]): unknown {
	return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/**
 * A deep-frozen plain-data copy of a message for persistence. The JSON round trip reads every getter,
 * Proxy trap and toJSON exactly once, so no live object survives: what the boundary checks is what is
 * written. The copy is frozen because an unowned SessionManager returns stored entries by reference
 * (getEntries, getBranch), and a later edit would otherwise be exported with the old attribution.
 */
function detachedMessage(message: AgentMessage): AgentMessage {
	return freezeDetached(JSON.parse(JSON.stringify(message)) as AgentMessage);
}

function withoutDeletedHeaders(headers: ProviderHeaders | undefined): Record<string, string> | undefined {
	return headers
		? Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null))
		: undefined;
}

export interface AgentSessionConfig {
	agent: Agent;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	cwd: string;
	/** Models to cycle through with Ctrl+P (from --models flag) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;
	/** Resource loader for extensions, skills, prompts, themes, context files, and system prompt */
	resourceLoader: ResourceLoader;
	/** SDK custom tools registered outside extensions */
	customTools?: ToolDefinition[];
	/** Canonical model/auth runtime used by coding-agent internals. */
	modelRuntime: ModelRuntime;
	/** Keeps the prompt cache entry of the last session request warm. */
	cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;
	/** Initial active built-in tool names. Default: [read, bash, edit, write] */
	initialActiveToolNames?: string[];
	/**
	 * Whether the initial tools come from the `defaultTools` setting. When true, a resumed session
	 * replaces them with the loadout its transcript records, with `defaultToolModifiers` applied, and
	 * reload activates tools newly added to the setting. Tools removed from it stay active.
	 */
	usesDefaultTools?: boolean;
	/**
	 * `+name`/`-name` entries applied on top of the `defaultTools` setting, from `--tools`. Reload
	 * applies them to the reloaded setting too, so a removed tool stays removed.
	 */
	defaultToolModifiers?: string[];
	/**
	 * Optional allowlist of tool names or patterns (`*` matches any characters). When provided, only
	 * matching tools are exposed. A non-empty list without `mcp__` entries also keeps MCP tools
	 * registered for codemode and tool_search; only tool_search can declare them. An empty list
	 * exposes no tools.
	 */
	allowedToolNames?: string[];
	/** Optional denylist of tool names or patterns. When provided, matching tools are not exposed. */
	excludedToolNames?: string[];
	/**
	 * Override base tools (useful for custom runtimes).
	 *
	 * These are synthesized into minimal ToolDefinitions internally so AgentSession can keep
	 * a definition-first registry even when callers provide plain AgentTool instances.
	 */
	baseToolsOverride?: Record<string, AgentTool>;
	/** Mutable ref used by Agent to access the current ExtensionRunner */
	extensionRunnerRef?: { current?: ExtensionRunner };
	/** Session start event metadata emitted when extensions bind to this runtime. */
	sessionStartEvent?: SessionStartEvent;
}

export interface ExtensionBindings {
	/** Mode-owned submitted input awaiting transfer, not unsent editor drafts. */
	hasPendingInput?: () => boolean;
	/** Submitted mode input still awaiting native handoff. Snapshot without consuming. */
	getPendingInputs?: () => ReadonlyArray<{ input: ReceivedInput; mode: "steer" | "followUp" }>;
	/** Called only after the complete operator-exit snapshot has been saved. */
	clearPendingInputs?: () => void;
	uiContext?: ExtensionUIContext;
	mode?: ExtensionMode;
	commandContextActions?: ExtensionCommandContextActions;
	abortHandler?: () => void;
	shutdownHandler?: ShutdownHandler;
	onError?: ExtensionErrorListener;
}

export type QueuedInputDisposition = "handled" | "queued";
export type PromptDisposition = QueuedInputDisposition | "started";

/** Queue transfer or operator exit refused before losing input the outbox reader cannot replay. */
export class UnsupportedUnsentInputError extends InputAdmissionError {
	readonly role: AgentMessage["role"];
	readonly mode: UnsentInput["mode"];

	constructor(role: AgentMessage["role"], mode: UnsentInput["mode"]) {
		super(
			"INPUT_ADMISSION_BUSY",
			`queued ${role} message (${mode}) cannot be saved for replay; input was not discarded`,
		);
		this.name = "UnsupportedUnsentInputError";
		this.role = role;
		this.mode = mode;
	}
}

/** Options for AgentSession.prompt() */
export interface PromptOptions {
	/** Whether to dispatch extension commands and expand skill commands and prompt templates (default: true) */
	expandPromptTemplates?: boolean;
	/** Image attachments */
	images?: ImageContent[];
	/** When streaming, how to queue the message: "steer" (interrupt) or "followUp" (wait). Required if streaming. */
	streamingBehavior?: "steer" | "followUp";
	/** Source of input for extension input event handlers. Defaults to "interactive". */
	source?: InputSource;
	/** Internal hook used by RPC mode to observe how an accepted prompt was dispatched. Not called if the prompt is rejected. */
	preflightResult?: (disposition: PromptDisposition) => void;
	/** Internal TUI handoff: input was consumed, queued, or handed to the original agent.
	 * Unlike preflight acceptance, this remains true if the operation later fails. */
	onInputTransferred?: () => void;
}

/** Options for model/thinking mutations. */
export interface ModelMutationOptions {
	/** Persist the new value to global defaults. Defaults to session-only. */
	persist?: boolean;
	/** Caller cancellation (e.g. an RPC transport); checked after auth and before commit. */
	signal?: AbortSignal;
}

/** Result from cycleModel() */
export interface ModelCycleResult {
	model: Model<any>;
	thinkingLevel: ThinkingLevel;
	/** Whether cycling through scoped models (--models flag) or all available */
	isScoped: boolean;
}

/** Session statistics for /session command */
export interface SessionStats {
	sessionFile: string | undefined;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: ContextUsage;
}

interface ToolDefinitionEntry {
	definition: ToolDefinition;
	sourceInfo: SourceInfo;
}

function estimateMessagesTokens(messages: AgentMessage[]): number {
	let tokens = 0;
	for (const message of messages) {
		tokens += estimateTokens(message);
	}
	return tokens;
}

/** Where the leaf moves when the tree is navigated to an entry. */
export interface TreeNavigationTarget {
	/** New leaf, or null for the root */
	newLeafId: string | null;
	/** Text of a selected user or custom message, put back in the editor */
	editorText?: string;
}

/**
 * Resolve where the leaf moves when navigating the tree to an entry. A user or custom message
 * moves the leaf to its parent and returns its text for the editor; any other entry becomes the leaf.
 */
export function resolveTreeNavigationTarget(entry: SessionEntry): TreeNavigationTarget {
	if (entry.type === "message" && entry.message.role === "user") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.message.content, "") };
	}
	if (entry.type === "custom_message") {
		return { newLeafId: entry.parentId, editorText: contentText(entry.content, "") };
	}
	return { newLeafId: entry.id };
}

// Share two transient retries across both summaries, with 2s-based exponential backoff.
const COMPACTION_RETRY_POLICY: RetryPolicy = { enabled: true, maxRetries: 2, baseDelayMs: 2000 };
const ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT = 3;

// Boolean values retain the continuation decision; failures must not look like
// a skipped check or successful compaction with nothing queued.
type CompactionOutcome = boolean | "failed" | "aborted";
type CompactionQueueCounts = Record<"steer" | "followUp", number>;

interface CompactionFailureData {
	version: 1;
	reason: SessionCompactFailedEvent["reason"];
	outcome: "failed" | "aborted";
	observedAt: number;
	queued: CompactionQueueCounts;
	held: CompactionQueueCounts;
}

interface CompactionFailureDraft {
	sessionId: string;
	leafId: string | null;
	data: CompactionFailureData;
}

interface CompactionQueueData {
	version: 1;
	outcomeId: string;
	phase: "idle" | "clear";
	queued: CompactionQueueCounts;
	pendingSince: number | null;
}

/** One opt-in submission, carried explicitly until its live user message exists. */
interface UserMessageSubmission {
	readonly metadata: UserMessageMetadata;
	readonly metadataSource: UserMessageMetadataSource;
	/** Private submitUserMessage observer at the existing admission, enqueue and run-start points. */
	readonly ingress?: UserMessageAdmission;
	message?: AgentMessage;
	resolve(result: SendUserMessageResult): void;
	reject(error: unknown): void;
}

interface InputFenceScope {
	fence: object;
	active: boolean;
}

interface InputAdmission {
	/** Recoverable content until actual queue/run transfer or handling. */
	input?: UnsentInput;
	receipt?: TurnReceipt;
	controller: AbortController;
	/** Own cancellation combined with inherited dispatch revocation. */
	signal: AbortSignal;
	/** Inherited dispatch revocation alone, without this admission's own cancellation. */
	parent: AbortSignal | undefined;
	fenceScope: InputFenceScope | undefined;
	release(): void;
	/** Private observer: runs after admission transfers to a starting run, before native observers. */
	transferred?: () => void;
	/** A successful handled-only preflight has no agent settlement to own deferred replay. */
	completed?: (successful: boolean) => Promise<void>;
}

/** Separate phase deadlines from operator cancellation so primary expiry can admit fallback. */
function createCompactionBudget(
	cancellation: AbortSignal,
	settings: { primaryTimeoutMs: number; fallbackTimeoutMs: number },
) {
	let controller = new AbortController();
	let signal = AbortSignal.any([cancellation, controller.signal]);
	let fallbackStarted = false;
	const startDeadline = (phase: AbortController, milliseconds: number, label: string) =>
		setTimeout(() => phase.abort(new DOMException(label, "TimeoutError")), milliseconds);
	let timeout = startDeadline(
		controller,
		settings.primaryTimeoutMs,
		`Primary compaction exceeded its ${settings.primaryTimeoutMs}ms deadline`,
	);
	return {
		get signal() {
			return signal;
		},
		startFallback: () => {
			cancellation.throwIfAborted();
			if (fallbackStarted) throw new Error("Compaction fallback allowance already spent");
			fallbackStarted = true;
			clearTimeout(timeout);
			controller = new AbortController();
			signal = AbortSignal.any([cancellation, controller.signal]);
			timeout = startDeadline(
				controller,
				settings.fallbackTimeoutMs,
				`Fallback compaction exceeded its ${settings.fallbackTimeoutMs}ms deadline`,
			);
			return signal;
		},
		clear: () => clearTimeout(timeout),
	};
}

/** Explicit cancellation aborts the signal. Deadline expiry and error text alone are failures. */
function isCompactionCancelled(signal: AbortSignal): boolean {
	return signal.aborted && !(signal.reason instanceof DOMException && signal.reason.name === "TimeoutError");
}

// ============================================================================
// AgentSession Class
// ============================================================================

/**
 * Index of the model to cycle to, or undefined when there is nothing to switch to.
 * When the current model is not in the list (currentIndex -1), forward picks the first
 * entry and backward the last, so a one-entry list still selects its only model.
 */
function getNextCycleIndex(
	currentIndex: number,
	length: number,
	direction: "forward" | "backward",
): number | undefined {
	if (length === 0) return undefined;
	if (currentIndex === -1) return direction === "forward" ? 0 : length - 1;
	if (length === 1) return undefined;
	return direction === "forward" ? (currentIndex + 1) % length : (currentIndex - 1 + length) % length;
}

export class AgentSession {
	static {
		runOriginalSessionCompaction = (session, attempt) => session.#compactOriginal(attempt);
	}
	readonly agent: Agent;
	readonly #originalAgent: Agent;
	readonly sessionManager: SessionManager;
	#contextUsageCache: { revision: number; contextWindow: number; usage: ContextUsage } | undefined;
	readonly settingsManager: SettingsManager;
	readonly #ordinaryOwner?: OrdinaryOwnerContext;
	#ordinaryPreflights = 0;
	#pendingModeInput?: () => boolean;
	#getPendingModeInputs?: ExtensionBindings["getPendingInputs"];
	#clearPendingModeInputs?: () => void;
	private readonly _unpersistedInputs = new Map<AgentMessage, UnsentInput>();
	private readonly _preparedInputReceipts = new WeakMap<AgentMessage, TurnReceipt>();
	private readonly _sessionQueueTransfers = new WeakSet<AgentMessage>();
	/** Native enqueue occurrences outlive consumption until durable message_end publication. */
	private readonly _nativeQueuedInputs = new Map<
		number,
		{
			input: UnsentInput;
			receipt?: TurnReceipt;
			attested?: unknown;
			submission?: UserMessageSubmission;
			order: number;
		}
	>();
	private readonly _unpersistedInputOrder = new WeakMap<AgentMessage, number>();
	private _nextInputOrder = 0;
	private readonly _persistedInputReceipts = new WeakSet<TurnReceipt>();
	private readonly _replayedInputs = new WeakMap<AgentMessage, UnsentInput>();
	/** IDs only: constructor discovery must not materialize durable input into live queues. */
	private readonly _recoveredUnsentInputIds: string[] = [];
	private _recoveredUnsentInputCursor = 0;
	private _unsentInputResumeDeferred = false;
	/** Automatic replay eligibility only: later successful live work cannot erase a terminal error. */
	private _unsentInputFailureRevision = 0;
	private readonly _unsentInputDrafts: AgentMessage[] = [];
	private _queuedInputRevision = 0;
	private _queueDrainError?: UnsupportedUnsentInputError;
	private _operatorExitPrepared = false;
	readonly capabilities = HOST_CAPABILITIES;
	private readonly _inputAdmissions = new Set<InputAdmission>();
	private readonly _inputAdmissionScope = new AsyncLocalStorage<InputAdmission>();
	/** Cancellation lineage survives handoff and detachment from settlement scheduling. */
	private readonly _dispatchCancellationScope = new AsyncLocalStorage<AbortSignal | undefined>();
	private _inputFence: object | undefined;
	private readonly _inputFenceScope = new AsyncLocalStorage<InputFenceScope | undefined>();
	private readonly _shutdownCancellation = new AbortController();
	/** Ordinary retirement, unlike a failed recoverable receipt, permanently revokes auxiliary work. */
	private readonly _disposalCancellation = new AbortController();
	private _settlementCancellation = new AbortController();
	private _settlementCompletion?: Promise<void>;
	private _inputsDisposed = false;

	private _scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	// Event subscription state
	private _unsubscribeAgent?: () => void;
	private _eventListeners: AgentSessionEventListener[] = [];
	private _isAgentRunActive = false;
	/** Prompt preflights that may still start a run, oldest first. */
	private readonly _promptPreflights = new Set<object>();
	/** The preflight that passed input hooks and reserved the next run, before native dispatch. */
	private _startingPrompt?: object;
	/** Input was queued behind a prompt preflight, not behind an active run. */
	private _inputQueuedBehindPreflight = false;
	/** Triggered custom messages held behind prompt preflight or switch completion hooks, oldest first. */
	private readonly _triggeredBehindPreflight: Array<{ message: CustomMessage; deliverAs?: "steer" | "followUp" }> = [];
	private _agentRunAbortRequested = false;
	private _idleWaitPromise: Promise<void> | undefined;
	private _resolveIdleWait: (() => void) | undefined;

	/** Tracks pending steering messages for UI display. Removed when delivered. */
	private _steeringMessages: string[] = [];
	/** Tracks pending follow-up messages for UI display. Removed when delivered. */
	private _followUpMessages: string[] = [];
	/** Queued user messages whose images are normalized when they are delivered. */
	private _queuedMessagesWithImages = new WeakSet<AgentMessage>();
	/** Messages queued to be included with the next user prompt as context ("asides"). */
	private _pendingNextTurnMessages: CustomMessage[] = [];
	/** Context-only custom messages queued during a run, flushed once the current turn's tool results are in. */
	private _pendingCustomMessages: CustomMessage[] = [];
	/** FIFO entry IDs keyed by live message objects for the active capture epoch. */
	private _messageEntryIds: WeakMap<AgentMessage, string[]> | undefined;
	/** Receipt associations last only until this publication succeeds. */
	readonly #receivedMessageReceipts = new WeakMap<AgentMessage, TurnReceipt>();
	/**
	 * Trusted snapshot of the exact content a keyboard receipt attested, as normalized blocks (pi#160).
	 * Kept beside the receipt, never on the message, so no listener or extension can reach it.
	 */
	readonly #attestedUserContent = new WeakMap<AgentMessage, unknown>();
	/** Metadata is occurrence-local, never attached to model-visible message objects. */
	private readonly _userMessageSubmissions = new WeakMap<AgentMessage, UserMessageSubmission>();
	private readonly _pendingUserMessageSubmissions = new Set<UserMessageSubmission>();
	/** Session-owned submitUserMessage ledger and generation fence. */
	private readonly _userMessageIngress = new UserMessageIngress(this._shutdownCancellation.signal, () =>
		this._userMessageIngressBlocked(),
	);
	/** Undelivered ingress follow-ups and their display slot in _followUpMessages. */
	private readonly _ingressQueuedMessages = new Map<AgentMessage, { displayIndex: number }>();

	// Compaction state
	readonly #compactionFailures: CompactionFailureDraft[] = [];
	#observedCompactionQueue?: {
		outcomeId: string;
		sessionId: string;
		occurrences: Map<number, number>;
	};
	private _compactionAbortController: AbortController | undefined = undefined;
	private _autoCompactionAbortController: AbortController | undefined = undefined;
	/** Public completion callbacks still belong to the encompassing compaction turn. */
	private _completingCompaction?: AbortController;
	private _stopAfterCompactionFailure = false;
	/** Settlement outcome of the compaction that stopped the run; a later synthetic turn_end cannot replace it. */
	private _compactionStopOutcome: AgentActivityOutcome | undefined;
	private _overflowRecoveryAttempted = false;
	/** The prompt preflight ran a threshold summary counting its input; the request check then skips it. */
	private _thresholdAttemptedForInput = false;
	private _modelSwitchCompactionPending = false;
	/** Admission waiters must wake before accepted triggers finish, unlike true-idle waiters. */
	private _modelSwitchAdmissionWait: Promise<void> = Promise.resolve();
	private _resolveModelSwitchAdmissionWait: (() => void) | undefined;
	/** External admission waiters remain pending until dispatch or explicit retention takes ownership. */
	private readonly _modelSwitchDispatches = new Map<CustomMessage, { deliverAs?: "steer" | "followUp" }>();
	/** Compaction hooks may await message acceptance, but must not await their enclosing switch. */
	private readonly _compactionHookScope = new AsyncLocalStorage<boolean>();
	/** In-flight compaction hook dispatches; abortCompaction() revokes them with their operation. */
	private readonly _compactionHooks = new Set<AbortController>();

	// Branch summarization state
	private _branchSummaryAbortController: AbortController | undefined = undefined;
	/** Committed navigations no longer block prompts, but their observers are still cancellable. */
	private readonly _treeObservers = new Set<AbortController>();

	// Retry state
	private _retryAbortController: AbortController | undefined = undefined;
	private _retryAttempt = 0;
	/** One replay of the exact Codex disconnect per request, independent of ordinary retry attempts. */
	private _codexStreamDisconnectRetryUsed = false;
	/** One same-model Anthropic fallback replay per response; any failure of that replay is terminal. */
	private _anthropicFallbackRetryUsed = false;
	/** One same-request overload replay; any failure of the replay is terminal. */
	private _midstreamOverloadRetryUsed = false;
	/** Shared mid-output cap: survives tool responses and custom/system continuations until a user message starts. */
	private _anthropicFallbackPromptRetryCount = 0;
	private readonly _anthropicFallbackCapRecorded = new WeakSet<AssistantMessage>();
	private readonly _midstreamOverloadCapRecorded = new WeakSet<AssistantMessage>();
	/** Sticky until turn_start: synthetic failure messages belong to the same response. */
	private _assistantToolExecutionStarted = false;
	private _retryFallbackUsed = false;
	/** Only the first alternate request in the current recovery episode is one-shot. */
	private _retryFallbackInFlight = false;
	// Sticky per assistant request: providers may discard partial content on error.
	private _assistantOutputObserved = false;
	/** Streamed reasoning and answer output; answer output blocks even a premature-close restart. */
	private _assistantStreamObserved = createAssistantStreamObservation();
	/**
	 * smarty-dev#6730: reasoning updates of the streaming assistant message, held until it streams answer output
	 * or ends. A premature close before answer output is retried, and its held reasoning is dropped.
	 */
	private _heldReasoningUpdates: AgentEvent[] = [];
	/** A throttled-limit wait was used since the last successful assistant message; the next error is final. */
	private _throttleWaitUsed = false;
	/**
	 * Failed response that the next request repeats, set by auto-retry and overflow recovery. The
	 * retry is routed with it as `failed`, since the context no longer contains it.
	 */
	private _failedResponse: AssistantMessage | undefined;

	// Bash execution state
	private readonly _bashAbortControllers = new Set<AbortController>();
	private _pendingBashMessages: BashExecutionMessage[] = [];

	// Extension system
	private _extensionRunner!: ExtensionRunner;
	private _turnIndex = 0;
	private readonly _entryIdsByMessage = new WeakMap<object, string>();
	private readonly _boundaryDispatchedMessages = new WeakSet<object>();
	private _lastAssistantMessage: AssistantMessage | undefined;
	private _lastActivityOutcome: AgentActivityOutcome = "completed";
	private _isBeforeSettle = false;
	private _abortDuringBeforeSettle = false;
	private _isEmittingAgentSettled = false;
	/** Settlement descendants await acceptance, never delivery that requires their handler to return. */
	private readonly _agentSettledScope = new AsyncLocalStorage<{ active: boolean }>();
	private readonly _deferredSettledActions: Array<() => Promise<void>> = [];
	private readonly _settlementActionScope = new AsyncLocalStorage<{ active: boolean }>();

	private _resourceLoader: ResourceLoader;
	private _customTools: ToolDefinition[];
	private _baseToolDefinitions: Map<string, ToolDefinition> = new Map();
	private _cwd: string;
	private _extensionRunnerRef?: { current?: ExtensionRunner };
	private _initialActiveToolNames?: string[];
	/**
	 * Tools of the restored or reloaded loadout that are not registered yet, such as tools of MCP
	 * servers that are still connecting. They are activated when they are registered, and dropped when
	 * `setActiveToolsByName()` deactivates a tool of that loadout or the next agent run starts.
	 */
	private _pendingToolNames = new Set<string>();
	/** The restored or reloaded loadout that `_pendingToolNames` belongs to. */
	private _restoredToolNames = new Set<string>();
	private _usesDefaultTools: boolean;
	private _defaultToolModifiers: string[];
	/** Matches the `--tools` entries: tool names or patterns. */
	private _allowedTools?: (name: string) => boolean;
	/**
	 * Whether the allowlist filters MCP tools: it is empty (`--no-tools`) or names an MCP tool
	 * (`mcp__*`). Otherwise it keeps MCP tools registered for codemode and tool_search.
	 */
	private _allowlistFiltersMcp = false;
	private _excludedTools?: (name: string) => boolean;
	private _baseToolsOverride?: Record<string, AgentTool>;
	private _sessionStartEvent: SessionStartEvent;
	private _extensionUIContext?: ExtensionUIContext;
	private _extensionMode: ExtensionMode = "print";
	private _extensionCommandContextActions?: ExtensionCommandContextActions;
	private _extensionAbortHandler?: () => void;
	private _extensionShutdownHandler?: ShutdownHandler;
	private _extensionErrorListener?: ExtensionErrorListener;
	private _extensionErrorUnsubscriber?: () => void;
	// Set by bindExtensions(): reload() restarts extensions only if the host started them.
	private _extensionsBound = false;

	private _modelRuntime: ModelRuntime;
	private _cacheWarmer?: Pick<CacheWarmer, "cancel" | "status" | "onAgentSettled" | "onModeChanged" | "onWarmed">;

	// Tool registry for extension getTools/setTools
	private _toolRegistry: Map<string, AgentTool> = new Map();
	/** Created on the first `ctx.executeTool()` call. */
	private _nestedToolCalls: NestedToolCallRunner | undefined;
	/** Parent of each nested call, keyed by the call object the hooks receive (survives wrapping public hooks). */
	private readonly _nestedToolParents = new WeakMap<AgentToolCall, string>();
	/** Declared tools whose declarations requests leave out, from `prepareLoadout` hooks. */
	private _hiddenDeclarations: ReadonlySet<string> = new Set();
	private _toolDefinitions: Map<string, ToolDefinitionEntry> = new Map();
	private _toolPromptSnippets: Map<string, string> = new Map();
	private _toolPromptGuidelines: Map<string, string[]> = new Map();

	private _baseSystemPromptOptions!: NormalizedBuildSystemPromptOptions;
	/** Prompt options after before_agent_start mutations for the active run. */
	private _runSystemPromptOptions?: NormalizedBuildSystemPromptOptions;

	constructor(config: AgentSessionConfig) {
		const owner = ordinaryOwnerOf(config);
		const sessionManager = config.sessionManager;
		assertOrdinaryRuntime(sessionManager, owner);
		if (owner && (config.baseToolsOverride || config.customTools?.length || config.scopedModels?.length)) {
			throw new Error("OWNER_RUNTIME_SCOPE");
		}
		this.#ordinaryOwner = owner;
		this.agent = config.agent;
		this.#originalAgent = this.agent;
		this.sessionManager = sessionManager;
		this.settingsManager = config.settingsManager;
		this._scopedModels = config.scopedModels ?? [];
		this._resourceLoader = config.resourceLoader;
		this._customTools = config.customTools ?? [];
		this._cwd = config.cwd;
		this._modelRuntime = config.modelRuntime;
		this._cacheWarmer = config.cacheWarmer;
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = (entry) => this._emit({ type: "entry_appended", entry });
		}
		this._extensionRunnerRef = config.extensionRunnerRef;
		this._initialActiveToolNames = config.initialActiveToolNames;
		this._usesDefaultTools = config.usesDefaultTools ?? false;
		this._defaultToolModifiers = config.defaultToolModifiers ?? [];
		if (config.allowedToolNames) {
			this._allowedTools = createToolNameMatcher(config.allowedToolNames);
			this._allowlistFiltersMcp =
				config.allowedToolNames.length === 0 || config.allowedToolNames.some((entry) => entry.startsWith("mcp__"));
		}
		this._excludedTools = config.excludedToolNames ? createToolNameMatcher(config.excludedToolNames) : undefined;
		this._baseToolsOverride = config.baseToolsOverride;
		this._sessionStartEvent = config.sessionStartEvent ?? { type: "session_start", reason: "startup" };
		bindReceivedInputSession(this, {
			prompt: (input, options) => this._promptReceived(input, options),
			steer: (input, source) =>
				this._queueUserInput(input.text, input.images, "steer", source ?? "interactive", getInputReceipt(input)),
			followUp: (input, source) =>
				this._queueUserInput(input.text, input.images, "followUp", source ?? "interactive", getInputReceipt(input)),
		});

		for (const { id, message, mode } of this.agent.getQueuedMessageOccurrences()) {
			if (message.role === "user" || message.role === "custom")
				this._nativeQueuedInputs.set(id, { input: { message, mode }, order: ++this._nextInputOrder });
		}

		// Raw SDK queues bypass session admission and display bookkeeping. Observe their mutations
		// without claiming Agent's single owner lifecycle observer or adding public session events.
		// Advance before native observers can reenter /quit, even if they throw after insertion.
		for (const method of [
			"steer",
			"followUp",
			"clearSteeringQueue",
			"clearFollowUpQueue",
			"removeQueuedMessages",
		] as const) {
			const original = this.agent[method].bind(this.agent);
			Object.defineProperty(this.agent, method, {
				configurable: true,
				writable: true,
				value: (...args: unknown[]) => {
					this._queuedInputRevision++;
					if (method === "steer" || method === "followUp") {
						const message = args[0] as AgentMessage;
						const onEnqueued = args[1] as ((id: number) => void) | undefined;
						// Consume explicit transfer authority before native callbacks can reenter.
						const transfer = this._sessionQueueTransfers.delete(message);
						args[1] = (id: number) => {
							const input = transfer ? this._unpersistedInputs.get(message) : undefined;
							const submission = input ? this._userMessageSubmissions.get(message) : undefined;
							if (message.role === "user" || message.role === "custom")
								this._nativeQueuedInputs.set(id, {
									input: input
										? {
												...input,
												...(submission
													? { metadata: submission.metadata, metadataSource: submission.metadataSource }
													: {}),
											}
										: { message, mode: method },
									receipt: input ? this._preparedInputReceipts.get(message) : undefined,
									attested: input ? this.#attestedUserContent.get(message) : undefined,
									submission,
									order:
										(input ? this._unpersistedInputOrder.get(message) : undefined) ?? ++this._nextInputOrder,
								});
							if (input) {
								this._unpersistedInputs.delete(message);
								this._unpersistedInputOrder.delete(message);
							}
							onEnqueued?.(id);
						};
					} else if (method === "removeQueuedMessages") {
						const predicate = args[0] as (message: AgentMessage, occurrenceId: number) => boolean;
						args[0] = (message: AgentMessage, occurrenceId: number) => {
							const remove = predicate(message, occurrenceId);
							if (remove) {
								this._nativeQueuedInputs.delete(occurrenceId);
							}
							return remove;
						};
					} else {
						const mode = method === "clearSteeringQueue" ? "steer" : "followUp";
						for (const entry of this.agent.getQueuedMessageOccurrences()) {
							if (entry.mode !== mode) continue;
							this._nativeQueuedInputs.delete(entry.id);
						}
					}
					return Reflect.apply(original, this.agent, args);
				},
			});
		}

		const previousValidateQueuedMessages = this.agent.validateQueuedMessages;
		this.agent.validateQueuedMessages = (messages, mode) => {
			if (this._inputsDisposed) {
				previousValidateQueuedMessages?.(messages, mode);
				return;
			}
			// Raw Agent listeners run before session observation and can throw after native dequeue.
			// Refuse an unreplayable batch before reservation, not in a message_start listener.
			for (const message of messages) {
				if (!readUnsentInput({ message, mode })) {
					const error = new UnsupportedUnsentInputError(message.role, mode);
					this._queueDrainError = error;
					throw error;
				}
			}
			previousValidateQueuedMessages?.(messages, mode);
		};

		// Always subscribe to agent events for internal handling
		// (session persistence, extensions, auto-compaction, retry logic)
		this._unsubscribeAgent = this.agent.subscribe(this._handleAgentEvent);
		this._installAgentToolHooks();
		this._installAgentNextTurnRefresh();
		this._installAgentBoundaryHooks();
		this._installHiddenDeclarationsProjection();
		this._installAgentForcedPromptProjection();
		this._installAgentRequestProjection();

		this._buildRuntime({
			activeToolNames: this._initialActiveToolNames,
			includeAllExtensionTools: true,
		});
		if (this._usesDefaultTools) this._restoreToolsFromTranscript(this._defaultToolModifiers);
		this.#ordinaryOwner?.bindSessionAdmission(this, (recheck, enroll) => this.#requestOrdinaryWake(recheck, enroll));
		this._indexUnsentInputs();
		this._restoreMidOutputRetryCount();
		this.#auditState("session_attached");
	}

	get modelRuntime(): ModelRuntime {
		return this._modelRuntime;
	}

	private async _getRequiredRequestAuth(
		model: Model<any>,
		signal?: AbortSignal,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
	}> {
		let result: AuthResult | undefined;
		try {
			result = await this._modelRuntime.getAuth(model, { signal });
		} catch (error) {
			const cause = error instanceof Error ? error.cause : undefined;
			if (cause instanceof Error && cause.message === "authHeader requires a resolved API key") {
				throw new Error(formatNoApiKeyFoundMessage(model.provider));
			}
			throw error;
		}
		if (result && (result.auth.apiKey || result.auth.headers)) {
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
			};
		}

		const isOAuth = this._modelRuntime.isUsingOAuth(model.provider);
		if (isOAuth) {
			throw new Error(
				`Authentication failed for "${model.provider}". ` +
					`Credentials may have expired or network is unavailable. ` +
					`Run '/login ${model.provider}' to re-authenticate.`,
			);
		}
		throw new Error(formatNoApiKeyFoundMessage(model.provider));
	}

	private async _getSummarizationRequestAuth(
		selectedModel: Model<any>,
		signal?: AbortSignal,
		requireAuth = false,
	): Promise<{
		model: Model<any>;
		apiKey?: string;
		headers?: Record<string, string>;
		env?: Record<string, string>;
		thinkingLevel: ThinkingLevel;
	}> {
		// Route a virtual model first: summaries size their input and output from the model they get.
		const { model, thinkingLevel } = isVirtualModel(selectedModel)
			? await this._modelRuntime.resolveModel(selectedModel, convertToLlm(this.messages), {
					reason: "direct",
					thinkingLevel: this.thinkingLevel,
					signal,
				})
			: { model: selectedModel, thinkingLevel: this.thinkingLevel };
		// An abandoned virtual route must not begin a fresh auth lookup after its phase ends.
		signal?.throwIfAborted();
		if (runtimeStreamFunctions.get(this.agent.streamFunction) === this._modelRuntime) {
			return { model, thinkingLevel };
		}
		if (requireAuth || this.agent.streamFunction === streamSimple) {
			return { ...(await this._getRequiredRequestAuth(model, signal)), thinkingLevel };
		}

		try {
			const result = await this._modelRuntime.getAuth(model, { signal });
			if (!result) return { model, thinkingLevel };
			const requestModel = result.auth.baseUrl ? { ...model, baseUrl: result.auth.baseUrl } : model;
			return {
				model: requestModel,
				apiKey: result.auth.apiKey,
				headers: withoutDeletedHeaders(result.auth.headers),
				env: result.env,
				thinkingLevel,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return { model, thinkingLevel };
		}
	}

	/**
	 * The model whose limits apply to `message`, or undefined when the message came from another
	 * model. Under a virtual selection, that is the physical model that produced it.
	 */
	private _modelForMessage(message: AssistantMessage): Model<any> | undefined {
		const model = this.model;
		if (model && isVirtualModel(model)) return this._modelRuntime.getPhysicalModel(message.provider, message.model);
		return model?.provider === message.provider && model.id === message.model ? model : undefined;
	}

	/** Record the live model and thinking level on the current branch, so a resume restores them. */
	private _recordSelection(): void {
		const branch = this.sessionManager.getBranch();
		this._recordModelSelection(branch);
		this._recordThinkingLevel(branch);
	}

	/**
	 * Record the model on the current branch when the branch implies another one. Tree navigation
	 * can leave the latest `model_change` on another branch; responses cannot record a virtual
	 * selection because they name physical models. Responses do record a physical selection unless
	 * the branch holds a virtual one; checking a physical selection against responses would record
	 * it on every prompt while `prepareRequest` redirects to another model.
	 */
	private _recordModelSelection(branch: SessionEntry[]): void {
		const model = this.model;
		if (!model) return;
		const getModel = (provider: string, modelId: string) => this._modelRuntime.getModel(provider, modelId);
		const recorded = getBranchSelection(branch, getModel);
		if (!recorded || (recorded.provider === model.provider && recorded.modelId === model.id)) return;
		const recordedModel = getModel(recorded.provider, recorded.modelId);
		if (!isVirtualModel(model) && !(recordedModel && isVirtualModel(recordedModel))) return;
		this.sessionManager.appendModelChange(model.provider, model.id);
	}

	/**
	 * Record the thinking level on the current branch when the branch implies another one (#11451).
	 * Tree navigation can leave the latest `thinking_level_change` on another branch. The recorded
	 * level is compared after clamping to the current model, so a level clamped on resume (e.g.
	 * `xhigh` running as `high`) is not recorded over the requested one.
	 */
	private _recordThinkingLevel(branch: SessionEntry[]): void {
		const recorded = branch.findLast((entry) => entry.type === "thinking_level_change");
		if (!recorded) return;
		const recordedLevel = recorded.thinkingLevel as ThinkingLevel;
		const availableLevels = this.getAvailableThinkingLevels();
		const effective = availableLevels.includes(recordedLevel)
			? recordedLevel
			: this._clampThinkingLevel(recordedLevel, availableLevels);
		if (effective === this.thinkingLevel) return;
		this.sessionManager.appendThinkingLevelChange(this.thinkingLevel);
	}

	/** The model whose limits apply to the conversation. */
	private _limitsModel(): Model<any> | undefined {
		return this.routedModel?.model ?? this.model;
	}

	/**
	 * Install tool hooks once on the Agent instance.
	 *
	 * The callbacks read `this._extensionRunner` at execution time, so extension reload swaps in the
	 * new runner without reinstalling hooks. Extension-specific tool wrappers are still used to adapt
	 * registered tool execution to the extension context. Tool call and tool result interception now
	 * happens here instead of in wrappers.
	 */
	private _installAgentToolHooks(): void {
		this.agent.beforeToolCall = (context) =>
			this._beforeToolCall(context, this._nestedToolParents.get(context.toolCall));
		this.agent.afterToolCall = (context) =>
			this._afterToolCall(context, this._nestedToolParents.get(context.toolCall));
		this.agent.transformToolUpdate = async (toolCall, args, partialResult, signal) => {
			const runner = this._extensionRunner;
			if (!runner.hasHandlers("tool_partial_result")) return undefined;
			const parentToolCallId = this._nestedToolParents.get(toolCall);
			const result = await runner.emitToolPartialResult(
				{
					type: "tool_partial_result",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					input: args,
					partialResult,
					...(parentToolCallId ? { parentToolCallId } : {}),
				},
				signal ? AbortSignal.any([signal, this._shutdownCancellation.signal]) : this._shutdownCancellation.signal,
			);
			return result.partialResult;
		};
	}

	/** `tool_call` handlers. `parentToolCallId` is set for calls another tool made. */
	private async _beforeToolCall(
		{ toolCall, args }: BeforeToolCallContext,
		parentToolCallId?: string,
	): Promise<BeforeToolCallResult | undefined> {
		const runner = this._extensionRunner;
		if (!runner.hasHandlers("tool_call")) {
			return undefined;
		}

		try {
			// Terminal shutdown stops waiting on a held handler and discards its late result.
			const shutdown = this._shutdownCancellation.signal;
			return await raceWithAbortSignal(
				runner.emitToolCall(
					{
						type: "tool_call",
						toolName: toolCall.name,
						toolCallId: toolCall.id,
						...(parentToolCallId ? { parentToolCallId } : {}),
						input: args as Record<string, unknown>,
					},
					shutdown,
				),
				shutdown,
			);
		} catch (err) {
			if (err instanceof Error) {
				throw err;
			}
			throw new Error(`Extension failed, blocking execution: ${String(err)}`);
		}
	}

	/** `tool_result` handlers and image normalization. `parentToolCallId` is set for calls another tool made. */
	private async _afterToolCall(
		{ toolCall, args, result, isError }: AfterToolCallContext,
		parentToolCallId?: string,
	): Promise<AfterToolCallResult | undefined> {
		const runner = this._extensionRunner;
		const shutdown = this._shutdownCancellation.signal;
		const hookResult = runner.hasHandlers("tool_result")
			? await raceWithAbortSignal(
					runner.emitToolResult(
						{
							type: "tool_result",
							toolName: toolCall.name,
							toolCallId: toolCall.id,
							...(parentToolCallId ? { parentToolCallId } : {}),
							input: args as Record<string, unknown>,
							content: result.content,
							details: result.details,
							...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
							isError,
							usage: result.usage,
						},
						shutdown,
					),
					shutdown,
				)
			: undefined;

		const content = hookResult?.content ?? result.content ?? [];
		// Runs after the extension hook so images injected or replaced by extensions are normalized too.
		this.#ordinaryOwner?.assertActive();
		const resizeOptions = this._limitsModel()?.inputLimits?.images?.resize;
		const normalizedContent = this.#ordinaryOwner
			? content
			: await normalizeToolResultImages(content, {
					autoResizeImages: this.settingsManager.getImageAutoResize(),
					...(resizeOptions ? { resizeOptions } : {}),
				});

		if (!hookResult && normalizedContent === content) {
			return undefined;
		}

		return {
			content: normalizedContent,
			details: hookResult?.details,
			structuredContent: hookResult ? hookResult.structuredContent : result.structuredContent,
			isError: hookResult?.isError ?? isError,
			usage: hookResult?.usage,
		};
	}

	/** Run a call made through `ctx.executeTool()` through the session's tool pipeline. */
	private async _executeNestedToolCall(
		parentToolCallId: string,
		name: string,
		args: unknown,
		options: ExecuteToolOptions,
	): Promise<AgentToolCallOutcome> {
		this._nestedToolCalls ??= new NestedToolCallRunner({
			getTools: () => this._getCallableTools(),
			isSequential: () => this.agent.toolExecution === "sequential",
			runToolCall: (toolCall, parentId, signal, onUpdate) => {
				const assistantMessage = this._findLastAssistantMessage();
				if (!assistantMessage) {
					return Promise.resolve({
						toolCall,
						result: { content: [{ type: "text", text: "No assistant message issued this call" }], details: {} },
						isError: true,
					});
				}
				this._nestedToolParents.set(toolCall, parentId);
				// The current public hooks, as for model-issued calls: an SDK deny or redactor installed on
				// session.agent applies to nested calls too. The installed session hooks read the parent above.
				return runToolCall(toolCall, {
					tools: this._getCallableTools(),
					assistantMessage,
					context: { messages: this.agent.state.messages, tools: this.agent.state.tools },
					beforeToolCall: this.agent.beforeToolCall,
					afterToolCall: this.agent.afterToolCall,
					transformToolUpdate: this.agent.transformToolUpdate,
					signal,
					onUpdate,
				});
			},
			emit: async (event) => {
				await this._extensionRunner.emit(event);
				this._emit(event);
			},
		});
		return this._nestedToolCalls.execute(parentToolCallId, name, args, options);
	}

	/** Whether `projection`, the current session projection, exceeds the compaction threshold of `model`. */
	private _exceedsCompactionThreshold(model: Model<any>, projection: SessionProjection): boolean {
		if (model.contextWindow <= 0) return false;
		return shouldCompact(
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch(), { calibrate: true }).tokens,
			model.contextWindow,
			this.settingsManager.getCompactionSettings(this.model),
		);
	}

	private async _compactBeforeNextAssistantResponse(context: AgentContext): Promise<AgentContext> {
		this.#ordinaryOwner?.assertNativeTokenReservation();
		const projection = this.sessionManager.buildSessionProjection();
		// A virtual selection is checked in prepareRequest, against the model the request is routed to.
		const model = this.model;
		if (!model || isVirtualModel(model) || !this._exceedsCompactionThreshold(model, projection)) {
			return { ...context, messages: projection.messages };
		}

		const overflow =
			estimateProjectedContextTokens(projection, this.sessionManager.getBranch(), { calibrate: true }).tokens >
			model.contextWindow;
		const outcome = await this._runAutoCompaction("threshold", false);
		if (outcome === "aborted" || (outcome === "failed" && overflow)) {
			// A failed threshold summary does not stop a fitting request. Keep the hard
			// stop only when the unchanged projection is estimated over the model window.
			this._stopAfterCompactionFailure = true;
			this._compactionStopOutcome = outcome === "aborted" ? "aborted" : "error";
			this.agent.abort();
			throw new Error(
				`${overflow ? "Context exceeds window: " : ""}Compaction ${outcome} before the next assistant turn`,
			);
		}
		// Raw projection estimates drive proactive compaction, not hard admission:
		// request preparation, context transforms and conversion can deliberately omit it.
		return { ...context, messages: this.sessionManager.buildSessionProjection().messages };
	}

	/**
	 * Compact by threshold when the input appended since the last response (prompt, steer, follow-up,
	 * persisted at its message_end) is what takes the projection over it. The prompt preflight and
	 * prepareNextTurn check before that input is appended.
	 */
	private async _compactBeforeFreshInputRequest(): Promise<void> {
		// The prompt preflight already ran a threshold summary for this input: one attempt per input.
		const preflightAttempted = this._thresholdAttemptedForInput;
		this._thresholdAttemptedForInput = false;
		// A virtual selection is checked after routing, against the model the request is routed to.
		const model = this.model;
		if (preflightAttempted || !model || isVirtualModel(model)) return;
		const projection = this.sessionManager.buildSessionProjection();
		const lastResponse = projection.entries.findLastIndex((entry) =>
			entry.messages.some((message) => message.role === "assistant" || message.role === "toolResult"),
		);
		// A system prompt update is not input, and compaction cannot shrink it.
		const firstFresh = projection.entries
			.slice(lastResponse + 1)
			.find((entry) => entry.messages.some((message) => message.role !== "system"));
		// Over the window by the plain estimate, admission in convertToLlm owns the request: it repairs
		// oversized content before it compacts.
		if (!firstFresh || estimateProjectedMessagesTokens(projection.messages) > model.contextWindow) return;
		const settings = this.settingsManager.getCompactionSettings(model);
		const branch = this.sessionManager.getBranch();
		if (
			!shouldCompact(
				estimateProjectedContextTokens(projection, branch, { calibrate: true }).tokens,
				model.contextWindow,
				settings,
			)
		)
			return;
		// Over the threshold without the fresh input, prepareNextTurn owned it: it compacted, or its
		// summary failed, and a failed threshold summary is not retried before every request. The history
		// is estimated on its own, with the same calibration: subtracting the plain input from a calibrated
		// total would count the input's calibrated excess as history.
		const history = branch.slice(
			0,
			branch.findIndex((entry) => entry.id === firstFresh.sourceEntry.id),
		);
		if (
			shouldCompact(
				estimateProjectedContextTokens(buildSessionProjection(history), history, { calibrate: true }).tokens,
				model.contextWindow,
				settings,
			)
		)
			return;
		// The checkpoint replaces the history before the input with a wrapped summary. When even an empty
		// summary would not leave a smaller fitting request (little history), no summary can help.
		if (!this.#checkpointShrinksRequest("", firstFresh.sourceEntry.id)) return;
		this.#ordinaryOwner?.assertNativeTokenReservation();
		// The input is already in the projection, so no extra threshold input: a failed or declined
		// summary still sends the request when the projection fits the window, as in the preflight.
		// The fresh input stays raw: only the history before it is summarized. If the input alone does not
		// fit, admission in convertToLlm and overflow recovery own the request, as before.
		const outcome = await this._runAutoCompaction(
			"threshold",
			false,
			undefined,
			false,
			[],
			firstFresh.sourceEntry.id,
		);
		if (outcome === "aborted" || outcome === "failed") {
			this._stopAfterCompactionFailure = true;
			this._compactionStopOutcome = outcome === "aborted" ? "aborted" : "error";
			this.agent.abort();
			throw new Error(`Compaction ${outcome} before the assistant turn for new input`);
		}
	}

	/**
	 * Whether a checkpoint with `summary`, keeping the branch from `firstKeptEntryId`, leaves a request
	 * that fits the window and is smaller than the current one, both estimated as admission does.
	 */
	#checkpointShrinksRequest(summary: string, firstKeptEntryId: string): boolean {
		const contextWindow = this._limitsModel()?.contextWindow ?? 0;
		const branch = this.sessionManager.getBranch();
		const current = this.sessionManager.buildSessionProjection().messages;
		const systemMessage = getCurrentSystemMessage(current);
		// Never appended: it only projects the request the checkpoint would leave.
		const checkpoint: CompactionEntry = {
			type: "compaction",
			id: "candidate-checkpoint",
			parentId: branch.at(-1)?.id ?? null,
			timestamp: new Date().toISOString(),
			summary,
			firstKeptEntryId,
			tokensBefore: 0,
			...(systemMessage ? { systemMessage } : {}),
		};
		const candidate = estimateProjectedMessagesTokens(
			convertToLlm(buildSessionProjection([...branch, checkpoint]).messages),
		);
		return (
			(contextWindow <= 0 || candidate <= contextWindow) &&
			candidate < estimateProjectedMessagesTokens(convertToLlm(current))
		);
	}

	private _installAgentRequestProjection(): void {
		let requestModel = this.agent.state.model;
		let requestThinkingLevel = this.agent.state.thinkingLevel;
		let canReproject = true;
		// ponytail: retain only a fixed-size digest, not a second full transcript, between requests (#10720).
		let canonicalMessagesDigest: string | undefined;
		const previousConvertToLlm = this.agent.convertToLlm;
		this.agent.convertToLlm = async (messages) => {
			let converted = await previousConvertToLlm(messages);
			// Admission is after model selection, context transforms and conversion. Raw
			// transcript size (including !! output) is not the provider-visible input.
			try {
				assertContextFitsWindow(converted, requestModel);
			} catch (error) {
				// Only the known stateless converter and unchanged canonical input can be
				// rebuilt safely. Context hooks and SDK converters may consume one-shot
				// input; replaying them after compaction can silently lose that input.
				if (
					!canReproject ||
					previousConvertToLlm !== convertToLlm ||
					canonicalMessagesDigest === undefined ||
					canonicalMessagesDigest !== snapshotMessages(messages) ||
					!this.settingsManager.getCompactionSettings(requestModel).enabled
				)
					throw error;
				this.#ordinaryOwner?.assertNativeTokenReservation();
				const revision = this.sessionManager.revision();
				const outcome = await this._runAutoCompaction("overflow", false, requestModel.contextWindow);
				if (outcome === "failed" || outcome === "aborted") {
					this._stopAfterCompactionFailure = true;
					this._compactionStopOutcome = outcome === "aborted" ? "aborted" : "error";
					this.agent.abort();
					throw new Error(`Context exceeds window: Compaction ${outcome} before the next assistant turn`);
				}
				if (this.sessionManager.revision() === revision) throw error;
				const compacted = this.sessionManager.buildSessionProjection().messages;
				// Do not rerun request hooks. The admitted input was canonical and the
				// built-in converter is stateless, so convert the new projection directly.
				converted = convertToLlm(compacted);
				assertContextFitsWindow(converted, requestModel);
			}
			return converted;
		};
		const previousPrepareRequest = this.agent.prepareRequest;
		const snapshotMessages = (messages: AgentMessage[]): string | undefined => {
			try {
				const hash = createHash("sha256");
				for (const message of messages) {
					hash.update(JSON.stringify(message));
					hash.update("\0");
				}
				return hash.digest("base64");
			} catch {
				// SDK-only metadata may not serialize. It must not block a fitting request.
				return undefined;
			}
		};
		this.agent.prepareRequest = async (request, signal) => {
			const failed = this._failedResponse;
			// A mid-output replay repeats the physical request, not a router's or request hook's next selection.
			const replayRequest =
				failed &&
				((this._anthropicFallbackRetryUsed && isRetryableAnthropicMidOutputFallback(failed)) ||
					this._midstreamOverloadRetryUsed)
					? { model: requestModel, thinkingLevel: requestThinkingLevel }
					: undefined;
			this._failedResponse = undefined;
			// Before request hooks see the fresh input. A replay repeats the physical request as sent.
			if (!replayRequest) await this._compactBeforeFreshInputRequest();
			const prepare = async () => {
				const projection = this.sessionManager.buildSessionProjection();
				const canonicalContext = {
					...request.context,
					// pi#160 persists detached, deep-frozen plain-data messages, and the projection reuses them.
					// Request hooks may edit their input in place, so they get a mutable copy; stored history
					// stays frozen. Unfrozen SDK messages are passed as is (they may not be cloneable).
					messages: projection.messages.map((message) => {
						if (!Object.isFrozen(message)) return message;
						try {
							return structuredClone(message);
						} catch {
							// Frozen SDK messages may contain opaque values; preserve their fitting-request behavior.
							return message;
						}
					}),
					// Messages declare the provider-visible loadout; context.tools keeps executable implementations.
					tools: this.agent.state.tools.slice(),
				};
				canonicalMessagesDigest = snapshotMessages(canonicalContext.messages);
				const previous = await previousPrepareRequest?.(
					{
						...request,
						context: canonicalContext,
						model: this.agent.state.model,
						thinkingLevel: this.agent.state.thinkingLevel,
					},
					signal,
				);
				// Snapshot before preparation and context transforms. Identity alone misses
				// in-place edits, and opaque input is safe only when the final request fits.
				canReproject =
					(previous?.context === undefined || previous.context === canonicalContext) &&
					canonicalMessagesDigest !== undefined &&
					canonicalMessagesDigest === snapshotMessages(canonicalContext.messages);
				return { previous, context: previous?.context ?? canonicalContext, projection };
			};
			const prepared = await prepare();
			const { previous, projection } = prepared;
			let context = prepared.context;
			const model = replayRequest?.model ?? previous?.model ?? this.agent.state.model;
			const thinkingLevel =
				replayRequest?.thinkingLevel ?? previous?.thinkingLevel ?? this.agent.state.thinkingLevel;
			requestModel = model;
			requestThinkingLevel = thinkingLevel;
			if (!isVirtualModel(model)) return { ...previous, context, model, thinkingLevel };

			// The selection stays in agent state; only this request uses the routed model. A routing
			// failure rejects, which ends the run with an error response. Only messages the user wrote
			// start a turn; extension messages can follow them, e.g. from before_agent_start.
			const lastResponse = context.messages.findLastIndex((message) => message.role === "assistant");
			const userTurn = context.messages.slice(lastResponse + 1).some((message) => message.role === "user");
			const state = getVirtualModelState(this.sessionManager.getBranch(), model.provider, model.id);
			const route = await this._modelRuntime.resolveModel(model, convertToLlm(context.messages), {
				reason: failed ? "retry" : userTurn ? "user" : "continuation",
				thinkingLevel,
				signal,
				failed,
				state,
			});
			if (route.state !== undefined && route.state !== state) {
				const data: VirtualModelStateData = { provider: model.provider, modelId: model.id, state: route.state };
				const entry = this.sessionManager.getEntry(
					this.sessionManager.appendCustomEntry(VIRTUAL_MODEL_STATE_ENTRY, data),
				);
				if (entry) this._emit({ type: "entry_appended", entry });
			}
			// The route stands: the router already decided this request. The state entry does not change
			// the projection.
			if (this._exceedsCompactionThreshold(route.model, projection)) {
				const outcome = await this._runAutoCompaction("threshold", false);
				if (outcome === "aborted") {
					this._stopAfterCompactionFailure = true;
					this._compactionStopOutcome = "aborted";
					this.agent.abort();
					throw new Error("Compaction aborted before the routed assistant turn");
				}
				// Do not rerun request hooks: they may consume one-shot input. Keep the accepted preparation and
				// rebuild only proven stateless input (the canonical projection, untouched by the hooks). Otherwise
				// the accepted context is sent as is, and admission in convertToLlm fails closed if it overflows.
				if (canReproject) {
					const messages = this.sessionManager.buildSessionProjection().messages;
					canonicalMessagesDigest = snapshotMessages(messages);
					context = { ...context, messages };
				}
			}
			requestModel = route.model;
			requestThinkingLevel = route.thinkingLevel;
			return { ...previous, context, model: route.model, thinkingLevel: route.thinkingLevel };
		};
	}

	private async _dispatchTurnEndBoundary(
		message: AssistantMessage,
		toolResults: ToolResultMessage[],
	): Promise<boolean> {
		this._lastActivityOutcome =
			message.stopReason === "aborted"
				? "aborted"
				: message.stopReason === "error" ||
						((this._retryFallbackInFlight || this._midstreamOverloadRetryUsed) &&
							message.stopReason !== "stop" &&
							message.stopReason !== "toolUse")
					? "error"
					: "completed";
		const messageEntryId = this._findPersistedMessageEntryId(message);
		if (!this._extensionRunner.hasHandlers("turn_end")) return false;
		if (!messageEntryId) {
			this._extensionRunner.emitError({
				extensionPath: "<boundary>",
				event: "turn_end",
				error: "turn_end could not resolve the persisted assistant entry ID",
			});
			return false;
		}
		const toolResultEntryIds = toolResults.flatMap((result) => {
			const entryId = this._findPersistedMessageEntryId(result);
			return entryId ? [entryId] : [];
		});
		const revision = this.sessionManager.revision();
		let boundary: Awaited<ReturnType<ExtensionRunner["emitBoundary"]>>;
		try {
			boundary = await this._extensionRunner.emitBoundary(
				{
					type: "turn_end",
					turnIndex: this._turnIndex,
					message,
					toolResults,
					messageEntryId,
					toolResultEntryIds,
					outcome: this._lastActivityOutcome,
				},
				(entries, receipts) => this._buildBoundaryContext(entries, "turn_end", receipts),
				() => this._getPendingBoundaryMessages(),
				this._shutdownCancellation.signal,
			);
		} catch (error) {
			if (this._shutdownCancellation.signal.aborted) return false;
			throw error;
		}
		if (this._shutdownCancellation.signal.aborted) return false;
		if (boundary.entries.length > 0) this._commitBoundaryDrafts(boundary.entries, boundary.entryReceipts);
		// Carry captured-manager changes into agent state even if continuation is requested later.
		else if (this.sessionManager.revision() !== revision) this._refreshFinalizedContext();
		if (boundary.continue && !this._buildBoundaryContext([], "turn_end").canContinue) {
			this._reportInvalidBoundaryContinuation("turn_end");
			return false;
		}
		return boundary.continue;
	}

	private _installAgentBoundaryHooks(): void {
		const previousFinishTurn = this.agent.finishTurn;
		this.agent.finishTurn = async (turn, signal) => {
			this._boundaryDispatchedMessages.add(turn.message);
			const extensionContinue = await this._dispatchTurnEndBoundary(turn.message, turn.toolResults);
			// Terminal cancellation ends the low-level loop before it can drain undelivered queues.
			if (this._shutdownCancellation.signal.aborted) return { action: "end" };
			const previousDecision = await previousFinishTurn?.(turn, signal);
			// End an unsuccessful one-shot alternate before truncated tools or queued input
			// can select a natural next turn. Successful toolUse clears this flag at message_end.
			if (this._retryFallbackInFlight || this._midstreamOverloadRetryUsed) return { action: "end" };
			if (previousDecision?.action === "end") return previousDecision;
			if (extensionContinue || previousDecision?.action === "continue") return { action: "continue" };
			return undefined;
		};
	}

	private _installAgentNextTurnRefresh(): void {
		const previousPrepareNextTurnWithContext =
			this.agent.prepareNextTurnWithContext ??
			(this.agent.prepareNextTurn
				? async (_turn: PrepareNextTurnContext, signal?: AbortSignal) => await this.agent.prepareNextTurn?.(signal)
				: undefined);
		this.agent.prepareNextTurnWithContext = async (turn, signal) => {
			const context = await this._compactBeforeNextAssistantResponse(turn.context);
			const previousSnapshot = await previousPrepareNextTurnWithContext?.({ ...turn, context }, signal);
			const nextContext = previousSnapshot?.context ?? context;
			const runOptions = this._runSystemPromptOptions ?? this._baseSystemPromptOptions;
			const options = normalizeBuildSystemPromptOptions({
				...runOptions,
				selectedTools: this.getActiveToolNames(),
				toolSnippets: { ...this._baseSystemPromptOptions.toolSnippets, ...runOptions.toolSnippets },
				toolGuidelines: { ...this._baseSystemPromptOptions.toolGuidelines, ...runOptions.toolGuidelines },
			});
			const updateMessage = this._preparePromptAndToolLoadout(options, nextContext.messages);
			// Keep session.systemPrompt and ctx.getSystemPrompt() in step with what the provider sees.
			this._runSystemPromptOptions = options;

			return {
				...previousSnapshot,
				context: {
					...nextContext,
					tools: this.agent.state.tools.slice(),
				},
				messages: updateMessage
					? [...(previousSnapshot?.messages ?? []), updateMessage]
					: previousSnapshot?.messages,
				model: this.agent.state.model,
				thinkingLevel: this.agent.state.thinkingLevel,
			};
		};
	}

	// =========================================================================
	// Event Subscription
	// =========================================================================

	#auditState(kind: string, attempt: number | null = null): void {
		this.#ordinaryOwner?.operationalAudit.session(kind, {
			activeRun: this._isAgentRunActive,
			preflights: this.#ordinaryPreflights,
			compacting: this.isCompacting,
			retrying: this.isRetrying,
			steering: this._steeringMessages.length,
			followUp: this._followUpMessages.length,
			attempt,
		});
	}

	private _refreshFinalizedContext(): void {
		const projection = this.sessionManager.buildSessionProjection();
		for (const entry of projection.entries) {
			for (const message of entry.messages) this._entryIdsByMessage.set(message, entry.sourceEntry.id);
		}
		this.agent.state.messages = projection.messages;
	}

	private _applyBoundaryDrafts(
		manager: SessionManager,
		drafts: SessionBoundaryDraft[],
		receipts?: (TurnReceipt | undefined)[],
	): SessionEntry[] {
		const appended: SessionEntry[] = [];
		for (let index = 0, length = drafts.length; index < length; index++) {
			const draft = drafts[index];
			let entryId: string;
			switch (draft.type) {
				case "custom":
					entryId = manager.appendCustomEntry(draft.customType, draft.data);
					break;
				case "custom_message":
					entryId = appendReceivedCustomMessage(
						manager,
						draft.customType,
						draft.content,
						draft.display,
						draft.details,
						receipts?.[index],
					);
					break;
				case "context_edit":
					entryId = manager.appendContextEdit(draft.targetId, draft.replacement);
					break;
				case "compaction": {
					const tokensBefore = estimateProjectedContextTokens(
						manager.buildSessionProjection(),
						manager.getBranch(),
					).tokens;
					entryId = manager.appendCompaction(
						draft.summary,
						draft.firstKeptEntryId,
						tokensBefore,
						draft.details,
						true,
						draft.usage,
					);
					break;
				}
			}
			const entry = manager.getEntry(entryId);
			if (entry) appended.push(entry);
		}
		return appended;
	}

	private _createBoundaryPreviewManager(
		drafts: SessionBoundaryDraft[],
		receipts?: (TurnReceipt | undefined)[],
	): SessionManager {
		const header = this.sessionManager.getHeader();
		if (!header) throw new Error("Session header is missing");
		const manager = SessionManager.inMemory(this._cwd, undefined, [header, ...this.sessionManager.getBranch()]);
		this._applyBoundaryDrafts(manager, drafts, receipts);
		return manager;
	}

	private _getPendingBoundaryMessages(): AgentMessage[] {
		return [...this.agent.peekQueuedMessages(), ...this._pendingCustomMessages];
	}

	private _buildBoundaryContext(
		drafts: SessionBoundaryDraft[],
		boundary: "turn_end" | "agent_before_settle" | "session_before_prepare_compact",
		receipts?: (TurnReceipt | undefined)[],
	): BoundaryContextPreview {
		const projection =
			drafts.length === 0
				? this.sessionManager.buildSessionProjection()
				: this._createBoundaryPreviewManager(drafts, receipts).buildSessionProjection();
		const pendingMessages = this._getPendingBoundaryMessages();
		const llmMessages = convertToLlm(projection.messages);
		const finalRole = llmMessages[llmMessages.length - 1]?.role;
		const hasNonSystemContext = llmMessages.some((message) => message.role !== "system");
		const contextCanContinue = hasNonSystemContext && finalRole !== "assistant";
		const pendingCustomContext = this._pendingCustomMessages.length > 0;
		return {
			contextEntries: projection.entries,
			contextMessages: projection.messages,
			llmMessages,
			pendingMessages,
			canContinue:
				contextCanContinue ||
				pendingCustomContext ||
				(boundary === "turn_end"
					? this.agent.hasQueuedMessages()
					: finalRole === "assistant" && this.agent.hasQueuedMessages()),
		};
	}

	private _commitBoundaryDrafts(drafts: SessionBoundaryDraft[], receipts: (TurnReceipt | undefined)[]): void {
		const appended = this._applyBoundaryDrafts(this.sessionManager, drafts, receipts);
		this._refreshFinalizedContext();
		for (const entry of appended) this._emit({ type: "entry_appended", entry });
	}

	/** Bound retained tool results and recovered user input, never the append-only journal. */
	#capToolResultContext(
		contextWindow: number,
		signal: AbortSignal,
		overflowRecovery = false,
		original = false,
		preserveToolResults = false,
	): SessionEntry[] {
		signal.throwIfAborted();
		if (!Number.isFinite(contextWindow) || contextWindow <= 0) return [];
		// Using four UTF-8 bytes per token, one result gets at most a quarter of the
		// window's byte budget. Count serialized non-image tool content, including Unicode;
		// image payload bytes are not text tokens and keep their native image estimate.
		const maxBytes = Math.max(1, Math.floor(contextWindow));
		const candidates = this.sessionManager
			.buildSessionProjection()
			.entries.flatMap(({ sourceEntry, messages }) =>
				messages.flatMap((message) => {
					if (message.role !== "toolResult" && !(message.role === "user" && sourceEntry.unsentInputId)) return [];
					const content =
						message.role === "toolResult"
							? message.content.filter((block) => block.type !== "image")
							: message.content;
					const bytes = Buffer.byteLength(JSON.stringify(content), "utf8");
					return [
						{
							id: sourceEntry.id,
							bytes,
							user: message.role === "user",
							images:
								message.role === "toolResult" ? message.content.filter((block) => block.type === "image") : [],
							// Image base64 size is not a token estimate. Proactive user repair
							// requires this input alone to exceed the entire advertised window.
							oversized: message.role === "user" ? estimateTokens(message) > contextWindow : bytes > maxBytes,
						},
					];
				}),
			)
			.sort((left, right) => right.bytes - left.bytes);
		const appended: SessionEntry[] = [];
		for (const [index, candidate] of candidates.entries()) {
			// Skip tools after ranking: a native claim must not promote a smaller recovered user
			// input to the one-shot overflow fallback.
			if (preserveToolResults && !candidate.user) continue;
			// Only an actual provider overflow admits the existing one-shot fallback.
			// Choose across both kinds: a small tool must not displace dominant accepted input.
			if (!candidate.oversized && !(overflowRecovery && index === 0 && candidate.bytes >= 1024)) continue;
			signal.throwIfAborted();
			const replacement = {
				content: [
					{
						type: "text" as const,
						text: candidate.user
							? `[Saved user input omitted from model context: ${candidate.bytes} UTF-8 bytes; raw session entry ${candidate.id}. The original accepted input remains in the session JSONL.]`
							: `[Tool result omitted from model context: ${candidate.bytes} UTF-8 bytes; raw session entry ${candidate.id}. The original content remains in the session JSONL.]`,
					},
					...candidate.images,
				],
			};
			const id = original
				? appendOriginalContextEdit.call(this.sessionManager, candidate.id, replacement)
				: this.sessionManager.appendContextEdit(candidate.id, replacement);
			signal.throwIfAborted();
			const entry = this.sessionManager.getEntry(id);
			if (entry) appended.push(entry);
		}
		if (appended.length) this._refreshFinalizedContext();
		// Original-owned compaction publishes only after capturing its post-repair branch fence.
		if (!original) for (const entry of appended) this._emit({ type: "entry_appended", entry });
		signal.throwIfAborted();
		return appended;
	}

	private async _prepareCompaction(
		reason: "manual" | "threshold" | "overflow",
		settings: CompactionSettings,
		signal: AbortSignal,
		overflowContextWindow?: number,
		overflowRecovery = false,
		keepFromEntryId?: string,
	): Promise<{
		pathEntries: SessionEntry[];
		preparation: CompactionPreparation | undefined;
		contextRepaired: boolean;
	}> {
		let committedContextEdits = false;
		if (this._extensionRunner.hasHandlers("session_before_prepare_compact")) {
			const boundary = await this._extensionRunner.emitBoundary(
				{ type: "session_before_prepare_compact", reason, signal },
				(drafts, receipts) => {
					if (drafts.some((draft) => draft.type !== "context_edit")) {
						throw new Error("session_before_prepare_compact only accepts context_edit entries");
					}
					return this._buildBoundaryContext(drafts, "session_before_prepare_compact", receipts);
				},
				() => this._getPendingBoundaryMessages(),
				signal,
			);
			signal.throwIfAborted();
			if (boundary.valid && boundary.entries.length > 0) {
				if (boundary.entries.some((entry) => entry.type !== "context_edit")) {
					throw new Error("session_before_prepare_compact only accepts context_edit entries");
				}
				this._commitBoundaryDrafts(boundary.entries, boundary.entryReceipts);
				committedContextEdits = true;
			}
		}

		const preserveToolResults = this._extensionRunner.claimNativeOverflow(reason, signal);
		const capped = this.#capToolResultContext(
			overflowContextWindow ?? this._limitsModel()?.contextWindow ?? 0,
			signal,
			overflowRecovery,
			false,
			preserveToolResults,
		);
		committedContextEdits ||= capped.length > 0;
		const pathEntries = this.sessionManager.getBranch();
		if (committedContextEdits) {
			const projection = this.sessionManager.buildSessionProjection();
			const contextTokens = estimateProjectedContextTokens(projection, pathEntries, { calibrate: true }).tokens;
			const model = this.model;
			if (reason === "threshold" && model && !shouldCompact(contextTokens, model.contextWindow, settings)) {
				return { pathEntries, preparation: undefined, contextRepaired: true };
			}
			if (
				reason === "overflow" &&
				overflowContextWindow !== undefined &&
				overflowContextWindow > 0 &&
				contextTokens <= overflowContextWindow
			) {
				return { pathEntries, preparation: undefined, contextRepaired: true };
			}
		}
		let preparation = prepareCompaction(pathEntries, settings, keepFromEntryId);
		const model = this.model;
		if (!preparation && overflowRecovery && model) {
			// The provider refused this context, but the keep budget covers all of it by the local
			// estimate, which undercounts dense content. Retrying it unsummarized spends the one
			// recovery on the same refusal, unless the repair left the context clearly small.
			const projection = this.sessionManager.buildSessionProjection();
			if (
				estimateProjectedContextTokens(projection, pathEntries, { calibrate: true }).tokens >
				(model.contextWindow - settings.reserveTokens) / 2
			) {
				// The planner counts the plain chars/4 estimate per entry, while the total above can be
				// calibrated up to 2x by provider usage: half of that total keeps everything again. A
				// quarter of the planner's own total summarizes most of the history whatever the calibration.
				// That total is what the planner can cut: the entries after the latest checkpoint. A large
				// earlier summary (projected first, never cut) would otherwise make the budget keep everything.
				const checkpoint = projection.entries.findIndex(
					(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
				);
				const plannedTokens = projection.entries
					.slice(checkpoint + 1)
					.reduce(
						(sum, entry) => sum + entry.messages.reduce((tokens, message) => tokens + estimateTokens(message), 0),
						0,
					);
				preparation = prepareCompaction(
					pathEntries,
					{
						...settings,
						keepRecentTokens: Math.min(settings.keepRecentTokens, Math.floor(plannedTokens / 4)),
					},
					keepFromEntryId,
				);
			}
		}
		return { pathEntries, preparation, contextRepaired: committedContextEdits };
	}

	private _reportInvalidBoundaryContinuation(event: "turn_end" | "agent_before_settle"): void {
		this._extensionRunner.emitError({
			extensionPath: "<boundary>",
			event,
			error: `${event} requested continuation without runnable model context`,
		});
	}

	/** Emit an event to all listeners */
	private _emit(event: AgentSessionEvent): void {
		if (
			event.type === "queue_update" ||
			event.type === "compaction_start" ||
			event.type === "compaction_end" ||
			event.type === "auto_retry_start" ||
			event.type === "auto_retry_end" ||
			event.type === "summarization_retry_scheduled" ||
			event.type === "summarization_retry_attempt_start" ||
			event.type === "summarization_retry_finished"
		) {
			this.#auditState(event.type, "attempt" in event ? event.attempt : null);
		}
		let firstListenerError: { error: unknown } | undefined;
		for (const l of this._eventListeners) {
			try {
				l(event);
			} catch (error) {
				firstListenerError ??= { error };
			}
		}
		if (firstListenerError) throw firstListenerError.error;
	}

	private _emitQueueUpdate(): void {
		this._emit({
			type: "queue_update",
			steering: [...this._steeringMessages],
			followUp: [...this.getFollowUpMessages()],
		});
	}

	private async _emitCompactionHook(
		event: SessionBeforeCompactEvent | SessionCompactEvent | SessionCompactFailedEvent,
		signal?: AbortSignal,
		beforeDispatch?: () => void,
	): Promise<SessionBeforeCompactResult | undefined> {
		// A signal argument is not ancestry: install operation and inherited revocation so abandoned hook
		// descendants cannot start fresh native work (PR #117 R6-1). Failure observers run after the
		// operation's controller is cleared, so abortCompaction() also revokes this hook's own controller.
		const hook = new AbortController();
		const inherited = this._dispatchCancellationScope.getStore();
		const ancestry = AbortSignal.any(
			[signal, inherited, hook.signal].filter((item): item is AbortSignal => item !== undefined),
		);
		// ponytail: a compaction that already ended cancelled still notifies its failure observers
		// (aborted: true), as before; they only run under revoked ancestry and cannot start new work.
		const dispatchSignal = signal?.aborted
			? AbortSignal.any([hook.signal, ...(inherited ? [inherited] : [])])
			: ancestry;
		this._compactionHooks.add(hook);
		let dispatched = false;
		try {
			// Reserve notification custody before clearing operation state or publishing public completion.
			// Reentrant disposal/abort must revoke the next observer too (pi#132 R1-1).
			beforeDispatch?.();
			// Scope follows the handler's async calls, not unrelated SDK dispatch while a hook is awaiting.
			const dispatch = this._compactionHookScope.run(true, () =>
				this._dispatchCancellationScope.run(ancestry, () => this._extensionRunner.emit(event, dispatchSignal)),
			);
			dispatched = true;
			// An already-aborted operation ends the outer wait before notification dispatch settles.
			// Keep its separately cancellable runner lifetime tracked until that dispatch actually settles.
			void dispatch.then(
				() => this._compactionHooks.delete(hook),
				() => this._compactionHooks.delete(hook),
			);
			return await raceWithAbortSignal(dispatch, ancestry);
		} catch (error) {
			// Cancelling a notification alone does not replace the compaction's own outcome.
			if (event.type === "session_compact_failed" && hook.signal.aborted && error === hook.signal.reason) return;
			throw error;
		} finally {
			if (!dispatched) this._compactionHooks.delete(hook);
		}
	}

	private async _emitSessionCompactFailed(
		event: Omit<SessionCompactFailedEvent, "type">,
		signal?: AbortSignal,
		preserveDistinctFailure = false,
		beforeNotification?: () => void,
	): Promise<void> {
		if (this._extensionRunner.hasHandlers("session_compact_failed")) {
			let notified = !beforeNotification;
			try {
				await this._emitCompactionHook({ type: "session_compact_failed", ...event }, signal, () => {
					beforeNotification?.();
					notified = true;
				});
			} catch (error) {
				// A terminal notification cannot extend an expired compaction or
				// replace its failed/aborted outcome. Its promise stays observed.
				if (!notified || !signal?.aborted || (preserveDistinctFailure && error !== signal.reason)) throw error;
			}
		} else beforeNotification?.();
	}

	private _getIdleWaitPromise(): Promise<void> {
		if (!this._idleWaitPromise) {
			this._idleWaitPromise = new Promise((resolve) => {
				this._resolveIdleWait = resolve;
			});
		}
		return this._idleWaitPromise;
	}

	#captureCompactionFailure(reason: CompactionFailureData["reason"], aborted: boolean): CompactionFailureDraft {
		const held: CompactionQueueCounts = { steer: 0, followUp: 0 };
		for (const { input } of this._inputAdmissions) {
			if (input?.mode === "steer" || input?.mode === "followUp") held[input.mode]++;
		}
		for (const { deliverAs } of [...this._triggeredBehindPreflight, ...this._modelSwitchDispatches.values()]) {
			held[deliverAs === "followUp" ? "followUp" : "steer"]++;
		}
		return {
			sessionId: this.sessionId,
			leafId: this.sessionManager.getLeafId(),
			data: {
				version: 1,
				reason,
				outcome: aborted ? "aborted" : "failed",
				observedAt: Date.now(),
				queued: {
					steer: this.#originalAgent.getQueuedMessages("steer").length,
					followUp: this.#originalAgent.getQueuedMessages("followUp").length,
				},
				held,
			},
		};
	}

	#observeCompactionQueue(phase: CompactionQueueData["phase"]): void {
		if (
			(this.#compactionFailures.length === 0 && !this.#observedCompactionQueue) ||
			this._inputsDisposed ||
			!this.isIdle ||
			this.isSettling ||
			this._settlementActionScope.getStore()?.active ||
			this._promptPreflights.size > 0 ||
			originalCompactionSessions.has(this) ||
			originalAgentSignal.call(this.#originalAgent)
		)
			return;

		// Publish only when no fitting request still relies on the session writer. A failed
		// journal write can quarantine that writer; telemetry must not change the live outcome.
		const failures = this.#compactionFailures.splice(0);
		try {
			this.#ordinaryOwner?.assertSessionStart(this);
			const manager = this.sessionManager;
			const sessionId = this.sessionId;
			const branchIds = new Set(manager.getBranchIdentity().entries.map((entry) => entry.id));
			let previous = this.#observedCompactionQueue;
			if (previous && (previous.sessionId !== sessionId || !branchIds.has(previous.outcomeId))) previous = undefined;
			this.#observedCompactionQueue = previous;
			const outcomeIds: string[] = [];
			for (const { sessionId: source, leafId, data } of failures) {
				if (source !== sessionId || (leafId !== null && !branchIds.has(leafId))) continue;
				outcomeIds.push(appendCompactionTelemetry.call(manager, COMPACTION_OUTCOME_TYPE, data));
			}
			const newOutcome = outcomeIds.length > 0;
			const latest = outcomeIds.at(-1) ?? previous?.outcomeId;
			if (latest === undefined) return;
			if (!newOutcome) outcomeIds.push(latest);
			const queued: CompactionQueueCounts = { steer: 0, followUp: 0 };
			const occurrences = new Map<number, number>();
			const now = Date.now();
			let pendingSince: number | null = null;
			for (const { id, mode } of this.#originalAgent.getQueuedMessageOccurrences()) {
				const firstObserved = previous?.occurrences.get(id);
				if (firstObserved === undefined && !newOutcome) continue;
				const since = firstObserved ?? now;
				queued[mode]++;
				occurrences.set(id, since);
				pendingSince = Math.min(pendingSince ?? since, since);
			}
			if (!newOutcome && previous?.occurrences.size === occurrences.size) return;
			for (const outcomeId of outcomeIds) {
				const observation: CompactionQueueData = { version: 1, outcomeId, phase, queued, pendingSince };
				appendCompactionTelemetry.call(manager, COMPACTION_QUEUE_TYPE, observation);
			}
			this.#observedCompactionQueue =
				pendingSince === null ? undefined : { outcomeId: latest, sessionId, occurrences };
		} catch {
			// Best effort: do not retry a write whose effect is unknown or replace the original outcome.
			this.#observedCompactionQueue = undefined;
		}
	}

	private _resolveIdleWaitIfIdle(): void {
		this.#observeCompactionQueue("idle");
		if (!this.isIdle || !this._resolveIdleWait) {
			return;
		}
		const resolve = this._resolveIdleWait;
		this._idleWaitPromise = undefined;
		this._resolveIdleWait = undefined;
		resolve();
	}

	private async _emitAgentSettled(outcome: AgentActivityOutcome): Promise<void> {
		this._cacheWarmer?.onAgentSettled();
		this._isAgentRunActive = false;
		this.#auditState("session_run_settled");
		this._isEmittingAgentSettled = true;
		const scope = { active: true };
		const cancellation = this._settlementCancellation;
		const inheritedCancellation = this._dispatchCancellationScope.getStore();
		const signal = inheritedCancellation
			? AbortSignal.any([inheritedCancellation, cancellation.signal])
			: cancellation.signal;
		let completed!: () => void;
		this._settlementCompletion = new Promise<void>((resolve) => {
			completed = resolve;
		});
		// Run every removed ticket before propagating the first refusal, so none is orphaned (#132 R1-S6).
		const failures: unknown[] = [];
		const aborted = outcome === "aborted";
		try {
			try {
				await raceWithAbortSignal(
					this._dispatchCancellationScope.run(signal, () =>
						this._agentSettledScope.run(scope, () =>
							this._extensionRunner.emit({ type: "agent_settled", outcome, aborted }, signal),
						),
					),
					signal,
				);
			} catch (error) {
				if (!signal.aborted) throw error;
			}
			this._dispatchCancellationScope.run(signal, () =>
				this._agentSettledScope.run(scope, () => this._emit({ type: "agent_settled", outcome, aborted })),
			);
		} finally {
			// Detached descendants of finished/cancelled handlers cannot own delivery.
			scope.active = false;
			this._isEmittingAgentSettled = false;
			try {
				for (const action of this._deferredSettledActions.splice(0)) {
					const actionScope = { active: true };
					try {
						await this._settlementActionScope.run(actionScope, action);
					} catch (error) {
						if (!this._shutdownCancellation.signal.aborted) failures.push(error);
					} finally {
						actionScope.active = false;
					}
				}
			} finally {
				this._resolveIdleWaitIfIdle();
				completed();
			}
		}
		if (failures.length > 0) throw failures[0];
	}

	/** Attach a receipt to a harness-built user message; a keyboard receipt also snapshots the attested content. */
	#attachUserMessageReceipt(message: AgentMessage, receipt: TurnReceipt): void {
		this.#receivedMessageReceipts.set(message, receipt);
		if (message.role === "user" && receiptRecord(receipt).channel === "keyboard") {
			this.#attestedUserContent.set(message, structuredClone(userContentBlocks(message.content)));
		} else {
			this.#attestedUserContent.delete(message);
		}
	}

	/** Internal handler for agent events - shared by subscribe and reconnect */
	private _handleAgentEvent = async (event: AgentEvent): Promise<void> => {
		if (event.type === "message_start" || event.type === "message_end") {
			const id = this.agent.queuedMessageOccurrenceId;
			const queued = id === undefined ? undefined : this._nativeQueuedInputs.get(id);
			if (queued) {
				// First harness observation is occurrence-local, including repeated use of one raw object.
				queued.receipt ??= captureTerminalTurnReceipt();
				this.#receivedMessageReceipts.set(event.message, queued.receipt);
			}
		}
		if (
			(event.type === "message_start" || event.type === "message_end") &&
			(event.message.role === "user" || event.message.role === "custom") &&
			!this.#receivedMessageReceipts.has(event.message)
		) {
			// Raw Agent APIs have no admission callback: this is FIRST HARNESS OBSERVATION,
			// not raw enqueue time, and never derives from the caller's timestamp (#2867).
			this.#receivedMessageReceipts.set(event.message, captureTerminalTurnReceipt());
		}
		// Synthetic run failures publish another message_start, but not a new turn_start.
		if (event.type === "turn_start") {
			this._assistantOutputObserved = false;
			this._assistantStreamObserved = createAssistantStreamObservation();
			this._heldReasoningUpdates = [];
			this._assistantToolExecutionStarted = false;
		} else if (event.type === "tool_execution_start") {
			// Record before extensions or listeners can throw and produce a synthetic failure.
			this._assistantToolExecutionStarted = true;
		}
		// Native queue delivery changes reservations, including custom input with no display slot.
		// Retained input leaves the unsent set only after the real message_end append succeeds.
		if (event.type === "message_start" && (event.message.role === "user" || event.message.role === "custom"))
			this._queuedInputRevision++;
		if ((event.type === "message_start" || event.type === "message_end") && event.message.role === "assistant") {
			this._assistantOutputObserved ||= hasAssistantOutput(event.message);
			observeAssistantMessage(this._assistantStreamObserved, event.message);
		} else if (event.type === "message_update" && event.message.role === "assistant") {
			const update = event.assistantMessageEvent;
			const streamed =
				("delta" in update && update.delta.length > 0) || ("content" in update && update.content.length > 0);
			this._assistantOutputObserved ||=
				hasAssistantOutput(event.message) || update.type.startsWith("toolcall_") || streamed;
			observeAssistantStreamEvent(this._assistantStreamObserved, update);
			if (
				!this._assistantStreamObserved.answer &&
				(this._heldReasoningUpdates.length > 0 || update.type.startsWith("thinking_")) &&
				this._getRetrySettings(event.message).enabled
			) {
				this._heldReasoningUpdates.push(event);
				return;
			}
		}
		// Stamp the actual replay's terminal record before publication and persistence. This is not content.
		if (event.type === "message_end" && event.message.role === "assistant" && this._midstreamOverloadRetryUsed) {
			event.message.retry = { count: 1, reason: "midstream_overload" };
		}
		// smarty-dev#6730: a premature close after reasoning only is restarted. Drop its held reasoning updates and
		// the reasoning in its message before listeners, extensions and the session file see the failed attempt, so
		// it ends like an empty close. Answer output or any other event publishes the held updates first, in order.
		const held = this._heldReasoningUpdates.splice(0);
		if (
			event.type === "message_end" &&
			event.message.role === "assistant" &&
			event.message.stopReason === "error" &&
			!this._isMidstreamOverloadRetry(event.message) &&
			this._willRetryAssistantMessage(event.message)
		) {
			this._replaceMessageInPlace(event.message, discardPartialReasoning(event.message));
		} else {
			for (const update of held) await this._dispatchAgentEvent(update);
		}

		// agent_start is awaited before the first request, including reentrant aborts at transfer.
		if (event.type === "agent_start" && this._agentRunAbortRequested) this.agent.abort();
		// Record the calls a tool made through ctx.executeTool() and their usage on its result message.
		if (this._nestedToolCalls) {
			if (event.type === "message_start" && event.message.role === "toolResult") {
				const message = event.message;
				const summary = this._nestedToolCalls.takeRecord(message.toolCallId);
				if (summary?.calls) message.nestedCalls = summary.calls;
				if (summary?.usage) {
					message.usage = message.usage ? combineUsage(message.usage, summary.usage) : summary.usage;
				}
			} else if (event.type === "agent_end") {
				this._nestedToolCalls.clear();
			}
		}
		// When a user message starts, check if it's from either queue and remove it BEFORE emitting
		// This ensures the UI sees the updated queue state
		if (event.type === "message_start" && event.message.role === "user") {
			const ingress = this._ingressQueuedMessages.get(event.message);
			this._ingressQueuedMessages.delete(event.message);
			this._overflowRecoveryAttempted = false;
			this._codexStreamDisconnectRetryUsed = false;
			this._anthropicFallbackRetryUsed = false;
			this._midstreamOverloadRetryUsed = false;
			this._anthropicFallbackPromptRetryCount = 0;
			const messageText = contentText(event.message.content, "");
			// Empty text is valid for image-only queued input. Delivery is not truthiness.
			// Check steering queue first; ingress input is always a follow-up with an exact display slot.
			const steeringIndex = ingress ? -1 : this._steeringMessages.indexOf(messageText);
			if (steeringIndex !== -1) {
				this._steeringMessages.splice(steeringIndex, 1);
				this._emitQueueUpdate();
			} else {
				// Check follow-up queue, skipping equal-text display slots owned by other ingress input.
				const ingressPositions = new Set(
					[...this._ingressQueuedMessages.values()].map(({ displayIndex }) => displayIndex),
				);
				const followUpIndex =
					ingress?.displayIndex ??
					this._followUpMessages.findIndex((text, index) => text === messageText && !ingressPositions.has(index));
				if (followUpIndex !== -1) {
					this._removeFollowUpDisplay(followUpIndex);
					this._emitQueueUpdate();
				}
			}
			// Normalize queued images at delivery, before events and persistence see the message,
			// so they get the same resize as idle prompts with the current model's limits (#11738).
			if (this._queuedMessagesWithImages.has(event.message)) {
				this._queuedMessagesWithImages.delete(event.message);
				await this._normalizeQueuedMessageImages(event.message);
			}
		}

		try {
			await this._dispatchAgentEvent(event);
		} catch (error) {
			if (event.type === "message_start" || event.type === "message_end") {
				this._userMessageSubmissions.get(event.message)?.reject(error);
			}
			throw error;
		}
	};

	/** Emit an agent event to extensions, then public listeners, then persist it. Message-end errors are rethrown after persistence. */
	private async _dispatchAgentEvent(event: AgentEvent): Promise<void> {
		const finalizedMessageEnd = event.type === "message_end";
		let dispatchError: { error: unknown } | undefined;
		// Emit to extensions first, then notify public listeners.
		if (!this._shutdownCancellation.signal.aborted) {
			try {
				await raceWithAbortSignal(this._emitExtensionEvent(event), this._shutdownCancellation.signal);
			} catch (error) {
				if (!this._shutdownCancellation.signal.aborted) {
					if (!finalizedMessageEnd) throw error;
					dispatchError = { error };
				}
			}
		}
		// Cancellation releases extension waits, not final event publication/persistence.
		let listenerError: { error: unknown } | undefined;
		try {
			this._emit(event.type === "agent_end" ? { ...event, willRetry: this._willRetryAfterAgentEnd(event) } : event);
		} catch (error) {
			if (!finalizedMessageEnd) throw error;
			listenerError = { error };
		}

		// Listeners still mutate before persistence; their failure cannot discard a finalized message.
		// Storage and ownership failures remain outside the event-error catch and propagate normally.
		if (this.#ordinaryOwner) await this.#ordinaryOwner.owner.terminal(() => this._persistAgentEvent(event));
		else await this._persistAgentEvent(event);
		if (dispatchError) throw dispatchError.error;
		if (listenerError) throw listenerError.error;
	}

	private async _persistAgentEvent(event: AgentEvent): Promise<void> {
		// Handle session persistence
		if (event.type === "message_end") {
			let entryId: string | undefined;
			const occurrenceId = this.agent.queuedMessageOccurrenceId;
			const queued = occurrenceId === undefined ? undefined : this._nativeQueuedInputs.get(occurrenceId);
			const inputReceipt =
				queued?.receipt ??
				(occurrenceId === undefined
					? (this._preparedInputReceipts.get(event.message) ?? this.#receivedMessageReceipts.get(event.message))
					: undefined);
			// Keep narrower hook downgrades, but retain the original occurrence's transfer identity.
			let receipt = this.#receivedMessageReceipts.get(event.message) ?? inputReceipt;
			const submission =
				occurrenceId === undefined ? this._userMessageSubmissions.get(event.message) : queued?.submission;
			const replay = occurrenceId === undefined ? this._replayedInputs.get(event.message) : queued?.input;
			// pi#160: the persistence-boundary check is the authority for keyboard attribution. Hooks,
			// queues, message_end replacements and public listeners can all change the live message;
			// the per-path downgrades only make earlier, narrower decisions. Attribution persists only
			// when the content being written is exactly the content the receipt attested.
			// The owned-terminal write is queued and serializes later, after async listeners may have
			// mutated the live message, and a getter can answer differently on each read. So the check
			// runs on a detached copy, and that same copy (never the live message) is handed to the write.
			// Every message that carries a receipt or a submission is detached BEFORE its role is read:
			// a role getter could answer "assistant" to a live check and "user" to the write. Role and
			// content below are read only from `persisted`.
			const attested = occurrenceId === undefined ? this.#attestedUserContent.get(event.message) : queued?.attested;
			const persisted =
				receipt !== undefined || attested !== undefined || submission !== undefined
					? detachedMessage(event.message)
					: event.message;
			if (
				receipt &&
				!(
					persisted.role === "user" &&
					attested !== undefined &&
					isDeepStrictEqual(userContentBlocks(persisted.content), attested)
				)
			) {
				receipt = withoutAttribution(receipt);
			}
			const transfer = getUnsentInputTransfer(inputReceipt);
			if (receipt && transfer) linkUnsentInputTransfer(receipt, transfer);
			if (submission && persisted.role !== "user") {
				submission.reject(new Error("User message was replaced without persisting a user entry"));
			}
			const metadata = persisted.role === "user" ? (submission?.metadata ?? replay?.metadata) : undefined;
			const metadataSource =
				metadata === undefined ? undefined : (submission?.metadataSource ?? replay?.metadataSource);
			// Check if this is a custom message from extensions
			if (persisted.role === "custom") {
				// Persist as CustomMessageEntry
				entryId = this.#ordinaryOwner
					? await appendOwnedTerminalCustomMessage(
							this.sessionManager,
							persisted.customType,
							persisted.content,
							persisted.display,
							persisted.details,
							receipt,
						)
					: appendReceivedCustomMessage(
							this.sessionManager,
							persisted.customType,
							persisted.content,
							persisted.display,
							persisted.details,
							receipt,
						);
				this.#receivedMessageReceipts.delete(event.message);
				this.#attestedUserContent.delete(event.message);
				try {
					this._recordMessageEntryId(event.message, entryId);
				} catch (error) {
					this._retainTerminalPublicationFailure(error);
				}
			} else if (
				persisted.role === "system" ||
				persisted.role === "user" ||
				persisted.role === "assistant" ||
				persisted.role === "toolResult"
			) {
				// Regular LLM message - persist as SessionMessageEntry
				try {
					entryId = this.#ordinaryOwner
						? await appendOwnedTerminalMessage(this.sessionManager, persisted, receipt, metadata, metadataSource)
						: appendReceivedMessage(this.sessionManager, persisted, receipt, metadata, metadataSource);
				} catch (error) {
					submission?.reject(error);
					throw error;
				}
				if (submission && persisted.role === "user") {
					submission.resolve({
						status: "turnStarted",
						entryId,
						metadata: submission.metadata,
						metadataSource: submission.metadataSource,
					});
					this._userMessageSubmissions.delete(event.message);
				}
				this.#receivedMessageReceipts.delete(event.message);
				this.#attestedUserContent.delete(event.message);
				try {
					this._recordMessageEntryId(event.message, entryId);
				} catch (error) {
					this._retainTerminalPublicationFailure(error);
				}
			}
			if (entryId) {
				this._entryIdsByMessage.set(event.message, entryId);
				// Do not insert a throwing public callback between durable append and receipt bookkeeping.
				if (occurrenceId !== undefined) this._nativeQueuedInputs.delete(occurrenceId);
				if ((occurrenceId === undefined && this._unpersistedInputs.delete(event.message)) || receipt)
					this._queuedInputRevision++;
				if (inputReceipt) this._persistedInputReceipts.add(inputReceipt);
				if (receipt) this._persistedInputReceipts.add(receipt);
				if (!this._unpersistedInputs.has(event.message)) this._preparedInputReceipts.delete(event.message);
			}
			// Other message types (bashExecution, compactionSummary, branchSummary) are persisted elsewhere

			if (event.message.role === "assistant") {
				const assistantMsg = event.message as AssistantMessage;
				this._lastAssistantMessage = assistantMsg;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "length") {
					this._overflowRecoveryAttempted = false;
				}

				// Reset retry counter immediately on successful assistant response
				// This prevents accumulation across multiple LLM calls within a turn
				if (assistantMsg.stopReason !== "error") this._throttleWaitUsed = false;
				if (assistantMsg.stopReason !== "error" && assistantMsg.stopReason !== "aborted") {
					this._codexStreamDisconnectRetryUsed = false;
					this._anthropicFallbackRetryUsed = false;
				}
				if (assistantMsg.stopReason === "stop" || assistantMsg.stopReason === "toolUse") {
					this._midstreamOverloadRetryUsed = false;
				}
				const fallbackSucceeded =
					this._retryFallbackInFlight &&
					(assistantMsg.stopReason === "stop" || assistantMsg.stopReason === "toolUse");
				if (
					fallbackSucceeded ||
					(assistantMsg.stopReason !== "error" &&
						this._retryAttempt > 0 &&
						!this._retryFallbackInFlight &&
						!this._midstreamOverloadRetryUsed)
				) {
					this._emit({
						type: "auto_retry_end",
						success: true,
						attempt: this._retryAttempt,
					});
					this._retryAttempt = 0;
					this._retryFallbackInFlight = false;
				}
			}
		}

		// A turn ends after its assistant message and every tool result has been appended,
		// so this is the first point in the run where a context-only custom message can be
		// inserted without landing between a tool call and its result. Flushing after the
		// extension and listener dispatch above also picks up messages that turn_end
		// handlers queued.
		if (event.type === "turn_end") {
			if (this.#ordinaryOwner) await this._flushPendingCustomMessagesOwnedTerminal();
			else this._flushPendingCustomMessages();
		}
	}

	private _willRetryAfterAgentEnd(event: Extract<AgentEvent, { type: "agent_end" }>): boolean {
		const message = [...event.messages].reverse().find((m) => m.role === "assistant") as AssistantMessage | undefined;
		return message !== undefined && this._willRetryAssistantMessage(message);
	}

	/** Mirrors the post-run retry decision for the run's last assistant message. */
	private _willRetryAssistantMessage(message: AssistantMessage): boolean {
		if (
			this._agentRunAbortRequested ||
			this._throttleWaitUsed ||
			this._retryFallbackInFlight ||
			this._anthropicFallbackRetryUsed ||
			this._midstreamOverloadRetryUsed ||
			(this._anthropicFallbackPromptRetryCount >= ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT &&
				(isRetryableAnthropicMidOutputFallback(message) || this._isMidstreamOverloadRetry(message)))
		)
			return false;
		// Throttled-limit waits keep the plain output rule.
		if (!this._assistantOutputObserved && !hasAssistantOutput(message) && throttledLimitWait(message)) return true;
		const settings = this._getRetrySettings(message);
		if (!settings.enabled || !this._isRetryableError(message)) return false;
		if (
			isRetryableCodexStreamDisconnect(message) ||
			isRetryableAnthropicMidOutputFallback(message) ||
			this._isMidstreamOverloadRetry(message)
		)
			return settings.maxRetries > 0;
		return this._retryAttempt < settings.maxRetries || this._getRetryFallbackModel() !== undefined;
	}

	private _findPersistedMessageEntryId(message: AgentMessage): string | undefined {
		const mapped = this._entryIdsByMessage.get(message);
		if (mapped) return mapped;
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message === message) return entry.id;
		}

		const messageIndex = this.agent.state.messages.indexOf(message);
		if (messageIndex < 0) return undefined;
		const projection = this.sessionManager.buildSessionProjection();
		let projectedIndex = 0;
		for (const entry of projection.entries) {
			for (let i = 0; i < entry.messages.length; i++) {
				if (projectedIndex === messageIndex) {
					this._entryIdsByMessage.set(message, entry.sourceEntry.id);
					return entry.sourceEntry.id;
				}
				projectedIndex++;
			}
		}
		return undefined;
	}

	/**
	 * Persistently omit a failed attempt and its tool results from model context. Results are
	 * found in the projected context, so the pair stays together whether the attempt comes from
	 * the current run or a resumed session. An unpaired result fails the next request (#11227).
	 */
	private _omitRecoveryAttempt(message: AssistantMessage): void {
		const toolCallIds = new Set(message.content.flatMap((block) => (block.type === "toolCall" ? [block.id] : [])));
		// A context edit replaces the projected copy, so match it by source entry as well.
		const entryId = this._findPersistedMessageEntryId(message);
		const messages = this.agent.state.messages;
		const index = messages.findIndex(
			(m) => m === message || (entryId !== undefined && this._entryIdsByMessage.get(m) === entryId),
		);
		const toolResults: AgentMessage[] = [];
		for (const m of index < 0 ? [] : messages.slice(index + 1)) {
			if (m.role === "assistant") break;
			if (m.role === "toolResult" && toolCallIds.has(m.toolCallId)) toolResults.push(m);
		}
		const targets = [message, ...toolResults];
		const targetIds = targets.map((target) => this._findPersistedMessageEntryId(target));
		const unresolvedProjectedTarget = targets.some(
			(target, index) => targetIds[index] === undefined && this.agent.state.messages.includes(target),
		);
		if (unresolvedProjectedTarget) {
			throw new Error("Cannot persist recovery omission because a projected message has no source entry");
		}
		for (const targetId of targetIds) {
			if (!targetId) continue;
			const editId = this.sessionManager.appendContextEdit(targetId, null);
			const entry = this.sessionManager.getEntry(editId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}
		this._refreshFinalizedContext();
	}

	/** Find the last assistant message in agent state (including aborted ones) */
	private _findLastAssistantMessage(): AssistantMessage | undefined {
		const messages = this.agent.state.messages;
		for (let i = messages.length - 1; i >= 0; i--) {
			const msg = messages[i];
			if (msg.role === "assistant") {
				return msg as AssistantMessage;
			}
		}
		return undefined;
	}

	private _replaceMessageInPlace(target: AgentMessage, replacement: AgentMessage): void {
		// Agent-core stores the finalized message object in its state before emitting message_end.
		// SessionManager persistence happens later in _handleAgentEvent() with event.message.
		// Mutating this object in place keeps agent state, later turn/agent events, listeners,
		// and the eventual SessionManager.appendMessage(event.message) persistence in sync.
		if (target === replacement) {
			return;
		}

		const targetRecord = target as unknown as Record<string, unknown>;
		for (const key of Object.keys(targetRecord)) {
			delete targetRecord[key];
		}
		Object.assign(targetRecord, replacement);
	}

	/** Emit extension events based on agent events */
	private async _emitExtensionEvent(event: AgentEvent): Promise<void> {
		if (event.type === "agent_start") {
			this._turnIndex = 0;
			await this._extensionRunner.emit({ type: "agent_start" });
		} else if (event.type === "agent_end") {
			await this._extensionRunner.emit({ type: "agent_end", messages: event.messages });
		} else if (event.type === "turn_start") {
			const extensionEvent: TurnStartEvent = {
				type: "turn_start",
				turnIndex: this._turnIndex,
				timestamp: Date.now(),
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "turn_end") {
			if (event.message.role === "assistant" && !this._boundaryDispatchedMessages.delete(event.message)) {
				await this._dispatchTurnEndBoundary(event.message, event.toolResults);
			}
			this._turnIndex++;
		} else if (event.type === "message_start") {
			const extensionEvent: MessageStartEvent = {
				type: "message_start",
				message: event.message,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_update") {
			const extensionEvent: MessageUpdateEvent = {
				type: "message_update",
				message: event.message,
				assistantMessageEvent: event.assistantMessageEvent,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "message_end") {
			const extensionEvent: MessageEndEvent = {
				type: "message_end",
				message: event.message,
			};
			const replacement = await this._extensionRunner.emitMessageEnd(extensionEvent);
			if (replacement) {
				// Untyped extension handlers can return messages with null/missing content;
				// normalize so it never enters agent state or session history.
				const normalized =
					(replacement.role === "user" ||
						replacement.role === "assistant" ||
						replacement.role === "toolResult" ||
						replacement.role === "custom") &&
					replacement.content == null
						? ({ ...replacement, content: [] } as AgentMessage)
						: replacement;
				// smarty-dev#2636: Herdr attested the typed bytes, not text a message_end hook produced.
				// Earlier downgrade only; the persistence-boundary check in _persistAgentEvent is the authority.
				const receipt = this.#receivedMessageReceipts.get(event.message);
				if (
					receipt &&
					event.message.role === "user" &&
					(normalized.role !== "user" ||
						!isDeepStrictEqual(userContentBlocks(event.message.content), userContentBlocks(normalized.content)))
				) {
					this.#receivedMessageReceipts.set(event.message, withoutAttribution(receipt));
				}
				this._replaceMessageInPlace(event.message, normalized);
			}
		} else if (event.type === "tool_execution_start") {
			const extensionEvent: ToolExecutionStartEvent = {
				type: "tool_execution_start",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_update") {
			const extensionEvent: ToolExecutionUpdateEvent = {
				type: "tool_execution_update",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
			};
			await this._extensionRunner.emit(extensionEvent);
		} else if (event.type === "tool_execution_end") {
			const extensionEvent: ToolExecutionEndEvent = {
				type: "tool_execution_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				result: event.result,
				isError: event.isError,
				...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
			};
			await this._extensionRunner.emit(extensionEvent);
		}
	}

	/**
	 * Subscribe to agent events.
	 * Session persistence is handled internally (saves messages on message_end).
	 * Multiple listeners can be added. Returns unsubscribe function for this listener.
	 */
	subscribe(listener: AgentSessionEventListener): () => void {
		this._eventListeners.push(listener);

		// Return unsubscribe function for this specific listener
		return () => {
			const index = this._eventListeners.indexOf(listener);
			if (index !== -1) {
				this._eventListeners.splice(index, 1);
			}
		};
	}

	/** Disconnect from agent events during disposal. */
	private _disconnectFromAgent(): void {
		if (this._unsubscribeAgent) {
			this._unsubscribeAgent();
			this._unsubscribeAgent = undefined;
		}
	}

	/**
	 * Remove all listeners and disconnect from agent.
	 * Call this when completely done with the session.
	 */
	dispose(): void {
		if (this._inputsDisposed) return;
		this._assertInputsDrained();
		if (!this.isIdle || this.isSettling)
			throw new InputAdmissionError("INPUT_ADMISSION_BUSY", "abort and settle the active operation before disposal");
		this._inputsDisposed = true;
		try {
			// Drained above, so this only closes the ledger and releases pending ingress receipts.
			this._userMessageIngress.invalidate("no_session", true);
			this._cancelIngressQueuedMessages();
		} catch {
			// Cancellation observers must not skip the existing terminal cleanup.
		}
		this._rejectPendingUserMessageSubmissions(
			new InputAdmissionError("INPUT_ADMISSION_DISPOSED", "user message was not persisted"),
		);
		this._disposalCancellation.abort(
			new InputAdmissionError("INPUT_ADMISSION_DISPOSED", "auxiliary operation cancelled by disposal"),
		);
		this.#ordinaryOwner?.interruptAutomaticCapture(new Error("OWNER_REQUEST_CAPTURE_DISPOSED"));
		try {
			this.abortRetry();
			this.abortCompaction();
			this.abortBranchSummary();
			this.abortBash();
			this.#originalAgent.abort();
		} catch {
			// Dispose must succeed even if an abort hook throws.
		}

		this._extensionRunner.invalidate(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		this._disconnectFromAgent();
		this._eventListeners = [];
		if (this._cacheWarmer) {
			this._cacheWarmer.onWarmed = undefined;
			this._cacheWarmer.cancel();
		}
		cleanupSessionResources(this.sessionId);
	}

	// =========================================================================
	// Read-only State Access
	// =========================================================================

	/** Refresh the public finalized transcript from the canonical session projection. */
	refreshContext(): void {
		this._refreshFinalizedContext();
	}

	/** Full agent state */
	get state(): AgentState {
		return this.agent.state;
	}

	/** Current cache-warming state and the policy inputs that produced it. */
	get cacheWarmingStatus(): CacheWarmingStatus | undefined {
		return this._cacheWarmer?.status;
	}

	/** Persist the cache-warming mode and immediately reconcile active warming. */
	setCacheWarmingMode(mode: CacheWarmingMode): void {
		this.settingsManager.setCacheWarmingMode(mode);
		this._cacheWarmer?.onModeChanged();
	}

	/** Current model (may be undefined if not yet selected) */
	get model(): Model<any> | undefined {
		return this.agent.state.model;
	}

	/** Current thinking level */
	get thinkingLevel(): ThinkingLevel {
		return this.agent.state.thinkingLevel;
	}

	/** Under a virtual selection, the physical model and thinking level of the latest successful response. */
	get routedModel(): { model: Model<any>; thinkingLevel?: ThinkingLevel } | undefined {
		if (!this.model || !isVirtualModel(this.model)) return undefined;
		const latest = findLatestResponse(this.agent.state.messages);
		const model = latest && this._modelRuntime.getPhysicalModel(latest.provider, latest.model);
		return model && { model, thinkingLevel: latest?.thinkingLevel };
	}

	/** Whether the session is currently processing an agent run or post-run continuation. */
	get isStreaming(): boolean {
		return this._isAgentRunActive;
	}

	/** Whether the session has no active agent run, compaction, branch summary, retry, or queued continuation. */
	get isIdle(): boolean {
		return (
			this._inputAdmissions.size === 0 &&
			!this._isAgentRunActive &&
			!this.isCompacting &&
			!this._modelSwitchCompactionPending &&
			this._modelSwitchDispatches.size === 0 &&
			this._triggeredBehindPreflight.length === 0
		);
	}

	/**
	 * Whether `agent_settled` handlers are running. Exactly then, `prompt()` and a triggered custom message are
	 * deferred until the remaining handlers finish.
	 */
	get isSettling(): boolean {
		return this._isEmittingAgentSettled;
	}

	/** Whether a prompt is in preflight (input handlers, `before_agent_start`) and its run has not started. */
	get isPromptPending(): boolean {
		return this._inputAdmissions.size > 0 || this._promptPreflights.size > 0;
	}

	/** Current effective system prompt, including changes not yet sent to the model. */
	get systemPrompt(): string {
		return buildSystemPrompt({
			...(this._runSystemPromptOptions ?? this._baseSystemPromptOptions),
			model: this._promptModel(),
		});
	}

	/** The model section's identity: always the model the next request goes to. */
	private _promptModel(): SystemPromptModel {
		const { id, name, provider } = this.agent.state.model;
		return { id, name, provider };
	}

	/**
	 * The live base prompt options, set to name the model the next request goes to. A model switch does not rebuild
	 * them, so `before_agent_start` and `getSystemPromptOptions()` would otherwise show the model of the last rebuild,
	 * and a prompt an extension builds from them would send it.
	 */
	private _currentBaseSystemPromptOptions(): NormalizedBuildSystemPromptOptions {
		this._baseSystemPromptOptions.model = this._promptModel();
		return this._baseSystemPromptOptions;
	}

	/** Current retry attempt (0 if not retrying) */
	get retryAttempt(): number {
		return this._retryAttempt;
	}

	/**
	 * Get the names of currently active tools, which are the tools declared to the model.
	 * Tools with `codemode` or `deferred` exposure are callable from other tools without being active.
	 */
	getActiveToolNames(): string[] {
		return this.agent.state.tools.map((t) => t.name);
	}

	/** Get the names of the tools that tools can call through `ctx.executeTool()`. */
	getCallableToolNames(): string[] {
		return this._getCallableTools().map((t) => t.name);
	}

	/**
	 * Get all configured tools with name, description, parameter and output schemas, prompt guidelines, and source metadata.
	 */
	getAllTools(): ToolInfo[] {
		return Array.from(this._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			outputSchema: definition.outputSchema,
			promptGuidelines: definition.promptGuidelines,
			exposure: this._getToolExposure(definition.name),
			...(definition.namespace ? { namespace: definition.namespace } : {}),
			...(definition.annotations ? { annotations: { ...definition.annotations } } : {}),
			...(definition.reachesTools ? { reachesTools: definition.reachesTools } : {}),
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this._toolDefinitions.get(name)?.definition;
	}

	/**
	 * Set active tools by name.
	 * Only tools in the registry can be enabled. Unknown and hidden tool names are ignored.
	 * Also rebuilds the system prompt to reflect the new tool set.
	 * Changes take effect on the next agent turn.
	 */
	setActiveToolsByName(toolNames: string[]): void {
		this._inheritedCancellation();
		const previous = this.getActiveToolNames();
		this._setActiveTools(toolNames);
		// A loadout that deactivates a tool of the restored one replaces it, and its pending tools are
		// dropped. One that only adds tools, like activating tool_search, keeps them, and so does one
		// that only deactivates tools outside the restored loadout, such as an extension's own tool that
		// the restore or reload activated as newly registered.
		const active = new Set(this.getActiveToolNames());
		if (previous.some((name) => !active.has(name) && this._restoredToolNames.has(name))) {
			this._pendingToolNames.clear();
		}
	}

	/** Internal restoration and registry refresh; public mutation entries check revocation first. */
	private _setActiveTools(toolNames: string[]): void {
		const tools = this._applyToolLoadout(toolNames);
		for (const tool of tools) this._pendingToolNames.delete(tool.name);
		this._rebuildSystemPrompt(tools.map((tool) => tool.name));
	}

	/**
	 * Whether `--tools` and `--exclude-tools` keep the tool registered. MCP tools stay registered
	 * unless the allowlist filters them (see `_allowlistFiltersMcp`).
	 */
	private _isAllowedTool(name: string): boolean {
		if (this._excludedTools?.(name)) return false;
		if (!this._allowedTools || this._allowedTools(name)) return true;
		return !this._allowlistFiltersMcp && isMcpToolName(name);
	}

	/**
	 * Whether the tool may be active, which declares it to the model. MCP tools the allowlist keeps
	 * without matching them are only for codemode and tool_search: they may be declared only when
	 * tool_search can load them (non-`direct` exposure and tool_search registered). This also applies
	 * to tools restored from the transcript or set by extensions.
	 */
	private _isActivatable(name: string): boolean {
		if (!this._allowedTools || this._allowedTools(name) || !isMcpToolName(name)) return true;
		return this._getToolExposure(name) !== "direct" && this._toolRegistry.has("tool_search");
	}

	private _getToolExposure(name: string): ToolExposure {
		return this._toolDefinitions.get(name)?.definition.exposure ?? "direct";
	}

	/**
	 * Tools callable through `ctx.executeTool()`: the active `direct` tools and every registered
	 * `codemode` or `deferred` tool.
	 */
	private _getCallableTools(active: ReadonlySet<string> = new Set(this.getActiveToolNames())): AgentTool[] {
		return [...this._toolRegistry.values()].filter((tool) => {
			const exposure = this._getToolExposure(tool.name);
			return exposure === "codemode" || exposure === "deferred" || (exposure === "direct" && active.has(tool.name));
		});
	}

	/**
	 * Set the agent's tools for the given active tool names and return them. The active tools are
	 * the registered, non-hidden ones; they are declared to the model. Active tools with a
	 * `prepareLoadout` hook can change the declared descriptions and hide declarations from
	 * requests (see {@link _installHiddenDeclarationsProjection}).
	 *
	 * The active tools are a set: tools that stay active keep their current order and newly active
	 * ones are appended, so reordering the same names does not change the prompt (#11495).
	 */
	private _applyToolLoadout(toolNames: string[]): AgentTool[] {
		const requested = new Set(toolNames);
		const kept = this.getActiveToolNames().filter((name) => requested.has(name));
		const tools = [...new Set([...kept, ...requested])].flatMap((name) => {
			const tool = this._toolRegistry.get(name);
			return tool && this._getToolExposure(name) !== "hidden" && this._isActivatable(name) ? [tool] : [];
		});
		const hooks = tools.flatMap((tool) => {
			const entry = this._toolDefinitions.get(tool.name);
			return entry?.definition.prepareLoadout ? [entry] : [];
		});
		const hidden = new Set<string>();
		let declared = tools;
		if (hooks.length > 0) {
			const loadout: ToolLoadout = {
				declared: tools,
				callable: this._getCallableTools(new Set(tools.map((tool) => tool.name))),
				registered: [...this._toolRegistry.values()],
				getExposure: (name) => this._getToolExposure(name),
				getNamespace: (name) => this._toolDefinitions.get(name)?.definition.namespace,
				getPromptGuidelines: (name) => this._toolPromptGuidelines.get(name) ?? [],
			};
			const descriptions = new Map<string, string>();
			for (const { definition, sourceInfo } of hooks) {
				try {
					const changes = definition.prepareLoadout?.(loadout);
					for (const [name, description] of Object.entries(changes?.descriptions ?? {})) {
						descriptions.set(name, description);
					}
					for (const name of changes?.hiddenDeclarations ?? []) hidden.add(name);
				} catch (error) {
					this._extensionRunner.emitError({
						extensionPath: sourceInfo.path,
						event: "prepare_loadout",
						error: error instanceof Error ? error.message : String(error),
						stack: error instanceof Error ? error.stack : undefined,
					});
				}
			}
			declared = tools.map((tool) => {
				const description = descriptions.get(tool.name);
				return description === undefined ? tool : { ...tool, description };
			});
		}
		this._hiddenDeclarations = hidden;
		this.agent.state.tools = declared;
		return declared;
	}

	/** Whether compaction or branch summarization is currently running */
	get isCompacting(): boolean {
		return (
			this._autoCompactionAbortController !== undefined ||
			this._compactionAbortController !== undefined ||
			this._branchSummaryAbortController !== undefined
		);
	}

	/** All messages including custom types like BashExecutionMessage */
	get messages(): AgentMessage[] {
		return this.agent.state.messages;
	}

	/** Starts a new capture epoch for live persisted message entry IDs. */
	startMessageEntryIdCapture(): void {
		this._messageEntryIds = new WeakMap<AgentMessage, string[]>();
	}

	/** Stops capture and discards all entry IDs from the active epoch. */
	stopMessageEntryIdCapture(): void {
		this._messageEntryIds = undefined;
	}

	/** Takes the next persisted entry ID for a live message emission. */
	takeMessageEntryId(message: AgentMessage): string | undefined {
		const capture = this._messageEntryIds;
		if (!capture) return undefined;
		const entryIds = capture.get(message);
		if (!entryIds) return undefined;

		const entryId = entryIds.shift();
		if (entryIds.length === 0) {
			capture.delete(message);
		}
		return entryId;
	}

	private _retainTerminalPublicationFailure(error: unknown): never {
		if (!this.#ordinaryOwner) throw error;
		try {
			this.#ordinaryOwner.owner.quarantine();
		} catch (cleanup) {
			throw new AggregateError([error, cleanup], "OWNER_TERMINAL_PUBLICATION_UNKNOWN", { cause: error });
		}
		throw error;
	}

	private _recordMessageEntryId(message: AgentMessage, entryId: string): void {
		const capture = this._messageEntryIds;
		if (!capture) return;

		const entryIds = capture.get(message);
		if (entryIds) {
			entryIds.push(entryId);
		} else {
			capture.set(message, [entryId]);
		}
	}

	/** Current steering mode */
	get steeringMode(): "all" | "one-at-a-time" {
		return this.agent.steeringMode;
	}

	/** Current follow-up mode */
	get followUpMode(): "all" | "one-at-a-time" {
		return this.agent.followUpMode;
	}

	/** Current session file path, or undefined if sessions are disabled */
	get sessionFile(): string | undefined {
		return this.sessionManager.getSessionFile();
	}

	/** Current session ID */
	get sessionId(): string {
		return this.sessionManager.getSessionId();
	}

	/** Current session display name, if set */
	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	/** Scoped models for cycling (from --models flag) */
	get scopedModels(): ReadonlyArray<{ model: Model<any>; thinkingLevel?: ThinkingLevel }> {
		return this._scopedModels;
	}

	/** Update scoped models for cycling */
	setScopedModels(scopedModels: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>): void {
		this._scopedModels = scopedModels;
	}

	/** File-based prompt templates */
	get promptTemplates(): ReadonlyArray<PromptTemplate> {
		return this._resourceLoader.getPrompts().prompts;
	}

	private _normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	private _normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	private _rebuildSystemPrompt(toolNames: string[]): void {
		const validToolNames = toolNames.filter((name) => this._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		for (const name of this._toolRegistry.keys()) {
			const snippet = this._toolPromptSnippets.get(name);
			// Tools without a snippet are not listed.
			if (snippet) toolSnippets[name] = snippet;
		}

		const loaderSystemPrompt = this._resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this._resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt = loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : "";
		const loadedSkills = this._resourceLoader.getSkills().skills;
		const loadedContextFiles = this._resourceLoader.getAgentsFiles().agentsFiles;

		this._baseSystemPromptOptions = normalizeBuildSystemPromptOptions({
			cwd: this._cwd,
			skills: loadedSkills,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			hiddenTools: [...this._hiddenDeclarations],
			model: this._promptModel(),
			toolSnippets,
			toolGuidelines: Object.fromEntries(this._toolPromptGuidelines),
		});
	}

	/**
	 * Apply a prompt and tool loadout for the next request. Sets the executable tools and
	 * returns a system message patching the prompt sections the model currently has (replayed
	 * from `messages`), or undefined when the prompt is unchanged. Tool changes are declared by
	 * the agent loop before the request.
	 *
	 * A forced prompt does not affect the transcript: the structured sections are still diffed
	 * and persisted, and the forced text is projected onto the request by
	 * {@link _installAgentForcedPromptProjection}.
	 */
	private _preparePromptAndToolLoadout(
		options: NormalizedBuildSystemPromptOptions,
		messages: AgentMessage[] = this.agent.state.messages,
	): SystemMessage | undefined {
		options.selectedTools = this._applyToolLoadout(options.selectedTools).map((tool) => tool.name);
		// The tool list and rules must match the declarations the request carries.
		options.hiddenTools = [...this._hiddenDeclarations];
		// The model may have changed since the options were built (setModel, cycleModel, extensions).
		options.model = this._promptModel();
		const sections = diffSystemPromptSections(
			getCurrentSystemMessage(messages)?.sections ?? {},
			buildSystemPromptSections(options),
		);
		return sections ? { role: "system", content: "", sections, timestamp: Date.now() } : undefined;
	}

	/**
	 * Send a forced prompt as the provider's leading system prompt without recording it.
	 *
	 * A `before_agent_start` handler that returns `systemPrompt` needs that exact text at the
	 * head of the request; a mid-conversation system message would leave the original prompt
	 * in place. The forced text is a rendering of the current prompt, so the transcript keeps
	 * its structured sections and the request is projected instead: the system messages
	 * collapse into one head holding the forced text and the current tools. Runs after the
	 * `context` extension handlers.
	 */
	/**
	 * Remove the declarations that `prepareLoadout` hooks hide from every request. The whole
	 * transcript is filtered with the current set, so the projected declarations stay consistent
	 * across requests and only change when the loadout does.
	 */
	private _installHiddenDeclarationsProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const hidden = this._hiddenDeclarations;
			if (hidden.size === 0) return transformed;
			return transformed.map((message) => {
				if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
				const { toolsAdded, toolsRemoved, ...rest } = message;
				const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
				const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
				return {
					...rest,
					...(added.length > 0 ? { toolsAdded: added } : {}),
					...(removed.length > 0 ? { toolsRemoved: removed } : {}),
				};
			});
		};
	}

	private _installAgentForcedPromptProjection(): void {
		const previousTransformContext = this.agent.transformContext;
		this.agent.transformContext = async (messages, signal) => {
			const transformed = previousTransformContext ? await previousTransformContext(messages, signal) : messages;
			const forced = this._runSystemPromptOptions?.forceSystemPrompt;
			if (forced === undefined) return transformed;
			const current = getCurrentSystemMessage(transformed);
			const head: SystemMessage = {
				role: "system",
				content: forced,
				...(current?.toolsAdded ? { toolsAdded: current.toolsAdded } : {}),
				timestamp: current?.timestamp ?? Date.now(),
			};
			return [head, ...transformed.filter((message) => message.role !== "system")];
		};
	}

	/**
	 * Restore the active tool loadout declared by the session transcript, if it declares one.
	 * Tools reachable only from other tools are never declared, but they do not depend on the active
	 * set, so the transcript's declarations are the whole loadout.
	 * @param modifiers `+name`/`-name` entries applied to the restored loadout.
	 */
	private _restoreToolsFromTranscript(modifiers: readonly string[] = []): void {
		this._pendingToolNames.clear();
		this._restoredToolNames.clear();
		const branch = this.sessionManager.getBranch();
		// A branch whose first entry has a parent is cut off from the start of the session, for
		// example by a malformed line. Its declarations are deltas without their base.
		const branchIsComplete = branch[0]?.parentId === null;
		// All system messages on the branch, including those before a compaction. Compaction snapshots
		// are derived from these, so replaying them gives the current loadout.
		const systemMessages = branch.flatMap((entry) =>
			entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
		);
		// No recorded loadout: keep the current tools. System messages that only patch the prompt
		// declare no tools either.
		const hasRecordedLoadout = systemMessages.some(
			(message) => (message.toolsAdded?.length ?? 0) > 0 || (message.toolsRemoved?.length ?? 0) > 0,
		);
		if (!branchIsComplete || !hasRecordedLoadout) return;
		// Tools the branch ever added or removed. Removed tools stay inactive.
		const mentioned = new Set(
			systemMessages
				.flatMap((message) => [...(message.toolsAdded ?? []), ...(message.toolsRemoved ?? [])])
				.map((tool) => tool.name),
		);
		// Extension tools the branch never mentioned were registered after it recorded its loadout, so
		// they are activated like newly registered tools. Built-in tools follow `defaultTools` instead.
		const newTools = [...this._toolRegistry.keys()].filter(
			(name) =>
				!mentioned.has(name) && !this._baseToolDefinitions.has(name) && this._isActivatedOnRegistration(name),
		);
		// The recorded loadout plus the new tools, with `--tools +name`/`-name` applied.
		const names = applyToolModifiers(
			[...getCurrentTools(systemMessages).map((tool) => tool.name), ...newTools],
			modifiers,
		);
		// Recorded tools that are not registered yet, such as MCP tools of servers still connecting, are
		// activated when they register. Excluded tools never register, so they are not kept pending.
		this._pendingToolNames = new Set(names.filter((name) => this._isAllowedTool(name)));
		this._restoredToolNames = new Set(
			applyToolModifiers(
				getCurrentTools(systemMessages).map((tool) => tool.name),
				modifiers,
			),
		);
		// Ignores names that are not registered.
		this._setActiveTools(names);
	}

	// =========================================================================
	// Prompting
	// =========================================================================

	/** Prepare user/custom triggers under their own admission, then use the guarded native dispatcher. */
	private async _startRun(
		trigger: BeforeAgentStartTrigger,
		options: {
			promptToken?: object;
			admission?: InputAdmission;
			receipt?: TurnReceipt;
			submission?: UserMessageSubmission;
			streamingBehavior?: "steer" | "followUp";
			additionalMessages?: CustomMessage[];
			beforeDispatch?: () => void;
			onInputTransferred?: () => void;
		} = {},
	): Promise<void> {
		// A nested custom dispatch never transfers the user admission it inherited.
		if (trigger.messageType === "custom" && !options.admission) {
			const admission = this._admitInput();
			return this._withInputAdmission(admission, () => this._startRun(trigger, { ...options, admission }));
		}
		this._checkInputAdmission();
		// User preflights keep their existing non-streaming queue/recovery contract.
		// Custom triggers have no user preflight token, so they reserve the run here.
		if (trigger.messageType === "custom") this._isAgentRunActive = true;
		this._agentRunAbortRequested = false;
		let runOwned = false;
		try {
			const messages = await this._prepareRun(
				trigger,
				options.receipt,
				options.submission,
				options.admission,
				options.streamingBehavior,
				options.additionalMessages,
			);
			if (trigger.messageType === "custom" && options.additionalMessages?.length) {
				const start = messages.indexOf(trigger.message);
				messages.splice(start + 1, 0, ...options.additionalMessages);
			}
			this._checkInputAdmission();
			// Context held during before_agent_start precedes the starting messages, without splitting tools.
			if (this.#ordinaryOwner) {
				await this._flushPendingBashMessagesOwnedTerminal();
				await this._flushPendingCustomMessagesOwnedTerminal();
			} else {
				this._flushPendingBashMessages();
				this._flushPendingCustomMessages();
			}
			this._checkInputAdmission();
			options.beforeDispatch?.();
			// Custom triggers have no user message_start. Reset only for a new run,
			// not for the retries and continuations inside _runAgentPrompt.
			this._overflowRecoveryAttempted = false;
			await this._runAgentPrompt(
				messages,
				options.promptToken,
				undefined,
				options.onInputTransferred,
				options.admission,
				() => {
					runOwned = true;
				},
			);
		} catch (error) {
			if (!runOwned) {
				this._isAgentRunActive = false;
				this._runSystemPromptOptions = undefined;
				if (this.#ordinaryOwner) {
					await this.#ordinaryOwner.owner.terminal(async () => {
						await this._flushPendingBashMessagesOwnedTerminal();
						await this._flushPendingCustomMessagesOwnedTerminal();
					});
				} else {
					this._flushPendingBashMessages();
					this._flushPendingCustomMessages();
				}
				this._resolveIdleWaitIfIdle();
			}
			throw error;
		}
	}

	private async _runAgentPrompt(
		messages: AgentMessage | AgentMessage[] | undefined,
		promptToken?: object,
		automaticEnrollment?: OriginalAutomaticEnrollment,
		onInputTransferred?: () => void,
		transferringAdmission?: InputAdmission,
		prepared?: () => void,
	): Promise<void> {
		this.#ordinaryOwner?.assertSubmission();
		// A prompt admitted before the switch may still be finishing async input hooks.
		while (this._modelSwitchCompactionPending) await this._awaitInput(this._modelSwitchAdmissionWait);
		const agent = this.#originalAgent;
		if (this.agent !== agent) throw new Error("OWNER_RUNTIME_AGENT_CHANGED");
		const dispatch = async (continuation = false, fromQueuedMessages = false) => {
			if (!continuation) this._checkInputAdmission();
			this.#ordinaryOwner?.assertCompactionIdle();
			this.#ordinaryOwner?.assertSubmission();
			this.#ordinaryOwner?.assertSessionStart(this);
			if (this.agent !== agent) throw new Error("OWNER_RUNTIME_AGENT_CHANGED");
			// No await or external callback may separate this check from dispatch.
			if (originalAgentSignal.call(agent)) throw new Error("OWNER_AGENT_BUSY_BEFORE_TRANSFER");
			// Without messages, the run starts from queued input.
			// Only this run's user input transfers admission. A nested custom dispatch may
			// inherit another input's scope, but must leave that held input cancellable.
			// No yield between ending admission and the original synchronous run entry.
			if (!continuation) {
				transferringAdmission?.signal.throwIfAborted();
				transferringAdmission?.release();
				// A run_start observer may reload synchronously; record the started turn first.
				transferringAdmission?.transferred?.();
			}
			const run = continuation || !messages ? agent.continue({ fromQueuedMessages }) : agent.prompt(messages);
			try {
				if (!continuation) onInputTransferred?.();
				if (this.agent !== agent) throw new Error("OWNER_RUNTIME_AGENT_CHANGED");
			} catch (cause) {
				// A failing observer must not detach the already-started original run.
				try {
					await run;
				} catch (error) {
					throw new AggregateError([cause, error], "INPUT_TRANSFER_OBSERVER_FAILED", { cause });
				}
				throw cause;
			}
			await run;
		};
		this._stopAfterCompactionFailure = false;
		this._compactionStopOutcome = undefined;
		this._queueDrainError = undefined;
		if (!prepared) this._agentRunAbortRequested = false;
		// Compaction before the prompt may have scheduled a retry; the new prompt replaces it.
		this._failedResponse = undefined;
		this._recordSelection();
		// The run records the loadout in the transcript; restored tools that did not register by now
		// are dropped, so a tool that never registers does not stay pending.
		this._pendingToolNames.clear();
		this._abortDuringBeforeSettle = false;
		this._lastActivityOutcome = "completed" as AgentActivityOutcome;
		this._inputQueuedBehindPreflight = false;
		this._isAgentRunActive = true;
		this._retryFallbackUsed = false;
		this._retryFallbackInFlight = false;
		this._codexStreamDisconnectRetryUsed = false;
		this._anthropicFallbackRetryUsed = false;
		this._midstreamOverloadRetryUsed = false;
		this.#auditState("session_run_start");
		let runFailed = false;
		try {
			prepared?.();
			if (automaticEnrollment) await automaticEnrollment(() => dispatch());
			else if (this.#ordinaryOwner)
				await this.#ordinaryOwner.requestProvenance.run(promptToken, () => dispatch(), messages);
			else await dispatch();
			while (!this._agentRunAbortRequested && !this._stopAfterCompactionFailure) {
				const continueAfterRun = await this._handlePostAgentRun();
				// An unsuccessful overload replay is terminal, including boundary/system continuations.
				// Queued input stays retained for a later run, rather than disguising another replay.
				if (
					this._agentRunAbortRequested ||
					this._stopAfterCompactionFailure ||
					(this._midstreamOverloadRetryUsed && this._failedResponse === undefined)
				)
					break;
				if (!continueAfterRun && !(await this._runBeforeSettleBoundary())) break;
				if (this._agentRunAbortRequested || this._stopAfterCompactionFailure) break;
				const fromQueuedMessages = continueAfterRun === "queuedInput";
				// A repaired same-head retry is still recovery. Switching to unrelated queued
				// input makes the prior error terminal, even if that fresh input succeeds.
				if (
					this._lastActivityOutcome === "error" &&
					this._failedResponse === undefined &&
					(fromQueuedMessages || agent.state.messages.at(-1)?.role === "assistant")
				)
					this._unsentInputFailureRevision++;
				if (this.#ordinaryOwner)
					await this.#ordinaryOwner.requestProvenance.run(promptToken, () => dispatch(true, fromQueuedMessages));
				else await dispatch(true, fromQueuedMessages);
			}
		} catch (error) {
			runFailed = true;
			throw error;
		} finally {
			// Settle-boundary recovery had its chance; only a remaining failure stops
			// automatic durable batches. Never clear a prior terminal failure on success.
			if (runFailed || this._compactionStopOutcome === "error" || this._lastActivityOutcome === "error")
				this._unsentInputFailureRevision++;
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = undefined;
			this._runSystemPromptOptions = undefined;
			const persist = async () => {
				if (this.#ordinaryOwner) {
					await this._flushPendingBashMessagesOwnedTerminal();
					await this._flushPendingCustomMessagesOwnedTerminal();
				} else {
					this._flushPendingBashMessages();
					this._flushPendingCustomMessages();
				}
			};
			let persistenceFailure: { cause: unknown } | undefined;
			try {
				if (this.#ordinaryOwner) await this.#ordinaryOwner.owner.terminal(persist);
				else await persist();
			} catch (error) {
				persistenceFailure = { cause: error };
			}
			try {
				await this._emitAgentSettled(
					this._agentRunAbortRequested || this._abortDuringBeforeSettle
						? "aborted"
						: runFailed
							? "error"
							: (this._compactionStopOutcome ?? this._lastActivityOutcome),
				);
			} catch (notificationFailure) {
				if (persistenceFailure)
					// biome-ignore lint/correctness/noUnsafeFinally: Settlement persistence and notification failures must both reject; persistence stays the first cause.
					throw new AggregateError([persistenceFailure.cause, notificationFailure], "OWNER_SETTLEMENT_FAILED", {
						cause: persistenceFailure.cause,
					});
				// biome-ignore lint/correctness/noUnsafeFinally: A settlement notification failure must reject the run.
				throw notificationFailure;
			}
			// biome-ignore lint/correctness/noUnsafeFinally: A terminal persistence failure must reject after settlement notification.
			if (persistenceFailure) throw persistenceFailure.cause;
		}
	}

	/**
	 * Prepare a run and return its starting messages: compact first when needed, emit
	 * before_agent_start, apply the run's prompt options and tool loadout, and build the starting
	 * message followed by pending nextTurn context for user starts and handler messages, with a
	 * system patch first when the prompt changed.
	 */
	private async _prepareRun(
		trigger: BeforeAgentStartTrigger,
		receipt?: TurnReceipt,
		submission?: UserMessageSubmission,
		admission?: InputAdmission,
		streamingBehavior?: "steer" | "followUp",
		additionalMessages: CustomMessage[] = [],
	): Promise<AgentMessage[]> {
		// User compaction stays in _prompt so its existing input-retention contract is unchanged.
		const lastAssistant = this._findLastAssistantMessage();
		if (trigger.messageType === "custom" && lastAssistant) {
			const pending = [trigger.message, ...additionalMessages];
			const outcome = await this._awaitInput(this._checkCompaction(lastAssistant, false, pending));
			if (outcome === "failed" || outcome === "aborted") {
				for (const message of pending) this._enqueueSessionInput(message, "steer");
				throw new Error(`Custom run not sent: compaction ${outcome}; input retained in the steer queue.`);
			}
		}

		const selectedToolsBefore = this._baseSystemPromptOptions.selectedTools;
		const result = await this._awaitInput(
			this._extensionRunner.emitBeforeAgentStart(
				trigger,
				this._currentBaseSystemPromptOptions(),
				this._inheritedCancellation(),
			),
		);
		// Handlers may edit event.systemPromptOptions.selectedTools or call setActiveTools(),
		// which updates the live loadout instead. An explicit edit wins; otherwise the live
		// loadout is authoritative, so a setActiveTools() call is not undone here.
		const handlerEditedTools =
			result.systemPromptOptions.selectedTools.length !== selectedToolsBefore.length ||
			result.systemPromptOptions.selectedTools.some((name, index) => name !== selectedToolsBefore[index]);
		if (!handlerEditedTools) result.systemPromptOptions.selectedTools = this.getActiveToolNames();

		const messages: AgentMessage[] = [];
		if (trigger.messageType === "custom") {
			messages.push(trigger.message);
		} else {
			// Normalize images after before_agent_start so extension-driven model selection
			// determines the resize profile used for the request and history.
			const normalized = await this._awaitInput(this._normalizePromptImages(trigger.images));
			const text =
				normalized.hints.length > 0 ? `${trigger.prompt}\n\n${normalized.hints.join("\n")}` : trigger.prompt;
			const message: AgentMessage = {
				role: "user",
				content: [{ type: "text", text }, ...normalized.images],
				timestamp: Date.now(),
			};
			const preparedReceipt = receipt ?? captureTerminalTurnReceipt();
			this.#attachUserMessageReceipt(message, preparedReceipt);
			this._preparedInputReceipts.set(message, preparedReceipt);
			this._unpersistedInputOrder.set(message, ++this._nextInputOrder);
			this._unpersistedInputs.set(message, {
				message,
				mode: streamingBehavior ?? "steer",
			});
			if (admission) admission.input = undefined;
			if (submission) {
				submission.message = message;
				this._userMessageSubmissions.set(message, submission);
			}
			messages.push(message);
		}
		// A switch or revocation during hooks/images must finish before consuming one-shot context.
		while (this._modelSwitchCompactionPending) await this._awaitInput(this._modelSwitchAdmissionWait);
		this._checkInputAdmission();
		// pi#97: nextTurn context belongs to the next user prompt, not a custom-triggered run.
		if (trigger.messageType === "user") {
			messages.push(...this._pendingNextTurnMessages);
			this._pendingNextTurnMessages = [];
		}
		for (const [index, msg] of result.messages.entries()) {
			const message: CustomMessage = {
				role: "custom",
				customType: msg.customType,
				// Untyped extensions can pass null/missing content; normalize at ingestion.
				content: msg.content ?? [],
				display: msg.display,
				details: msg.details,
				timestamp: Date.now(),
			};
			this.#receivedMessageReceipts.set(message, result.messageReceipts[index]);
			messages.push(message);
		}
		const updateMessage = this._preparePromptAndToolLoadout(result.systemPromptOptions);
		this._runSystemPromptOptions = result.systemPromptOptions;
		if (updateMessage) messages.unshift(updateMessage);
		return messages;
	}

	private async _handlePostAgentRun(): Promise<boolean | "queuedInput"> {
		// Agent publishes loop failures as assistant errors. Preserve this typed refusal and
		// do not automatically retry the same retained batch forever.
		if (this._queueDrainError) throw this._queueDrainError;
		const message = this._lastAssistantMessage;
		this._lastAssistantMessage = undefined;
		if (this._stopAfterCompactionFailure) return false;
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}
		if (!message) return this.agent.hasQueuedMessages();

		const fallbackCapHit =
			this._anthropicFallbackPromptRetryCount >= ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT &&
			isRetryableAnthropicMidOutputFallback(message);
		if (fallbackCapHit && !this._anthropicFallbackCapRecorded.has(message)) {
			const entryId = this.sessionManager.appendCustomEntry("anthropic_fallback_retry_cap_hit", {
				requestedProvider: message.provider,
				requestedModel: message.model,
				retries: this._anthropicFallbackPromptRetryCount,
				limit: ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT,
			});
			this._anthropicFallbackCapRecorded.add(message);
			const entry = this.sessionManager.getEntry(entryId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}

		const overloadCapHit =
			this._anthropicFallbackPromptRetryCount >= ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT &&
			this._isMidstreamOverloadRetry(message);
		if (overloadCapHit && !this._midstreamOverloadCapRecorded.has(message)) {
			const entryId = this.sessionManager.appendCustomEntry("midstream_overload_retry_cap_hit", {
				requestedProvider: message.provider,
				requestedModel: message.model,
				retries: this._anthropicFallbackPromptRetryCount,
				limit: ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT,
				reason: "midstream_overload",
			});
			this._midstreamOverloadCapRecorded.add(message);
			const entry = this.sessionManager.getEntry(entryId);
			if (entry) this._emit({ type: "entry_appended", entry });
		}

		// A throttled provider limit waits and retries once, outside settings.retry; the retry's error is final.
		const throttleWaitUsed = this._throttleWaitUsed;
		const fallbackAttempt = this._retryFallbackInFlight;
		this._throttleWaitUsed = false;
		const throttleWait =
			fallbackCapHit ||
			overloadCapHit ||
			fallbackAttempt ||
			throttleWaitUsed ||
			this._anthropicFallbackRetryUsed ||
			this._midstreamOverloadRetryUsed ||
			this._assistantOutputObserved ||
			hasAssistantOutput(message)
				? undefined
				: throttledLimitWait(message);
		let retrying: boolean;
		if (throttleWait) {
			this._retryAttempt++;
			const { delayMs, waitMessage } = throttleWait;
			retrying = await this._waitAndRetry(message, delayMs, this._retryAttempt, waitMessage);
			this._throttleWaitUsed = retrying;
		} else {
			retrying = !throttleWaitUsed && this._isRetryableError(message) && (await this._prepareRetry(message));
		}
		if (retrying) {
			if (this._agentRunAbortRequested) this._finishCancelledRetry();
			this._failedResponse = message;
			return !this._agentRunAbortRequested;
		}
		if (this._agentRunAbortRequested) {
			this._finishCancelledRetry();
			return false;
		}

		if (
			(message.stopReason === "error" && this._retryAttempt > 0) ||
			fallbackAttempt ||
			(this._midstreamOverloadRetryUsed && this._retryAttempt > 0)
		) {
			this._emit({
				type: "auto_retry_end",
				success: false,
				attempt: this._retryAttempt,
				finalError: message.errorMessage,
			});
			this._retryAttempt = 0;
			this._retryFallbackInFlight = false;
		}

		// Final one-shot failures cannot gain another replay through compaction.
		const compaction =
			fallbackAttempt ||
			this._anthropicFallbackRetryUsed ||
			this._midstreamOverloadRetryUsed ||
			(throttleWaitUsed && message.stopReason === "error") ||
			isRetryableCodexStreamDisconnect(message) ||
			isRetryableAnthropicMidOutputFallback(message) ||
			this._isMidstreamOverloadRetry(message)
				? false
				: await this._checkCompaction(message);
		if (compaction === "failed" || compaction === "aborted") {
			this._stopAfterCompactionFailure = true;
			this._compactionStopOutcome = compaction === "aborted" ? "aborted" : "error";
			return false;
		}
		if (compaction) return !this._agentRunAbortRequested;

		// The low-level loop drains both queues before agent_end. Messages queued by
		// agent_end handlers require a fresh run before pre-settlement handlers fire.
		const queued =
			!this._agentRunAbortRequested &&
			this.agent.hasQueuedMessages() &&
			!(message.stopReason === "error" && this._hasQueuedReplayedInputs());
		// A failed alternate's synthetic tool results are terminal. Retained input
		// must be selected before another request, rather than resuming that tool turn.
		return fallbackAttempt && queued ? "queuedInput" : queued;
	}

	private _hasQueuedReplayedInputs(): boolean {
		return this.agent.getQueuedMessages().some((message) => this._replayedInputs.has(message));
	}

	private async _runBeforeSettleBoundary(): Promise<boolean> {
		// Let extensions recover the failed request before declaring replay terminal,
		// but never implicitly drain its accepted followers to disguise that failure.
		const failedReplay = this._lastActivityOutcome !== "completed" && this._hasQueuedReplayedInputs();
		if (!this._extensionRunner.hasHandlers("agent_before_settle"))
			return !failedReplay && this.agent.hasQueuedMessages();
		this._isBeforeSettle = true;
		this._abortDuringBeforeSettle = false;
		try {
			const revision = this.sessionManager.revision();
			const result = await this._extensionRunner.emitBoundary(
				{ type: "agent_before_settle", outcome: this._lastActivityOutcome },
				(entries, receipts) => this._buildBoundaryContext(entries, "agent_before_settle", receipts),
				() => this._getPendingBoundaryMessages(),
				this._shutdownCancellation.signal,
			);
			if (this._shutdownCancellation.signal.aborted) return false;
			if (result.entries.length > 0) this._commitBoundaryDrafts(result.entries, result.entryReceipts);
			// Captured SDK managers can append context without proposing any drafts.
			// Agent.continue() checks agent state before request preparation can refresh it.
			else if (this.sessionManager.revision() !== revision) this._refreshFinalizedContext();
			this._flushPendingCustomMessages();
			const finalContext = this._buildBoundaryContext([], "agent_before_settle");
			if (this._abortDuringBeforeSettle) return false;
			const shouldContinue = result.continue || (!failedReplay && this.agent.hasQueuedMessages());
			if (
				shouldContinue &&
				(!finalContext.canContinue || (failedReplay && finalContext.llmMessages.at(-1)?.role === "assistant"))
			) {
				if (result.continue) this._reportInvalidBoundaryContinuation("agent_before_settle");
				return false;
			}
			return shouldContinue;
		} catch (error) {
			if (this._shutdownCancellation.signal.aborted) return false;
			throw error;
		} finally {
			this._isBeforeSettle = false;
		}
	}

	/** Inputs awaiting native handoff, including every extension input handler. */
	get inputAdmissionCount(): number {
		return this._inputAdmissions.size;
	}

	get isDisposed(): boolean {
		return this._inputsDisposed;
	}

	get inputsFenced(): boolean {
		return this._inputFence !== undefined || this._inputsDisposed;
	}

	/** Generation of this session's submitUserMessage ingress; rotated by reload, replacement and fences. */
	get userMessageSessionGeneration(): string {
		return this._userMessageIngress.generation;
	}

	/**
	 * @internal Notify `session_ready` after the runtime lifted this published replacement's input fence.
	 * Dispatch runs outside every fence, admission and dispatch-cancellation scope, so handlers and their
	 * descendants admit input like any unscoped caller (pi#163). Fire-and-forget like other observers.
	 */
	emitSessionReady(reason: SessionReadyEvent["reason"]): void {
		if (this._inputsDisposed || this._shutdownCancellation.signal.aborted || this._inputFence) return;
		if (!this._extensionRunner.hasHandlers("session_ready")) return;
		const event: SessionReadyEvent = {
			type: "session_ready",
			reason,
			sessionGeneration: this.userMessageSessionGeneration,
		};
		this._inputFenceScope.exit(() =>
			this._inputAdmissionScope.exit(() =>
				this._dispatchCancellationScope.exit(() => void this._extensionRunner.emit(event)),
			),
		);
	}

	/** @internal Replacement teardown failed after it began: keep this session's ingress closed. */
	closeUserMessageIngressAfterFailedReplacement(): void {
		this._userMessageIngress.setRuntimeAvailable(false);
	}

	private _userMessageIngressBlocked(): "no_session" | "session_changed" | undefined {
		try {
			this._assertInputsOpen();
			return undefined;
		} catch (error) {
			return error instanceof InputAdmissionError && error.code === "INPUT_ADMISSION_DISPOSED"
				? "no_session"
				: "session_changed";
		}
	}

	/** Rotate the ingress generation, cancelling held admissions and undelivered ingress follow-ups. */
	private _invalidateUserMessageIngress(
		reason: "session_changed" | "shutting_down" | "no_session",
		close = false,
	): void {
		this._userMessageIngress.invalidate(reason, close);
		this._cancelIngressQueuedMessages();
	}

	private _cancelIngressQueuedMessages(): void {
		if (this._ingressQueuedMessages.size === 0) return;
		const messages = new Set(this._ingressQueuedMessages.keys());
		const positions = [...this._ingressQueuedMessages.values()]
			.map(({ displayIndex }) => displayIndex)
			.sort((a, b) => b - a);
		for (const index of positions) this._removeFollowUpDisplay(index);
		this._ingressQueuedMessages.clear();
		const cancelled = new InputAdmissionError("INPUT_ADMISSION_ABORTED", "queued ingress was cancelled");
		for (const message of messages) {
			this._unpersistedInputs.delete(message);
			this._userMessageSubmissions.get(message)?.reject(cancelled);
			this._userMessageSubmissions.delete(message);
		}
		// Commit display/tag cancellation before native queue publication can reenter or throw.
		this.#originalAgent.removeQueuedMessages((message) => messages.has(message));
		this._emitQueueUpdate();
	}

	private _removeFollowUpDisplay(index: number): void {
		this._followUpMessages.splice(index, 1);
		for (const entry of this._ingressQueuedMessages.values()) {
			if (entry.displayIndex > index) entry.displayIndex--;
		}
	}

	private _assertInputsOpen(): void {
		if (this._inputsDisposed) throw new InputAdmissionError("INPUT_ADMISSION_DISPOSED", "input was not accepted");
		const scope = this._inputFenceScope.getStore();
		// A detached descendant of a returned withFencedInput() callback keeps its (inactive) scope
		// after the fence is released; it must not regain admission then either (pi#163 security r3).
		if ((scope && !scope.active) || (this._inputFence && !(scope?.active && scope.fence === this._inputFence)))
			throw new InputAdmissionError(
				"INPUT_ADMISSION_FENCED",
				"input was not accepted; retry against the current session",
			);
	}

	private get _inputsDrained(): boolean {
		return !(
			this._inputAdmissions.size > 0 ||
			this.isSettling ||
			this.#pendingModeInput?.() ||
			this.agent.hasQueuedMessages() ||
			this._steeringMessages.length > 0 ||
			this._followUpMessages.length > 0 ||
			this._triggeredBehindPreflight.length > 0 ||
			this._modelSwitchDispatches.size > 0 ||
			this._deferredSettledActions.length > 0 ||
			this._pendingNextTurnMessages.length > 0 ||
			this._pendingCustomMessages.length > 0
		);
	}

	private _assertInputsDrained(): void {
		if (!this._inputsDrained)
			throw new InputAdmissionError(
				"INPUT_ADMISSION_BUSY",
				"settle admitted input or recover queued input before replacement/disposal",
			);
	}

	private _indexUnsentInputs(restoreDrafts = true): void {
		this._recoveredUnsentInputIds.length = 0;
		this._recoveredUnsentInputCursor = 0;
		const branch = this.sessionManager.getBranch();
		const consumed = new Set(branch.flatMap((entry) => (entry.unsentInputId ? [entry.unsentInputId] : [])));
		const host = hostname();
		const uid = unsentInputUid();
		for (const entry of branch) {
			if (entry.type !== "custom" || entry.customType !== UNSENT_INPUT_TYPE || consumed.has(entry.id)) continue;
			const input = readUnsentInput(entry.data);
			if (!input) throw new Error(`Invalid unsent input entry ${entry.id}`);
			// The origin is written only at operator exit. Historical/imported/foreign outboxes
			// remain editable drafts: never restore their receipts or bind their metadata.
			if (
				input.origin?.sessionId !== this.sessionManager.getSessionId() ||
				input.origin.host !== host ||
				input.origin.uid !== uid
			) {
				if (restoreDrafts) {
					const message = structuredClone(input.message);
					if (message.role === "user" || message.role === "custom")
						this._unsentInputDrafts.push({
							role: "user",
							content: message.content,
							timestamp: message.timestamp,
						});
				}
				continue;
			}
			this._recoveredUnsentInputIds.push(entry.id);
		}
	}

	/** Materialize one bounded batch only after publication and native input admission. */
	private _materializeUnsentInputs(): number {
		let count = 0;
		let bytes = 0;
		const branch = this.sessionManager.getBranch();
		const activeIds = new Set(branch.map((entry) => entry.id));
		const consumed = new Set(branch.flatMap((entry) => (entry.unsentInputId ? [entry.unsentInputId] : [])));
		while (this.recoveredInputCount > 0 && count < UNSENT_INPUT_REPLAY_MAX_COUNT) {
			const entryId = this._recoveredUnsentInputIds[this._recoveredUnsentInputCursor];
			if (!activeIds.has(entryId) || consumed.has(entryId)) {
				this._recoveredUnsentInputCursor++;
				continue;
			}
			const entry = this.sessionManager.getEntry(entryId);
			const input = entry?.type === "custom" ? readUnsentInput(entry.data) : undefined;
			if (!input) throw new Error(`Invalid unsent input entry ${entryId}`);
			const inputBytes = Buffer.byteLength(JSON.stringify(input), "utf8");
			// Always admit the head occurrence. An input above the byte budget is its own
			// singleton batch, never a permanent barrier to accepted work behind it.
			if (count > 0 && inputBytes > UNSENT_INPUT_REPLAY_MAX_BYTES - bytes) break;
			const message = structuredClone(input.message);
			this._recoveredUnsentInputCursor++;
			count++;
			bytes += inputBytes;
			// Stored keyboard provenance is not a fresh attestation; replay retains terminal identity only.
			const provenance = input.provenance;
			const receipt = provenance
				? restoreTerminalTurnReceipt(
						provenance.channel === "keyboard"
							? {
									v: provenance.v,
									channel: "terminal",
									turnId: provenance.turnId,
									receivedAt: provenance.receivedAt,
									...(provenance.submissionToken === undefined
										? {}
										: { submissionToken: provenance.submissionToken }),
								}
							: provenance,
					)
				: captureTerminalTurnReceipt();
			linkUnsentInputTransfer(receipt, entryId);
			this.#attachUserMessageReceipt(message, receipt);
			this._replayedInputs.set(message, input);
			this._preparedInputReceipts.set(message, receipt);
			this._unpersistedInputOrder.set(message, ++this._nextInputOrder);
			this._unpersistedInputs.set(message, { ...input, message });
			if (message.role === "custom" && input.mode === "nextTurn") this._pendingNextTurnMessages.push(message);
			else if (message.role === "custom" && input.mode === "context") this._pendingCustomMessages.push(message);
			else {
				this._enqueueSessionInput(message, input.mode === "followUp" ? "followUp" : "steer");
				if (message.role === "user") {
					const text = contentText(message.content, "");
					if (input.mode === "followUp") this._followUpMessages.push(text);
					else this._steeringMessages.push(text);
				}
			}
			this._queuedInputRevision++;
		}
		return count;
	}

	/** Durable recovered occurrences not yet materialized; not live input owned by a replacement fence. */
	get recoveredInputCount(): number {
		return this._recoveredUnsentInputIds.length - this._recoveredUnsentInputCursor;
	}

	/** Take foreign outbox content for the editor, once per live instance; never submit it. */
	takeUnsentInputDrafts(): AgentMessage[] {
		return this._unsentInputDrafts.splice(0);
	}

	/** Monotonic input occurrence revision; reading it never mutates queue state. */
	get queuedInputRevision(): number {
		return this._queuedInputRevision;
	}

	/** Replay successive bounded batches after publication, stopping on cancellation or failed work. */
	async resumeUnsentInputs(): Promise<void> {
		const failureRevision = this._unsentInputFailureRevision;
		while (this.recoveredInputCount > 0) {
			// Each next batch reacquires the caller's authority; settlement, replacement or
			// cancellation cannot grant a continuation permission the original caller lost.
			this._checkInputAdmission();
			this._shutdownCancellation.signal.throwIfAborted();
			if (
				!this.isIdle ||
				this.isSettling ||
				!this._inputsDrained ||
				this.agent.state.isStreaming ||
				this.isBashRunning
			) {
				// Startup work may still own only admission, not an agent run. Wait for its
				// successful completion too: handled-only input never emits agent_settled.
				if (
					!this._unsentInputResumeDeferred &&
					(this.isStreaming || this.isSettling || this._inputAdmissions.size > 0)
				) {
					this._unsentInputResumeDeferred = true;
					const cancellation = this._inheritedCancellation();
					const fenceScope = this._inputFenceScope.getStore();
					let runStarted = this.isStreaming || this.isSettling;
					const resume = async () => {
						this._unsentInputResumeDeferred = false;
						if (
							this._unsentInputFailureRevision !== failureRevision ||
							(runStarted &&
								(this._lastActivityOutcome !== "completed" ||
									this._agentRunAbortRequested ||
									this._stopAfterCompactionFailure))
						)
							return;
						// A later lifecycle fence or cancellation cannot acquire the old caller's authority.
						try {
							await this._dispatchCancellationScope.run(cancellation, () =>
								this._inputFenceScope.run(fenceScope, () => this.resumeUnsentInputs()),
							);
						} catch (error) {
							if (
								!(error instanceof InputAdmissionError) &&
								!cancellation?.aborted &&
								!this._shutdownCancellation.signal.aborted
							)
								throw error;
						}
					};
					if (runStarted) this._deferredSettledActions.push(resume);
					else {
						const admissions = [...this._inputAdmissions];
						let pending = admissions.length;
						let successful = true;
						for (const admission of admissions) {
							const transferred = admission.transferred;
							admission.transferred = () => {
								runStarted = true;
								transferred?.();
							};
							admission.completed = async (completed) => {
								successful &&= completed;
								if (--pending !== 0) return;
								if (successful) await resume();
								else this._unsentInputResumeDeferred = false;
							};
						}
					}
				}
				this._emitQueueUpdate();
				return;
			}
			const admission = this._admitInput();
			const materialized = await this._withInputAdmission(admission, async () => {
				if (!this._materializeUnsentInputs()) return false;
				this._emitQueueUpdate();
				if (this.#ordinaryOwner) await this._flushPendingCustomMessagesOwnedTerminal();
				else this._flushPendingCustomMessages();
				this._checkInputAdmission();
				const first = this.agent.getQueuedMessageOccurrences()[0];
				if (first) {
					const queued = this._nativeQueuedInputs.get(first.id);
					if (queued) this._unpersistedInputs.set(first.message, queued.input);
					this.agent.removeQueuedMessages((_message, id) => id === first.id);
				}
				const messages = [...(first ? [first.message] : []), ...this._pendingNextTurnMessages.splice(0)];
				if (messages.length) await this._runAgentPrompt(messages, undefined, undefined, undefined, admission);
				return true;
			});
			// The next native run is a new accepted batch, not another overflow/retry attempt.
			// Do not materialize ahead of failed, cancelled, or still-undelivered live input.
			if (
				!materialized ||
				this._unsentInputFailureRevision !== failureRevision ||
				this._lastActivityOutcome !== "completed" ||
				this._agentRunAbortRequested ||
				this._abortDuringBeforeSettle ||
				this._stopAfterCompactionFailure
			)
				return;
		}
	}

	/**
	 * Explicit operator exit only: fence and save every unsent occurrence before cancellation.
	 * A save failure leaves the input and active operation owned by this session.
	 */
	prepareOperatorExit(options?: {
		discardUnsent?: boolean;
		/** TUI owner retains this block synchronously and prints it after terminal restoration. */
		bufferUnsentInput?: (block: string) => void;
	}): () => void {
		if (this._inputsDisposed)
			throw new InputAdmissionError("INPUT_ADMISSION_DISPOSED", "operator exit session is disposed");
		const release = this.gateInputs();
		try {
			const pending: Array<{ input: UnsentInput; receipt?: TurnReceipt; order: number }> = [];
			const seen = new Set<object | number>();
			const retain = (input: UnsentInput, receipt?: TurnReceipt, occurrenceId?: number, order?: number) => {
				const identity = occurrenceId ?? receipt ?? input.message;
				if (seen.has(identity) || (receipt && this._persistedInputReceipts.has(receipt))) return;
				seen.add(identity);
				pending.push({
					input: { ...input, ...(receipt ? { provenance: receiptRecord(receipt) } : {}) },
					receipt,
					order: order ?? this._unpersistedInputOrder.get(input.message) ?? ++this._nextInputOrder,
				});
			};
			for (const input of this._unpersistedInputs.values()) {
				const submission = this._userMessageSubmissions.get(input.message);
				retain(
					{
						...input,
						...(submission ? { metadata: submission.metadata, metadataSource: submission.metadataSource } : {}),
					},
					this._preparedInputReceipts.get(input.message),
				);
			}
			for (const [id, { input, receipt, order }] of this._nativeQueuedInputs) retain(input, receipt, id, order);
			// Agent accepts every AgentMessage role, including arbitrary module-augmented roles.
			// Session retention tracks user/custom only; inspect the actual queues too, including
			// occurrences enqueued before attachment. Never silently clear an unrepresentable role.
			for (const { id, message, mode } of this.agent.getQueuedMessageOccurrences())
				retain({ message, mode }, undefined, id);
			for (const admission of this._inputAdmissions) if (admission.input) retain(admission.input, admission.receipt);
			for (const { input, mode } of this.#getPendingModeInputs?.() ?? [])
				retain(
					{
						message: {
							role: "user",
							content: [{ type: "text", text: input.text }, ...(input.images ?? [])],
							timestamp: Date.now(),
						},
						mode,
					},
					getInputReceipt(input),
				);
			// Validate the complete snapshot before the first append, print, or queue clear.
			// Use the reader's contract, not a role allowlist that could drift from replay.
			for (const { input } of pending)
				if (!readUnsentInput(input)) throw new UnsupportedUnsentInputError(input.message.role, input.mode);
			if (pending.length && !this.sessionManager.isPersisted() && !options?.discardUnsent)
				throw new InputAdmissionError(
					"INPUT_ADMISSION_BUSY",
					`${pending.length} queued messages are not saved (no session file). /quit again to discard them and exit.`,
				);
			pending.sort((left, right) => left.order - right.order);
			if (pending.length && !this.sessionManager.isPersisted()) {
				try {
					const text = pending.map(({ input: { message } }) =>
						message.role === "user" || message.role === "custom"
							? contentText(message.content, "\n") || JSON.stringify(message)
							: JSON.stringify(message),
					);
					const block = `Unsent input (not saved; --no-session):\n${text.join("\n")}\n`;
					// The TUI must retain the block before clearing input, then print after its final redraw.
					// Headless callers still write synchronously; failure leaves every input owner intact.
					if (options?.bufferUnsentInput) options.bufferUnsentInput(block);
					else fs.writeFileSync(process.stderr.fd, block);
				} catch (cause) {
					throw new InputAdmissionError(
						"INPUT_ADMISSION_BUSY",
						"unsent input could not be printed to stderr; input was not discarded",
						{ cause },
					);
				}
			}
			for (const { input, receipt } of this.sessionManager.isPersisted() ? pending : []) {
				if (getUnsentInputTransfer(receipt)) continue; // Already durable from an earlier exit; not yet consumed.
				const origin = { sessionId: this.sessionManager.getSessionId(), host: hostname(), uid: unsentInputUid() };
				const id = this.sessionManager.appendCustomEntry(UNSENT_INPUT_TYPE, structuredClone({ ...input, origin }));
				if (receipt) linkUnsentInputTransfer(receipt, id);
			}
			this._operatorExitPrepared = true;
			this.#clearPendingModeInputs?.();
			this._pendingNextTurnMessages = [];
			this._pendingCustomMessages = [];
			this._unpersistedInputs.clear();
			this._nativeQueuedInputs.clear();
			this.clearQueue();
			return release;
		} catch (error) {
			release();
			throw error;
		}
	}

	/**
	 * Close input admission synchronously, before any lifecycle hook can yield.
	 * Refuses immediately (bounded, no implicit replay) when input is still owned by
	 * preflight, the mode, or queues. On success keep the returned release function
	 * until replacement finishes, or call it when replacement is cancelled/failed.
	 * Disposal stays permanently closed even after release.
	 */
	async fenceInputs(options?: { rejectQueuedInput?: (messages: AgentMessage[]) => void }): Promise<() => void> {
		if (!options?.rejectQueuedInput) this._shutdownCancellation.signal.throwIfAborted();
		this._assertInputsOpen();
		const fence = {};
		this._inputFence = fence;
		try {
			// Held ingress is cancelled with a session_changed receipt, never counted as busy input,
			// before abort or lifecycle hooks can yield. Other held input keeps #163 semantics.
			this._invalidateUserMessageIngress("session_changed");
			if (options?.rejectQueuedInput) {
				// Orderly shutdown may reject input instead of refusing disposal. Admission is
				// already closed before abort yields, including input from extension handlers.
				// Cancel the wait, observe the abandoned hook, and join native settlement.
				// Arbitrary extension promises cannot be forced to resolve. The fence prevents
				// their late descendants from admitting input into the retiring session.
				this._settlementCancellation.abort(
					new InputAdmissionError("INPUT_ADMISSION_ABORTED", "settlement cancelled for shutdown"),
				);
				this.abortBash();
				await this.abort();
				await this._settlementCompletion;
				const messages = this.agent.getQueuedMessages();
				if (messages.length > 0) {
					options.rejectQueuedInput(messages);
					this.clearQueue();
				}
			}
			this._assertInputsDrained();
		} catch (error) {
			this._inputFence = undefined;
			// Only the cancellation owner may replace its controller. A BUSY refusal
			// must leave the still-running settlement's controller attached.
			if (
				this._settlementCancellation.signal.aborted &&
				!this.isSettling &&
				!this._shutdownCancellation.signal.aborted
			)
				this._settlementCancellation = new AbortController();
			throw error;
		}
		return this.#inputFenceRelease(fence);
	}

	/**
	 * @internal Close direct admission without the drain check, for a receiving session published after its
	 * fences refused. Awaited lifecycle callbacks still submit through withFencedInput() under this gate.
	 */
	gateInputs(): () => void {
		if (this._inputFence) return () => {};
		const fence = {};
		this._inputFence = fence;
		return this.#inputFenceRelease(fence);
	}

	#inputFenceRelease(fence: object): () => void {
		return () => {
			if (this._inputFence === fence) {
				this._inputFence = undefined;
				// A settlement may have started while this successfully acquired fence was held.
				// Its live controller remains the cancellation owner until that settlement finishes.
				if (
					!this._inputsDisposed &&
					this._settlementCancellation.signal.aborted &&
					!this.isSettling &&
					!this._shutdownCancellation.signal.aborted
				)
					this._settlementCancellation = new AbortController();
			}
		};
	}

	/** @internal Allow only awaited lifecycle callbacks to submit to their fenced receiving session. */
	async withFencedInput<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		const fence = this._inputFence;
		if (!fence) return operation();
		const scope = { fence, active: true };
		try {
			return await raceWithAbortSignal(this._inputFenceScope.run(scope, operation), signal);
		} finally {
			scope.active = false;
		}
	}

	private _admitInput(): InputAdmission {
		// Neither cancelled input nor cancelled dispatch descendants may acquire fresh authority.
		this._checkInputAdmission();
		this._shutdownCancellation.signal.throwIfAborted();
		const controller = new AbortController();
		const cancellation = this._dispatchCancellationScope.getStore();
		const admission: InputAdmission = {
			controller,
			signal: cancellation ? AbortSignal.any([controller.signal, cancellation]) : controller.signal,
			parent: cancellation,
			fenceScope: this._inputFenceScope.getStore(),
			release: () => {
				if (!this._inputAdmissions.delete(admission)) return;
				this._queuedInputRevision++;
				this._inputAdmissionScope.exit(() => this._runInputQueuedBehindPreflight());
				this._resolveIdleWaitIfIdle();
			},
		};
		this._inputAdmissions.add(admission);
		// No public callback before the caller attaches this admission's recoverable content.
		this._queuedInputRevision++;
		return admission;
	}

	private async _withInputAdmission<T>(admission: InputAdmission, operation: () => Promise<T>): Promise<T> {
		let successful = false;
		try {
			const result = await this._dispatchCancellationScope.run(admission.signal, () =>
				this._inputFenceScope.run(admission.fenceScope, () => this._inputAdmissionScope.run(admission, operation)),
			);
			successful = true;
			return result;
		} finally {
			admission.release();
			const completed = admission.completed;
			admission.completed = undefined;
			if (completed) await completed(successful && !admission.signal.aborted);
		}
	}

	private _checkInputAdmission(): void {
		this._dispatchCancellationScope.getStore()?.throwIfAborted();
		this._inputAdmissionScope.getStore()?.signal.throwIfAborted();
		this._assertInputsOpen();
	}

	/**
	 * Effectful native entries (bash, compaction, tree, model/loadout/history mutation) refuse cancelled
	 * dispatch or input descendants, and return the inherited revocation to compose into their own work.
	 */
	private _inheritedCancellation(): AbortSignal | undefined {
		const signals = [this._dispatchCancellationScope.getStore(), this._inputAdmissionScope.getStore()?.signal].filter(
			(signal): signal is AbortSignal => signal !== undefined,
		);
		for (const signal of signals) signal.throwIfAborted();
		return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
	}

	private async _awaitInput<T>(operation: Promise<T>): Promise<T> {
		const admission = this._inputAdmissionScope.getStore();
		const result = await raceWithAbortSignal(
			operation,
			this._dispatchCancellationScope.getStore() ?? admission?.signal,
		);
		if (!admission || this._inputAdmissions.has(admission)) this._checkInputAdmission();
		return result;
	}

	private async _runInputHandlers(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{ text: string; images: ImageContent[] | undefined; transformed?: true } | undefined> {
		if (!this._extensionRunner.hasHandlers("input")) {
			return { text, images };
		}

		const inputResult = await this._awaitInput(
			this._extensionRunner.emitInput(
				text,
				images,
				source,
				streamingBehavior,
				this._inputAdmissionScope.getStore()?.signal,
			),
		);
		if (inputResult.action === "handled") {
			return undefined;
		}
		if (inputResult.action === "transform") {
			return { text: inputResult.text, images: inputResult.images ?? images, transformed: true };
		}
		return { text, images };
	}

	private async _normalizePromptImages(
		images: ImageContent[] | undefined,
	): Promise<{ images: ImageContent[]; hints: string[] }> {
		if (!images) return { images: [], hints: [] };

		const normalizedImages: ImageContent[] = [];
		const hints: string[] = [];
		for (const image of images) {
			const processed = await processImage(Buffer.from(image.data, "base64"), image.mimeType, {
				autoResizeImages: this.settingsManager.getImageAutoResize(),
				resizeOptions: this._limitsModel()?.inputLimits?.images?.resize,
			});
			if (!processed.ok) {
				hints.push(processed.message);
				continue;
			}
			normalizedImages.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
			hints.push(...processed.hints);
		}
		return { images: normalizedImages, hints };
	}

	/**
	 * Send a prompt to the agent.
	 * - Handles extension commands (registered via pi.registerCommand) immediately, even during streaming
	 * - Expands file-based prompt templates by default
	 * - During streaming, queues via steer() or followUp() based on streamingBehavior option,
	 *   also when another prompt starts a run while this one is being prepared
	 * - Validates model and API key before sending (when not streaming)
	 * @throws Error if streaming and no streamingBehavior specified
	 * @throws Error if no model selected or no API key available (when not streaming)
	 */
	async prompt(text: string, options?: PromptOptions): Promise<void> {
		return this._promptAdmitted(text, options, captureTerminalTurnReceipt());
	}

	private _promptReceived(input: ReceivedInput, options?: PromptOptions): Promise<void> {
		return this._promptAdmitted(input.text, { ...options, images: input.images }, getInputReceipt(input));
	}

	private async _promptAdmitted(
		text: string,
		options: PromptOptions | undefined,
		receipt: TurnReceipt,
	): Promise<void> {
		this._shutdownCancellation.signal.throwIfAborted();
		const admission = this._admitInput();
		admission.input = {
			message: {
				role: "user",
				content: [{ type: "text", text }, ...(options?.images ?? [])],
				timestamp: Date.now(),
			},
			mode: options?.streamingBehavior ?? "steer",
		};
		admission.receipt = receipt;
		await this._withInputAdmission(admission, () => this._promptInAdmission(text, options, admission, receipt));
	}

	private async _promptInAdmission(
		text: string,
		options: PromptOptions | undefined,
		admission: InputAdmission,
		receipt: TurnReceipt,
		submission?: UserMessageSubmission,
	): Promise<void> {
		this._shutdownCancellation.signal.throwIfAborted();
		this._checkInputAdmission();
		const originalTransfer = options?.onInputTransferred;
		options = {
			...options,
			onInputTransferred: () => {
				if (this._inputAdmissions.has(admission)) this._checkInputAdmission();
				admission.release();
				originalTransfer?.();
			},
		};
		// Receipt ingress queues behind settlement instead of deferring its admission (#149).
		if (this._isEmittingAgentSettled && !submission?.ingress) {
			if (this._agentSettledScope.getStore()?.active) {
				throw new InputAdmissionError(
					"INPUT_ADMISSION_BUSY",
					"SDK input cannot await its own agent_settled handler; submit after settlement",
				);
			}
			// Scheduling is not acceptance. Keep the result and admission pending until the
			// deferred action runs, or reject cancellation without waiting for held handlers.
			await this._awaitInput(
				new Promise<void>((resolve, reject) => {
					this._deferredSettledActions.push(async () => {
						try {
							await this._withInputAdmission(admission, () =>
								this._promptInAdmission(text, options, admission, receipt, submission),
							);
							resolve();
						} catch (error) {
							reject(error);
						}
					});
				}),
			);
			return;
		}
		if (!this.#ordinaryOwner)
			return this._prompt(text, options, undefined, undefined, admission, receipt, submission);
		this.#ordinaryOwner.assertSessionStart(this);
		this.#ordinaryOwner.assertCompactionIdle();
		this.#ordinaryPreflights++;
		this.#auditState("preflight_start");
		let pending = true;
		const release = () => {
			if (pending) {
				pending = false;
				this.#ordinaryPreflights--;
				this.#auditState("preflight_settled");
			}
		};
		try {
			await this._awaitInput(
				this.#ordinaryOwner.requestProvenance.prompt((token) =>
					this._prompt(text, options, release, token, admission, receipt, submission),
				),
			);
		} finally {
			release();
		}
	}

	private async _prompt(
		text: string,
		options?: PromptOptions,
		releasePreflight?: () => void,
		promptToken?: object,
		admission?: InputAdmission,
		receipt = captureTerminalTurnReceipt(),
		submission?: UserMessageSubmission,
	): Promise<void> {
		const expandPromptTemplates = options?.expandPromptTemplates ?? true;
		const preflightResult = options?.preflightResult;
		const onInputTransferred = options?.onInputTransferred;
		const preflightToken = {};

		try {
			// Handle extension commands first (execute immediately, even during streaming)
			// Extension commands manage their own LLM interaction via pi.sendMessage()
			if (expandPromptTemplates && text.startsWith("/")) {
				const handled = await this._tryExecuteExtensionCommand(text);
				if (handled) {
					// Extension command executed, no prompt to send
					submission?.resolve({
						status: "handled",
						entryId: null,
						metadata: submission.metadata,
						metadataSource: submission.metadataSource,
					});
					onInputTransferred?.();
					preflightResult?.("handled");
					return;
				}
			}

			if (this._modelSwitchCompactionPending && !options?.streamingBehavior) {
				throw new Error("Model switch compaction is in progress; wait before submitting input.");
			}
			if (
				this._compactionAbortController !== undefined ||
				this._branchSummaryAbortController !== undefined ||
				(this._autoCompactionAbortController !== undefined && !this.isStreaming)
			) {
				throw new Error(
					"Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.",
				);
			}

			// pi#97: opted-in input queues behind earlier preflights; a plain SDK prompt may
			// overtake a held input hook. Active runs still require a queue option.
			this._promptPreflights.add(preflightToken);
			const mustQueue = () =>
				this.isStreaming ||
				this._startingPrompt !== undefined ||
				(submission?.ingress !== undefined && this._isEmittingAgentSettled) ||
				this._modelSwitchCompactionPending ||
				(options?.streamingBehavior !== undefined &&
					this._promptPreflights.values().next().value !== preflightToken);

			// Emit input event for extension interception (before skill/template expansion)
			const processedInput = await this._runInputHandlers(
				text,
				options?.images,
				options?.source ?? "interactive",
				mustQueue() ? options?.streamingBehavior : undefined,
			);
			if (!processedInput) {
				submission?.resolve({
					status: "handled",
					entryId: null,
					metadata: submission.metadata,
					metadataSource: submission.metadataSource,
				});
				onInputTransferred?.();
				preflightResult?.("handled");
				return;
			}
			const { text: currentText, images: currentImages } = processedInput;

			// Expand skill commands (/skill:name args) and prompt templates (/template args)
			let expandedText = currentText;
			if (expandPromptTemplates) {
				expandedText = this._expandSkillCommand(expandedText);
				expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
			}
			// smarty-dev#2636: Herdr attested the typed bytes, not text a hook or template produced.
			if (processedInput.transformed || expandedText !== text) receipt = withoutAttribution(receipt);

			if (admission?.input) {
				admission.receipt = receipt;
				admission.input.message = {
					role: "user",
					content: [{ type: "text", text: expandedText }, ...(currentImages ?? [])],
					timestamp: Date.now(),
				};
			}
			// Preserve an already-admitted prompt if a switch began while its input hook ran.
			while (this._modelSwitchCompactionPending) await this._awaitInput(this._modelSwitchAdmissionWait);
			// If streaming or behind another prompt, queue via steer() or followUp() based on option
			if (mustQueue()) {
				if (!options?.streamingBehavior) {
					throw new Error(
						"Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
					);
				}
				if (options.streamingBehavior === "followUp") {
					await this._queueFollowUp(expandedText, currentImages, receipt, submission);
				} else {
					await this._queueSteer(expandedText, currentImages, receipt, submission);
				}
				if (!this.isStreaming) this._inputQueuedBehindPreflight = true;
				onInputTransferred?.();
				preflightResult?.("queued");
				return;
			}

			// Reserve synchronously after mustQueue(): auth, compaction and before_agent_start can all
			// yield. A second prompt must queue or refuse before consuming nextTurn context (#12186).
			this._startingPrompt = preflightToken;

			// Flush any pending bash and custom messages before the new prompt.
			if (this.#ordinaryOwner) {
				await this._flushPendingBashMessagesOwnedTerminal();
				await this._flushPendingCustomMessagesOwnedTerminal();
			} else {
				this._flushPendingBashMessages();
				this._flushPendingCustomMessages();
			}

			// Validate model
			if (!this.model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const hasConfiguredAuth =
				this._modelRuntime.hasConfiguredAuth(this.model.provider) ||
				(await this._awaitInput(this._modelRuntime.checkAuth(this.model.provider))) !== undefined;
			if (!hasConfiguredAuth) {
				const isOAuth = this._modelRuntime.isUsingOAuth(this.model.provider);
				if (isOAuth) {
					throw new Error(
						`Authentication failed for "${this.model.provider}". ` +
							`Credentials may have expired or network is unavailable. ` +
							`Run '/login ${this.model.provider}' to re-authenticate.`,
					);
				}
				throw new Error(formatNoApiKeyFoundMessage(this.model.provider));
			}

			// Check if we need to compact before sending (catches aborted responses).
			// The user's new prompt is sent below, so do not call agent.continue() here.
			const lastAssistant = this._findLastAssistantMessage();
			if (lastAssistant) {
				const pending = admission?.input ? [admission.input.message, ...this._pendingNextTurnMessages] : undefined;
				const outcome = await this._awaitInput(this._checkCompaction(lastAssistant, false, pending));
				if (outcome === "failed" || outcome === "aborted") {
					// Refused receipt ingress cannot leave runnable input behind. Ordinary
					// prompt callers still retain their input in the existing queue below.
					if (submission?.ingress) throw new Error(`Prompt not admitted: compaction ${outcome}`);
					// Input handlers and expansion already ran. Retain that exact input
					// in the existing queue, including attachments, without starting a run.
					const behavior = options?.streamingBehavior ?? "steer";
					if (behavior === "followUp") await this._queueFollowUp(expandedText, currentImages, receipt, submission);
					else await this._queueSteer(expandedText, currentImages, receipt, submission);
					// Input already queued behind this prompt is retained with it, and so are
					// triggered messages held during this preflight: the stop holds for them too.
					this._inputQueuedBehindPreflight = false;
					this._queueTriggeredBehindPreflight();
					onInputTransferred?.();
					throw new Error(
						`Prompt not sent: compaction ${outcome === "aborted" ? "was cancelled" : "failed"}. ` +
							`Input is retained in the ${behavior} queue. ` +
							"Compact successfully or recover the queued input before resubmitting.",
					);
				}
			}

			await this._startRun(
				{ messageType: "user", prompt: expandedText, images: currentImages },
				{
					promptToken,
					admission,
					receipt,
					submission,
					streamingBehavior: options?.streamingBehavior,
					beforeDispatch: () => {
						this._checkInputAdmission();
						this._queueTriggeredBehindPreflight();
						this._promptPreflights.delete(preflightToken);
						this._startingPrompt = undefined;
						releasePreflight?.();
					},
					onInputTransferred: () => {
						onInputTransferred?.();
						preflightResult?.("started");
					},
				},
			);
		} finally {
			if (this._startingPrompt === preflightToken) this._startingPrompt = undefined;
			this._promptPreflights.delete(preflightToken);
			this._runTriggeredBehindPreflight();
			this._runInputQueuedBehindPreflight();
			this.#observeCompactionQueue("idle");
		}
	}

	private _queueTriggeredBehindPreflight(): void {
		for (const { message, deliverAs } of this._triggeredBehindPreflight.splice(0))
			this._enqueueSessionInput(message, deliverAs === "followUp" ? "followUp" : "steer");
	}

	/**
	 * When the last preflight ends without a run (its input was consumed, or it failed), start the
	 * run that the held triggered messages asked for. Unlike queued input, this needs no earlier
	 * assistant message: the messages are the run's input, as they would have been without the wait.
	 */
	private _runTriggeredBehindPreflight(): void {
		if (this._shutdownCancellation.signal.aborted || this._operatorExitPrepared) return;
		// Keep ownership here while a switch is pending: its compaction caller discards
		// the usual continuation decision, so moving these into agent queues would strand them.
		if (
			this._modelSwitchCompactionPending ||
			this._promptPreflights.size > 0 ||
			this._triggeredBehindPreflight.length === 0
		)
			return;
		if (this._isEmittingAgentSettled) {
			this._deferredSettledActions.push(async () => this._runTriggeredBehindPreflight());
			return;
		}
		// Held triggers themselves make the session non-idle; only an existing operation owns them.
		if (this.isStreaming || this.isCompacting) {
			this._queueTriggeredBehindPreflight();
			return;
		}
		const [first, ...rest] = this._triggeredBehindPreflight.splice(0);
		void this._startRun(
			{ messageType: "custom", message: first.message },
			{ additionalMessages: rest.map(({ message }) => message) },
		).catch((error: unknown) => {
			this._extensionRunner.emitError({
				extensionPath: "<queue>",
				event: "sendMessage",
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	/**
	 * Start a run for input queued behind a prompt preflight when the last preflight ends
	 * without a run, for example because it failed. Otherwise that input waits for the
	 * next prompt.
	 */
	private _runInputQueuedBehindPreflight(): void {
		if (this._shutdownCancellation.signal.aborted || this._operatorExitPrepared) return;
		if (
			this._modelSwitchCompactionPending ||
			!this._inputQueuedBehindPreflight ||
			this._promptPreflights.size > 0 ||
			!this.isIdle
		)
			return;
		if (this._isEmittingAgentSettled) {
			this._deferredSettledActions.push(async () => this._runInputQueuedBehindPreflight());
			return;
		}
		this._inputQueuedBehindPreflight = false;
		// ponytail: Agent.continue() starts queued input only after an assistant message. Upstream
		// rejects a queued continuation without transcript, so a failed first prompt still leaves its
		// queued input for the next prompt. That failure is usually a missing model or auth, which the
		// queued input would also hit. Revisit if another first-prompt failure strands input.
		if (!this.agent.hasQueuedMessages() || this.agent.state.messages.at(-1)?.role !== "assistant") return;
		void this._runAgentPrompt(undefined).catch((error: unknown) => {
			this._extensionRunner.emitError({
				extensionPath: "<queue>",
				event: "prompt",
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	/**
	 * Try to execute an extension command. Returns true if command was found and executed.
	 */
	private async _tryExecuteExtensionCommand(text: string): Promise<boolean> {
		// Parse command name and args
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1);

		const command = this._extensionRunner.getCommand(commandName);
		if (!command) return false;

		// Get command context from extension runner (includes session control methods)
		const ctx = this._extensionRunner.createCommandContext();

		// Commands own their input once dispatched; they may replace their session.
		this._checkInputAdmission();
		this._inputAdmissionScope.getStore()?.release();
		try {
			this._shutdownCancellation.signal.throwIfAborted();
			await raceWithAbortSignal(Promise.resolve(command.handler(args, ctx)), this._shutdownCancellation.signal);
			this._shutdownCancellation.signal.throwIfAborted();
			return true;
		} catch (err) {
			this._shutdownCancellation.signal.throwIfAborted();
			// Emit error via extension runner
			this._extensionRunner.emitError({
				extensionPath: `command:${commandName}`,
				event: "command",
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * Expand skill commands (/skill:name args) to their full content.
	 * Returns the expanded text, or the original text if not a skill command or skill not found.
	 * Emits errors via extension runner if file read fails.
	 */
	private _expandSkillCommand(text: string): string {
		if (!text.startsWith("/skill:")) return text;

		const spaceIndex = text.indexOf(" ");
		const skillName = spaceIndex === -1 ? text.slice(7) : text.slice(7, spaceIndex);
		const args = spaceIndex === -1 ? "" : text.slice(spaceIndex + 1).trim();

		const skill = this.resourceLoader.getSkills().skills.find((s) => s.name === skillName);
		if (!skill) return text; // Unknown skill, pass through

		try {
			const content = readFileSync(skill.filePath, "utf-8");
			const body = stripFrontmatter(content).trim();
			const skillBlock = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
			return args ? `${skillBlock}\n\n${args}` : skillBlock;
		} catch (err) {
			// Emit error like extension commands do
			this._extensionRunner.emitError({
				extensionPath: skill.filePath,
				event: "skill_expansion",
				error: err instanceof Error ? err.message : String(err),
			});
			return text; // Return original on error
		}
	}

	private async _queueUserInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
		receipt: TurnReceipt,
	): Promise<QueuedInputDisposition> {
		const admission = this._admitInput();
		admission.input = {
			message: { role: "user", content: [{ type: "text", text }, ...(images ?? [])], timestamp: Date.now() },
			mode: behavior,
		};
		admission.receipt = receipt;
		return await this._withInputAdmission(admission, () =>
			this._queueAdmittedInput(text, images, behavior, source, receipt),
		);
	}

	private async _queueAdmittedInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
		receipt: TurnReceipt,
	): Promise<QueuedInputDisposition> {
		this.#ordinaryOwner?.assertSessionStart(this);
		this.#ordinaryOwner?.assertCompactionIdle();
		if (this.#ordinaryOwner) {
			this.#ordinaryPreflights++;
			this.#auditState("queued_preflight_start");
		}
		try {
			return await this._prepareQueuedInput(text, images, behavior, source, receipt);
		} finally {
			if (this.#ordinaryOwner) {
				this.#ordinaryPreflights--;
				this.#auditState("queued_preflight_settled");
			}
		}
	}

	private async _prepareQueuedInput(
		text: string,
		images: ImageContent[] | undefined,
		behavior: "steer" | "followUp",
		source: InputSource,
		receipt: TurnReceipt,
	): Promise<QueuedInputDisposition> {
		if (text.startsWith("/")) {
			this._throwIfExtensionCommand(text);
		}

		const processedInput = await this._runInputHandlers(
			text,
			images,
			source,
			this.isStreaming ? behavior : undefined,
		);
		if (!processedInput) return "handled";

		let expandedText = this._expandSkillCommand(processedInput.text);
		expandedText = expandPromptTemplate(expandedText, [...this.promptTemplates]);
		// smarty-dev#2636: same rule as the direct path; Herdr attested the typed bytes only.
		if (processedInput.transformed || expandedText !== text) receipt = withoutAttribution(receipt);

		if (behavior === "steer") {
			await this._queueSteer(expandedText, processedInput.images, receipt);
		} else {
			await this._queueFollowUp(expandedText, processedInput.images, receipt);
		}
		return "queued";
	}

	/**
	 * Queue a steering message while the agent is running.
	 * Delivered after the current assistant turn finishes executing its tool calls,
	 * before the next LLM call.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async steer(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		const receipt = captureTerminalTurnReceipt();
		return this._queueUserInput(text, images, "steer", options?.source ?? "interactive", receipt);
	}

	/**
	 * Queue a follow-up message to be processed after the agent finishes.
	 * Delivered only when agent has no more tool calls or steering messages.
	 * Expands skill commands and prompt templates. Errors on extension commands.
	 * @param images Optional image attachments to include with the message
	 * @param options Input source; defaults to interactive
	 * @throws Error if text is an extension command
	 */
	async followUp(
		text: string,
		images?: ImageContent[],
		options?: { source?: InputSource },
	): Promise<QueuedInputDisposition> {
		const receipt = captureTerminalTurnReceipt();
		return this._queueUserInput(text, images, "followUp", options?.source ?? "interactive", receipt);
	}

	/** Transfer one session-owned input; raw SDK calls never acquire this authority. */
	private _enqueueSessionInput(
		message: AgentMessage,
		mode: "steer" | "followUp",
		onEnqueued?: (id: number) => void,
	): void {
		this._sessionQueueTransfers.add(message);
		try {
			if (onEnqueued) this.agent[mode](message, onEnqueued);
			else this.agent[mode](message);
		} finally {
			this._sessionQueueTransfers.delete(message);
		}
	}

	private async _queueSteer(
		text: string,
		images: ImageContent[] | undefined,
		receipt: TurnReceipt,
		submission?: UserMessageSubmission,
	): Promise<void> {
		this._checkInputAdmission();
		this.#ordinaryOwner?.assertCompactionIdle();
		this._steeringMessages.push(text);
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
		this.#attachUserMessageReceipt(message, receipt);
		if (submission) {
			submission.message = message;
			this._userMessageSubmissions.set(message, submission);
		}
		this._unpersistedInputOrder.set(message, ++this._nextInputOrder);
		if (images?.length) this._queuedMessagesWithImages.add(message);
		this._unpersistedInputs.set(message, { message, mode: "steer" });
		this._preparedInputReceipts.set(message, receipt);
		const admission = this._inputAdmissionScope.getStore();
		if (admission) admission.input = undefined;
		this._enqueueSessionInput(message, "steer");
		admission?.release();
		this._emitQueueUpdate();
	}

	/**
	 * Internal: Queue a follow-up message (already expanded, no extension command check).
	 */
	private async _queueFollowUp(
		text: string,
		images: ImageContent[] | undefined,
		receipt: TurnReceipt,
		submission?: UserMessageSubmission,
	): Promise<void> {
		this._checkInputAdmission();
		this.#ordinaryOwner?.assertCompactionIdle();
		const ingress = submission?.ingress;
		if (!ingress) this._followUpMessages.push(text);
		const content: (TextContent | ImageContent)[] = [{ type: "text", text }];
		if (images) {
			content.push(...images);
		}
		const message: AgentMessage = { role: "user", content, timestamp: Date.now() };
		this.#attachUserMessageReceipt(message, receipt);
		if (submission) {
			submission.message = message;
			this._userMessageSubmissions.set(message, submission);
		}
		this._unpersistedInputOrder.set(message, ++this._nextInputOrder);
		if (images?.length) this._queuedMessagesWithImages.add(message);
		this._unpersistedInputs.set(message, { message, mode: "followUp" });
		this._preparedInputReceipts.set(message, receipt);
		const admission = this._inputAdmissionScope.getStore();
		if (admission) admission.input = undefined;
		if (ingress) {
			this._enqueueSessionInput(message, "followUp", () => {
				// Native insertion owns the message now. Commit tracking and the queued receipt
				// before a queue observer can throw, reload, or cancel the admitted queue.
				this._ingressQueuedMessages.set(message, { displayIndex: this._followUpMessages.length });
				this._followUpMessages.push(text);
				ingress.accept("queued");
			});
		} else this._enqueueSessionInput(message, "followUp");
		this._inputAdmissionScope.getStore()?.release();
		this._emitQueueUpdate();
	}

	/** Replace a queued user message's images in place with normalized ones, appending hints to its text. */
	private async _normalizeQueuedMessageImages(message: UserMessage): Promise<void> {
		if (typeof message.content === "string") return;
		const [first, ...rest] = message.content;
		if (first?.type !== "text") return;
		const images = rest.filter((block): block is ImageContent => block.type === "image");
		const normalized = await this._normalizePromptImages(images);
		const text = normalized.hints.length > 0 ? `${first.text}\n\n${normalized.hints.join("\n")}` : first.text;
		message.content = [
			{ type: "text", text },
			...rest.filter((block) => block.type !== "image"),
			...normalized.images,
		];
	}

	/**
	 * Throw an error if the text is an extension command.
	 */
	private _throwIfExtensionCommand(text: string): void {
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		const command = this._extensionRunner.getCommand(commandName);

		if (command) {
			throw new Error(
				`Extension command "/${commandName}" cannot be queued. Use prompt() or execute the command when not streaming.`,
			);
		}
	}

	/**
	 * Send a custom message to the session. Creates a CustomMessageEntry.
	 *
	 * Handles four cases:
	 * - Streaming: queues message, processed when loop pulls from queue
	 * - Streaming + triggerTurn false: appended to state/session once the current turn ends
	 * - Not streaming + triggerTurn: appends to state/session, starts new turn
	 * - Not streaming + triggerTurn during a prompt's preflight: queued behind that prompt (see HOST_CAPABILITIES)
	 * - Not streaming + no trigger: appends to state/session, no turn
	 *
	 * @param message Custom message with customType, content, display, details
	 * @param options.triggerTurn If true and not streaming, triggers a new LLM turn
	 * @param options.deliverAs Delivery mode: "steer", "followUp", or "nextTurn"
	 */
	async sendCustomMessage<T = unknown>(
		message: Pick<CustomMessage<T>, "customType" | "content" | "display" | "details">,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		const receipt = captureTerminalTurnReceipt();
		// Covers direct append, streaming queues and next-turn delivery from cancelled descendants.
		this._checkInputAdmission();
		this._shutdownCancellation.signal.throwIfAborted();
		this.#ordinaryOwner?.assertCompactionIdle();
		const appMessage = {
			role: "custom" as const,
			customType: message.customType,
			// Untyped extensions can pass null/missing content; normalize at ingestion.
			content: message.content ?? [],
			display: message.display,
			details: message.details,
			timestamp: Date.now(),
		} satisfies CustomMessage<T>;
		this.#receivedMessageReceipts.set(appMessage, receipt);
		this._preparedInputReceipts.set(appMessage, receipt);
		this._unpersistedInputOrder.set(appMessage, ++this._nextInputOrder);
		this._unpersistedInputs.set(appMessage, {
			message: appMessage,
			mode:
				options?.deliverAs === "nextTurn"
					? "nextTurn"
					: options?.triggerTurn === false
						? "context"
						: (options?.deliverAs ?? (options?.triggerTurn ? "steer" : "context")),
		});
		this._queuedInputRevision++;
		try {
			await this._deliverCustomMessage(appMessage, options);
		} catch (error) {
			if (!this._operatorExitPrepared && this._unpersistedInputs.delete(appMessage)) this._queuedInputRevision++;
			throw error;
		}
		// Notify after insertion, outside delivery cleanup: a throwing observer cannot orphan the queued input.
		if (options?.deliverAs === "nextTurn") this._emitQueueUpdate();
	}

	private async _deliverCustomMessage(
		appMessage: CustomMessage,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): Promise<void> {
		// Deferred delivery retains the submitter's permission and cancellation, not the drainer's scope.
		const fenceScope = this._inputFenceScope.getStore();
		const inheritedAdmission = this._inputAdmissionScope.getStore();
		const cancellation = this._dispatchCancellationScope.getStore();
		// Covers direct append, streaming queues and next-turn delivery from cancelled descendants.
		cancellation?.throwIfAborted();
		inheritedAdmission?.signal.throwIfAborted();
		this._assertInputsOpen();
		this._shutdownCancellation.signal.throwIfAborted();
		this.#ordinaryOwner?.assertCompactionIdle();
		if (options?.deliverAs === "nextTurn") {
			this._pendingNextTurnMessages.push(appMessage);
		} else if (this.isStreaming && options?.triggerTurn !== false) {
			this._enqueueSessionInput(appMessage, options?.deliverAs === "followUp" ? "followUp" : "steer");
		} else if (options?.triggerTurn) {
			// Waiting releases admission. Re-enter delivery of this same occurrence so a prompt or
			// earlier triggered message that acquired the run owns settlement; preserve
			// this message's requested queue rather than starting another run owner.
			if (this._modelSwitchCompactionPending) {
				if (this._compactionHookScope.getStore() || this._agentSettledScope.getStore()?.active) {
					// A compaction or enclosing settlement handler must not await dispatch
					// that needs that handler to return. Accept into the existing held queue:
					// success drains after settlement; refusal/abort retains without a run.
					this._triggeredBehindPreflight.push({ message: appMessage, deliverAs: options.deliverAs });
					return;
				}
				const ticket = { deliverAs: options.deliverAs };
				this._modelSwitchDispatches.set(appMessage, ticket);
				try {
					while (this._modelSwitchCompactionPending) await this._awaitInput(this._modelSwitchAdmissionWait);
					const dispatch = async () => {
						// Abort, refusal or clearQueue already disposed of this dispatch ticket.
						if (this._modelSwitchDispatches.get(appMessage) !== ticket) return;
						// Remove only this ticket before re-entry can acquire another switch ticket.
						this._modelSwitchDispatches.delete(appMessage);
						// Re-entry keeps the submitter's permission and cancellation, not the drainer's scope.
						await this._dispatchCancellationScope.run(cancellation, () =>
							this._inputFenceScope.run(fenceScope, () => {
								const deliver = () => this._deliverCustomMessage(appMessage, options);
								return inheritedAdmission
									? this._inputAdmissionScope.run(inheritedAdmission, deliver)
									: this._inputAdmissionScope.exit(deliver);
							}),
						);
					};
					if (this._isEmittingAgentSettled) {
						// External callers can await delivery; unlike hooks, they do not own this settlement.
						await new Promise<void>((resolve, reject) => {
							this._deferredSettledActions.push(async () => {
								try {
									await dispatch();
									resolve();
								} catch (error) {
									reject(error);
									throw error;
								}
							});
						});
					} else await dispatch();
				} finally {
					if (this._modelSwitchDispatches.get(appMessage) === ticket)
						this._modelSwitchDispatches.delete(appMessage);
					this._resolveIdleWaitIfIdle();
				}
				return;
			}
			if (this._isEmittingAgentSettled) {
				const dispatch = () =>
					this._dispatchCancellationScope.run(cancellation, () =>
						this._inputFenceScope.run(fenceScope, () => {
							const deliver = () => this._deliverCustomMessage(appMessage, options);
							return inheritedAdmission
								? this._inputAdmissionScope.run(inheritedAdmission, deliver)
								: this._inputAdmissionScope.exit(deliver);
						}),
					);
				if (this._agentSettledScope.getStore()?.active) {
					// Only a handler owning settlement must schedule without joining itself.
					this._deferredSettledActions.push(dispatch);
					return;
				}
				await this._awaitInput(
					raceWithAbortSignal(
						new Promise<void>((resolve, reject) => {
							this._deferredSettledActions.push(async () => {
								try {
									await dispatch();
									resolve();
								} catch (error) {
									reject(error);
								}
							});
						}),
						this._shutdownCancellation.signal,
					),
				);
				return;
			}
			if (this._promptPreflights.size > 0) {
				// A prompt is in preflight (input handlers, before_agent_start). The session still
				// reports idle, but a run started now makes that prompt fail with "Agent is already
				// processing". Hold the message: the prompt's run takes it, or, when the last
				// preflight ends without a run, the message starts its own run as it would have.
				this._triggeredBehindPreflight.push({ message: appMessage, deliverAs: options.deliverAs });
				return;
			}
			await this._startRun({ messageType: "custom", message: appMessage });
		} else if (this.isStreaming) {
			// Appending now would put the message between an assistant tool call and its
			// result, which providers that validate message order reject on replay. Defer
			// to the end of the turn. Nothing is emitted yet: message events must not
			// describe messages the session tree does not contain.
			this._pendingCustomMessages.push(appMessage);
		} else if (this.#ordinaryOwner) {
			this._pendingCustomMessages.push(appMessage);
			await this.#ordinaryOwner.owner.terminal(() => this._flushPendingCustomMessagesOwnedTerminal());
		} else {
			this._appendCustomMessage(appMessage);
		}
	}

	private _appendCustomMessage(appMessage: CustomMessage): void {
		const entryId = appendReceivedCustomMessage(
			this.sessionManager,
			appMessage.customType,
			appMessage.content,
			appMessage.display,
			appMessage.details,
			this.#receivedMessageReceipts.get(appMessage),
		);
		const receipt = this.#receivedMessageReceipts.get(appMessage);
		if (receipt) this._persistedInputReceipts.add(receipt);
		if (this._unpersistedInputs.delete(appMessage)) this._preparedInputReceipts.delete(appMessage);
		this._queuedInputRevision++;
		this.#receivedMessageReceipts.delete(appMessage);
		this._recordMessageEntryId(appMessage, entryId);
		this._entryIdsByMessage.set(appMessage, entryId);
		this._refreshFinalizedContext();
		this._emit({ type: "message_start", message: appMessage });
		this._emit({ type: "message_end", message: appMessage });
	}

	#pendingFlushTail: Promise<void> = Promise.resolve();

	#queuePendingFlush(flush: () => Promise<void>): Promise<void> {
		// Share ordering across bash/custom flush callers; retain rejection so a
		// failed or uncertain append cannot be attempted again by run-finally.
		const run = this.#pendingFlushTail.then(flush);
		this.#pendingFlushTail = run;
		void run.catch(() => {});
		return run;
	}

	private _flushPendingCustomMessagesOwnedTerminal(): Promise<void> {
		return this.#queuePendingFlush(async () => {
			while (this._pendingCustomMessages.length) {
				const message = this._pendingCustomMessages[0];
				const id = await appendOwnedTerminalCustomMessage(
					this.sessionManager,
					message.customType,
					message.content,
					message.display,
					message.details,
					this.#receivedMessageReceipts.get(message),
				);
				const receipt = this.#receivedMessageReceipts.get(message);
				if (receipt) this._persistedInputReceipts.add(receipt);
				if (this._unpersistedInputs.delete(message)) this._preparedInputReceipts.delete(message);
				this.#receivedMessageReceipts.delete(message);
				// Leave the failed message and suffix retained if persistence fails.
				try {
					this._pendingCustomMessages.shift();
					this._queuedInputRevision++;
					this.agent.state.messages.push(message);
					this._recordMessageEntryId(message, id);
					this._emit({ type: "message_start", message });
					this._emit({ type: "message_end", message });
				} catch (error) {
					this._retainTerminalPublicationFailure(error);
				}
			}
		});
	}

	private _flushPendingBashMessagesOwnedTerminal(): Promise<void> {
		return this.#queuePendingFlush(async () => {
			while (this._pendingBashMessages.length) {
				const message = this._pendingBashMessages[0];
				await appendOwnedTerminalMessage(this.sessionManager, message);
				try {
					this._pendingBashMessages.shift();
					this.agent.state.messages.push(message);
				} catch (error) {
					this._retainTerminalPublicationFailure(error);
				}
			}
		});
	}

	/** Flush the non-owned queue without changing its synchronous behavior. */
	private _flushPendingCustomMessages(): void {
		if (this._pendingCustomMessages.length === 0) return;

		const pending = this._pendingCustomMessages;
		this._pendingCustomMessages = [];
		for (const appMessage of pending) {
			this._appendCustomMessage(appMessage);
		}
	}

	/**
	 * Send a user message to the agent. Always triggers a turn.
	 * When the agent is streaming, use deliverAs to specify how to queue the message.
	 *
	 * @param content User message content (string or content array)
	 * @param options.deliverAs Delivery mode when streaming: "steer" or "followUp"
	 * @param options.expandPromptTemplates Whether to dispatch extension commands and expand skill commands and prompt templates. Default: false.
	 */
	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options: SendUserMessageOptions & { metadata: UserMessageMetadata },
	): Promise<SendUserMessageResult>;
	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: Omit<SendUserMessageOptions, "metadata"> & { metadata?: undefined },
	): Promise<void>;
	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options: SendUserMessageOptions,
		// biome-ignore lint/suspicious/noConfusingVoidType: Optional metadata variables may select either public return contract.
	): Promise<void | SendUserMessageResult>;
	sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		options?: SendUserMessageOptions,
		// biome-ignore lint/suspicious/noConfusingVoidType: Legacy core sends retain Promise<void> while metadata sends return receipts.
	): Promise<void | SendUserMessageResult> {
		// Return the private async promise directly: no extra adoption tick versus a single async body.
		return this._sendUserMessage(content, options);
	}

	/**
	 * Shared sendUserMessage/submitUserMessage admission; ingress only observes existing points.
	 * metadataOptions keeps the caller's options identity, which carries the private metadata source.
	 */
	private async _sendUserMessage(
		content: string | (TextContent | ImageContent)[],
		deliveryOptions: SendUserMessageOptions | undefined,
		metadataOptions: SendUserMessageOptions | undefined = deliveryOptions,
		observed?: UserMessageAdmission,
		// biome-ignore lint/suspicious/noConfusingVoidType: Legacy core sends retain Promise<void> while metadata sends return receipts.
	): Promise<void | SendUserMessageResult> {
		// Validate and snapshot before issuing a receipt, admitting input, or running extension hooks.
		// This async body turns validation throws into rejected promises. Ingress always has a receipt.
		const requestedMetadata = metadataOptions?.metadata;
		const metadata =
			requestedMetadata === undefined
				? observed
					? snapshotUserMessageMetadata({})
					: undefined
				: snapshotUserMessageMetadata(requestedMetadata);
		const metadataSource = getUserMessageMetadataSource(metadataOptions);
		const options = deliveryOptions;
		const receipt = captureTerminalTurnReceipt();
		const admission = this._admitInput();
		let ingress: UserMessageAdmission | undefined;
		let detachObserver: (() => void) | undefined;
		if (observed) {
			// Ledger cancellation reaches the native admission, not only the typed receipt. Release
			// synchronously so a lifecycle fence does not count cancelled ingress as busy input.
			const cancel = () => {
				admission.controller.abort(
					new InputAdmissionError("INPUT_ADMISSION_ABORTED", "user message ingress was cancelled"),
				);
				admission.release();
			};
			const detach = () => observed.signal.removeEventListener("abort", cancel);
			detachObserver = detach;
			if (observed.signal.aborted) cancel();
			else observed.signal.addEventListener("abort", cancel, { once: true });
			admission.transferred = () => {
				detach();
				observed.accept("accepted");
			};
			ingress = {
				signal: observed.signal,
				check: observed.check,
				accept: (status) => {
					detach();
					observed.accept(status);
				},
				refuse: (reason) => {
					detach();
					observed.refuse(reason);
				},
			};
		}
		let submission: UserMessageSubmission | undefined;
		const result =
			metadata === undefined
				? undefined
				: new Promise<SendUserMessageResult>((resolve, reject) => {
						const context: UserMessageSubmission = {
							metadata,
							metadataSource,
							ingress,
							resolve: (value) => {
								if (!this._pendingUserMessageSubmissions.delete(context)) return;
								resolve(value);
							},
							reject: (error) => {
								if (!this._pendingUserMessageSubmissions.delete(context)) return;
								// Abort/reload retain queues. Keep occurrence-local metadata until that
								// input is persisted or explicitly cleared, even though its receipt ended.
								reject(error);
							},
						};
						submission = context;
						this._pendingUserMessageSubmissions.add(context);
					});
		const operation = this._withInputAdmission(admission, async () => {
			// Normalize content to text string + optional images
			let text: string;
			let images: ImageContent[] | undefined;

			if (typeof content === "string") {
				text = content;
			} else {
				const textParts: string[] = [];
				images = [];
				for (const part of content) {
					if (part.type === "text") {
						textParts.push(part.text);
					} else {
						images.push(part);
					}
				}
				text = textParts.join("\n");
				if (images.length === 0) images = undefined;
			}

			// The admitted envelope keeps the caller's receipt (received-input semantics).
			const input = receiveInput(text, images, receipt);
			admission.input = {
				message: { role: "user", content: [{ type: "text", text }, ...(images ?? [])], timestamp: Date.now() },
				mode: options?.deliverAs ?? "steer",
				...(metadata ? { metadata, metadataSource } : {}),
			};
			admission.receipt = receipt;
			await this._promptInAdmission(
				input.text,
				{
					expandPromptTemplates: options?.expandPromptTemplates ?? false,
					streamingBehavior: options?.deliverAs,
					images: input.images,
					source: "extension",
				},
				admission,
				getInputReceipt(input),
				submission,
			);
		});
		// Handled, refused and failed operations never reach accept/refuse/transfer: drop the ledger
		// listener once the shared operation settles. Transferred run lineage is unaffected.
		if (detachObserver) void operation.then(detachObserver, detachObserver);
		if (!result) return await operation;
		void operation.catch((error: unknown) => {
			// Compaction failure transfers the exact input into a retained queue. Its receipt
			// remains pending until recovery persists it or clear/abort/reload/disposal rejects it.
			if (!submission?.message || !this.agent.getQueuedMessages().includes(submission.message)) {
				submission?.reject(error);
			}
		});
		return result;
	}

	/**
	 * Submit literal input with a session-bound at-most-once admission receipt.
	 * Reuses sendUserMessage admission and #187 receipts: a started turn is `accepted`, a native
	 * follow-up insertion is `queued`, and input consumed by a hook is `rejected/admission_refused`.
	 * @internal metadataOptions carries the loader-bound metadata source; SDK callers omit it.
	 */
	submitUserMessage(
		request: SubmitUserMessageOptions,
		metadataOptions?: SendUserMessageOptions,
	): Promise<UserMessageReceipt> {
		return this._userMessageIngress.submit(request, async (input, admission) => {
			const result = await this._sendUserMessage(
				input.text,
				{ deliverAs: "followUp", expandPromptTemplates: false },
				metadataOptions,
				admission,
			);
			// Earlier observers settle first; settlement is once-only.
			if (result?.status === "turnStarted") admission.accept("accepted");
			else admission.refuse("admission_refused");
		});
	}

	/**
	 * Clear all queued messages and return them.
	 * Useful for restoring to editor when user aborts.
	 * @returns Object with steering and followUp arrays
	 */
	clearQueue(): { steering: string[]; followUp: string[] } {
		const steering = [...this._steeringMessages];
		const followUp = [...this._followUpMessages];
		this._steeringMessages = [];
		this._followUpMessages = [];
		for (const message of [
			...this._triggeredBehindPreflight.map(({ message }) => message),
			...this._modelSwitchDispatches.keys(),
		])
			this._unpersistedInputs.delete(message);
		this._triggeredBehindPreflight.splice(0);
		this._modelSwitchDispatches.clear();
		this._ingressQueuedMessages.clear();
		for (const message of this.agent.getQueuedMessages()) {
			this._userMessageSubmissions
				.get(message)
				?.reject(new InputAdmissionError("INPUT_ADMISSION_ABORTED", "queued user message was cleared"));
			this._userMessageSubmissions.delete(message);
		}
		this.agent.clearAllQueues();
		this.#observeCompactionQueue("clear");
		this._emitQueueUpdate();
		this._resolveIdleWaitIfIdle();
		return { steering, followUp };
	}

	/** Number of pending messages (includes both steering and follow-up) */
	get pendingMessageCount(): number {
		return (
			this._inputAdmissions.size +
			this._steeringMessages.length +
			this._followUpMessages.length +
			this.recoveredInputCount
		);
	}

	/** Get pending steering messages (read-only) */
	getSteeringMessages(): readonly string[] {
		return this._steeringMessages;
	}

	/** Get pending follow-up messages (read-only) */
	getFollowUpMessages(): readonly string[] {
		const count = this.recoveredInputCount;
		return count > 0
			? [
					...this._followUpMessages,
					`${count.toLocaleString("en-US")} recovered ${count === 1 ? "input remains" : "inputs remain"} saved in this session`,
				]
			: this._followUpMessages;
	}

	get resourceLoader(): ResourceLoader {
		return this._resourceLoader;
	}

	/** @internal Permanently retire process-owned work before a terminal shutdown join. */
	cancelForShutdown(): void {
		try {
			this._invalidateUserMessageIngress("shutting_down", true);
		} finally {
			// Cancellation observers must not leave terminal dispatch or bash waits live.
			this._shutdownCancellation.abort(
				new InputAdmissionError("INPUT_ADMISSION_SHUTDOWN", "operation cancelled for shutdown"),
			);
			this._settlementCancellation.abort(
				new InputAdmissionError("INPUT_ADMISSION_ABORTED", "settlement cancelled for shutdown"),
			);
			this.abortBash();
		}
	}

	/** @internal Cancellation for host-owned startup, command and lifecycle work. */
	get shutdownSignal(): AbortSignal {
		return this._shutdownCancellation.signal;
	}

	private _rejectPendingUserMessageSubmissions(error: InputAdmissionError): void {
		for (const submission of this._pendingUserMessageSubmissions) submission.reject(error);
	}

	/** Abort current operation and wait for agent to become idle. */
	async abort(): Promise<void> {
		// Queued inputs have already released admission. Cancel their receipts too,
		// including inputs retained by failed compaction, without dropping the queues.
		this._rejectPendingUserMessageSubmissions(
			new InputAdmissionError("INPUT_ADMISSION_ABORTED", "user message was not persisted before abort"),
		);
		for (const admission of this._inputAdmissions) {
			admission.controller.abort(new InputAdmissionError("INPUT_ADMISSION_ABORTED", "input was not transferred"));
		}
		this.#ordinaryOwner?.interruptAutomaticCapture(new Error("OWNER_REQUEST_CAPTURE_ABORTED"));
		this.#ordinaryOwner?.stopAutomatic();
		if (this._isAgentRunActive) this._agentRunAbortRequested = true;
		this._retainModelSwitchDispatches();
		// Accepted hook/settlement input is retained too, even if the switch already committed.
		this._queueTriggeredBehindPreflight();
		this.abortRetry();
		this.abortCompaction();
		this.abortBranchSummary();
		if (this._isBeforeSettle) this._abortDuringBeforeSettle = true;
		this.#originalAgent.abort();
		this._resolveIdleWaitIfIdle();
		await this.waitForIdle();
		// Deferred work must not join the settlement whose completion it owns.
		// The external terminal join still waits until every deferred action returns.
		if (this._shutdownCancellation.signal.aborted && !this._settlementActionScope.getStore()?.active) {
			await this._settlementCompletion;
		}
	}

	async waitForIdle(): Promise<void> {
		if (this.isIdle) {
			return;
		}
		await this._getIdleWaitPromise();
	}

	// =========================================================================
	// Model Management
	// =========================================================================

	private async _emitModelSelect(
		nextModel: Model<any>,
		previousModel: Model<any> | undefined,
		source: "set" | "cycle" | "restore",
	): Promise<void> {
		if (modelsAreEqual(previousModel, nextModel)) return;
		await this._extensionRunner.emit({
			type: "model_select",
			model: nextModel,
			previousModel,
			source,
		});
	}

	private _retainModelSwitchDispatches(): void {
		for (const [message, { deliverAs }] of this._modelSwitchDispatches)
			this._enqueueSessionInput(message, deliverAs === "followUp" ? "followUp" : "steer");
		this._modelSwitchDispatches.clear();
	}

	private async _compactForModelSwitch(model: Model<any>, guardedCommit: () => void): Promise<void> {
		this._inheritedCancellation();
		const commit = () => {
			this._inheritedCancellation();
			guardedCommit();
		};
		if (this._modelSwitchCompactionPending)
			throw new Error("Model switch refused: another model switch compaction is in progress.");
		if (
			(modelsAreEqual(this.model, model) && this.model?.contextWindow === model.contextWindow) ||
			model.contextWindow <= 0
		) {
			commit();
			return;
		}
		const tokens = estimateProjectedContextTokens(
			this.sessionManager.buildSessionProjection(),
			this.sessionManager.getBranch(),
			{ calibrate: true },
		).tokens;
		if (tokens <= 0.8 * model.contextWindow) {
			commit();
			return;
		}
		const refusal = `Model switch refused: estimated context ${tokens} tokens exceeds 80% of ${model.provider}/${model.id}'s ${model.contextWindow}-token window.`;
		if (this.isStreaming || this.isCompacting)
			throw new Error(`${refusal} Wait for the current operation, then compact and retry.`);
		if (!this.autoCompactionEnabled)
			throw new Error(`${refusal} Auto-compaction is disabled; compact with the current model first.`);

		// ponytail: summarize with the old model while its larger window still fits;
		// do not persist a target that cannot safely accept the compacted context.
		this._modelSwitchCompactionPending = true;
		this._modelSwitchAdmissionWait = new Promise((resolve) => {
			this._resolveModelSwitchAdmissionWait = resolve;
		});
		let committed = false;
		try {
			const outcome = await this._runAutoCompaction("threshold", false);
			if (outcome === "failed" || outcome === "aborted") throw new Error(`Compaction ${outcome}.`);
			const remaining = estimateProjectedContextTokens(
				this.sessionManager.buildSessionProjection(),
				this.sessionManager.getBranch(),
			).tokens;
			if (remaining > 0.8 * model.contextWindow)
				throw new Error("Compaction could not reduce context below 80% of the target window.");
			// No await between the final admission check and model/transcript commit.
			commit();
			committed = true;
		} catch (error) {
			throw new Error(
				`${refusal} ${error instanceof Error ? error.message : String(error)} Current model unchanged.`,
				{ cause: error },
			);
		} finally {
			this._modelSwitchCompactionPending = false;
			// A refused/cancelled switch retains input without starting a continuation.
			// Transfer even while a preflight is pending: its later cleanup must not launch these.
			if (!committed) {
				this._retainModelSwitchDispatches();
				this._queueTriggeredBehindPreflight();
			}
			this._resolveModelSwitchAdmissionWait?.();
			this._resolveModelSwitchAdmissionWait = undefined;
			this._resolveIdleWaitIfIdle();
		}
	}

	/** Successful switches drain only after any enclosing settlement notifications finish. */
	private _drainPreflightQueuesAfterModelSwitch(): void {
		if (this._isEmittingAgentSettled) {
			this._deferredSettledActions.push(async () => this._drainPreflightQueuesAfterModelSwitch());
			return;
		}
		this._runTriggeredBehindPreflight();
		this._runInputQueuedBehindPreflight();
	}

	/**
	 * Set model directly.
	 * Compacts above 80% of the target window before committing the switch.
	 * Validates that auth is configured and saves to the session transcript.
	 * Persists to global defaults only when options.persist is true.
	 * @throws Error if no auth is configured for the model
	 */
	async setModel(model: Model<any>, options: ModelMutationOptions = {}): Promise<void> {
		// Capture the origin's cancellation before auth; a late auth cannot commit after refusal or retirement (#132 R4-8).
		const inherited = this._inheritedCancellation();
		const signals = [inherited, options.signal].filter((item): item is AbortSignal => item !== undefined);
		const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
		const assertLive = () => {
			signal?.throwIfAborted();
			if (this._inputsDisposed) throw new InputAdmissionError("INPUT_ADMISSION_DISPOSED", "model was not changed");
		};
		assertLive();
		const auth = this._modelRuntime.checkAuth(model.provider);
		if (!(await (signal ? raceWithAbortSignal(auth, signal) : auth))) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}
		assertLive();

		const previousModel = this.model;
		await this._compactForModelSwitch(model, () => {
			assertLive();
			const thinkingLevel = this._getThinkingLevelForModelSwitch(model);
			this.agent.state.model = model;
			this.sessionManager.appendModelChange(model.provider, model.id);
			if (options.persist) {
				this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);
				this._addPersistedDefaultToNonEmptyScope(model);
			}

			// Model persistence does not implicitly rewrite the global thinking default.
			this.setThinkingLevel(thinkingLevel);
		});

		await this._emitModelSelect(model, previousModel, "set");
		this._drainPreflightQueuesAfterModelSwitch();
	}

	private _addPersistedDefaultToNonEmptyScope(model: Model<any>): void {
		if (this._scopedModels.length === 0) return;
		if (this._scopedModels.some((scoped) => modelsAreEqual(scoped.model, model))) return;

		this._scopedModels = [...this._scopedModels, { model }];

		const enabledModels = this.settingsManager.getEnabledModels();
		if (!enabledModels?.length) return;

		const modelReference = `${model.provider}/${model.id}`;
		if (enabledModels.some((pattern) => pattern.toLowerCase() === modelReference.toLowerCase())) return;
		this.settingsManager.setEnabledModels([...enabledModels, modelReference]);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(
		direction: "forward" | "backward" = "forward",
		options: ModelMutationOptions = {},
	): Promise<ModelCycleResult | undefined> {
		if (this._scopedModels.length > 0) {
			return this._cycleScopedModel(direction, options);
		}
		return this._cycleAvailableModel(direction, options);
	}

	private async _cycleScopedModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableIds = new Set(
			this._modelRuntime.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`),
		);
		const scopedModels = this._scopedModels.filter((scoped) =>
			availableIds.has(`${scoped.model.provider}\0${scoped.model.id}`),
		);
		const currentModel = this.model;
		const currentIndex = scopedModels.findIndex((sm) => modelsAreEqual(sm.model, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, scopedModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const next = scopedModels[nextIndex];
		const thinkingLevel = this._getThinkingLevelForModelSwitch(next.model, next.thinkingLevel);

		await this._compactForModelSwitch(next.model, () => {
			this.agent.state.model = next.model;
			this.sessionManager.appendModelChange(next.model.provider, next.model.id);
			if (options.persist) {
				this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);
				this._addPersistedDefaultToNonEmptyScope(next.model);
			}

			// Scoped/per-model thinking overrides are clamped without changing global defaults.
			this.setThinkingLevel(thinkingLevel);
		});

		await this._emitModelSelect(next.model, currentModel, "cycle");
		this._drainPreflightQueuesAfterModelSwitch();

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	private async _cycleAvailableModel(
		direction: "forward" | "backward",
		options: ModelMutationOptions,
	): Promise<ModelCycleResult | undefined> {
		const availableModels = this._modelRuntime.getAvailableSnapshot();
		const currentModel = this.model;
		const currentIndex = availableModels.findIndex((m) => modelsAreEqual(m, currentModel));
		const nextIndex = getNextCycleIndex(currentIndex, availableModels.length, direction);
		if (nextIndex === undefined) return undefined;
		const nextModel = availableModels[nextIndex];

		const thinkingLevel = this._getThinkingLevelForModelSwitch(nextModel);
		await this._compactForModelSwitch(nextModel, () => {
			this.agent.state.model = nextModel;
			this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);
			if (options.persist) {
				this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);
				this._addPersistedDefaultToNonEmptyScope(nextModel);
			}

			// Model persistence does not implicitly rewrite the global thinking default.
			this.setThinkingLevel(thinkingLevel);
		});

		await this._emitModelSelect(nextModel, currentModel, "cycle");
		this._drainPreflightQueuesAfterModelSwitch();

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	/**
	 * Set thinking level.
	 * Clamps to model capabilities based on available thinking levels.
	 * Saves the clamped level to the session transcript only if the level actually changes.
	 * Persists the requested level to global defaults only when options.persist is true.
	 */
	setThinkingLevel(level: ThinkingLevel, options: ModelMutationOptions = {}): void {
		this._inheritedCancellation();
		const availableLevels = this.getAvailableThinkingLevels();
		const effectiveLevel = availableLevels.includes(level) ? level : this._clampThinkingLevel(level, availableLevels);

		// Only persist if actually changing
		const previousLevel = this.agent.state.thinkingLevel;
		const isChanging = effectiveLevel !== previousLevel;

		this.agent.state.thinkingLevel = effectiveLevel;

		if (options.persist) {
			this.settingsManager.setDefaultThinkingLevel(level);
		}

		if (isChanging) {
			this.sessionManager.appendThinkingLevelChange(effectiveLevel);
			this._emit({ type: "thinking_level_changed", level: effectiveLevel });
			void this._extensionRunner.emit({
				type: "thinking_level_select",
				level: effectiveLevel,
				previousLevel,
			});
		}
	}

	/**
	 * Cycle to next thinking level.
	 * @returns New level, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(options: ModelMutationOptions = {}): ThinkingLevel | undefined {
		if (!this.supportsThinking()) return undefined;

		const levels = this.getAvailableThinkingLevels();
		const currentIndex = levels.indexOf(this.thinkingLevel);
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];

		this.setThinkingLevel(nextLevel, options);
		return nextLevel;
	}

	/**
	 * Get available thinking levels for current model.
	 * The provider will clamp to what the specific model supports internally.
	 */
	getAvailableThinkingLevels(): ThinkingLevel[] {
		if (!this.model) return [...THINKING_LEVEL_OPTIONS];
		return getSupportedThinkingLevels(this.model) as ThinkingLevel[];
	}

	/**
	 * Check if current model supports thinking/reasoning.
	 */
	supportsThinking(): boolean {
		return !!this.model?.reasoning;
	}

	private _getThinkingLevelForModelSwitch(targetModel?: Model<any>, explicitLevel?: ThinkingLevel): ThinkingLevel {
		if (explicitLevel !== undefined) {
			return explicitLevel;
		}
		// Per-model default takes priority when switching to a model that has one
		if (targetModel) {
			const perModel = this.settingsManager.getModelThinkingLevel(targetModel.provider, targetModel.id);
			if (perModel !== undefined) {
				return perModel;
			}
		}
		return this.settingsManager.getDefaultThinkingLevel() ?? this.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
	}

	private _clampThinkingLevel(level: ThinkingLevel, _availableLevels: ThinkingLevel[]): ThinkingLevel {
		return this.model ? (clampThinkingLevel(this.model, level) as ThinkingLevel) : "off";
	}

	// =========================================================================
	// Queue Mode Management
	// =========================================================================

	private syncQueueModesFromSettings(): void {
		this.agent.steeringMode = this.settingsManager.getSteeringMode();
		this.agent.followUpMode = this.settingsManager.getFollowUpMode();
	}

	/**
	 * Set steering message mode.
	 * Saves to settings.
	 */
	setSteeringMode(mode: "all" | "one-at-a-time"): void {
		this.agent.steeringMode = mode;
		this.settingsManager.setSteeringMode(mode);
	}

	/**
	 * Set follow-up message mode.
	 * Saves to settings.
	 */
	setFollowUpMode(mode: "all" | "one-at-a-time"): void {
		this.agent.followUpMode = mode;
		this.settingsManager.setFollowUpMode(mode);
	}

	// =========================================================================
	// Compaction
	// =========================================================================

	/** Generate Pi's built-in compaction summary for manual and automatic compaction. */
	async #runDefaultCompaction(
		preparation: CompactionPreparation,
		model: Model<any>,
		customInstructions: string | undefined,
		signal: AbortSignal,
		reason: "manual" | "threshold" | "overflow",
		budget: ReturnType<typeof createCompactionBudget>,
		attempt?: OriginalCompactionAttempt,
	): Promise<CompactionResult> {
		this.#ordinaryOwner?.requestProvenance.interrupt(new Error("OWNER_REQUEST_CAPTURE_AUXILIARY"));
		const startedAt = performance.now();
		// Resolve only for Pi's own summary, within the operation-wide deadline.
		const primarySignal = budget.signal;
		let request: Awaited<ReturnType<AgentSession["_getSummarizationRequestAuth"]>>;
		try {
			primarySignal.throwIfAborted();
			request = await raceWithAbortSignal(this._getSummarizationRequestAuth(model, primarySignal), primarySignal);
		} catch (error) {
			if (!isCompactionTimeout(error, primarySignal)) throw error;
			// Expired primary auth cannot issue a late primary request. compact() admits
			// the configured single fallback, if any, before invoking the already-expired primary.
			request = { model, thinkingLevel: this.thinkingLevel };
		}
		const callbacks = this._summarizationRetryCallbacks({ source: "compaction", reason });
		const stream = this.agent.streamFunction;
		const summaryStream: typeof stream = attempt ? (...args) => attempt.request(() => stream(...args)) : stream;
		let originalFailure: { cause: unknown } | undefined;
		try {
			const result = await raceWithAbortSignal(
				compact(
					preparation,
					request.model,
					request.apiKey,
					request.headers,
					customInstructions,
					primarySignal,
					request.thinkingLevel,
					summaryStream,
					request.env,
					COMPACTION_RETRY_POLICY,
					callbacks,
					undefined, // sessionId
					// Without an explicit fallback model, the primary's own failure ends compaction.
					this.settingsManager.hasCompactionFallbackModel()
						? {
								signal,
								start: budget.startFallback,
								resolve: async (fallbackSignal) => {
									const reference = this.settingsManager.getCompactionFallbackModel();
									const slash = reference.indexOf("/");
									const fallback = this._modelRuntime.getModel(
										reference.slice(0, slash),
										reference.slice(slash + 1),
									);
									if (!fallback) throw new Error(`Unknown compaction fallback model: ${reference}`);
									if (
										!this.settingsManager.isModelAllowed(fallback) ||
										!this._modelRuntime.isModelAllowed(fallback)
									) {
										throw new Error(`Compaction fallback model denied by model policy: ${reference}`);
									}
									const request = await this._getSummarizationRequestAuth(fallback, fallbackSignal, true);
									if (
										!this.settingsManager.isModelAllowed(request.model) ||
										!this._modelRuntime.isModelAllowed(request.model)
									) {
										throw new Error(
											`Resolved compaction fallback model denied by model policy: ${request.model.provider}/${request.model.id}`,
										);
									}
									return request;
								},
							}
						: undefined,
				),
				signal,
			);
			if (result.details) result.details.durationMs = performance.now() - startedAt;
			return result;
		} catch (cause) {
			originalFailure = { cause };
			throw cause;
		} finally {
			// Also clear a retry indicator when abort wins over an uncooperative
			// provider. The callback is idempotent and does not restart work.
			try {
				const pending = callbacks.onRetryFinished?.(false, 0);
				if (pending) await raceWithAbortSignal(pending, budget.signal);
			} catch (cleanup) {
				if (attempt && originalFailure)
					// biome-ignore lint/correctness/noUnsafeFinally: Cleanup failure must reject; the original failure is retained as the first cause.
					throw new AggregateError([originalFailure.cause, cleanup], "OPS_COMPACTION_RETRY_CLEANUP_FAILED", {
						cause: originalFailure.cause,
					});
				// biome-ignore lint/correctness/noUnsafeFinally: A retry-indicator cleanup failure must reject.
				throw cleanup;
			}
		}
	}

	private _clearManualCompactionState(controller: AbortController): void {
		if (this._compactionAbortController === controller) this._compactionAbortController = undefined;
		this.#auditState("manual_compaction_settled");
		this._resolveIdleWaitIfIdle();
	}

	/**
	 * Manually compact the session context.
	 *
	 * This is the manual entry point used by `/compact`, RPC, and extensions. It is
	 * separate from automatic threshold/overflow compaction, which enters through
	 * `_checkCompaction()` and `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * Aborts the current agent operation first. Manual compaction never retries or
	 * continues the interrupted agent turn.
	 *
	 * @param customInstructions Optional instructions for the compaction summary
	 */
	async compact(customInstructions?: string): Promise<CompactionResult> {
		// Refuse a cancelled descendant before it can abort unrelated work or request a summary.
		const admission = this._inputAdmissionScope.getStore();
		const ownsHeldAdmission = admission !== undefined && this._inputAdmissions.has(admission);
		const inherited = this._inheritedCancellation();
		const dispatch = this._dispatchCancellationScope.getStore();
		// An unrelated caller must not abort or compact a session whose lifecycle a replacement fence owns (#132 R1-S3).
		this._assertInputsOpen();
		await this.abort();
		// abort() itself ends a caller's held admission (an extension command calling ctx.compact()). Only that
		// self-abort is exempt: keep the admission's independently inherited revocation (PR #117 R6-2).
		const revocation = ownsHeldAdmission ? (dispatch === admission.signal ? admission.parent : dispatch) : inherited;
		revocation?.throwIfAborted();
		// The abort join can let an idle observer retire this session before any compaction controller exists.
		if (this._inputsDisposed) throw new InputAdmissionError("INPUT_ADMISSION_DISPOSED", "compaction was not started");
		this._shutdownCancellation.signal.throwIfAborted();
		this.#ordinaryOwner?.assertCompactionIdle();
		// A fence acquired during the abort join refuses both branches.
		this._assertInputsOpen();
		if (!ownsHeldAdmission) return this.#compactSession(customInstructions, undefined, revocation);
		// Hooks and their descendants inherit that revocation, not the admission this call ended itself.
		return this._inputAdmissionScope.exit(() =>
			this._dispatchCancellationScope.run(revocation, () =>
				this.#compactSession(customInstructions, undefined, revocation),
			),
		);
	}

	/** Same session implementation; manual cancellation stays in its entry wrapper. */
	async #compactSession(
		customInstructions?: string,
		attempt?: OriginalCompactionAttempt,
		inherited?: AbortSignal,
	): Promise<CompactionResult> {
		const timeouts = this.settingsManager.getCompactionTimeouts();
		const controller = new AbortController();
		this._compactionAbortController = controller;
		const signals = [controller.signal, attempt?.signal, inherited].filter(
			(item): item is AbortSignal => item !== undefined,
		);
		const signal = signals.length > 1 ? AbortSignal.any(signals) : controller.signal;
		const budget = createCompactionBudget(signal, timeouts);
		let fromExtension = false;
		let cancelledByExtension = false;
		let recordFailure = false;
		let failure: CompactionFailureDraft | undefined;
		let originalStateCleared = false;
		const clearManualState = () => {
			if (attempt && originalStateCleared) return;
			if (attempt) originalStateCleared = true; // A failed audit/idle notification is not safe to repeat.
			this._clearManualCompactionState(controller);
		};

		try {
			this._emit({ type: "compaction_start", reason: "manual" });
			const model = this.model;
			if (!model) {
				throw new Error(formatNoModelSelectedMessage());
			}

			const settings = this.settingsManager.getCompactionSettings(model);
			let pathEntries: SessionEntry[];
			let preparation: CompactionPreparation | undefined;
			recordFailure = !attempt && this.sessionManager.isPersisted();
			if (attempt) {
				// Original compactions retain their tighter branch-identity fence and skip extension drafts.
				pathEntries = this.sessionManager.getBranch();
				preparation = prepareCompaction(pathEntries, settings);
			} else {
				({ pathEntries, preparation } = await this._prepareCompaction("manual", settings, budget.signal));
			}
			if (!preparation) {
				recordFailure = false;
				if (getCompactionTip(pathEntries)?.type === "compaction") {
					throw new Error("Already compacted");
				}
				throw new Error("Nothing to compact (session too small)");
			}

			attempt?.check();
			attempt?.prepare(preparation);
			let extensionCompaction: CompactionResult | undefined;

			if (!attempt && this._extensionRunner.hasHandlers("session_before_compact")) {
				let result: SessionBeforeCompactResult | undefined;
				try {
					result = await this._emitCompactionHook(
						{
							type: "session_before_compact",
							preparation,
							branchEntries: pathEntries,
							customInstructions,
							reason: "manual",
							willRetry: false,
							signal: budget.signal,
						},
						budget.signal,
					);
				} catch (error) {
					if (!isCompactionTimeout(error, budget.signal)) throw error;
					// Runner drafts are detached. Ignore late results; never replay the hook.
				}

				if (result?.cancel) {
					cancelledByExtension = true;
					throw new Error("Compaction cancelled");
				}

				if (result?.compaction) {
					extensionCompaction = result.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by automatic compaction.
				const result = await this.#runDefaultCompaction(
					preparation,
					model,
					customInstructions,
					signal,
					"manual",
					budget,
					attempt,
				);
				summary = result.summary;
				firstKeptEntryId = result.firstKeptEntryId;
				tokensBefore = result.tokensBefore;
				usage = result.usage;
				details = result.details;
			}

			budget.signal.throwIfAborted();

			if (attempt) await raceWithAbortSignal(attempt.settle(), budget.signal);
			budget.signal.throwIfAborted();
			attempt?.check();
			// A checkpoint write or a post-append notification can fail without the summary having failed.
			recordFailure = false;
			let compactionId: string;
			if (attempt) {
				const ticket = attempt.beginAppend(
					{ summary, firstKeptEntryId, tokensBefore, details, usage },
					this.sessionManager.getLeafId(),
				);
				try {
					compactionId = appendOriginalCompaction.call(
						this.sessionManager,
						summary,
						firstKeptEntryId,
						tokensBefore,
						details,
						false,
						usage,
					);
					attempt.appended(ticket, compactionId);
					const state = originalCompactionSessions.get(this);
					if (!state || state.attempt !== attempt) throw new Error("OPS_COMPACTION_ORIGINAL_ATTEMPT_REQUIRED");
					state.afterAppend(); // The actual ID is already retained if branch readback fails.
					attempt.finishAppend(ticket);
				} catch (cause) {
					attempt.failAppend(cause);
				}
			} else {
				compactionId = this.sessionManager.appendCompaction(
					summary,
					firstKeptEntryId,
					tokensBefore,
					details,
					fromExtension,
					usage,
				);
			}
			const newEntries = this.sessionManager.getEntries();
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Match the actual append, even when an earlier entry has the same summary.
			const savedCompactionEntry = newEntries.find((e) => e.type === "compaction" && e.id === compactionId) as
				| CompactionEntry
				| undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._emitCompactionHook(
					{
						type: "session_compact",
						compactionEntry: savedCompactionEntry,
						fromExtension,
						reason: "manual",
						willRetry: false,
					},
					budget.signal,
				);
			}

			const compactionResult: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			attempt?.check();
			// Manual listeners may submit queued prompts. The selected operation's
			// separate owner fence remains active through all completion hooks.
			this._completingCompaction = controller;
			clearManualState();
			this._emit({
				type: "compaction_end",
				reason: "manual",
				result: compactionResult,
				aborted: false,
				willRetry: false,
			});
			// A throwing terminal listener still enters phase-bounded failure notification.
			budget.clear();
			return compactionResult;
		} catch (error) {
			if (attempt) {
				const errors: unknown[] = [error];
				let aborted = false;
				let errorMessage: string | undefined;
				try {
					const message = error instanceof Error ? error.message : String(error);
					aborted = message === "Compaction cancelled" || (error instanceof Error && error.name === "AbortError");
					errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
				} catch (cleanup) {
					errors.push(cleanup);
				}
				try {
					await this._emitSessionCompactFailed(
						{ reason: "manual", errorMessage, aborted, willRetry: false, fromExtension },
						budget.signal,
						true,
						() => {
							try {
								clearManualState();
							} catch (cleanup) {
								errors.push(cleanup);
							}
							try {
								this._emit({
									type: "compaction_end",
									reason: "manual",
									result: undefined,
									aborted,
									willRetry: false,
									errorMessage,
								});
							} catch (cleanup) {
								errors.push(cleanup);
							}
						},
					);
				} catch (cleanup) {
					errors.push(cleanup);
				}
				if (errors.length > 1)
					throw new AggregateError(errors, "OPS_COMPACTION_SESSION_CLEANUP_FAILED", { cause: error });
				throw error; // Preserve the original cancellation or undefined cause, not a replacement Error.
			}
			const message = error instanceof Error ? error.message : String(error);
			const aborted = cancelledByExtension || isCompactionCancelled(signal);
			const errorMessage = aborted ? undefined : `Compaction failed: ${message}`;
			if (recordFailure) failure = this.#captureCompactionFailure("manual", aborted);
			await this._emitSessionCompactFailed(
				{ reason: "manual", errorMessage, aborted, willRetry: false, fromExtension },
				budget.signal,
				false,
				() => {
					clearManualState();
					this._emit({
						type: "compaction_end",
						reason: "manual",
						result: undefined,
						aborted,
						willRetry: false,
						errorMessage,
					});
				},
			);
			throw aborted ? new Error("Compaction cancelled", { cause: error }) : error;
		} finally {
			budget.clear();
			if (failure) this.#compactionFailures.push(failure);
			clearManualState();
			if (this._completingCompaction === controller) this._completingCompaction = undefined;
		}
	}

	/** Private captured constructor closure; no public AgentSession method or abort. */
	async #compactOriginal(attempt: OriginalCompactionAttempt): Promise<CompactionResult> {
		const owner = this.#ordinaryOwner;
		if (!owner) throw new Error("OPS_COMPACTION_ORIGINAL_OWNER_REQUIRED");
		assertOriginalCompactionAttempt(attempt, owner, this);
		owner.assertSessionStart(this);
		if (
			this.#ordinaryPreflights ||
			!this.isIdle ||
			this.isRetrying ||
			this.isBashRunning ||
			originalAgentSignal.call(this.#originalAgent) ||
			this.#originalAgent.hasQueuedMessages() ||
			this.pendingMessageCount ||
			(this._extensionMode === "tui" && !this.#pendingModeInput) ||
			this.#pendingModeInput?.()
		)
			throw new Error("OPS_COMPACTION_SESSION_NOT_IDLE");
		owner.assertSessionStart(this);
		const model = this.model;
		const stream = this.agent.streamFunction;
		// Native repair is part of preparation, before the original operation captures its
		// branch identity. No extension callback runs between these appends and the fence.
		if (originalCompactionSessions.has(this)) throw new Error("OPS_COMPACTION_SESSION_FENCE_ONCE");
		attempt.check();
		const repairedEntries = this.#capToolResultContext(
			this._limitsModel()?.contextWindow ?? 0,
			attempt.signal,
			false,
			true,
		);
		const branchIdentity = createOriginalCompactionSessionIdentity(this.sessionManager);
		const checkState = () => {
			owner.assertSessionStart(this);
			this._compactionAbortController?.signal.throwIfAborted();
			if (
				this.model !== model ||
				this.agent.streamFunction !== stream ||
				this.#ordinaryPreflights ||
				this._isAgentRunActive ||
				this.isRetrying ||
				this.isBashRunning ||
				this.#originalAgent.hasQueuedMessages() ||
				this.pendingMessageCount ||
				this.#pendingModeInput?.()
			)
				throw new Error("OPS_COMPACTION_SESSION_CHANGED");
			branchIdentity.check();
		};
		originalCompactionSessions.set(this, {
			attempt,
			check: checkState,
			afterAppend: () => {
				branchIdentity.afterAppend();
			},
		});
		attempt.check();
		for (const entry of repairedEntries) this._emit({ type: "entry_appended", entry });
		attempt.check();
		return this.#compactSession(undefined, attempt);
	}

	/**
	 * Cancel in-progress compaction (manual or auto).
	 */
	abortCompaction(): void {
		const active =
			this._compactionAbortController ||
			this._autoCompactionAbortController ||
			this._completingCompaction ||
			this._compactionHooks.size > 0;
		if (active && this._isAgentRunActive) {
			this._agentRunAbortRequested = true;
			this._compactionStopOutcome = "aborted";
			this.#originalAgent.abort();
		}
		this._compactionAbortController?.abort();
		this._autoCompactionAbortController?.abort();
		this._completingCompaction?.abort();
		for (const hook of this._compactionHooks) hook.abort();
	}

	/**
	 * Cancel in-progress branch summarization.
	 */
	abortBranchSummary(): void {
		// The reason is also the refusal that abandoned tree-hook descendants observe.
		const reason = new InputAdmissionError("INPUT_ADMISSION_ABORTED", "tree navigation cancelled");
		this._branchSummaryAbortController?.abort(reason);
		for (const observer of this._treeObservers) observer.abort(reason);
	}

	/**
	 * Dispatch automatic compaction after `agent_end` or before prompt submission.
	 * Manual compaction does not call this method; it enters through `compact()`.
	 *
	 * Automatic cases:
	 * 1. Overflow with retry: a context-overflow error or recoverable length stop;
	 *    remove the failed assistant message, compact, and retry the turn once.
	 * 2. Overflow without retry: a successful response exceeded the configured
	 *    context window; compact but preserve the completed response.
	 * 3. Threshold without retry: valid or estimated context usage crossed the
	 *    configured threshold; compact without retrying the completed response.
	 *
	 * Each case calls `_runAutoCompaction()`. After preparation and the
	 * `session_before_compact` hook, that method calls the lower-level `compact()`
	 * function imported from `./compaction/index.ts`, unless the hook cancels or
	 * supplies a custom result.
	 *
	 * @param assistantMessage The assistant message to check
	 * @param afterRun False during preflight for a new prompt or custom trigger.
	 * @returns A continuation decision, or an explicit failed/aborted outcome that blocks a pending prompt.
	 */
	private async _checkCompaction(
		assistantMessage: AssistantMessage,
		afterRun = true,
		pending?: AgentMessage[],
	): Promise<CompactionOutcome> {
		const settings = this.settingsManager.getCompactionSettings(this.model);
		if (!settings.enabled) return false;

		// Only preflight checks include aborted responses.
		if (afterRun && assistantMessage.stopReason === "aborted") return false;

		// Skip overflow check if the message came from a different model.
		// This handles the case where user switched from a smaller-context model (e.g. opus)
		// to a larger-context model (e.g. codex) - the overflow error from the old model
		// shouldn't trigger compaction for the new model. Under a virtual selection, the
		// physical model that produced the message supplies the limits.
		const messageModel = this._modelForMessage(assistantMessage);
		const sameModel = messageModel !== undefined;
		const contextWindow = (messageModel ?? this.model)?.contextWindow ?? 0;

		// Skip compaction checks if this assistant message is older than the latest
		// compaction boundary. This prevents a stale pre-compaction usage/error
		// from retriggering compaction on the first prompt after compaction.
		const compactionEntry = getLatestCompactionEntry(this.sessionManager.getBranch());
		const assistantIsFromBeforeCompaction =
			compactionEntry !== null && assistantMessage.timestamp <= new Date(compactionEntry.timestamp).getTime();
		if (assistantIsFromBeforeCompaction) {
			return false;
		}

		// Automatic cases 1 and 2: context overflow.
		// A length stop is recoverable when output ended below the model's original desired limit,
		// independent of the configured context size or any context-clamped provider request limit.
		const currentProjection = this.sessionManager.buildSessionProjection();
		const assistantEntryId = this._findPersistedMessageEntryId(assistantMessage);
		const assistantIsProjected =
			assistantEntryId === undefined ||
			currentProjection.entries.some(
				(entry) =>
					entry.sourceEntry.id === assistantEntryId &&
					entry.messages.some((message) => message.role === "assistant"),
			);
		const branch = this.sessionManager.getBranch();
		const assistantIndex = assistantEntryId ? branch.findIndex((entry) => entry.id === assistantEntryId) : -1;
		const entriesAfterAssistant = assistantIndex >= 0 ? branch.slice(assistantIndex + 1) : [];
		const hasPostAssistantContextEdit = entriesAfterAssistant.some((entry) => entry.type === "context_edit");
		const latestAssistantEdit = entriesAfterAssistant
			.filter(
				(entry): entry is ContextEditEntry => entry.type === "context_edit" && entry.targetId === assistantEntryId,
			)
			.at(-1);
		const assistantRetainedForExplicitRecovery =
			assistantEntryId === undefined ||
			(!entriesAfterAssistant.some((entry) => entry.type === "compaction") &&
				latestAssistantEdit?.replacement !== null);
		const assistantUsageMatchesProjection = assistantIsProjected && !hasPostAssistantContextEdit;
		// Native admission may refuse an accepted replay before the provider is called.
		// Admit only the same repairable, whole-window recovered user case here; ordinary
		// user input and arbitrary SDK conversion failures keep their existing behavior.
		const recoveredAdmissionOverflow =
			/^Context exceeds window: estimated \d+ input tokens, window \d+\./.test(
				assistantMessage.errorMessage ?? "",
			) &&
			currentProjection.entries.some(
				({ sourceEntry, messages }) =>
					sourceEntry.unsentInputId &&
					messages.some((message) => message.role === "user" && estimateTokens(message) > contextWindow),
			);
		const explicitOverflow =
			assistantMessage.stopReason === "error" && (isContextOverflow(assistantMessage) || recoveredAdmissionOverflow);
		const contextOverflow =
			sameModel &&
			((explicitOverflow && assistantRetainedForExplicitRecovery) ||
				(assistantUsageMatchesProjection && isContextOverflow(assistantMessage, contextWindow)));
		const recoverableLength =
			sameModel && assistantIsProjected && isRecoverableLength(assistantMessage, messageModel.maxTokens);
		if (contextOverflow || recoverableLength) {
			const willRetry = assistantMessage.stopReason !== "stop";

			// Case 2: the response completed successfully. Compact, but do not retry because
			// agent.continue() cannot continue from a completed assistant response.
			if (!willRetry) {
				return await this._runAutoCompaction("overflow", false);
			}

			if (this._overflowRecoveryAttempted) {
				// The retry limit stops the previous run, not the next input. Compact once for
				// that input without omitting another response or retrying the old request.
				if (!afterRun) return this._runAutoCompaction("overflow", false);

				const errorMessage = contextOverflow
					? "Context overflow recovery failed after one compact-and-retry attempt. Try reducing context or switching to a larger-context model."
					: "Truncated response recovery failed after one compact-and-retry attempt.";
				await this._emitSessionCompactFailed(
					{ reason: "overflow", errorMessage, aborted: false, willRetry: false, fromExtension: false },
					undefined,
					false,
					() =>
						this._emit({
							type: "compaction_end",
							reason: "overflow",
							result: undefined,
							aborted: false,
							willRetry: false,
							errorMessage,
						}),
				);
				return "failed";
			}

			// Persistently omit the selected final attempt before post-run recovery compaction.
			this._overflowRecoveryAttempted = true;
			this._omitRecoveryAttempt(assistantMessage);
			const retry = await this._runAutoCompaction("overflow", willRetry, undefined, contextOverflow);
			if (retry === true) this._failedResponse = assistantMessage;
			return retry;
		}

		// Case 3: threshold compaction without retry.
		// For error messages or all-zero usage messages, estimate from the last valid response.
		// This ensures sessions that hit persistent API errors (e.g. 529) or malformed zero-usage
		// responses can still compact and do not reset context accounting.
		let contextTokens: number;
		const projection = currentProjection;
		const hasContextEdits = projection.entries.some((entry) => entry.sourceEntry.type === "context_edit");
		const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
		if (hasContextEdits) {
			contextTokens = estimateProjectedContextTokens(projection, branch, { calibrate: true }).tokens;
		} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
			const messages = this.agent.state.messages;
			const estimate = estimateContextTokens(messages);
			// Without provider usage, estimate.tokens is the pure message-size estimate.
			// Only usage-backed estimates need the stale pre-compaction check.
			if (estimate.lastUsageIndex !== null) {
				// Verify the usage source is post-compaction. Kept pre-compaction messages
				// have stale usage reflecting the old (larger) context and would falsely
				// trigger compaction right after one just finished.
				const usageMsg = messages[estimate.lastUsageIndex];
				if (
					compactionEntry &&
					usageMsg.role === "assistant" &&
					(usageMsg as AssistantMessage).timestamp <= new Date(compactionEntry.timestamp).getTime()
				) {
					return false;
				}
			}
			contextTokens = estimate.tokens;
		} else {
			contextTokens = directContextTokens;
		}
		if (shouldCompact(contextTokens, contextWindow, settings)) {
			if (pending) this._thresholdAttemptedForInput = true;
			const outcome = pending
				? await this._runAutoCompaction("threshold", false, undefined, false, pending)
				: await this._runAutoCompaction("threshold", false);
			// Keep fitting threshold failures non-terminal. Preflight also checks the unsent
			// input below; failed overflow recovery is never handled by this branch.
			return afterRun && outcome === "failed" ? false : outcome;
		}
		return false;
	}

	/**
	 * Execute threshold or overflow compaction. Manual compaction uses
	 * `AgentSession.compact()` instead. Both paths call the lower-level `compact()`
	 * function imported from `./compaction/index.ts` after preparation and extension
	 * interception.
	 *
	 * @param reason Automatic trigger selected by `_checkCompaction()`
	 * @param willRetry Whether to continue the interrupted turn after overflow compaction
	 * @returns A continuation decision, or an explicit failed/aborted outcome.
	 */
	private async _runAutoCompaction(
		reason: "overflow" | "threshold",
		willRetry: boolean,
		overflowContextWindow?: number,
		contextOverflow = false,
		thresholdInput?: AgentMessage[],
		keepFromEntryId?: string,
	): Promise<CompactionOutcome> {
		const model = this.model;
		const settings = this.settingsManager.getCompactionSettings(model);
		if (this.isCompacting) return "failed";
		const controller = new AbortController();
		this._autoCompactionAbortController = controller;
		this.#auditState("auto_compaction_preparing");
		const signal = controller.signal;
		const budget = createCompactionBudget(signal, settings);
		let started = false;
		let recordFailure = false;
		let fromExtension = false;
		let cancelledByExtension: SessionBeforeCompactResult | undefined;

		try {
			if (!model) {
				return false;
			}

			recordFailure = this.sessionManager.isPersisted();
			const { pathEntries, preparation, contextRepaired } = await this._prepareCompaction(
				reason,
				settings,
				budget.signal,
				overflowContextWindow,
				contextOverflow && willRetry,
				keepFromEntryId,
			);
			if (!preparation) {
				budget.signal.throwIfAborted();
				recordFailure = false;
				if (this._agentRunAbortRequested) return "aborted";
				// A short history may need only a durable content repair, not a summary.
				// Return to the existing overflow retry owner, which already spent its one attempt.
				if (willRetry && contextRepaired && this._buildBoundaryContext([], "turn_end").canContinue) {
					assertContextFitsWindow(convertToLlm(this.messages), this._limitsModel() ?? model);
					started = true;
					this._emit({ type: "compaction_start", reason });
					budget.signal.throwIfAborted();
					this._emit({ type: "compaction_end", reason, result: undefined, aborted: false, willRetry });
					return true;
				}
				return false;
			}

			signal.throwIfAborted();
			started = true;
			this._emit({ type: "compaction_start", reason });
			signal.throwIfAborted();

			let extensionCompaction: CompactionResult | undefined;

			if (this._extensionRunner.hasHandlers("session_before_compact")) {
				let extensionResult: SessionBeforeCompactResult | undefined;
				try {
					extensionResult = await this._emitCompactionHook(
						{
							type: "session_before_compact",
							preparation,
							branchEntries: pathEntries,
							customInstructions: undefined,
							reason,
							willRetry,
							signal: budget.signal,
						},
						budget.signal,
					);
				} catch (error) {
					if (!isCompactionTimeout(error, budget.signal)) throw error;
					// Detached hook drafts/results cannot alter fallback's original input.
				}

				if (extensionResult?.cancel) {
					cancelledByExtension = extensionResult;
					throw new Error("Compaction cancelled");
				}

				if (extensionResult?.compaction) {
					extensionCompaction = extensionResult.compaction;
					fromExtension = true;
				}
			}

			let summary: string;
			let firstKeptEntryId: string;
			let tokensBefore: number;
			let usage: Usage | undefined;
			let details: unknown;

			if (extensionCompaction) {
				// Extension provided compaction content
				summary = extensionCompaction.summary;
				firstKeptEntryId = extensionCompaction.firstKeptEntryId;
				tokensBefore = extensionCompaction.tokensBefore;
				usage = extensionCompaction.usage;
				details = extensionCompaction.details;
			} else {
				// Shared default summary generator, also used by manual compaction.
				const compactResult = await this.#runDefaultCompaction(
					preparation,
					model,
					undefined,
					signal,
					reason,
					budget,
				);
				summary = compactResult.summary;
				firstKeptEntryId = compactResult.firstKeptEntryId;
				tokensBefore = compactResult.tokensBefore;
				usage = compactResult.usage;
				details = compactResult.details;
			}

			budget.signal.throwIfAborted();

			recordFailure = false;
			// Before fresh input, a checkpoint must help: a summary larger than the history it replaces could
			// make a fitting request fail. Discard it and send the request as it is.
			if (keepFromEntryId !== undefined && !this.#checkpointShrinksRequest(summary, firstKeptEntryId)) {
				await this._emitSessionCompactFailed(
					{ reason, aborted: false, willRetry: false, fromExtension },
					budget.signal,
					false,
					() =>
						this._emit({ type: "compaction_end", reason, result: undefined, aborted: false, willRetry: false }),
				);
				return false;
			}
			const compactionId = this.sessionManager.appendCompaction(
				summary,
				firstKeptEntryId,
				tokensBefore,
				details,
				fromExtension,
				usage,
			);
			this._refreshFinalizedContext();
			const estimatedTokensAfter = estimateMessagesTokens(this.sessionManager.buildSessionProjection().messages);

			// Match the actual append by id: matching by summary would read every older summary from disk.
			const savedCompactionEntry = this.sessionManager.getEntry(compactionId) as CompactionEntry | undefined;

			if (this._extensionRunner && savedCompactionEntry) {
				await this._emitCompactionHook(
					{
						type: "session_compact",
						compactionEntry: savedCompactionEntry,
						fromExtension,
						reason,
						willRetry,
					},
					budget.signal,
				);
			}

			const result: CompactionResult = {
				summary,
				firstKeptEntryId,
				tokensBefore,
				estimatedTokensAfter,
				usage,
				details,
			};
			this._completingCompaction = controller;
			if (this._autoCompactionAbortController === controller) this._autoCompactionAbortController = undefined;
			this._emit({ type: "compaction_end", reason, result, aborted: false, willRetry });
			budget.clear();
			if (signal.aborted) return "aborted";

			if (willRetry) return true;

			// Auto-compaction can complete while follow-up/steering/custom messages are waiting.
			// Continue once so queued messages are delivered.
			return this.agent.hasQueuedMessages();
		} catch (error) {
			const message = error instanceof Error ? error.message : "compaction failed";
			const aborted = cancelledByExtension !== undefined || isCompactionCancelled(signal);
			const errorMessage = aborted
				? undefined
				: reason === "overflow"
					? `Context overflow recovery failed: ${message}`
					: `Auto-compaction failed: ${message}`;
			if (recordFailure) this.#compactionFailures.push(this.#captureCompactionFailure(reason, aborted));
			if (started || signal.aborted) {
				await this._emitSessionCompactFailed(
					{ reason, errorMessage, aborted, willRetry: false, fromExtension },
					budget.signal,
					false,
					() =>
						this._emit({
							type: "compaction_end",
							reason,
							result: undefined,
							aborted,
							willRetry: false,
							errorMessage,
						}),
				);
			}
			// A plain veto can be a safety stop even without an aborted signal. Only an explicit
			// decline may use the same fitting-input path as an ordinary threshold summary miss.
			const declined =
				cancelledByExtension?.cancel === true &&
				cancelledByExtension.decline === "threshold" &&
				!budget.signal.aborted;
			if (reason === "threshold" && thresholdInput && !signal.aborted && (!aborted || declined)) {
				const projection = this.sessionManager.buildSessionProjection();
				const messages = convertToLlm([...projection.messages, ...thresholdInput]);
				try {
					assertContextFitsWindow(messages, this._limitsModel());
				} catch {
					return aborted ? "aborted" : "failed";
				}
				return false;
			}
			return aborted ? "aborted" : "failed";
		} finally {
			budget.clear();
			if (this._autoCompactionAbortController === controller) this._autoCompactionAbortController = undefined;
			if (this._completingCompaction === controller) this._completingCompaction = undefined;
			this.#auditState("auto_compaction_settled");
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Toggle auto-compaction setting.
	 */
	setAutoCompactionEnabled(enabled: boolean): void {
		this.settingsManager.setCompactionEnabled(enabled);
	}

	/** Whether auto-compaction is enabled */
	get autoCompactionEnabled(): boolean {
		return this.settingsManager.getCompactionEnabled();
	}

	async #requestOrdinaryWake(
		recheck: () => boolean,
		enroll?: OriginalAutomaticEnrollment,
	): Promise<"started" | "suppressed"> {
		const owner = this.#ordinaryOwner;
		if (!owner) return "suppressed";
		const ready = () => {
			try {
				owner.assertCompactionIdle();
			} catch {
				return false;
			}
			owner.assertSessionStart(this);
			if ((this._extensionMode === "tui" && !this.#pendingModeInput) || this.#pendingModeInput?.()) return false;
			owner.assertSessionStart(this);
			return (
				owner.canSubmitNative() &&
				this.#ordinaryPreflights === 0 &&
				this.isIdle &&
				!this.#originalAgent.state.isStreaming &&
				!this.isRetrying &&
				!this.isBashRunning &&
				!this.#originalAgent.hasQueuedMessages() &&
				this.pendingMessageCount === 0
			);
		};
		if (!ready() || !recheck() || !ready()) return "suppressed";
		if (!owner.spendAutomatic()) return "suppressed";
		const completion = this._runAgentPrompt([], undefined, enroll).catch((error: unknown) => {
			try {
				owner.stopAutomatic();
			} catch (cleanup) {
				error = new AggregateError([error, cleanup], "OWNER_AUTOMATIC_STOP_FAILED", { cause: error });
			}
			this._extensionRunner.emitError({
				extensionPath: "<ordinary-owner>",
				event: "sense_wake",
				error: error instanceof Error ? error.message : String(error),
			});
			if (enroll) throw error;
		});
		if (enroll) await completion;
		return "started";
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		this._shutdownCancellation.signal.throwIfAborted();
		this.#ordinaryOwner?.assertSessionStart(this);
		if (bindings.hasPendingInput !== undefined) this.#pendingModeInput = bindings.hasPendingInput;
		if (bindings.getPendingInputs !== undefined) this.#getPendingModeInputs = bindings.getPendingInputs;
		if (bindings.clearPendingInputs !== undefined) this.#clearPendingModeInputs = bindings.clearPendingInputs;
		if (bindings.uiContext !== undefined) {
			this._extensionUIContext = bindings.uiContext;
		}
		if (bindings.mode !== undefined) {
			this._extensionMode = bindings.mode;
		}
		if (bindings.commandContextActions !== undefined) {
			this._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this._extensionErrorListener = bindings.onError;
		}

		this._extensionsBound = true;
		this._applyExtensionBindings(this._extensionRunner);
		await raceWithAbortSignal(this._extensionRunner.emit(this._sessionStartEvent), this._shutdownCancellation.signal);
		this._extensionRunner.reportUnhandledMcpServers();
		await raceWithAbortSignal(
			this.extendResourcesFromExtensions(this._sessionStartEvent.reason === "reload" ? "reload" : "startup"),
			this._shutdownCancellation.signal,
		);
	}

	private async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this._extensionRunner.emitResourcesDiscover(
			this._cwd,
			reason,
		);

		this._shutdownCancellation.signal.throwIfAborted();
		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this._resourceLoader.extendResources(extensionPaths);
		this._rebuildSystemPrompt(this.getActiveToolNames());
	}

	private buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = isSyntheticPath(entry.extensionPath) ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	private getExtensionSourceLabel(extensionPath: string): string {
		if (isSyntheticPath(extensionPath)) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	private _applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this._extensionUIContext, this._extensionMode);
		runner.bindCommandContext(this._extensionCommandContextActions);

		this._extensionErrorUnsubscriber?.();
		this._extensionErrorUnsubscriber = this._extensionErrorListener
			? runner.onError(this._extensionErrorListener)
			: undefined;
	}

	private _refreshCurrentModelFromRegistry(): void {
		const currentModel = this.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this._modelRuntime.getModel(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.agent.state.model = refreshedModel;
	}

	private _bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this._resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) => {
					this.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				sendUserMessage: (content, options) => {
					const reportError = (err: unknown) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					};
					// Detach scheduling to avoid an SDK self-join, but keep the separately captured cancellation lineage.
					if (options?.metadata !== undefined) {
						// Preserve the loader-owned options identity, which carries a private
						// source binding. No public option can select or override that source.
						const metadataOptions = options as SendUserMessageOptions & { metadata: UserMessageMetadata };
						const result = this._agentSettledScope.exit(() => this.sendUserMessage(content, metadataOptions));
						void result.catch(reportError);
						return result;
					}
					void this._agentSettledScope
						.exit(() =>
							this.sendUserMessage(content, {
								deliverAs: options?.deliverAs,
								expandPromptTemplates: options?.expandPromptTemplates,
							}),
						)
						.catch(reportError);
				},
				// Detached from agent_settled like sendUserMessage; ingress queues behind settlement.
				submitUserMessage: (request, metadataOptions) =>
					this._agentSettledScope.exit(() => this.submitUserMessage(request, metadataOptions)),
				appendEntry: (customType, data) => {
					this._inheritedCancellation();
					const entryId = this.sessionManager.appendCustomEntry(customType, data);
					const entry = this.sessionManager.getEntry(entryId);
					if (entry) {
						this._emit({ type: "entry_appended", entry });
					}
				},
				appendUsage: ({ kind, provider, model, usage, note }) => {
					this._inheritedCancellation();
					const entry = this.sessionManager.appendUsage(kind, provider, model, usage, note);
					this._emit({ type: "entry_appended", entry });
				},
				setSessionName: (name) => {
					this.setSessionName(name);
				},
				getSessionName: () => {
					return this.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this._inheritedCancellation();
					this.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.getActiveToolNames(),
				getAllTools: () => this.getAllTools(),
				getSettings: () => this.settingsManager.getSettings(),
				setActiveTools: (toolNames) => this.setActiveToolsByName(toolNames),
				refreshTools: () => this._refreshToolRegistry(),
				inheritedCancellation: () => this._inheritedCancellation(),
				getCommands,
				setModel: async (model) => {
					if (!this._modelRuntime.hasConfiguredAuth(model.provider)) return false;
					await this.setModel(model);
					return true;
				},
				getThinkingLevel: () => this.thinkingLevel,
				setThinkingLevel: (level) => this.setThinkingLevel(level),
			},
			{
				getUserMessageSessionGeneration: () => this.userMessageSessionGeneration,
				getModel: () => this.model,
				getScopedModels: () => this._scopedModels,
				isIdle: () => this.isIdle,
				isSettling: () => this.isSettling,
				isPromptPending: () => this.isPromptPending,
				// Fence acquisition must not inherit lifecycle admission authority.
				fenceInputs: async () => ({
					release: await this._inputFenceScope.exit(() => {
						this._shutdownCancellation.signal.throwIfAborted();
						this._assertInputsOpen();
						this._assertInputsDrained();
						return this.fenceInputs();
					}),
				}),
				getInputState: () => ({
					inputsFenced: this.inputsFenced,
					inputAdmissionCount: this.inputAdmissionCount,
					queued: this.agent.getQueuedMessages().length,
					drained: this._inputsDrained,
				}),
				isProjectTrusted: () => this.settingsManager.isProjectTrusted(),
				getSignal: () => this.agent.signal,
				abort: () => {
					// Abort the active preflight, not its input admission: the latter still has
					// to return the unsent occurrence to the queue before reporting cancellation.
					const admission = this._inputAdmissionScope.getStore();
					if (
						this._compactionHookScope.getStore() &&
						this._autoCompactionAbortController &&
						admission &&
						this._inputAdmissions.has(admission)
					) {
						this.abortCompaction();
						return;
					}
					if (this._extensionAbortHandler) {
						this._extensionAbortHandler();
						return;
					}
					void this.abort();
				},
				// Durable recovered inputs stay visible in UI counts, but are not pending live work.
				hasPendingMessages: () => this.pendingMessageCount > this.recoveredInputCount,
				shutdown: () => {
					this._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.systemPrompt,
				getSystemPromptOptions: () => this._currentBaseSystemPromptOptions(),
				executeTool: (callerId, name, args, options) => this._executeNestedToolCall(callerId, name, args, options),
				getCallableTools: () => this._getCallableTools(),
			},
			{
				registerProvider: (name, config) => {
					this._modelRuntime.registerProvider(name, config);
					this._refreshCurrentModelFromRegistry();
				},
				registerNativeProvider: (provider) => {
					this._modelRuntime.registerNativeProvider(provider);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this._modelRuntime.unregisterProvider(name);
					this._refreshCurrentModelFromRegistry();
				},
				registerVirtualModel: (definition) => {
					this._modelRuntime.registerVirtualModel(definition);
					this._refreshCurrentModelFromRegistry();
				},
				unregisterVirtualModel: (provider, id) => {
					this._modelRuntime.unregisterVirtualModel(provider, id);
					this._refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	private _refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Tools that were already activated on registration. A tool whose exposure changes to
		// `direct` or `model-only` (for example from `hidden`) is activated like a new tool.
		const previousActivatedOnRegistration = new Set(
			[...this._toolRegistry.keys()].filter((name) => this._isActivatedOnRegistration(name)),
		);
		const previousActiveToolNames = this.getActiveToolNames();
		const allowedTools = this._allowedTools;

		const registeredTools = this._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => this._isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this._baseToolDefinitions.entries())
				.filter(([name]) => this._isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${name}`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this._toolDefinitions = definitionRegistry;
		this._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this._normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this._normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this._baseToolDefinitions.values())
				.filter((definition) => this._isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`${BUILTIN_PATH_PREFIX}${definition.name}`, {
						source: "builtin",
					}),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			toolRegistry.set(tool.name, tool);
		}
		this._toolRegistry = toolRegistry;

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => this._isAllowedTool(name));

		if (allowedTools) {
			for (const toolName of this._toolRegistry.keys()) {
				// Naming or matching a tool activates it even when it is not active by default. MCP tools
				// kept registered without being named stay inactive.
				if (allowedTools(toolName) && this._isDeclarable(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools) {
			for (const tool of wrappedExtensionTools) {
				if (this._isActivatedOnRegistration(tool.name)) nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this._toolRegistry.keys()) {
				if (!previousActivatedOnRegistration.has(toolName) && this._isActivatedOnRegistration(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}
		// Pending tools that are registered now become active.
		nextActiveToolNames.push(...this._pendingToolNames);

		this._setActiveTools([...new Set(nextActiveToolNames)]);
	}

	/** Whether activating the tool declares it to the model. */
	private _isDeclarable(name: string): boolean {
		const exposure = this._getToolExposure(name);
		return exposure === "direct" || exposure === "model-only";
	}

	/** Whether registering the tool activates it, which declares it to the model. */
	private _isActivatedOnRegistration(name: string): boolean {
		return this._isDeclarable(name) && this._toolDefinitions.get(name)?.definition.defaultActive !== false;
	}

	private _buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		const autoResizeImages = this.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const baseToolDefinitions = this.#ordinaryOwner
			? createOrdinaryToolDefinitions(this.#ordinaryOwner, autoResizeImages)
			: this._baseToolsOverride
				? Object.fromEntries(
						Object.entries(this._baseToolsOverride).map(([name, tool]) => [
							name,
							createToolDefinitionFromAgentTool(tool),
						]),
					)
				: createAllToolDefinitions(this._cwd, {
						read: { autoResizeImages },
						bash: { commandPrefix: shellCommandPrefix, shellPath },
					});

		this._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this._resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this._cwd,
			this.sessionManager,
			new ModelRegistry(this._modelRuntime),
			this._shutdownCancellation.signal,
		);
		if (this._extensionRunnerRef) {
			this._extensionRunnerRef.current = this._extensionRunner;
		}
		this._bindExtensionCore(this._extensionRunner);
		this._applyExtensionBindings(this._extensionRunner);

		const defaultActiveToolNames = this._baseToolsOverride
			? Object.keys(this._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this._refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(options?: { beforeSessionStart?: () => void | Promise<void> }): Promise<void> {
		if (this.#ordinaryOwner) throw new Error("OWNER_FRESH_ALLOCATION_REQUIRED: reload requires separate receiving");
		// Receipt ingress can be revoked synchronously during dispatch or while queued (#5533).
		// Never invalidate an executing tool's context, even for such a reload (#9221).
		if (
			this.isStreaming &&
			(this.agent.state.pendingToolCalls.size > 0 ||
				![...this._pendingUserMessageSubmissions].some((submission) => submission.ingress))
		) {
			throw new Error("Wait for the current response to finish before reloading.");
		}
		if (this.isCompacting) {
			throw new Error("Wait for compaction to finish before reloading.");
		}
		// Fence receipt ingress before hooks can yield: rotate the generation, cancel held admissions
		// and undelivered ingress follow-ups. Ordinary/custom queues survive. Refuse new ingress until
		// the new runtime is built; a failed reload stays closed until a later reload succeeds.
		this._userMessageIngress.suspend();
		const suspension = { held: true };
		try {
			this._cancelIngressQueuedMessages();
			await this._reloadRuntime(suspension, options);
		} catch (error) {
			// Neither the old nor a partially bound runtime may admit ingress. A retry may recover.
			this._userMessageIngress.setRuntimeAvailable(false);
			this._extensionRunner.invalidate();
			this._invalidateUserMessageIngress("session_changed");
			throw error;
		} finally {
			if (suspension.held) this._userMessageIngress.resume();
		}
	}

	private async _reloadRuntime(
		suspension: { held: boolean },
		options?: { beforeSessionStart?: () => void | Promise<void> },
	): Promise<void> {
		const oldRunner = this._extensionRunner;
		const previousFlagValues = oldRunner.getFlagValues();
		const rejection = new InputAdmissionError(
			"INPUT_ADMISSION_ABORTED",
			"user message was not persisted before reload",
		);
		// End existing receipts before shutdown hooks can yield. Input stays recoverable.
		this._rejectPendingUserMessageSubmissions(rejection);
		await emitSessionShutdownEvent(oldRunner, { type: "session_shutdown", reason: "reload" });
		// Shutdown hooks can submit more input; none may outlive its originating runtime.
		this._rejectPendingUserMessageSubmissions(rejection);
		oldRunner.invalidate();
		const getDefaultTools = () =>
			this._usesDefaultTools
				? applyToolModifiers(
						this.settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES,
						this._defaultToolModifiers,
					)
				: [];
		const previousDefaultTools = new Set(getDefaultTools());
		await this.settingsManager.reload();
		this.syncQueueModesFromSettings();
		resetApiProviders();
		await this._resourceLoader.reload();
		// Late loader completion cannot reopen a disposed or shut-down session.
		this._shutdownCancellation.signal.throwIfAborted();
		this._userMessageIngress.assertOpen();
		// A concurrent reload may have installed a runner while this loader was awaiting.
		this._extensionRunner.invalidate();
		// Activate tools newly added to defaultTools. Removed ones stay active, and tools disabled
		// during the session stay disabled unless the setting newly adds them.
		const addedDefaultTools = getDefaultTools().filter((name) => !previousDefaultTools.has(name));
		// Tools the new extensions register later, such as MCP tools, are pending until then.
		for (const name of this.getActiveToolNames()) this._pendingToolNames.add(name);
		this._restoredToolNames = new Set(this.getActiveToolNames());
		this._buildRuntime({
			activeToolNames: [...this.getActiveToolNames(), ...addedDefaultTools],
			flagValues: previousFlagValues,
			includeAllExtensionTools: true,
		});
		// Admit ingress from session_start onward, releasing only this reload's suspension.
		this._userMessageIngress.setRuntimeAvailable(true);
		suspension.held = false;
		this._userMessageIngress.resume();

		if (this._extensionsBound) {
			await options?.beforeSessionStart?.();
			await this._extensionRunner.emit({ type: "session_start", reason: "reload" });
			this._extensionRunner.reportUnhandledMcpServers();
			await this.extendResourcesFromExtensions("reload");
		}
	}

	// =========================================================================
	// Auto-Retry
	// =========================================================================

	/** A reopen or branch move is not a new user prompt; rebuild the shared cap from raw retry records. */
	private _restoreMidOutputRetryCount(): void {
		this._anthropicFallbackPromptRetryCount = 0;
		for (const entry of [...this.sessionManager.getBranch()].reverse()) {
			if (entry.type === "message" && entry.message.role === "user") break;
			if (
				entry.type === "custom" &&
				(entry.customType === "anthropic_fallback_retry" || entry.customType === "midstream_overload_retry")
			) {
				this._anthropicFallbackPromptRetryCount++;
			}
		}
	}

	/** The new allowance requires observed output; the exact Codex disconnect keeps its existing policy. */
	private _isMidstreamOverloadRetry(message: AssistantMessage): boolean {
		return (
			isRetryableMidstreamOverload(message) &&
			!isRetryableCodexStreamDisconnect(message) &&
			(this._assistantOutputObserved || hasAssistantOutput(message)) &&
			!isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)
		);
	}

	/**
	 * Check if an error is retryable (overloaded, rate limit, server errors).
	 * Context overflow errors are NOT retryable (handled by compaction instead).
	 */
	private _isRetryableError(message: AssistantMessage): boolean {
		// A mid-output replay is one-shot even if it fails with a different transient error.
		if (this._anthropicFallbackRetryUsed || this._midstreamOverloadRetryUsed) return false;
		if (this._isMidstreamOverloadRetry(message)) {
			return (
				!this._assistantToolExecutionStarted &&
				this._anthropicFallbackPromptRetryCount < ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT
			);
		}
		// smarty-dev#2890: the owned marker permits partial output, but never started effects or
		// ordinary/model-fallback retries after the one-shot allowance has been consumed.
		if (isRetryableAnthropicMidOutputFallback(message)) {
			return (
				!this._assistantToolExecutionStarted &&
				this._anthropicFallbackPromptRetryCount < ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT
			);
		}
		// smarty-dev#11900: discard this exact partial response once, but never replay executed tools.
		// Return directly when its allowance is spent so ordinary retries and fallback cannot take over.
		if (isRetryableCodexStreamDisconnect(message)) {
			return !this._assistantToolExecutionStarted && !this._codexStreamDisconnectRetryUsed;
		}
		// Never restart a request once output or a tool call has been streamed, except reasoning-only
		// output on a premature close (smarty-dev#6730). The classifier below checks the message itself.
		// The stream observation also covers a terminal message whose streamed content the provider dropped.
		const observed = this._assistantStreamObserved;
		if (observed.answer || (this._assistantOutputObserved && !isPrematureStreamError(message))) return false;
		// Context overflow is handled by compaction, not retry.
		if (isContextOverflow(message, (this._modelForMessage(message) ?? this.model)?.contextWindow ?? 0)) return false;
		return isRetryableAssistantError(message, observed);
	}

	/**
	 * Retry notifications shared by compaction and branch summaries. Their policies
	 * are separate: compaction has an operation-wide retry allowance, while branch
	 * summaries retain settings.retry. `source` selects the TUI indicator.
	 */
	private _summarizationRetryCallbacks(
		source: { source: "branchSummary" } | { source: "compaction"; reason: "manual" | "threshold" | "overflow" },
	): RetryCallbacks {
		let retrying = false;
		return {
			onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
				retrying = true;
				this._emit({
					type: "summarization_retry_scheduled",
					attempt,
					maxAttempts,
					delayMs,
					errorMessage,
				});
			},
			onRetryAttemptStart: () => {
				this._emit({
					type: "summarization_retry_attempt_start",
					...source,
				});
			},
			onRetryFinished: () => {
				if (!retrying) return;
				retrying = false;
				this._emit({ type: "summarization_retry_finished" });
			},
		};
	}

	private _finishCancelledRetry(): void {
		if (this._retryAttempt === 0 && !this._retryFallbackInFlight) return;
		const attempt = this._retryAttempt;
		this._retryAttempt = 0;
		this._retryFallbackInFlight = false;
		this._emit({
			type: "auto_retry_end",
			success: false,
			attempt,
			finalError: "Retry cancelled",
		});
	}

	/**
	 * Prepare a retryable error for continuation with exponential backoff.
	 * @returns true if the caller should continue the agent, false otherwise
	 */
	private async _prepareRetry(message: AssistantMessage): Promise<boolean> {
		const settings = this._getRetrySettings(message);
		if (
			!settings.enabled ||
			this._retryFallbackInFlight ||
			this._anthropicFallbackRetryUsed ||
			this._midstreamOverloadRetryUsed
		) {
			return false;
		}

		if (isRetryableAnthropicMidOutputFallback(message)) {
			if (
				settings.maxRetries <= 0 ||
				this._assistantToolExecutionStarted ||
				this._anthropicFallbackPromptRetryCount >= ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT
			) {
				return false;
			}
			this._anthropicFallbackRetryUsed = true;
			this._anthropicFallbackPromptRetryCount++;
			this._retryAttempt++;
			const entryId = this.sessionManager.appendCustomEntry("anthropic_fallback_retry", {
				requestedProvider: message.provider,
				requestedModel: message.model,
				attempt: this._retryAttempt,
				retries: this._anthropicFallbackPromptRetryCount,
			});
			const entry = this.sessionManager.getEntry(entryId);
			if (entry) this._emit({ type: "entry_appended", entry });
			return this._waitAndRetry(message, retryDelayMs(settings, 1), this._retryAttempt);
		}

		if (this._isMidstreamOverloadRetry(message)) {
			if (
				settings.maxRetries <= 0 ||
				this._assistantToolExecutionStarted ||
				this._anthropicFallbackPromptRetryCount >= ANTHROPIC_FALLBACK_PROMPT_RETRY_LIMIT
			) {
				return false;
			}
			this._midstreamOverloadRetryUsed = true;
			this._anthropicFallbackPromptRetryCount++;
			this._retryAttempt++;
			const entryId = this.sessionManager.appendCustomEntry("midstream_overload_retry", {
				requestedProvider: message.provider,
				requestedModel: message.model,
				attempt: this._retryAttempt,
				retries: this._anthropicFallbackPromptRetryCount,
				reason: "midstream_overload",
			});
			const entry = this.sessionManager.getEntry(entryId);
			if (entry) this._emit({ type: "entry_appended", entry });
			return this._waitAndRetry(message, retryDelayMs(settings, 1), this._retryAttempt);
		}

		if (isRetryableCodexStreamDisconnect(message)) {
			if (settings.maxRetries <= 0 || this._assistantToolExecutionStarted || this._codexStreamDisconnectRetryUsed) {
				return false;
			}
			this._codexStreamDisconnectRetryUsed = true;
			this._retryAttempt++;
			return this._waitAndRetry(message, retryDelayMs(settings, 1), this._retryAttempt);
		}

		this._retryAttempt++;

		if (this._retryAttempt > settings.maxRetries) {
			// Preserve the completed attempt count so post-run handling can emit the final failure.
			this._retryAttempt--;
			try {
				return await this._prepareRetryFallback(message);
			} catch (error) {
				this._emit({
					type: "auto_retry_end",
					success: false,
					attempt: this._retryAttempt,
					finalError: error instanceof Error ? error.message : String(error),
				});
				this._retryAttempt = 0;
				throw error;
			}
		}

		return this._waitAndRetry(message, retryDelayMs(settings, this._retryAttempt), settings.maxRetries);
	}

	private _getRetrySettings(message: AssistantMessage): RetryPolicy {
		const settings = this.settingsManager.getRetrySettings();
		// A dropped stream gets at most two retries, even with a larger ordinary retry budget.
		return isPrematureStreamError(message) ? { ...settings, maxRetries: Math.min(2, settings.maxRetries) } : settings;
	}

	private _getRetryFallbackModel(): Model<string> | undefined {
		const reference = this.settingsManager.getRetryFallbackModel();
		// Sealed owner runtimes authorize one provider identity; alternates require fresh receiving.
		if (!reference || this._retryFallbackUsed || this.#ordinaryOwner) return undefined;
		const slash = reference.indexOf("/");
		if (slash <= 0) return undefined;
		const model = this._modelRuntime.getModel(reference.slice(0, slash), reference.slice(slash + 1));
		if (!model || modelsAreEqual(model, this.model) || !this._modelRuntime.hasConfiguredAuth(model.provider))
			return undefined;
		return model;
	}

	private async _prepareRetryFallback(message: AssistantMessage): Promise<boolean> {
		if (this.#ordinaryOwner && this.settingsManager.getRetryFallbackModel()) {
			throw new Error(
				"Retry fallback refused: owned runtime pins provider identity; a fresh owner allocation is required.",
			);
		}
		const model = this._getRetryFallbackModel();
		const previousModel = this.model;
		if (!model || !previousModel || this._agentRunAbortRequested) return false;
		const event = {
			type: "auto_retry_fallback",
			fromModel: `${previousModel.provider}/${previousModel.id}`,
			toModel: `${model.provider}/${model.id}`,
			attempt: this._retryAttempt,
			errorMessage: message.errorMessage || "Unknown error",
		} as const;
		// Reuse context admission and thinking-level clamping, but do not change global defaults
		// or drain queued input during this post-run recovery. Oversized targets are refused.
		await this._compactForModelSwitch(model, () => {
			if (this._agentRunAbortRequested) return;
			this._omitRecoveryAttempt(message);
			this.agent.state.model = model;
			this.sessionManager.appendModelChange(model.provider, model.id);
			this.setThinkingLevel(this._getThinkingLevelForModelSwitch(model));
			this._retryFallbackUsed = true;
			this._retryFallbackInFlight = true;
			const entryId = this.sessionManager.appendCustomEntry(event.type, event);
			const entry = this.sessionManager.getEntry(entryId);
			if (entry) this._emit({ type: "entry_appended", entry });
			this._emit(event);
		});
		if (!this._retryFallbackUsed) return false;
		await this._emitModelSelect(model, previousModel, "set");
		// Retain the count for this episode's terminal notice, not as a later-request retry bound.
		return !this._agentRunAbortRequested;
	}

	/**
	 * Announce the retry, omit the failed attempt from model context and wait (abortable).
	 * @returns true if the caller should continue the agent, false if the wait was cancelled
	 */
	private async _waitAndRetry(
		message: AssistantMessage,
		delayMs: number,
		maxAttempts: number,
		waitMessage?: string,
	): Promise<boolean> {
		this._emit({
			type: "auto_retry_start",
			attempt: this._retryAttempt,
			maxAttempts,
			delayMs,
			errorMessage: message.errorMessage || "Unknown error",
			...(waitMessage !== undefined ? { waitMessage } : {}),
		});

		// Keep the failed attempt in raw history while durably omitting it from model projection.
		this._omitRecoveryAttempt(message);

		// Wait with exponential backoff (abortable)
		this._retryAbortController = new AbortController();
		this.#auditState("retry_wait_start", this._retryAttempt);
		try {
			await sleep(delayMs, this._retryAbortController.signal);
		} catch {
			// Aborted during sleep - emit end event so UI can clean up
			this._finishCancelledRetry();
			return false;
		} finally {
			this._retryAbortController = undefined;
			this.#auditState("retry_wait_settled", this._retryAttempt);
		}

		return true;
	}

	/**
	 * Cancel in-progress retry.
	 */
	abortRetry(): void {
		this._retryAbortController?.abort();
	}

	/** Whether auto-retry is currently in progress */
	get isRetrying(): boolean {
		return this._retryAbortController !== undefined;
	}

	/** Whether auto-retry is enabled */
	get autoRetryEnabled(): boolean {
		return this.settingsManager.getRetryEnabled();
	}

	/**
	 * Toggle auto-retry setting.
	 */
	setAutoRetryEnabled(enabled: boolean): void {
		this.settingsManager.setRetryEnabled(enabled);
	}

	// =========================================================================
	// Bash Execution
	// =========================================================================

	/**
	 * Execute a bash command.
	 * Adds result to agent context and session.
	 * @param command The bash command to execute
	 * @param onChunk Optional streaming callback for output
	 * @param options.excludeFromContext If true, command output won't be sent to LLM (!! prefix)
	 * @param options.id Optional identifier included in bash execution update events
	 * @param options.operations Custom BashOperations for remote execution
	 */
	async executeBash(
		command: string,
		onChunk?: (chunk: string) => void,
		options?: {
			excludeFromContext?: boolean;
			id?: string;
			operations?: BashOperations;
			/** @internal Revalidate the host command lifetime before persisting an async result. */
			beforeRecord?: () => void;
		},
	): Promise<BashResult> {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROCESS_SCOPE_REQUIRED");
		const inherited = this._inheritedCancellation();
		this._assertInputsOpen();
		this._shutdownCancellation.signal.throwIfAborted();
		const abortController = new AbortController();
		this._bashAbortControllers.add(abortController);
		// Later revocation kills the spawned command; recordBashResult rechecks before history append.
		const signal = inherited ? AbortSignal.any([abortController.signal, inherited]) : abortController.signal;

		// Apply command prefix if configured (e.g., "shopt -s expand_aliases" for alias support)
		const prefix = this.settingsManager.getShellCommandPrefix();
		const shellPath = this.settingsManager.getShellPath();
		const resolvedCommand = prefix ? `${prefix}\n${command}` : command;

		try {
			const result = await executeBashWithOperations(
				resolvedCommand,
				this.sessionManager.getCwd(),
				options?.operations ?? createLocalBashOperations({ shellPath }),
				{
					onChunk: (delta) => {
						onChunk?.(delta);
						this._emit({ type: "bash_execution_update", id: options?.id, delta });
					},
					signal,
				},
			);

			options?.beforeRecord?.();
			// Already-started work keeps its (possibly cancelled) receipt after in-flight revocation (#132 R1-S4).
			this._appendBashResult(command, result, options);
			return result;
		} finally {
			this._bashAbortControllers.delete(abortController);
		}
	}

	/**
	 * Record a bash execution result in session history.
	 * Used by executeBash and by extensions that handle bash execution themselves.
	 */
	recordBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		this._inheritedCancellation();
		this._appendBashResult(command, result, options);
	}

	private _appendBashResult(command: string, result: BashResult, options?: { excludeFromContext?: boolean }): void {
		if (this._inputsDisposed)
			throw new InputAdmissionError("INPUT_ADMISSION_DISPOSED", "bash result was not recorded");
		const bashMessage: BashExecutionMessage = {
			role: "bashExecution",
			command,
			output: result.output,
			exitCode: result.exitCode,
			cancelled: result.cancelled,
			truncated: result.truncated,
			fullOutputPath: result.fullOutputPath,
			fullOutputTruncation: result.fullOutputTruncation,
			...(result.fullOutputError === undefined ? {} : { fullOutputError: result.fullOutputError }),
			timestamp: Date.now(),
			excludeFromContext: options?.excludeFromContext,
		};

		// If agent is streaming, defer adding to avoid breaking tool_use/tool_result ordering
		if (this.isStreaming) {
			// Queue for later - will be flushed on agent_end
			this._pendingBashMessages.push(bashMessage);
		} else {
			this.sessionManager.appendMessage(bashMessage);
			this._refreshFinalizedContext();
		}
	}

	/**
	 * Cancel running bash command.
	 */
	abortBash(): void {
		for (const abortController of [...this._bashAbortControllers]) {
			abortController.abort();
		}
	}

	/** Whether a bash command is currently running */
	get isBashRunning(): boolean {
		return this._bashAbortControllers.size > 0;
	}

	/** Whether there are pending bash messages waiting to be flushed */
	get hasPendingBashMessages(): boolean {
		return this._pendingBashMessages.length > 0;
	}

	/**
	 * Flush pending bash messages to agent state and session.
	 * Called after agent turn completes to maintain proper message ordering.
	 */
	private _flushPendingBashMessages(): void {
		if (this._pendingBashMessages.length === 0) return;

		for (const bashMessage of this._pendingBashMessages) {
			this.sessionManager.appendMessage(bashMessage);
		}
		this._pendingBashMessages = [];
		this._refreshFinalizedContext();
	}

	// =========================================================================
	// Session Management
	// =========================================================================

	/**
	 * Set a display name for the current session.
	 */
	setSessionName(name: string): void {
		this._inheritedCancellation();
		this.sessionManager.appendSessionInfo(name);
		const event = { type: "session_info_changed", name: this.sessionManager.getSessionName() } as const;
		this._emit(event);
		void this._extensionRunner.emit(event);
	}

	// =========================================================================
	// Tree Navigation
	// =========================================================================

	/**
	 * Navigate to a different node in the session tree.
	 * Unlike fork() which creates a new session file, this stays in the same file.
	 *
	 * @param targetId The entry ID to navigate to
	 * @param options.summarize Whether user wants to summarize abandoned branch
	 * @param options.customInstructions Custom instructions for summarizer
	 * @param options.replaceInstructions If true, customInstructions replaces the default prompt
	 * @param options.label Label to attach to the branch summary entry
	 * @returns Result with editorText (if user message) and cancelled status
	 */
	async navigateTree(
		targetId: string,
		options: { summarize?: boolean; customInstructions?: string; replaceInstructions?: boolean; label?: string } = {},
	): Promise<{ editorText?: string; cancelled: boolean; aborted?: boolean; summaryEntry?: BranchSummaryEntry }> {
		if (this.#ordinaryOwner) throw new Error("OWNER_FRESH_ALLOCATION_REQUIRED: tree requires separate receiving");
		const inherited = this._inheritedCancellation();
		if (this.isStreaming || this._promptPreflights.size > 0) {
			throw new Error("Wait for the current response to finish before navigating the session tree.");
		}
		if (this.isCompacting) {
			throw new Error(
				"Wait for the current compaction or tree navigation to finish before navigating the session tree.",
			);
		}

		const oldLeafId = this.sessionManager.getLeafId();
		const targetEntry = this.sessionManager.getEntry(targetId);
		if (!targetEntry) {
			throw new Error(`Entry ${targetId} not found`);
		}
		const { newLeafId, editorText } = resolveTreeNavigationTarget(targetEntry);

		// No-op only when the selected entry is the leaf and stays the leaf. A user or custom message at the
		// leaf moves it to the parent; one whose parent is the leaf still returns its text for the editor.
		if (targetId === oldLeafId && newLeafId === targetId) {
			return { cancelled: false };
		}

		// Model required for summarization
		if (options.summarize && !this.model) {
			throw new Error("No model available for summarization");
		}

		// Collect entries to summarize (from old leaf to the common ancestor with the new leaf). A selected
		// user or custom message leaves the context too, so it is summarized with the rest of the branch.
		const { entries: entriesToSummarize, commonAncestorId } = collectEntriesForBranchSummary(
			this.sessionManager,
			oldLeafId,
			newLeafId,
		);

		// Prepare event data - mutable so extensions can override
		let customInstructions = options.customInstructions;
		let replaceInstructions = options.replaceInstructions;
		let label = options.label;

		const preparation: TreePreparation = {
			targetId,
			oldLeafId,
			commonAncestorId,
			entriesToSummarize,
			userWantsSummary: options.summarize ?? false,
			customInstructions,
			replaceInstructions,
			label,
		};

		// Set up abort controller for summarization
		const abortController = new AbortController();
		this._branchSummaryAbortController = abortController;
		const navigationSignal = AbortSignal.any([
			abortController.signal,
			this._shutdownCancellation.signal,
			...(inherited ? [inherited] : []),
		]);
		// A signal in event data is not ancestry: install it so abandoned hook descendants stay revoked.
		const emitTreeHook = (event: Parameters<ExtensionRunner["emit"]>[0]) =>
			this._dispatchCancellationScope.run(navigationSignal, () =>
				this._extensionRunner.emit(event, navigationSignal),
			);

		try {
			let extensionSummary: { summary: string; details?: unknown; usage?: Usage } | undefined;
			let fromExtension = false;

			// Emit session_before_tree event
			if (this._extensionRunner.hasHandlers("session_before_tree")) {
				const result = (await emitTreeHook({
					type: "session_before_tree",
					preparation,
					signal: navigationSignal,
				})) as SessionBeforeTreeResult | undefined;

				if (result?.cancel) {
					return { cancelled: true };
				}

				if (result?.summary && options.summarize) {
					extensionSummary = result.summary;
					fromExtension = true;
				}

				// Allow extensions to override instructions and label
				if (result?.customInstructions !== undefined) {
					customInstructions = result.customInstructions;
				}
				if (result?.replaceInstructions !== undefined) {
					replaceInstructions = result.replaceInstructions;
				}
				if (result?.label !== undefined) {
					label = result.label;
				}
			}

			// Run default summarizer if needed
			let summaryText: string | undefined;
			let summaryDetails: unknown;
			let summaryUsage: Usage | undefined;
			if (options.summarize && entriesToSummarize.length > 0 && !extensionSummary) {
				const branchSummarySettings = this.settingsManager.getBranchSummarySettings();
				const result = await generateBranchSummary(entriesToSummarize, {
					...(await raceWithAbortSignal(
						this._getSummarizationRequestAuth(this.model!, navigationSignal),
						navigationSignal,
					)),
					signal: navigationSignal,
					customInstructions,
					replaceInstructions,
					reserveTokens: branchSummarySettings.reserveTokens,
					streamFn: this.agent.streamFunction,
					retry: this.settingsManager.getRetrySettings(),
					callbacks: this._summarizationRetryCallbacks({ source: "branchSummary" }),
				});
				if (result.aborted) {
					return { cancelled: true, aborted: true };
				}
				if (result.error) {
					throw new Error(result.error);
				}
				summaryText = result.summary;
				summaryUsage = result.usage;
				summaryDetails = {
					readFiles: result.readFiles || [],
					modifiedFiles: result.modifiedFiles || [],
				};
			} else if (extensionSummary) {
				summaryText = extensionSummary.summary;
				summaryDetails = extensionSummary.details;
				summaryUsage = extensionSummary.usage;
			}

			// Cancellation can release a held hook without authorizing its branch or label changes.
			navigationSignal.throwIfAborted();

			// Switch leaf (with or without summary)
			// Summary is attached at the navigation target position (newLeafId), not the old branch
			let summaryEntry: BranchSummaryEntry | undefined;
			if (summaryText) {
				// Create summary at target position (can be null for root)
				const summaryId = this.sessionManager.branchWithSummary(
					newLeafId,
					summaryText,
					summaryDetails,
					fromExtension,
					summaryUsage,
				);
				summaryEntry = this.sessionManager.getEntry(summaryId) as BranchSummaryEntry;

				// Attach label to the summary entry
				if (label) {
					this.sessionManager.appendLabelChange(summaryId, label);
				}
			} else if (newLeafId === null) {
				// No summary, navigating to root - reset leaf
				this.sessionManager.resetLeaf();
			} else {
				// No summary, navigating to non-root
				this.sessionManager.branch(newLeafId);
			}

			// The branch move is committed even if a later observer fails or is cancelled.
			// Rebuild local recovery without offering constructor-restored foreign drafts twice.
			this._indexUnsentInputs(false);

			// Attach label to target entry when not summarizing (no summary entry to label)
			if (label && !summaryText) {
				this.sessionManager.appendLabelChange(targetId, label);
			}

			// Update finalized context from the canonical session projection.
			this._refreshFinalizedContext();
			this._restoreToolsFromTranscript();
			this._restoreMidOutputRetryCount();

			// The selected context is installed; session_tree handlers may now prompt or navigate again.
			this._branchSummaryAbortController = undefined;
			this._treeObservers.add(abortController);
			// Navigation is already committed. Cancel its observer without claiming rollback.
			try {
				await emitTreeHook({
					type: "session_tree",
					newLeafId: this.sessionManager.getLeafId(),
					oldLeafId,
					summaryEntry,
					fromExtension: summaryText ? fromExtension : undefined,
				});
			} catch (cause) {
				if (!navigationSignal.aborted || cause !== navigationSignal.reason) throw cause;
			}

			// Emit to custom tools

			return { editorText, cancelled: false, summaryEntry };
		} catch (cause) {
			if (navigationSignal.aborted && cause === navigationSignal.reason) {
				return { cancelled: true, aborted: true };
			}
			throw cause;
		} finally {
			this._treeObservers.delete(abortController);
			// A navigation started from session_tree owns the controller now; do not clear it.
			if (this._branchSummaryAbortController === abortController) {
				this._branchSummaryAbortController = undefined;
			}
			this._resolveIdleWaitIfIdle();
		}
	}

	/**
	 * Get all user messages from session for fork selector.
	 */
	getUserMessagesForForking(): Array<{ entryId: string; text: string }> {
		const entries = this.sessionManager.getEntries();
		const result: Array<{ entryId: string; text: string }> = [];

		for (const entry of entries) {
			if (entry.type !== "message") continue;
			if (entry.message.role !== "user") continue;

			const text = contentText(entry.message.content, "");
			if (text) {
				result.push({ entryId: entry.id, text });
			}
		}

		return result;
	}

	/**
	 * Get session statistics. Aggregates over ALL session entries (including
	 * history that was compacted away), so token/cost totals reflect what was
	 * actually billed across the session.
	 */
	getSessionStats(): SessionStats {
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let totalMessages = 0;
		let toolCalls = 0;
		const usageTotals = createUsageTotals();

		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type === "usage") {
				addUsageToTotals(usageTotals, entry.usage);
			} else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
				addUsageToTotals(usageTotals, entry.usage);
			}
			if (entry.type !== "message") continue;
			totalMessages++;
			const message = entry.message;
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.usage) {
					addUsageToTotals(usageTotals, message.usage);
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				const assistantMsg = message as AssistantMessage;
				if (Array.isArray(assistantMsg.content)) {
					toolCalls += assistantMsg.content.filter((c) => c.type === "toolCall").length;
				}
				addUsageToTotals(usageTotals, assistantMsg.usage);
			}
		}

		return {
			sessionFile: this.sessionFile,
			sessionId: this.sessionId,
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages,
			tokens: {
				input: usageTotals.input,
				output: usageTotals.output,
				cacheRead: usageTotals.cacheRead,
				cacheWrite: usageTotals.cacheWrite,
				total: usageTotals.input + usageTotals.output + usageTotals.cacheRead + usageTotals.cacheWrite,
			},
			cost: usageTotals.cost,
			contextUsage: this.getContextUsage(),
		};
	}

	getContextUsage(): ContextUsage | undefined {
		const model = this._limitsModel();
		if (!model) return undefined;

		const contextWindow = model.contextWindow ?? 0;
		if (contextWindow <= 0) return undefined;

		// The footer calls this on every frame, and the computation walks the whole session.
		// The result depends only on the session state and the context window.
		const revision = this.sessionManager.revision();
		const cached = this.#contextUsageCache;
		if (cached?.revision === revision && cached.contextWindow === contextWindow) return { ...cached.usage };
		const usage = this.#computeContextUsage(contextWindow);
		this.#contextUsageCache = { revision, contextWindow, usage };
		return { ...usage };
	}

	#computeContextUsage(contextWindow: number): ContextUsage {
		// After compaction, the last assistant usage reflects pre-compaction context size.
		// We can only trust usage from an assistant that responded after the latest compaction.
		// If no such assistant exists, context token count is unknown until the next LLM response.
		const projection = this.sessionManager.buildSessionProjection();
		const branch = this.sessionManager.getBranch();
		const latestCompaction = getLatestCompactionEntry(branch);

		if (latestCompaction) {
			const projectedAssistants = new Set(
				projection.entries.flatMap((entry) =>
					entry.messages.some(
						(message) =>
							message.role === "assistant" &&
							message.stopReason !== "aborted" &&
							message.stopReason !== "error" &&
							calculateContextTokens(message.usage) > 0,
					)
						? [entry.sourceEntry.id]
						: [],
				),
			);
			const compactionIndex = branch.findIndex((entry) => entry.id === latestCompaction.id);
			const hasPostCompactionUsage = branch
				.slice(compactionIndex + 1)
				.some((entry) => projectedAssistants.has(entry.id));
			if (!hasPostCompactionUsage) return { tokens: null, contextWindow, percent: null };
		}

		const estimate = estimateProjectedContextTokens(projection, branch);
		const percent = (estimate.tokens / contextWindow) * 100;

		return {
			tokens: estimate.tokens,
			contextWindow,
			percent,
		};
	}

	/**
	 * Export session to HTML.
	 * @param outputPath Optional output path (defaults to session directory)
	 * @param options Optional export presentation settings
	 * @returns Path to exported file
	 */
	async exportToHtml(outputPath?: string, options: { themeName?: string } = {}): Promise<string> {
		if (this.#ordinaryOwner) throw new Error("OWNER_EXPORT_SCOPE_REQUIRED");
		const themeName = [options.themeName, this.settingsManager.getTheme()].find(
			(candidate) => candidate !== undefined && getThemeByName(candidate) !== undefined,
		);

		// Create tool renderer if we have an extension runner (for custom tool HTML rendering)
		const toolRenderer: ToolHtmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name) =>
				this._extensionRunner.resolveToolRenderers(name, () => this.getToolDefinition(name)),
			theme,
			cwd: this.sessionManager.getCwd(),
		});

		return await exportSessionToHtml(this.sessionManager, this.state, {
			outputPath,
			themeName,
			toolRenderer,
		});
	}

	/**
	 * Export the current session branch to a JSONL file.
	 * Writes the session header followed by all entries on the current branch path.
	 * @param outputPath Target file path. If omitted, generates a timestamped file in cwd.
	 * @returns The resolved output file path.
	 */
	exportToJsonl(outputPath?: string): string {
		if (this.#ordinaryOwner) throw new Error("OWNER_EXPORT_SCOPE_REQUIRED");
		return exportSessionToJsonl(this.sessionManager, outputPath);
	}

	/**
	 * Ask the current model to describe what went wrong in this session for a bug report.
	 * Used when the user declines to share the transcript itself.
	 */
	async summarizeForBugReport(options: { hint?: string; signal: AbortSignal }): Promise<string> {
		// A revoked descendant cannot start an auxiliary provider request (PR #117 R6-3).
		const inherited = this._inheritedCancellation();
		this._disposalCancellation.signal.throwIfAborted();
		const signal = AbortSignal.any(
			[options.signal, this._shutdownCancellation.signal, this._disposalCancellation.signal, inherited].filter(
				(item): item is AbortSignal => item !== undefined,
			),
		);
		signal.throwIfAborted();
		const model = this.model;
		if (!model) {
			throw new Error("No model selected");
		}
		const auth = await raceWithAbortSignal(this._getSummarizationRequestAuth(model, signal), signal);
		signal.throwIfAborted();
		return generateBugReportSummary({
			...auth,
			messages: this.messages,
			hint: options.hint,
			signal,
			streamFn: this.agent.streamFunction,
			retry: this.settingsManager.getRetrySettings(),
			sessionId: this.sessionId,
		});
	}

	// =========================================================================
	// Utilities
	// =========================================================================

	/**
	 * Get text content of the last assistant reply.
	 * Useful for /copy command.
	 * @returns Text content, or undefined if no assistant message exists or the last reply has no text
	 */
	getLastAssistantText(): string | undefined {
		const lastAssistant = this.messages
			.slice()
			.reverse()
			.find((m) => {
				if (m.role !== "assistant") return false;
				const msg = m as AssistantMessage;
				// Skip messages without text from a turn that did not end normally: aborted, failed or only
				// calling tools (#12119). A reply that ended normally stays the last reply even without text.
				if (msg.stopReason !== "stop" && !msg.content.some((c) => c.type === "text" && c.text.trim())) return false;
				return true;
			});

		if (!lastAssistant) return undefined;

		let text = "";
		for (const content of (lastAssistant as AssistantMessage).content) {
			if (content.type === "text") {
				text += content.text;
			}
		}

		return text.trim() || undefined;
	}

	// =========================================================================
	// Extension System
	// =========================================================================

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.sendCustomMessage(message, options);
		context.sendUserMessage = bindExtensionMetadataSender(this.sendUserMessage.bind(this));
		return context;
	}

	/**
	 * Check if extensions have handlers for a specific event type.
	 */
	hasExtensionHandlers(eventType: string): boolean {
		return this._extensionRunner.hasHandlers(eventType);
	}

	/**
	 * Get the extension runner (for setting UI context and error handlers).
	 */
	get extensionRunner(): ExtensionRunner {
		return this._extensionRunner;
	}
}

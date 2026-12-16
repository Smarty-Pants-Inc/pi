# Compaction Reference

This reference describes automatic compaction, branch summarization, persisted entries, and extension hooks. For the user workflow, see [Sessions and Context](sessions.md#manage-conversation-context).

**Source files** ([pi](https://github.com/earendil-works/pi)):
- [`packages/coding-agent/src/core/compaction/compaction.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) - Auto-compaction logic
- [`packages/coding-agent/src/core/compaction/branch-summarization.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts) - Branch summarization
- [`packages/coding-agent/src/core/compaction/utils.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/utils.ts) - Shared utilities (file tracking, serialization)
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts) - Entry types (`CompactionEntry`, `BranchSummaryEntry`)
- [`packages/coding-agent/src/core/extensions/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts) - Extension event types

For TypeScript definitions in your project, inspect `node_modules/@earendil-works/pi-coding-agent/dist/`.

## Overview

Pi has two summarization mechanisms:

| Mechanism | Trigger | Purpose |
|-----------|---------|---------|
| Compaction | Context exceeds threshold, or `/compact` | Summarize old messages to free up context |
| Branch summarization | `/tree` navigation | Preserve context when switching branches |

Both use closely related structured formats and track file operations cumulatively. Summarization requests disable prompt-cache writes because these one-off prompts are unlikely to be reused.

## Compaction

### When It Triggers

Auto-compaction triggers when:

```
contextTokens > contextWindow - reserveTokens
```

By default, `reserveTokens` is 16384 tokens (configurable in `~/.pi/agent/settings.json` or `<project-dir>/.pi/settings.json`). It only decides when compaction starts. Summary requests use the model's output limit, reduced when needed so input and output fit the context window.

During a multi-turn agent run, Pi checks the canonical projected context after tools finish and their results are appended, before starting the next assistant response. If the threshold is crossed, Pi compacts during `prepareNextTurn`, then performs the existing catch-up steering poll before `turn_start`. It skips this between-turn check when the completed tool batch terminates the run and no queued message requires another response. Pi also checks before a new user prompt and performs final-attempt overflow recovery after the low-level run ends.

A provider context-overflow error or an early final `stopReason: "length"` can select one compact-and-retry recovery attempt. Length responses with tool calls retain their synthetic failed tool results and follow the ordinary tool/queue scheduler rather than forcing the run to end.

You can also trigger manually with `/compact [instructions]`, where optional instructions focus the summary.

### How It Works

1. **Find cut point**: Walk backwards through the finalized session projection, accumulating token estimates until `keepRecentTokens` (default 20k, configurable in `~/.pi/agent/settings.json` or `<project-dir>/.pi/settings.json`) is reached
2. **Extract messages**: Collect projected messages from the previous kept boundary (or session start) up to the cut point
3. **Generate summary**: Call LLM to summarize with structured format, passing the previous summary as iterative context when present
4. **Append entry**: Save `CompactionEntry` with summary and `firstKeptEntryId`
5. **Rebuilds context**: Session rebuilds the context for the next request, using summary + messages from `firstKeptEntryId` onwards

```
Before compaction:

  entry:  0     1     2     3      4     5     6      7      8     9
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┘
                └────────┬───────┘ └──────────────┬──────────────┘
               messagesToSummarize            kept messages
                                   ↑
                          firstKeptEntryId (entry 4)

After compaction (new entry appended):

  entry:  0     1     2     3      4     5     6      7      8     9     10
        ┌─────┬─────┬─────┬──────┬─────┬─────┬──────┬──────┬─────┬─────┬─────┐
        │ hdr │ usr │ ass │ tool │ usr │ ass │ tool │ tool │ ass │ tool│ cmp │
        └─────┴─────┴─────┴──────┴─────┴─────┴──────┴──────┴─────┴─────┴─────┘
               └──────────┬──────┘ └──────────────────────┬───────────────────┘
                 not sent to LLM                    sent to LLM
                                                         ↑
                                              starts from firstKeptEntryId

What the LLM sees:

  ┌────────┬─────────┬─────┬─────┬──────┬──────┬─────┬──────┐
  │ system │ summary │ usr │ ass │ tool │ tool │ ass │ tool │
  └────────┴─────────┴─────┴─────┴──────┴──────┴─────┴──────┘
       ↑         ↑      └─────────────────┬────────────────┘
    prompt   from cmp          messages from firstKeptEntryId
```

On repeated compactions, the summarized span starts at the previous compaction's kept boundary (`firstKeptEntryId`), not at the compaction entry itself, falling back to the entry after the previous compaction if that kept entry cannot be found in the path. A retain-none compaction records its own ID as `firstKeptEntryId`; repeated compaction starts after that entry. This preserves messages that survived the earlier compaction by including them in the next summarization pass as well. Pi also recalculates `tokensBefore` from the rebuilt, context-edited session projection before writing the new `CompactionEntry`, so the token count reflects the actual pre-compaction context being replaced. Omitted raw entries remain stored but do not affect cut selection, summaries, checkpoints, or token estimates.

### Oversized Tool Results

Before planning native manual or automatic compaction, Pi caps the serialized non-image content of individual projected tool results at `contextWindow` UTF-8 bytes. Oversized non-image content is replaced with a short `context_edit` stub, preserving image blocks exactly. This is a quarter-window byte budget using the four-bytes-per-token estimate, not exact model tokenization. Image base64 bytes do not count toward this text budget; images retain the existing native token estimate. A fitting caption and image remain unchanged, with no edit. The stub records the projected non-image byte count and original session entry ID. The full raw result remains unchanged in the append-only JSONL and is still available after reopening the session.

On the existing context-overflow recovery attempt, Pi can also stub the largest eligible retained contribution of at least 1 KiB even if it is below the advertised cap: providers can reject input below their advertised limit. A length-only output stop does not authorize this below-cap replacement. This choice compares tool results with recovered accepted user inputs, so a small tool result cannot take precedence over a much larger accepted input. Smaller tool results remain unchanged unless they exceed the per-result cap. If repair makes the input fit and the short history needs no summary, Pi retries the original request without writing a compaction entry. This uses the same single recovery allowance; cancellation and repeated overflow still stop the run.

### Oversized Recovered Input

Recovered operator-exit input uses automatic batches of at most 16 occurrences and 256 KiB of serialized input. An individually larger input is a singleton batch; successful settlement automatically admits the next batch until no saved input remains. Cancellation, failed work, and native lifecycle/admission fences stop continuation without consuming ahead. See [Recover input saved on exit](sessions.md#recover-input-saved-on-exit).

If one recovered accepted user input alone exceeds the model window under Pi's existing token estimate, native compaction preparation appends a `context_edit` stub with its UTF-8 byte count and original message entry ID. Only the model-visible projection changes. The complete accepted input and its original outbox delivery link remain unchanged in the append-only journal, including after reopening. Ordinary user messages that were not recovered outbox deliveries are not subject to this repair. A recovered image is not proactively stubbed merely because its base64 representation exceeds the replay byte cap: proactive repair uses the whole-window token estimate, including the existing image estimate. The tool-result quarter-window cap above is unchanged.

If the provider actually reports a context overflow below its advertised window, the same one-shot recovery can repair the largest substantial eligible recovered user input or tool result. The original accepted message keeps its `unsentInputId` link; the appended stub names that raw message entry, and reopening preserves both the original content and the repaired model projection. A fitting accepted input that the provider accepts remains untouched.

This uses the existing compaction preparation, captured original-owned appender, and cancellation checks. It adds no retry allowance, recovery episode, or separate spill store. If no summary is needed after repair, the existing compact/retry path can use the repaired projection directly; cancellation or repeated overflow still stops the run.

### Overflow and Length Recovery Ordering

Recovery preserves the existing lifecycle and queue order. The completed attempt remains visible to `turn_end` and `agent_end`; post-run recovery then repairs persisted model context before a fresh retry:

```text
persist final assistant response
→ extension/public turn_end
→ extension/public agent_end
→ append context_edit omissions for the selected attempt
→ repair oversized projected tool results before planning
→ when a summary is needed: run session_before_compact and append compaction on success
→ start the retry as a fresh run
```

If recovery compaction fails or is cancelled, Pi keeps the omission edits, appends no compaction, and schedules no internal retry. Queued work stays queued, and the run settles without calling `agent_before_settle` to request further work. After successful recovery, later boundary hooks see the repaired projection. Raw transcript history, exports, billing totals, and history-search extensions can still inspect the omitted attempt.

### Split user-message spans

A user-message span starts with a user message and includes all turns until the next user message. Normally, compaction cuts at user-message boundaries.

When one user-message span exceeds `keepRecentTokens`, the cut point lands within that span at an assistant message. This is a split user-message span:

```
Split user-message span (one span exceeds budget):

  entry:  0     1     2      3     4      5      6     7      8
        ┌─────┬─────┬─────┬──────┬─────┬──────┬──────┬─────┬──────┐
        │ hdr │ usr │ ass │ tool │ ass │ tool │ tool │ ass │ tool │
        └─────┴─────┴─────┴──────┴─────┴──────┴──────┴─────┴──────┘
                ↑                                     ↑
         turnStartIndex = 1                  firstKeptEntryId = 7
                │                                     │
                └──── turnPrefixMessages (1-6) ───────┘
                                                      └── kept (7-8)

  isSplitTurn = true
  messagesToSummarize = []  (no earlier user-message spans)
  turnPrefixMessages = [usr, ass, tool, ass, tool, tool]
```

For split user-message spans, Pi generates two summaries and merges them:
1. **History summary**: Previous context (if any)
2. **User-message-span prefix summary**: The early part of the split user-message span

### Failures, Cancellation, and Deadline

Manual and automatic session compaction use a **300 s primary phase** by default, plus a 240 s fallback phase only when `compaction.fallbackModel` is set. Preparation hooks, authentication, history and turn-prefix summaries, retries, and retry backoff share the primary phase; finishing a request or starting a retry does not reset it. The configured phases together cannot exceed 540 s. Expiry reports a compaction failure; explicit cancellation reports an aborted compaction. Late summary results cannot append a checkpoint.

Built-in manual and automatic compaction allow **two transient retries shared across history and turn-prefix summaries**, in addition to each summary's initial call. A one-summary compaction therefore makes at most three attempts. A split compaction that needs both summaries starts with two initial calls and can use up to two additional retry calls across them. Retries use the existing classifier and exponential backoff per summary: two retries on one summary wait 2s then 4s, while one retry in each summary waits 2s for each. Failed partial text or thinking can be discarded and retried for tool-free summaries; failed partial summaries never become checkpoints. This does not permit ordinary assistant turns or tool-call output to replay. Non-retryable failures and cancellation are not retried. Ordinary agent and branch-summary requests still use `settings.retry`; changing that setting does not change compaction's allowance.

Compaction has **no fallback model by default**: a primary failure or primary deadline expiry ends the compaction and shows the primary's own error. No other model is asked.

When a person sets `compaction.fallbackModel`, an eligible retryable primary failure or primary deadline expiry allows **one fallback-model request for the entire operation**, with no fallback retry. For a split compaction, that request sees the original history, original turn prefix, and previous summary together. It does not repeat preparation or substitute a partial summary for the original input. The fallback budget includes its model/authentication setup. The selected main model and its model-change history do not change. Unknown, denied, or unauthenticated fallback models fail visibly; deterministic provider errors, incomplete length-capped summaries, and operator cancellation do not admit fallback.

Summary requests use the model's output limit through the provider layer, not a fixed checkpoint allowance. This applies to history, turn-prefix, fallback, and branch summaries. Existing `compaction.maxSummaryTokens` settings are accepted but ignored. Pi does not reject a completed checkpoint for exceeding an arbitrary summary-size estimate; incomplete length-capped provider responses still fail.

A failed threshold auto-compaction emits `compaction_end` with `errorMessage` and `session_compact_failed`, but does not by itself stop the turn: when the unchanged projected request is estimated to fit the selected model's context window, the assistant request proceeds and queued follow-ups continue. Ordinary preflight stops rather than sending a projection estimated over the window; routed requests are admitted against the actual converted context and use overflow recovery if needed. Failed overflow recovery ends the turn visibly. Aborted compaction remains terminal. A prompt waiting for a separate manual compaction still does not run after that compaction fails or is cancelled; its text and attachments remain in the existing steering queue, or the follow-up queue when requested. Likewise, when a new prompt's preflight projection is over the model's context window, failed or cancelled overflow compaction rejects `prompt()` and keeps the input queued. `preflightResult` receives `false`. Recover queued input before resubmitting it to avoid duplicates.

Interactive input queued during compaction is submitted by compaction itself only after a successful, non-aborted result. When compaction ran before a new prompt, that queued input joins the new prompt's run as steering or follow-up input instead of racing it. If the new prompt then fails before its run starts, the queued input starts its own run. Failure and cancellation do not submit it or restart compaction: its text and steering/follow-up modes stay unchanged until a later run starts, for example one started by an extension with `sendMessage({ triggerTurn: true })`, which takes the held input in its steering or follow-up mode. These queues are in memory, not durable storage; process loss can still lose them.

The phase deadlines abort requests and stop the native compaction phase waits. They are **not yet a whole-call wall-time guarantee**: manual entry first waits for the prior operation to abort, and external ownership joins, enclosing settlement/disposal, and already-dispatched failure notifications can outlive the phase. Timers also cannot preempt synchronous JavaScript. An extension or provider that ignores cancellation can continue remote work; late promises remain observed, but their results cannot restart compaction or append a checkpoint.

Print mode observes the existing terminal `compaction_end` event. A non-aborted failure exits nonzero even when the last ordinary assistant response succeeded or an extension caught the compaction error. Later print prompts are not submitted; existing `input_rejected` records return their text and attachments. JSON mode does not add a new terminal event type. Fabric's optional `fabric.session.compaction_failed` alarm is best-effort mesh publication, not a watchdog-delivery receipt; it does not start another compaction.

### Reading Compaction Failures from Session History

A [session JSONL](session-format.md) can contain these native `type: "custom"` entries; no extension or event subscription is required. They do not contribute to model context, move the compaction cut, or count as checkpoints.

| `customType` | `data` (version `1`) |
|---|---|
| `pi.compaction-outcome` | `reason`: `manual`, `threshold`, or `overflow`; `outcome`: `failed` or `aborted`; `observedAt`: Unix milliseconds when the attempt ended; `queued` and `held`: counts by `steer` and `followUp`. `queued` counts the native queues, including custom messages; `held` separately counts input in admission, preflight or model-switch holding paths. Both are transient snapshots, taken before failure notifications and any subsequent input retention. |
| `pi.compaction-queue` | `outcomeId`: the outcome entry's `id`; `phase`: `idle` or `clear`; `queued`: counts by `steer` and `followUp`; `pendingSince`: Unix milliseconds when the oldest still-observed occurrence was first seen pending at idle, or `null` when none remain. The entry's `timestamp` dates this observation. |

Follow the current branch and use its newest outcome and the last matching queue observation in append order. For example, an overflow failure can report zero native queued items, then the first `idle` observation can report three after the rejected trigger and its followers are retained. At the first idle boundary, Pi observes all occurrences still in the native queues, not messages already handed to the loop. Later idle observations for that outcome count only those same occurrences that remain. A new failed attempt gets its own observation even when counts match; it includes any newly pending occurrences while preserving the age of overlapping ones. `pendingSince` is a lower bound on queue age, not an enqueue time. It advances when the oldest observed items leave, becomes `null` when none remain, and starts fresh for new items without overlap or after session restart or branch change away from the outcome.

An empty `idle` observation ends the pending record but does not prove provider dispatch: native consumption and other removal can both empty a queue. A `clear` observation records an explicit `AgentSession.clearQueue()` at idle; it does not report delivery. Check live state before treating a nonzero observation as still pending. A timestamp alone cannot prove liveness, and unrelated enqueues and removals do not produce a general queue journal. Absent or unmatched observations mean unknown, not empty or stuck. This metadata does not persist or replay the queued input.

To avoid interfering with fitting work, Pi appends these records at idle, using the existing session writer. Process exit or a journal write failure can leave them missing. Successful compaction is represented by the existing `compaction` entry; a no-op, exhausted recovery without another attempt, or error after trying to append a checkpoint does not produce a failure record here. The separately fenced original-owner compaction continues to use its existing receipt. These records contain counts and categories only, not input, attachments or provider errors.

### Cut Point Rules

Valid cut points are:
- User messages
- Assistant messages
- BashExecution messages
- Custom messages (custom_message, branch_summary)

Never cut at tool results (they must stay with their tool call).

Preparation advances the kept boundary into a context-invisible suffix only when that suffix contains an omitted assistant attempt and no unomitted context-producing entries. Recovery `context_edit` omissions satisfy this rule; intrinsically context-invisible metadata may coexist with them. Metadata alone and newly appended custom messages do not move the cut. A replacement edit affecting the candidate input or summarized prefix also blocks advancement because the omitted assistant answered the pre-edit input; replacements of suffix entries that are ultimately omitted remain safe. This allows an over-budget recovered input to be summarized while retaining the edits that keep the abandoned attempt omitted, without making bookkeeping change whether new model input is preserved verbatim.

### CompactionEntry Structure

Defined in [`session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface CompactionEntry<T = unknown> {
  type: "compaction";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  usage?: Usage;       // LLM usage that generated the summary
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // implementation-specific data
}

// Default compaction uses this for details (from compaction.ts):
interface CompactionDetails {
  readFiles: string[];
  modifiedFiles: string[];
  durationMs?: number;           // Native summary operation, including auth/retries/fallback
  summaryChars?: number;         // Final summary UTF-16 length, including file-operation suffix
  summaryTokensEstimate?: number; // ceil(summaryChars / 4), not exact tokenizer count
}
```

Successful native compactions persist these measurements in the existing session JSONL entry's `details`. `durationMs` excludes preparation, checkpoint append, ownership settlement, and extension hooks. Provider `usage.output` remains separate: it can include thinking and multiple successful summary calls, so it is not final-summary length. Failed operations append no checkpoint or checkpoint metrics. These fields are recorded for every successful native compaction, not only the first 20.

Extensions can store any JSON-serializable data in `details`. The default compaction tracks file operations, but custom extension implementations can use their own structure. Generated and extension-provided summaries store their LLM `usage` when available so session totals include summarization work.

See [`prepareCompaction()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) and [`compact()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/compaction.ts) for the implementation. For direct programmatic summarization, `generateSummary()` returns the summary text and `generateSummaryWithUsage()` returns `{ text, usage }`.

## Branch Summarization

### When It Triggers

When you use `/tree` to navigate to a different branch, Pi offers to summarize the work you're leaving. This injects context from the left branch into the new branch.

### How It Works

1. **Find common ancestor**: Deepest node shared by old and new positions
2. **Collect entries**: Walk from old leaf back to common ancestor
3. **Prepare with budget**: Include messages up to token budget (newest first)
4. **Generate summary**: Call LLM with structured format
5. **Append entry**: Save `BranchSummaryEntry` at navigation point

```
Tree before navigation:

         ┌─ B ─ C ─ D (old leaf, being abandoned)
    A ───┤
         └─ E ─ F (target)

Common ancestor: A
Entries to summarize: B, C, D

After navigation with summary:

         ┌─ B ─ C ─ D
    A ───┤
         └─ E ─ F ─ [summary of B,C,D] (new leaf)
```

### Cumulative File Tracking

Default compaction and branch summarization track files cumulatively. Both extract file operations from tool calls in the messages being summarized. Compaction also carries file lists from the previous Pi-generated compaction. Branch summarization carries file lists from Pi-generated branch summaries in the entries it summarizes.

File tracking therefore accumulates across default compactions and nested default branch summaries. Pi does not automatically carry file lists from extension-generated summaries whose `fromHook` field is `true`; extensions manage their own `details` format.

### BranchSummaryEntry Structure

Defined in [`session-manager.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/session-manager.ts):

```typescript
interface BranchSummaryEntry<T = unknown> {
  type: "branch_summary";
  id: string;
  parentId: string | null;
  timestamp: string;
  summary: string;
  fromId: string;      // Entry we navigated from
  usage?: Usage;       // LLM usage that generated the summary
  fromHook?: boolean;  // true if provided by extension (legacy field name)
  details?: T;         // implementation-specific data
}

// Default branch summarization uses this for details (from branch-summarization.ts):
interface BranchSummaryDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
```

Same as compaction, extensions can store custom data in `details`.

See [`collectEntriesForBranchSummary()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts), [`prepareBranchEntries()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts), and [`generateBranchSummary()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/branch-summarization.ts) for the implementation.

## Summary Format

Both formats include Goal, Constraints & Preferences, Progress, Key Decisions, and Next Steps. Compaction summaries also include Critical Context. Branch summaries stop after Next Steps. Pi appends file lists to either format when relevant.

Compaction summaries use this format:

```markdown
## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Requirements mentioned by user]

## Progress
### Done
- [x] [Completed tasks]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [What should happen next]

## Critical Context
- [Data needed to continue]

<read-files>
path/to/file1.ts
path/to/file2.ts
</read-files>

<modified-files>
path/to/changed.ts
</modified-files>
```

### Message Serialization

Before summarization, messages are serialized to text via [`serializeConversation()`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/compaction/utils.ts):

```
[User]: What they said
[Assistant]: Response text
[Assistant tool calls]: read(path="foo.ts"); edit(path="bar.ts", ...)
[Tool result]: Output from tool
```

This prevents the model from treating it as a conversation to continue.

Thinking blocks are omitted. Providers return summaries of the real reasoning, and replayed thinking is often not part of the model's live context, so including it could make the summarization request larger than the context it summarizes.

Tool results are truncated to 2000 characters during serialization. Content beyond that limit is replaced with a marker indicating how many characters were truncated. This keeps summarization requests within reasonable token budgets, since tool results (especially from `read` and `bash`) are typically the largest contributors to context size.

## Custom Summarization via Extensions

Extensions can intercept and customize both compaction and branch summarization. See [`extensions/types.ts`](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts) for event type definitions.

### session_before_compact

Fired before auto-compaction or `/compact`. Can cancel or provide custom summary. See `SessionBeforeCompactEvent` and `CompactionPreparation` in the types file.

`branchEntries` is a frozen branch selection shared across handlers, with wrappers allocated only for entries a handler reads. Native ordinary JSON entries are owned and deeply frozen once at append/import, so snapshot wrappers share immutable resident data instead of serializing or retaining a second payload history. Cold fields remain lazy and are frozen when read; the single-line reader caches only JSONL records up to 64 KiB. Do not mutate history or rely on entry object identity. The event envelope and `preparation` remain separate per handler (including mutable file-operation sets), while the cancellation signal keeps its original identity.

Extension list reads (`getBranch()`, `getEntries()`, `buildContextEntries()`) reuse one current revision-keyed frozen selection per native view, including across idle garbage collections. Added array/wrapper metadata has a conservative 64 MiB byte-admission cap, not an entry-count cap; oversized selections are returned but not retained. Native replacement, rewrite and cold release invalidate the retained selection immediately. Requesting a list does not hydrate cold payloads. Exceptional in-memory non-JSON values and custom serializers retain their existing detached-on-access behavior, including inside mixed selections. `buildSessionProjection()` copies only finalized active context; non-user model-context messages stay mutable without aliasing immutable published JSON history; unedited user/keyboard-attested projections preserve their frozen stored-input semantics.

```typescript
pi.on("session_before_compact", async (event, ctx) => {
  const { preparation, branchEntries, customInstructions, reason, willRetry, signal } = event;

  // preparation.messagesToSummarize - messages to summarize
  // preparation.turnPrefixMessages - user-message-span prefix (if isSplitTurn)
  // preparation.previousSummary - previous compaction summary
  // preparation.fileOps - extracted file operations
  // preparation.tokensBefore - context tokens before compaction
  // preparation.firstKeptEntryId - where kept messages start
  // preparation.settings - effective settings after applying model overrides

  // branchEntries - all entries on current branch (for custom state)
  // reason - "manual" (/compact), "threshold", or "overflow"
  // willRetry - whether the aborted turn is retried after compaction (overflow recovery)
  // signal - AbortSignal (pass to LLM calls)

  // Cancel:
  return { cancel: true };

  // Custom summary:
  return {
    compaction: {
      summary: "Your summary...",
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      // usage: summaryResponse.usage, // Optional; included in session totals
      details: { /* custom data */ },
    }
  };
});
```

#### Converting Messages to Text

To generate a summary with your own model, convert messages to text using `serializeConversation`:

```typescript
import { convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

pi.on("session_before_compact", async (event, ctx) => {
  const { preparation } = event;
  
  // Convert AgentMessage[] to Message[], then serialize to text
  const conversationText = serializeConversation(
    convertToLlm(preparation.messagesToSummarize)
  );
  // Returns:
  // [User]: message text
  // [Assistant]: response text
  // [Assistant tool calls]: read(path="..."); bash(command="...")
  // [Tool result]: output text

  // Now send to your model for summarization
  const { summary, usage } = await myModel.summarize(conversationText);
  
  return {
    compaction: {
      summary,
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
      usage,
    }
  };
});
```

See [custom-compaction.ts](../examples/extensions/custom-compaction.ts) for a complete example using a different model.

### session_compact_failed

Fired when manual or automatic compaction fails or is aborted. This is useful for telemetry extensions that need to pair `session_before_compact` attempts with terminal outcomes.

```typescript
pi.on("session_compact_failed", async (event, ctx) => {
  const { reason, errorMessage, aborted, willRetry, fromExtension } = event;
  // reason - "manual" (/compact), "threshold", or "overflow"
  // errorMessage - present for non-abort failures
  // aborted - true for canceled/aborted compactions
  // willRetry - whether the aborted turn would have retried after compaction
  // fromExtension - whether extension-provided compaction content was being used
});
```

### session_before_tree

Fired before `/tree` navigation. Always fires regardless of whether user chose to summarize. Can cancel navigation or provide custom summary.

```typescript
pi.on("session_before_tree", async (event, ctx) => {
  const { preparation, signal } = event;

  // preparation.targetId - where we're navigating to
  // preparation.oldLeafId - current position (being abandoned)
  // preparation.commonAncestorId - shared ancestor
  // preparation.entriesToSummarize - entries that would be summarized
  // preparation.userWantsSummary - whether user chose to summarize

  // Cancel navigation entirely:
  return { cancel: true };

  // Provide custom summary (only used if userWantsSummary is true):
  if (preparation.userWantsSummary) {
    return {
      summary: {
        summary: "Your summary...",
        // usage: summaryResponse.usage, // Optional; included in session totals
        details: { /* custom data */ },
      }
    };
  }
});
```

See `SessionBeforeTreeEvent` and `TreePreparation` in the types file.

## Settings

Configure compaction in `~/.pi/agent/settings.json` or `<project-dir>/.pi/settings.json`:

```json
{
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384,
    "keepRecentTokens": 20000,
    "primaryTimeoutMs": 300000,
    "fallbackTimeoutMs": 240000
  }
}
```

| Setting | Default | Description |
|---------|---------|-------------|
| `enabled` | `true` | Enable auto-compaction |
| `reserveTokens` | `16384` | Free context tokens below which auto-compaction starts |
| `keepRecentTokens` | `20000` | Recent tokens to keep (not summarized) |
| `maxSummaryTokens` | Ignored | Deprecated; accepted for existing settings files without limiting summary output |
| `primaryTimeoutMs` | `300000` | Shared primary phase budget in milliseconds |
| `fallbackTimeoutMs` | `240000` | Single fallback phase budget in milliseconds; used only when `fallbackModel` is set |
| `fallbackModel` | None (off) | Exact provider/model ID used only for compaction fallback. Unset means no fallback |

Timeout settings must be positive safe integers whose sum is at most 540000 milliseconds. They bound native waits, not remote computation or billing when a provider ignores cancellation.

Disable auto-compaction with `"enabled": false`. You can still compact manually with `/compact`.

### Per-model overrides

Use `compaction.modelOverrides` to tune token budgets for different models:

```json
{
  "compaction": {
    "reserveTokens": 16384,
    "keepRecentTokens": 20000,
    "modelOverrides": {
      "some-provider/big-model": {
        "reserveTokens": 400000
      }
    }
  }
}
```

For a model with a 1M context window, this override triggers compaction above 600K tokens and keeps the ordinary 20000 recent tokens. Other models retain the ordinary 16384-token reserve.

Keys are exact, case-sensitive `provider/modelId` values, including any slashes within the model ID. Each `reserveTokens` and `keepRecentTokens` value falls back independently from the model override to the ordinary setting to the built-in default. Values must be non-negative safe integers. Invalid values in the matching model override produce an error when read; only omitted fields fall back to the ordinary setting. Model override entries must be objects. Invalid ordinary token settings produce an error when read, even if the active model has a valid override. Only omitted ordinary values use built-in defaults. `enabled` remains global, not model-specific.

These resolved values are used for manual compaction, all automatic threshold checks, overflow recovery, and extension-visible `preparation.settings`. Model switches affect subsequent checks and compactions without changing ordinary settings. Compaction already in progress uses the model and settings captured for that operation. Branch summarization settings are unaffected.

Overrides work in both global and project settings. The files merge recursively before lookup, so a global model-specific value beats a project-wide fallback; a project must override that model entry to change it. See [Settings](settings.md#per-model-compaction-overrides) for details.

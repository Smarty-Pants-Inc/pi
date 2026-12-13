# Settings Reference

This reference lists user-configurable settings, their types, defaults, and purposes. Project settings override agent-directory settings, except `modelPolicy`, which can only narrow the inherited policy. Resource lists are combined. See [Configuration](configuration.md) for file locations and trust behavior.

Add `"$schema": "https://pi.dev/schemas/settings.schema.json"` to `settings.json` for editor validation and completion.

## Model and thinking

<a id="model-cycling"></a>

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultProvider` | string | Automatic | Startup AI provider. |
| `defaultModel` | string | Automatic | Startup model ID. |
| `defaultThinkingLevel` | `"off" \| "minimal" \| "low" \| "medium" \| "high" \| "xhigh" \| "max"` | `"medium"` | Startup thinking level. |
| `modelThinkingLevels` | object | None | Per-model startup thinking levels keyed by exact `provider/modelId`. |
| `thinkingBudgets` | object | Built-in budgets | Token budgets for `minimal`, `low`, `medium`, and `high` thinking levels. |
| `enabledModels` | `string[]` | All available models | Model patterns used for startup selection and model cycling. Uses the same format as `--models`. |
| `modelPolicy.allow` | `string[]` | Unrestricted | Enforced allow-list of case-insensitive `provider/model` globs. `*` matches any run of characters, including `/`; other characters are literal. An empty list denies all models. Project policy can only narrow global policy. |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in the transcript. |
| `notices.cacheMisses` | boolean | `false` | Show a notice when a response re-bills a significant part of the prompt cache, such as after a model switch or an idle gap. |
| `notices.cacheWarming` | boolean | `false` | Show the cost of cache warming requests. |
| `notices.compactionCosts` | boolean | `false` | Show the cost of compactions and branch summaries. |
| `notices.reasoningDrops` | boolean | `false` | Show a notice when a provider drops reasoning items from a request, such as OpenAI reasoning items after a prefix mismatch or Anthropic thinking blocks during recovery. |
| `cacheWarming` | `"off" \| "streaming" \| "idle"` | `"idle"` | Keep eligible provider prompt caches warm during active runs and, with `"idle"`, for up to 30 minutes between runs. `"streaming"` warms only during active runs. Trusted project settings override global settings. |

Cache warming runs only when the model declares a cache lifetime and Pi estimates at least $0.05 in avoided cache-miss cost. Refresh usage counts toward session totals but does not enter model context. `/session` shows the next decision; extensions can override it with `cache_warming_decision`. See [Prompt Cache Lifetimes](models.md#prompt-cache-lifetimes).

See [Choose a Model](models.md) for model selection and thinking controls.

### Enforced model policy

Set `modelPolicy` in the agent-directory `settings.json` to restrict every provider, including native providers:

```json
{
  "modelPolicy": {
    "allow": [
      "anthropic/claude-opus-5-5",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-haiku-5-5",
      "openai/gpt-6*"
    ]
  }
}
```

A request must match at least one pattern in **each** configured policy layer. For example, a project `.pi/settings.json` with `{"modelPolicy":{"allow":["openai/*"]}}` narrows this global policy to GPT-6 models on OpenAI. A project list containing `"*"` cannot enable a globally disallowed model. Runtime settings overrides also only narrow the policy. Invalid policy values deny requests rather than disabling enforcement.

Unlike `enabledModels`, this is a request restriction, not a cycling preference. Pi never auto-appends to it. `/model`, model cycling, and `--list-models` show only allowed models. Requests for other models, including compaction, branch summaries, and cache warming, are refused locally before authentication or network access. SDK calls through `ModelRuntime` throw the exported `ModelPolicyError`, with the message `model <provider>/<id> is not allowed by modelPolicy.allow`; an agent turn presents the refusal as an error response.

Omitting `modelPolicy` preserves unrestricted behavior. After editing settings, use `/reload`. This policy controls Pi's configured model runtime, not arbitrary network code in trusted extensions or independently constructed low-level pi-ai clients.

## Interaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `steeringMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued steering messages are delivered. |
| `followUpMode` | `"all" \| "one-at-a-time"` | `"one-at-a-time"` | How queued follow-up messages are delivered. |
| `externalEditor` | string | `$VISUAL`, `$EDITOR`, then platform default | Command opened by the external-editor keybinding. |
| `doubleEscapeAction` | `"tree" \| "fork" \| "none"` | `"tree"` | Action for double Escape with an empty editor. |
| `treeFilterMode` | `"default" \| "no-tools" \| "user-only" \| "labeled-only" \| "all"` | `"default"` | Initial filter used by `/tree`. |
| `defaultProjectTrust` | `"ask" \| "always" \| "never"` | `"ask"` | Fallback project-trust behavior. **Can only be set in agent-directory settings.** |

## Tools

| Setting | Type | Default | Description |
|---|---|---|---|
| `defaultTools` | `string[]` | `read`, `bash`, `edit`, `write` | Tools enabled at startup. Plain names replace the defaults; `+name` adds a tool and `-name` removes one. An empty array disables all built-in tools but not extension or SDK tools. |
| `codemode.mode` | `"on"` \| `"only"` | `"on"` | How the `codemode` tool presents tools while it is active. `on`: declared tools get a note on calling them from scripts appended to their description, and the `codemode` prompt section lists only tools that are not declared. `only`: the section also lists the active built-in and extension tools with their declarations, and they are hidden from the model, so it reaches them through `codemode`. |
| `codemode.inlineBudget` | number | `0` | Estimated tokens (characters / 4) the `codemode` prompt section may spend on tool declarations. Tools that do not fit are named, or only their namespace is listed, and scripts look up their APIs with `api()`. |

Available built-in tools are `read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, and `ls`. `defaultTools` can also name `codemode` and `tool_search`, which built-in extensions register inactive, and other extension tools registered inactive.

A list of only `+name` and `-name` entries changes the inherited selection instead of replacing it. For example, this enables `codemode` next to the default tools:

```json
{
  "defaultTools": ["+codemode"]
}
```

This replaces `bash` with `powershell` and enables `grep`: `["-bash", "+powershell", "+grep"]`. Project settings apply on top of user settings: a project list with only `+name` and `-name` entries changes the user's selection, and a project list with a plain name replaces it. In one list, plain names form the selection, and `+name` and `-name` then apply in order.

`/reload` enables tools newly added to `defaultTools`. It does not disable tools removed from it or re-enable unchanged tools you turned off. `--tools` with plain names, `--no-tools`, and `--no-builtin-tools` override `defaultTools`, also on reload.

CLI tool options override this setting for one invocation. `--tools` with only `+name` and `-name` entries changes the resolved `defaultTools` selection instead, for example `pi --tools +codemode`. On `/reload`, these entries apply to the reloaded setting too, so a tool removed with `-name` stays removed. See [Command Line](cli.md#tools).

## Sessions and context

| Setting | Type | Default | Description |
|---|---|---|---|
| `sessionDir` | string | Agent session directory | Session storage directory. Relative paths resolve from the working directory. `PI_CODING_AGENT_SESSION_DIR` and `--session-dir` override this setting. |
| `sessionShareDestination` | `"auto" \| "gist" \| "radius"` | `"auto"` | Destination used by `/share`. `auto` uses Radius when authenticated and otherwise creates a GitHub gist. `gist` always uses a gist. `radius` requires Radius authentication and never falls back to a gist. |

### Compaction

| Setting | Type | Default | Description |
|---|---|---|---|
| `compaction.enabled` | boolean | `true` | Enable automatic compaction. |
| `compaction.reserveTokens` | number | `16384` | Free context tokens below which automatic compaction starts. |
| `compaction.keepRecentTokens` | number | `20000` | Recent tokens retained without summarization. |
| `compaction.modelOverrides` | object | None | Per-model token settings keyed by exact `provider/modelId`. |
| `compaction.fallbackModel` | string | None (off) | Exact `provider/modelId` for one compaction-only request after the primary summary fails. Unset means a primary failure ends compaction with its own error. |

<a id="per-model-compaction-overrides"></a>

Compaction token values must be non-negative safe integers. Each value resolves independently from the matching model override, then the ordinary compaction setting, then the built-in default. Project and user objects merge before model lookup.

Summaries use the model's output limit, not `compaction.reserveTokens`. The legacy `compaction.maxSummaryTokens` setting is accepted but ignored.

See [Compaction Reference](compaction.md) for trigger, summarization, and validation behavior.

### Branch summaries

| Setting | Type | Default | Description |
|---|---|---|---|
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved when summarizing branch history. |
| `branchSummary.skipPrompt` | boolean | `false` | Skip the branch-summary prompt and default to no summary. |

## Terminal and display

| Setting | Type | Default | Description |
|---|---|---|---|
| `theme` | string | `"system"` | Built-in or custom theme name. `system` derives colors from the terminal theme. |
| `quietStartup` | boolean \| `"header"` | `false` | `true` hides the startup header and loaded-resource listing. `"header"` keeps the header (version and key hints) but hides the model scope line and loaded-resource listing. |
| `tuiMode` | `"regular" \| "fullscreen"` | `"fullscreen"` | Interactive terminal UI mode. |
| `fullscreenExitOutput` | `"transcript" \| "resume-hint"` | `"transcript"` | Output printed when fullscreen mode exits. |
| `fullscreenScrollbar` | `"auto" \| "always" \| "hidden"` | `"auto"` | Fullscreen transcript scrollbar behavior. |
| `fullscreenCopyOnSelect` | boolean | `true` | Copy selected text automatically in fullscreen mode. |
| `fullscreenWheelScrollLines` | `"auto"` \| number | `"auto"` | Lines per mouse-wheel event in fullscreen mode, from 1 to 100. `"auto"` moves one line per event in local macOS terminals, which already accelerate wheel and trackpad input; elsewhere, and over SSH, it speeds up fast wheel spins to at most 6 lines per event. Alt+wheel moves five times as far. |
| `editorPaddingX` | number | `0` | Horizontal editor padding from 0 to 3 cells. |
| `outputPad` | `0 \| 1` | `1` | Horizontal transcript padding for messages, tool output, `!` command output, and summary blocks. |
| `autocompleteMaxVisible` | number | `5` | Visible autocomplete entries, from 3 to 20. |
| `showHardwareCursor` | boolean | `false` | Use the terminal cursor instead of Pi's drawn cursor. Pi still positions it for input methods. |
| `terminal.showImages` | boolean | `true` | Display inline images when supported. |
| `terminal.imageWidthCells` | number | `60` | Preferred inline image width in terminal cells. |
| `terminal.clearOnShrink` | boolean | `false` | Clear empty rows when rendered content shrinks. When unset, `PI_CLEAR_ON_SHRINK=1` enables it. |
| `terminal.showTerminalProgress` | boolean | `false` | Show OSC 9;4 progress in the terminal tab. |
| `terminal.hyperlinks` | `boolean \| "auto"` | `"auto"` | Override OSC 8 hyperlink detection. |
| `terminal.images` | `"kitty" \| "iterm2" \| "auto" \| false` | `"auto"` | Override inline-image protocol detection. |
| `terminal.trueColor` | `boolean \| "auto"` | `"auto"` | Override true-color detection. |
| `images.autoResize` | boolean | `true` | Resize images to at most 2000 by 2000 pixels before sending them to a model. |
| `images.blockImages` | boolean | `false` | Prevent images from being sent to models. |
| `images.requestBudgetBytes` | positive safe integer | `12582912` (12 MiB) | Target maximum serialized request size before older history images are omitted. |
| `markdown.codeBlockIndent` | string | `"  "` | Prefix used to indent rendered code blocks. |
| `markdown.mermaid` | `"off" \| "final" \| "streaming"` | `"streaming"` | Mermaid rendering mode. |
| `markdown.showLinkUrls` | boolean | `false` | Print link targets after link text, also when the terminal makes links clickable. |

When the actual serialized request JSON exceeds `images.requestBudgetBytes`, Pi replaces older history image blocks with placeholders in that request until it fits. This omission is per request: saved session history is unchanged, and non-image content is preserved. Pi omits the oldest images first, retaining the newest images and images in the latest user message until they are unavoidable to remove. The effective budget is capped at 16 MiB, or at a lower model `maxRequestBytes` limit when known. A larger model limit or `images.requestBudgetBytes` value does not raise the 16 MiB hard cap. After omission, a request that still exceeds the effective limit fails.

Configure the target in `settings.json`:

```json
{
  "images": {
    "requestBudgetBytes": 12582912
  }
}
```

See [Themes](themes.md) and [Terminal Setup](terminal-setup.md) for format and platform details.

## Network and retries

In this fork, the shipped model catalog is the default. Set **`PI_REMOTE_CATALOG=1`** to opt in to pi.dev catalog fetching and saved remote catalog overlays, including OpenRouter's personalized catalog. Unset, `0`, and other values keep the local baseline: interactive startup, RPC startup, model pickers, and `ModelRuntime.refresh()` do not fetch the remote catalog, even with `allowNetwork: true` or a forced refresh. Existing saved overlays are ignored, not deleted.

This variable controls only the remote catalog. Provider requests, native provider discovery, authentication, update checks, and other networking retain their usual behavior. `PI_OFFLINE` / `--offline` still disable automatic catalog networking even with the opt-in; explicit `refresh({ allowNetwork: true })` can override offline mode only when `PI_REMOTE_CATALOG=1`. Opted-in catalogs still strip remote routing/auth fields, but their other metadata can affect token budgets, context retention, and image processing; enable only if you trust the catalog source.

| Setting | Type | Default | Description |
|---|---|---|---|
| `transport` | `"auto" \| "sse" \| "websocket" \| "websocket-cached"` | `"auto"` | Preferred transport for AI providers that support multiple transports. |
| `httpProxy` | string | None | Proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY` for Pi-managed HTTP clients. **Can only be set in agent-directory settings.** |
| `httpIdleTimeoutMs` | number \| `"disabled"` | `300000` | HTTP header and body idle timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `websocketConnectTimeoutMs` | number \| `"disabled"` | `15000` | WebSocket connection timeout in milliseconds. Set to `0` or `"disabled"` to disable. |
| `retry.enabled` | boolean | `true` | Enable automatic agent-level retry for transient failures. |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts. Premature stream endings are capped at `2`. |
| `retry.baseDelayMs` | number | `2000` | Initial exponential-backoff delay in milliseconds. |
| `retry.maxAgentDelayMs` | number | `60000` | Maximum agent-level retry delay in milliseconds. |
| `retry.fallbackModel` | string | None (off) | Exact `provider/modelId` of the configured alternate model to try once after transient agent retries are exhausted. |
| `retry.provider.timeoutMs` | number | `httpIdleTimeoutMs` | Provider request timeout in milliseconds. |
| `retry.provider.maxRetries` | number | `0` | Provider-level retry attempts. |
| `retry.provider.maxRetryDelayMs` | number | `60000` | Maximum server-requested delay in milliseconds. Set to `0` to disable the limit. |

Agent retries and fallback ordinarily only restart requests with no output: nonempty text or reasoning, any tool-call block (including a partial call), or reported output tokens prevent recovery. Empty reasoning blocks and encrypted reasoning signatures alone do not count as output. Pi also remembers streamed deltas if a provider discards partial content in its final error.

One exception: a premature stream ending (for example `stream closed before response.completed`) after reasoning only, with no answer text and no tool call, is restarted even though reasoning tokens were reported. The failed attempt's reasoning is discarded before it is shown as final or written to the session file. Other errors after reasoning stay final unless they qualify for the bounded overload recovery below.

The exact gateway error `stream error: stream disconnected before completion: stream closed before response.completed` can also restart a request after partial answer text or tool-call output, but only if no tool from that response has started executing. Pi omits the failed attempt from model context and retries once. A second such disconnect is final, including when a fallback model is configured. Tools executed by an earlier response do not block recovery of a new request.

OpenAI-compatible Completions, Responses (including Azure), and Codex requests can also recover from a mid-stream provider overload. Only an explicit overload qualifies: the error code or type `server_is_overloaded`, `overloaded_error` or `upstream overloaded`, or HTTP status 529. Any rate, quota, limit or throttle signal disqualifies it, including a 429 status and such wording in the error text or code, and so does any other 4xx status. A 502 or 503 without an overload code does not qualify. If partial output arrived but no tool from that response started executing, Pi omits the failed attempt from model context and replays once on the same physical model and thinking level. Any failure of that replay is final; it cannot switch to a fallback model. These replays share a limit of three per genuine user prompt with Anthropic mid-output fallback recovery. Tool responses and custom continuations do not reset that prompt limit. The replay's terminal message records only a retry count and fixed reason, and custom session entries record retries and cap hits. Raw failed attempts remain in session history. An overload before output still uses ordinary retry policy; overload wording alone, a timeout or a transport failure does not authorize mid-output replay.

Other premature stream endings use at most two retries with the configured exponential backoff (by default 2s, then 4s). Lower `retry.maxRetries` values still apply, and `retry.enabled: false` disables both retry and fallback. Other transient failures keep their ordinary retry budget.

Set `retry.fallbackModel` only to an explicitly chosen family alternate, for example `"cliproxyapi/your-alternate-model-id"`. Pi does not infer a family or select an alternate automatically. The alternate must exist in the model registry, have configured authentication, differ from the current model, and fit the current context. It gets one attempt, not a fresh retry budget. Unknown or unavailable alternates do not switch models. Global startup defaults are unchanged; the switched model remains selected in the session. The sealed `--owner-host-profile` interactive runtime pins a single provider identity and refuses fallback; changing that identity requires a fresh owner allocation. Ordinary print/JSON/RPC invocations do not use that sealed runtime.

A switch appends a `model_change` entry and a custom `auto_retry_fallback` entry containing `fromModel`, `toModel`, `attempt`, and `errorMessage`, and emits an `auto_retry_fallback` event. Print, JSON, and RPC modes immediately write retry, exhausted-retry, and fallback notices to stderr; JSON/RPC stdout also carries the recovery events. Consume through `agent_settled`, not the first failed `message_end` or `agent_end`.

Keep `retry.provider.maxRetries` at `0` unless provider-level retries are required. Provider retries can delay Pi from handling quota and usage-limit errors itself.

## Shell

| Setting | Type | Default | Description |
|---|---|---|---|
| `shellPath` | string | Platform default | Custom shell executable path. Supports a leading `~`. |
| `shellCommandPrefix` | string | None | Prefix prepended to every shell command. |
| `npmCommand` | `string[]` | `npm` | Command and arguments used for npm package lookup and installation. |
| `selfUpdateCommand` | `string[]` | None | Command and arguments `pi update` runs to update Pi itself, with `{packageName}`, `{version}`, and `{installSpec}` placeholders. `PI_SELF_UPDATE_COMMAND` takes precedence. **Can only be set in agent-directory settings.** See [Custom update command](cli.md#custom-update-command). |

See [Shell aliases](shell-aliases.md) for shell setup and [Pi Packages](packages.md) for package-manager behavior.

## Resources

Resource paths in user settings resolve from the agent directory. Paths in project settings resolve from the project `.pi` directory. Absolute paths and `~` are supported.

| Setting | Type | Default | Description |
|---|---|---|---|
| `packages` | array | `[]` | npm, git, or local Pi package sources. See [Pi Packages](packages.md). |
| `extensions` | `string[]` | `[]` | Extension files or directories. |
| `skills` | `string[]` | `[]` | Skill files or directories. |
| `prompts` | `string[]` | `[]` | Prompt-template files or directories. |
| `themes` | `string[]` | `[]` | Theme files or directories. |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:name` commands. |

Resource arrays support glob exclusions with `!pattern`, exact inclusion with `+path`, and exact exclusion with `-path`. Pi loads resources listed in both user-level and project settings.

The built-in extensions are named `builtin:llama.cpp`, `builtin:codemode`, and `builtin:tool-search` in `extensions`. This fork [disables MCP](security-reenable.md). The other built-ins load by default; `-builtin:codemode` disables one. A `+builtin:<name>` or `-builtin:<name>` entry in project settings overrides the user setting. `pi config` lists them under Built-in. `--no-extensions` disables them too, and `-e builtin:<name>` loads one explicitly.

## Updates and warnings

| Setting | Type | Default | Description |
|---|---|---|---|
| `collapseChangelog` | boolean | `false` | Show a condensed changelog after an update. Also condenses extension package changelogs to one line per package. |
| `enableAnalytics` | boolean | `false` | Opt in to analytics data sharing. Currently used only by the experimental first-run setup. |
| `warnings.anthropicExtraUsage` | boolean | `true` | Warn when Anthropic subscription authentication may use paid extra usage. |

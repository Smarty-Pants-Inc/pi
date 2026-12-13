/**
 * Extension loader - loads TypeScript extension modules using jiti.
 *
 */

import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Provider } from "@earendil-works/pi-ai";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import type { KeyId } from "@earendil-works/pi-tui";
import type { createJiti } from "jiti";
import { CONFIG_DIR_NAME, getAgentDir, isBunBinary, isBundledNode } from "../../config.ts";
import { canonicalizePath, pathsEqual, resolvePath } from "../../utils/paths.ts";
import { refuseUnreviewedBuiltin } from "../builtin-security-admission.ts";
import { createEventBus, type EventBus } from "../event-bus.ts";
import { createExecCommand, type ExecOptions, execCommand, type OwnedExecScope } from "../exec.ts";
import { HOST_CAPABILITIES } from "../host-capabilities.ts";
import { type McpServerConfig, McpServerRegistry, validateMcpServerConfig } from "../mcp-servers.ts";
import { assertOrdinaryOwner, type OrdinaryOwnerContext } from "../ordinary-owner-context.ts";
import { createOrdinarySenseExtension, type OrdinarySenseEntry } from "../ordinary-sense.ts";
import { readPiManifest } from "../pi-manifest.ts";
import { currentSessionOwnership, ownershipOf, type SessionOwnership } from "../session-ownership.ts";
import {
	createSyntheticSourceInfo,
	getResourcePathKey,
	getSyntheticPathSource,
	isSyntheticPath,
} from "../source-info.ts";
import { time } from "../timings.ts";
import {
	assertExtensionMetadataCaller,
	bindExtensionMetadataCallback,
	bindExtensionMetadataSource,
	bindSubmitUserMessageSource,
} from "../user-message-metadata.ts";
import type { ModelRouteRequest, VirtualModelDefinition } from "../virtual-models.ts";
import type {
	EntryRenderer,
	Extension,
	ExtensionAPI,
	ExtensionContext,
	ExtensionFactory,
	ExtensionRuntime,
	ExtensionVirtualModel,
	LoadExtensionsResult,
	MarkdownMessageType,
	MarkdownTransformer,
	MarkdownTransformerOptions,
	MessageRenderer,
	PendingNamespace,
	ProviderConfig,
	RegisteredCommand,
	ToolDefinition,
	ToolNamespace,
	ToolRendererResolver,
	UsageRecord,
	UserMessageRenderer,
} from "./types.ts";
import { NATIVE_OVERFLOW_ELIGIBLE } from "./types.ts";

const require = createRequire(import.meta.url);

const isNodeSeaBinary =
	("sea" in process.features && process.features.sea === true) ||
	process.getBuiltinModule("node:sea")?.isSea() === true;
const isTypeScriptSourceRuntime = !isBunBinary && path.extname(fileURLToPath(import.meta.url)) === ".ts";
const usesEmbeddedModules = isBunBinary || isNodeSeaBinary || isBundledNode;

let createJitiPromise: Promise<typeof createJiti> | undefined;

function getCreateJiti(): Promise<typeof createJiti> {
	createJitiPromise ??= (usesEmbeddedModules ? import("./jiti-static-loader.ts") : import("./jiti-loader.ts")).then(
		(module) => module.createJiti,
	);
	return createJitiPromise;
}

let virtualModulesPromise: Promise<Record<string, unknown>> | undefined;

function getVirtualModules(): Promise<Record<string, unknown>> {
	virtualModulesPromise ??= import("./virtual-modules.ts").then((module) => module.VIRTUAL_MODULES);
	return virtualModulesPromise;
}

/**
 * Get aliases for jiti (used in built Node.js mode).
 * In compiled binary mode, virtualModules is used instead.
 */
let _aliases: Record<string, string> | null = null;

function getAliases(): Record<string, string> {
	if (_aliases) return _aliases;

	const __dirname = path.dirname(fileURLToPath(import.meta.url));
	const packageIndex = path.resolve(__dirname, "../..", "index.js");

	const typeboxEntry = require.resolve("typebox");
	const typeboxCompileEntry = require.resolve("typebox/compile");
	const typeboxValueEntry = require.resolve("typebox/value");

	const packagesRoot = path.resolve(__dirname, "../../../../");
	const resolveWorkspaceOrImport = (workspaceRelativePath: string, specifier: string): string => {
		const workspacePath = path.join(packagesRoot, workspaceRelativePath);
		if (fs.existsSync(workspacePath)) {
			return workspacePath;
		}
		return fileURLToPath(import.meta.resolve(specifier));
	};

	const piCodingAgentEntry = packageIndex;
	const piAgentCoreEntry = resolveWorkspaceOrImport("agent/dist/index.js", "@earendil-works/pi-agent-core");
	const piTuiEntry = resolveWorkspaceOrImport("tui/dist/index.js", "@earendil-works/pi-tui");
	// Extensions resolve the pi-ai root to the extension view: the compat
	// entrypoint (a strict superset of the core entrypoint) plus TypeBox's Type,
	// Static and TSchema, so extensions using the old global API and pi-ai's
	// former TypeBox re-exports keep working.
	const piAiCompatEntry = path.resolve(__dirname, "pi-ai-extension-view.js");
	const piAiModelsEntry = resolveWorkspaceOrImport("ai/dist/models.js", "@earendil-works/pi-ai/models");
	const piAiOauthEntry = resolveWorkspaceOrImport("ai/dist/oauth.js", "@earendil-works/pi-ai/oauth");
	const piAiProvidersEntry = resolveWorkspaceOrImport(
		"ai/dist/providers/all.js",
		"@earendil-works/pi-ai/providers/all",
	);

	_aliases = {
		"@earendil-works/pi-coding-agent": piCodingAgentEntry,
		"@earendil-works/pi-coding-agent/ordinary": path.resolve(__dirname, "../..", "ordinary.js"),
		"@earendil-works/pi-agent-core": piAgentCoreEntry,
		"@earendil-works/pi-tui": piTuiEntry,
		"@earendil-works/pi-ai/providers/all": piAiProvidersEntry,
		"@earendil-works/pi-ai/compat": piAiCompatEntry,
		"@earendil-works/pi-ai/models": piAiModelsEntry,
		"@earendil-works/pi-ai/oauth": piAiOauthEntry,
		"@earendil-works/pi-ai": piAiCompatEntry,
		"@mariozechner/pi-coding-agent": piCodingAgentEntry,
		"@mariozechner/pi-agent-core": piAgentCoreEntry,
		"@mariozechner/pi-tui": piTuiEntry,
		"@mariozechner/pi-ai/providers/all": piAiProvidersEntry,
		"@mariozechner/pi-ai/compat": piAiCompatEntry,
		"@mariozechner/pi-ai/models": piAiModelsEntry,
		"@mariozechner/pi-ai/oauth": piAiOauthEntry,
		"@mariozechner/pi-ai": piAiCompatEntry,
		typebox: typeboxEntry,
		"typebox/compile": typeboxCompileEntry,
		"typebox/value": typeboxValueEntry,
		"@sinclair/typebox": typeboxEntry,
		"@sinclair/typebox/compile": typeboxCompileEntry,
		"@sinclair/typebox/value": typeboxValueEntry,
	};

	return _aliases;
}

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

type CallbackKeys<T> = {
	[K in keyof T]-?: NonNullable<T[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof T];

/** Enumerate callback fields exhaustively; preserve the original method receiver. */
function bindExtensionMetadataMethods<T extends object>(
	extensionPath: string,
	value: T,
	methods: Record<CallbackKeys<T>, true>,
): T {
	const bound = { ...value };
	for (const key of Object.keys(methods) as CallbackKeys<T>[]) {
		const callback = value[key];
		if (typeof callback !== "function") continue;
		Object.defineProperty(bound, key, {
			value: bindExtensionMetadataCallback(extensionPath, callback.bind(value)),
			enumerable: true,
			configurable: true,
			writable: true,
		});
	}
	return bound;
}

function bindProviderConfig(extensionPath: string, config: ProviderConfig): ProviderConfig {
	return {
		...bindExtensionMetadataMethods(extensionPath, config, { streamSimple: true, refreshModels: true }),
		images:
			config.images &&
			Object.fromEntries(
				Object.entries(config.images).map(([api, implementation]) => [
					api,
					implementation && bindExtensionMetadataMethods(extensionPath, implementation, { generateImages: true }),
				]),
			),
		classifiers:
			config.classifiers &&
			Object.fromEntries(
				Object.entries(config.classifiers).map(([api, implementation]) => [
					api,
					implementation && bindExtensionMetadataMethods(extensionPath, implementation, { classify: true }),
				]),
			),
		oauth:
			config.oauth &&
			bindExtensionMetadataMethods(extensionPath, config.oauth, {
				login: true,
				refreshToken: true,
				getApiKey: true,
				modifyModels: true,
			}),
	};
}

function bindNativeProvider(extensionPath: string, provider: Provider): Provider {
	return {
		...bindExtensionMetadataMethods(extensionPath, provider, {
			getModels: true,
			getAllModels: true,
			refreshModels: true,
			filterModels: true,
			filterAllModels: true,
			stream: true,
			streamSimple: true,
			fetchDeferred: true,
			cancelDeferred: true,
			generateImages: true,
			classify: true,
		}),
		// Native providers may implement these properties with prototype getters.
		id: provider.id,
		name: provider.name,
		baseUrl: provider.baseUrl,
		headers: provider.headers,
		refreshModelsAuth: provider.refreshModelsAuth,
		auth: {
			...provider.auth,
			apiKey:
				provider.auth.apiKey &&
				bindExtensionMetadataMethods(extensionPath, provider.auth.apiKey, {
					login: true,
					check: true,
					resolve: true,
				}),
			oauth:
				provider.auth.oauth &&
				bindExtensionMetadataMethods(extensionPath, provider.auth.oauth, {
					login: true,
					refresh: true,
					toAuth: true,
				}),
		},
	};
}

let extensionCacheCwd: string | undefined;
let extensionCacheGeneration = 0;
const extensionCache = new Map<string, ExtensionFactory>();

interface ExtensionCacheToken {
	cwd: string;
	generation: number;
}

export function clearExtensionCache(): void {
	extensionCache.clear();
	extensionCacheCwd = undefined;
	extensionCacheGeneration++;
}

function useExtensionCacheCwd(cwd: string): ExtensionCacheToken {
	const resolvedCwd = resolvePath(cwd);
	if (extensionCacheCwd !== undefined && !pathsEqual(extensionCacheCwd, resolvedCwd)) {
		clearExtensionCache();
	}
	extensionCacheCwd = resolvedCwd;
	return { cwd: resolvedCwd, generation: extensionCacheGeneration };
}

/**
 * Create a runtime with throwing stubs for action methods.
 * Runner.bindCore() replaces these with real implementations.
 */
const runtimeOwners = new WeakMap<
	ExtensionRuntime,
	{
		owner: SessionOwnership | undefined;
		exec: typeof execCommand;
	}
>();

export function createExtensionRuntime(): ExtensionRuntime {
	return createRuntime(currentSessionOwnership());
}

/** Private host construction; not re-exported by extensions/index. */
export function createOwnedExtensionRuntime(owner: SessionOwnership, scope?: OwnedExecScope): ExtensionRuntime {
	if (!owner || ownershipOf(owner.manager) !== owner) throw new Error("OWNER_NATIVE_CONSTRUCTION");
	return createRuntime(owner, scope);
}

function createRuntime(owner: SessionOwnership | undefined, scope?: OwnedExecScope): ExtensionRuntime {
	const exec = createExecCommand(owner, scope);
	const notInitialized = () => {
		throw new Error("Extension runtime not initialized. Action methods cannot be called during extension loading.");
	};
	const state: { staleMessage?: string } = {};
	const eventBusUnsubscribers = new Set<() => void>();
	const assertActive = () => {
		owner?.assertActive();
		if (state.staleMessage) {
			throw new Error(state.staleMessage);
		}
	};

	const runtime: ExtensionRuntime = {
		sendMessage: notInitialized,
		sendUserMessage: notInitialized,
		submitUserMessage: async (request) => ({
			status: "rejected",
			sessionGeneration: typeof request?.sessionGeneration === "string" ? request.sessionGeneration : "",
			reason: "no_session",
		}),
		appendEntry: notInitialized,
		appendUsage: notInitialized,
		setSessionName: notInitialized,
		getSessionName: notInitialized,
		setLabel: notInitialized,
		getActiveTools: notInitialized,
		getAllTools: notInitialized,
		getSettings: notInitialized,
		setActiveTools: notInitialized,
		// registerTool() is valid during extension load; refresh is only needed post-bind.
		refreshTools: () => {},
		getCommands: notInitialized,
		setModel: () => Promise.reject(new Error("Extension runtime not initialized")),
		getThinkingLevel: notInitialized,
		setThinkingLevel: notInitialized,
		flagValues: new Map(),
		pendingProviderRegistrations: [],
		pendingNativeProviderRegistrations: [],
		mcpServers: new McpServerRegistry(),
		pendingNamespaces: new Map(),
		pendingVirtualModelRegistrations: [],
		createContext: notInitialized,
		assertActive,
		invalidate: (message) => {
			if (state.staleMessage) return;
			state.staleMessage =
				message ??
				"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().";
			for (const unsubscribe of eventBusUnsubscribers) unsubscribe();
			eventBusUnsubscribers.clear();
		},
		trackEventBusSubscription: (unsubscribe) => {
			let active = true;
			const trackedUnsubscribe = () => {
				if (!active) return;
				active = false;
				eventBusUnsubscribers.delete(trackedUnsubscribe);
				unsubscribe();
			};
			eventBusUnsubscribers.add(trackedUnsubscribe);
			return trackedUnsubscribe;
		},
		// Nothing can show an error yet. The runner replaces this when it is created.
		reportError: () => {},
		// Pre-bind: queue registrations so bindCore() can flush them once the
		// model registry is available. bindCore() replaces both with direct calls.
		registerProvider: (name, config, extensionPath = "<unknown>") => {
			runtime.pendingProviderRegistrations.push({ name, config, extensionPath });
		},
		registerNativeProvider: (provider, extensionPath = "<unknown>") => {
			runtime.pendingNativeProviderRegistrations.push({ provider, extensionPath });
		},
		unregisterProvider: (name) => {
			runtime.pendingProviderRegistrations = runtime.pendingProviderRegistrations.filter((r) => r.name !== name);
			runtime.pendingNativeProviderRegistrations = runtime.pendingNativeProviderRegistrations.filter(
				(r) => r.provider.id !== name,
			);
		},
		registerVirtualModel: (definition, extensionPath = "<unknown>") => {
			runtime.pendingVirtualModelRegistrations.push({ definition, extensionPath });
		},
		unregisterVirtualModel: (provider, id) => {
			runtime.pendingVirtualModelRegistrations = runtime.pendingVirtualModelRegistrations.filter(
				({ definition }) => definition.provider !== provider || definition.id !== id,
			);
		},
	};

	runtimeOwners.set(runtime, { owner, exec });
	return runtime;
}

/**
 * Create the ExtensionAPI for an extension.
 * Registration methods write to the extension object.
 * Action methods delegate to the shared runtime.
 */
const DEFAULT_MARKDOWN_MESSAGE_TYPES: readonly MarkdownMessageType[] = ["user", "assistant", "assistant-thinking"];

function createExtensionAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
): { api: ExtensionAPI; commit: () => void; discard: () => void } {
	const binding = runtimeOwners.get(runtime);
	if (currentSessionOwnership() && !binding?.owner) throw new Error("OWNER_RUNTIME_OWNERSHIP");
	const execute = binding?.exec ?? execCommand;
	const pendingFlagValues = new Map<string, boolean | string>();
	const pendingRuntimeChanges: Array<() => void> = [];
	const loadingUnsubscribers: Array<() => void> = [];
	let state: "loading" | "active" | "failed" = "loading";
	const assertActive = () => {
		if (state === "failed") {
			throw new Error(`Extension "${extension.path}" failed to load and its API is no longer active.`);
		}
		binding?.owner?.assertActive();
		runtime.assertActive();
	};
	const assertRegistration = () => {
		assertActive();
		assertExtensionMetadataCaller(extension.path);
	};
	const applyRuntimeChange = (change: () => void) => {
		if (state === "loading") pendingRuntimeChanges.push(change);
		else change();
	};
	const clearPending = () => {
		pendingFlagValues.clear();
		pendingRuntimeChanges.length = 0;
		loadingUnsubscribers.length = 0;
	};

	const api = {
		// Registration methods - write to extension
		on(event: string, handler: HandlerFn): () => void {
			assertRegistration();
			const registeredHandler = bindExtensionMetadataCallback(extension.path, handler);
			const list = extension.handlers.get(event) ?? [];
			list.push(registeredHandler);
			extension.handlers.set(event, list);

			return () => {
				const handlers = extension.handlers.get(event);
				if (!handlers) return;
				const handlerIndex = handlers.indexOf(registeredHandler);
				if (handlerIndex === -1) return;
				handlers.splice(handlerIndex, 1);
				if (handlers.length === 0) extension.handlers.delete(event);
			};
		},

		registerTool(tool: ToolDefinition): void {
			assertRegistration();
			if (typeof tool.parameters !== "object" || tool.parameters === null || Array.isArray(tool.parameters)) {
				throw new Error(
					`Tool "${tool.name}" registered by extension "${extension.path}" must define an object parameter schema.`,
				);
			}
			extension.tools.set(tool.name, {
				definition: bindExtensionMetadataMethods(extension.path, tool, {
					execute: true,
					prepareArguments: true,
					reachesTools: true,
					prepareLoadout: true,
					renderCall: true,
					renderResult: true,
				}),
				sourceInfo: extension.sourceInfo,
			});
			runtime.refreshTools();
		},

		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			assertRegistration();
			if (typeof name !== "string" || name.length === 0) {
				throw new Error(
					`Command registered by extension "${extension.path}" must have a non-empty string name. Use pi.registerCommand("name", { description, handler }).`,
				);
			}
			if (typeof options?.handler !== "function") {
				throw new Error(`Command "/${name}" registered by extension "${extension.path}" must define handler().`);
			}
			extension.commands.set(name, {
				name,
				sourceInfo: extension.sourceInfo,
				...bindExtensionMetadataMethods(extension.path, options, { handler: true, getArgumentCompletions: true }),
			});
		},

		registerShortcut(
			shortcut: KeyId,
			options: {
				description?: string;
				handler: (ctx: ExtensionContext) => Promise<void> | void;
			},
		): void {
			assertRegistration();
			extension.shortcuts.set(shortcut, {
				shortcut,
				extensionPath: extension.path,
				...options,
				handler: bindExtensionMetadataCallback(extension.path, options.handler),
			});
		},

		registerFlag(
			name: string,
			options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
		): void {
			assertActive();
			if (options.default !== undefined && typeof options.default !== options.type) {
				throw new Error(
					`Invalid default for flag "${name}": expected ${options.type}, got ${typeof options.default}`,
				);
			}
			extension.flags.set(name, { name, extensionPath: extension.path, ...options });
			if (options.default !== undefined && !runtime.flagValues.has(name)) {
				if (state === "loading") {
					if (!pendingFlagValues.has(name)) pendingFlagValues.set(name, options.default);
				} else {
					runtime.flagValues.set(name, options.default);
				}
			}
		},

		registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
			assertRegistration();
			extension.messageRenderers.set(
				customType,
				bindExtensionMetadataCallback(extension.path, renderer) as MessageRenderer,
			);
		},

		registerUserMessageRenderer(renderer: UserMessageRenderer): void {
			assertRegistration();
			extension.userMessageRenderer = bindExtensionMetadataCallback(extension.path, renderer);
		},

		registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void {
			assertRegistration();
			extension.markdownTransformer = {
				transformer: bindExtensionMetadataCallback(extension.path, transformer),
				messageTypes: new Set(options?.messageTypes ?? DEFAULT_MARKDOWN_MESSAGE_TYPES),
			};
		},

		registerEntryRenderer<T>(customType: string, renderer: EntryRenderer<T>): void {
			assertRegistration();
			extension.entryRenderers ??= new Map();
			extension.entryRenderers.set(
				customType,
				bindExtensionMetadataCallback(extension.path, renderer) as EntryRenderer,
			);
		},

		registerToolRenderer(resolver: ToolRendererResolver): void {
			assertRegistration();
			extension.toolRenderers ??= [];
			extension.toolRenderers.push(
				bindExtensionMetadataCallback(extension.path, (toolName, next) => {
					const renderers = resolver(toolName, next);
					return (
						renderers &&
						bindExtensionMetadataMethods(extension.path, renderers, { renderCall: true, renderResult: true })
					);
				}),
			);
		},

		// Flag access - checks extension registered it, reads from runtime
		getFlag(name: string): boolean | string | undefined {
			assertActive();
			if (!extension.flags.has(name)) return undefined;
			return runtime.flagValues.has(name) ? runtime.flagValues.get(name) : pendingFlagValues.get(name);
		},

		hostCapabilities: HOST_CAPABILITIES,

		// Action methods - delegate to shared runtime
		sendMessage(message, options): void {
			assertActive();
			runtime.sendMessage(message, options);
		},

		sendUserMessage(content, options) {
			assertActive();
			// Read caller metadata once: binding, validation and error classification share it.
			const metadata = options?.metadata;
			try {
				return runtime.sendUserMessage(content, bindExtensionMetadataSource(options, extension.path, metadata));
			} catch (error) {
				if (metadata !== undefined) return Promise.reject(error);
				throw error;
			}
		},

		async submitUserMessage(request) {
			const sessionGeneration = typeof request?.sessionGeneration === "string" ? request.sessionGeneration : "";
			try {
				assertActive();
			} catch {
				return { status: "rejected", sessionGeneration, reason: "session_changed" };
			}
			if (!runtime.submitUserMessage) {
				return { status: "rejected", sessionGeneration, reason: "unsupported" };
			}
			// Borrowed API: refuse before the host sees the request, so nothing is admitted or reserved.
			const metadataOptions = bindSubmitUserMessageSource(extension.path);
			if (!metadataOptions) {
				return { status: "rejected", sessionGeneration, reason: "admission_refused" };
			}
			return runtime.submitUserMessage(request, metadataOptions);
		},

		appendEntry(customType: string, data?: unknown): void {
			assertActive();
			runtime.appendEntry(customType, data);
		},

		appendUsage(record: UsageRecord): void {
			assertActive();
			runtime.appendUsage(record);
		},

		setSessionName(name: string): void {
			assertActive();
			runtime.setSessionName(name);
		},

		getSessionName(): string | undefined {
			assertActive();
			return runtime.getSessionName();
		},

		setLabel(entryId: string, label: string | undefined): void {
			assertActive();
			runtime.setLabel(entryId, label);
		},

		exec(command: string, args: string[], options?: ExecOptions) {
			assertActive();
			// A revoked callback refuses here; a live one composes its lineage into the command (#132 R1-S7).
			const inherited = runtime.inheritedCancellation?.();
			const signal =
				inherited && options?.signal
					? AbortSignal.any([inherited, options.signal])
					: (inherited ?? options?.signal);
			return execute(command, args, options?.cwd ?? cwd, { ...options, signal });
		},

		getActiveTools(): string[] {
			assertActive();
			return runtime.getActiveTools();
		},

		getAllTools() {
			assertActive();
			return runtime.getAllTools();
		},

		registerPendingNamespace(namespace: ToolNamespace, ready: Promise<unknown>) {
			assertActive();
			const entry: PendingNamespace = { namespace, ready: ready.then(() => undefined) };
			runtime.pendingNamespaces.set(namespace.name, entry);
			// A later declaration of the name replaced this one; its end is the later one's. Readers see a failure.
			const end = () => {
				if (runtime.pendingNamespaces.get(namespace.name) === entry)
					runtime.pendingNamespaces.delete(namespace.name);
			};
			entry.ready.then(end, end);
		},

		getPendingNamespaces() {
			assertActive();
			return [...runtime.pendingNamespaces.values()];
		},

		getSettings() {
			assertActive();
			return runtime.getSettings();
		},

		setActiveTools(toolNames: string[]): void {
			assertActive();
			runtime.setActiveTools(toolNames);
		},

		getCommands() {
			assertActive();
			return runtime.getCommands();
		},

		setModel(model) {
			assertActive();
			return runtime.setModel(model);
		},

		getThinkingLevel() {
			assertActive();
			return runtime.getThinkingLevel();
		},

		setThinkingLevel(level) {
			assertActive();
			runtime.setThinkingLevel(level);
		},

		registerProvider(providerOrName: Provider | string, config?: ProviderConfig) {
			assertRegistration();
			if (typeof providerOrName === "string") {
				if (!config) throw new Error("Provider config is required when registering by name");
				const boundConfig = bindProviderConfig(extension.path, config);
				applyRuntimeChange(() => runtime.registerProvider(providerOrName, boundConfig, extension.path));
				return;
			}
			const boundProvider = bindNativeProvider(extension.path, providerOrName);
			applyRuntimeChange(() => runtime.registerNativeProvider(boundProvider, extension.path));
		},

		unregisterProvider(name: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterProvider(name, extension.path));
		},

		registerMcpServer(name: string, config: McpServerConfig) {
			refuseUnreviewedBuiltin("mcp");
			assertActive();
			const validated = validateMcpServerConfig(name, config);
			if (typeof validated === "string") {
				throw new Error(`Invalid MCP server registered by extension "${extension.path}": ${validated}`);
			}
			const owner = runtime.mcpServers.get(name)?.extensionPath;
			if (owner !== undefined && owner !== extension.path) {
				throw new Error(`MCP server "${name}" is already registered by extension "${owner}"`);
			}
			// Names that differ only in `-` and `_` would share a namespace.
			const clash = runtime.mcpServers
				.list()
				.find((server) => server.name !== name && mcpNamespace(server.name) === mcpNamespace(name));
			if (clash) throw new Error(`MCP server "${name}" conflicts with registered server "${clash.name}"`);
			const server = { name, config: structuredClone(validated), extensionPath: extension.path };
			applyRuntimeChange(() => runtime.mcpServers.register(server));
		},

		unregisterMcpServer(name: string) {
			refuseUnreviewedBuiltin("mcp");
			assertActive();
			applyRuntimeChange(() => runtime.mcpServers.unregister(name, extension.path));
		},

		getMcpServers() {
			assertActive();
			return runtime.mcpServers.list();
		},

		registerVirtualModel<TState>(model: ExtensionVirtualModel<TState>) {
			assertRegistration();
			// Routing runs after the runner binds, so the context is created per request. The state
			// comes from the session branch that this router wrote.
			const definition: VirtualModelDefinition = {
				...model,
				route: bindExtensionMetadataCallback(extension.path, (request) =>
					model.route(request as ModelRouteRequest<TState>, runtime.createContext()),
				),
			};
			applyRuntimeChange(() => runtime.registerVirtualModel(definition, extension.path));
		},

		unregisterVirtualModel(provider: string, id: string) {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterVirtualModel(provider, id));
		},

		events: {
			emit(channel, data) {
				assertActive();
				eventBus.emit(channel, data);
			},
			on(channel, handler) {
				assertRegistration();
				const boundHandler = bindExtensionMetadataCallback(extension.path, handler);
				if (channel === NATIVE_OVERFLOW_ELIGIBLE) {
					// The generic bus swallows exceptions and awaits promises. The runner must
					// instead see whether this listener returned normally and synchronously.
					extension.nativeOverflowListeners ??= new Set();
					const listeners = extension.nativeOverflowListeners;
					listeners.add(boundHandler);
					const unsubscribe = runtime.trackEventBusSubscription(() => listeners.delete(boundHandler));
					if (state === "loading") loadingUnsubscribers.push(unsubscribe);
					return unsubscribe;
				}
				// Report a throwing handler like other extension errors. The event bus would print it with
				// console.error, which draws over the interactive TUI (#11264).
				const reportingHandler = async (data: unknown) => {
					try {
						await boundHandler(data);
					} catch (error) {
						runtime.reportError({
							extensionPath: extension.path,
							event: `events:${channel}`,
							error: error instanceof Error ? error.message : String(error),
							stack: error instanceof Error ? error.stack : undefined,
						});
					}
				};
				const unsubscribe = runtime.trackEventBusSubscription(eventBus.on(channel, reportingHandler));
				if (state === "loading") loadingUnsubscribers.push(unsubscribe);
				return unsubscribe;
			},
		},
	} as ExtensionAPI;

	return {
		api,
		commit: () => {
			if (state !== "loading") return;
			runtime.assertActive();
			for (const [name, value] of pendingFlagValues) {
				if (!runtime.flagValues.has(name)) runtime.flagValues.set(name, value);
			}
			for (const apply of pendingRuntimeChanges) apply();
			state = "active";
			clearPending();
		},
		discard: () => {
			if (state !== "loading") return;
			state = "failed";
			for (const unsubscribe of loadingUnsubscribers) unsubscribe();
			clearPending();
		},
	};
}

function isCurrentCacheToken(cacheToken: ExtensionCacheToken | undefined): cacheToken is ExtensionCacheToken {
	return (
		cacheToken !== undefined &&
		extensionCacheCwd === cacheToken.cwd &&
		extensionCacheGeneration === cacheToken.generation
	);
}

let pendingCacheWarning: string | undefined;
let cacheWarned = false;

function cacheFallback(reason: string): true {
	if (!cacheWarned) {
		cacheWarned = true;
		pendingCacheWarning = `SMARTY_JITI_CACHE_DIR ignored (${reason}); using the default jiti cache.`;
	}
	return true;
}

/** Shared jiti cache dir from SMARTY_JITI_CACHE_DIR, or true for jiti's default cache. */
function jitiFsCache(): string | true {
	const value = process.env.SMARTY_JITI_CACHE_DIR;
	if (!value) return true;
	// ponytail: fall back on bad env or Windows (no ACL validation); parents must not be writable by another UID (#10893).
	if (process.platform === "win32") return cacheFallback("unsupported-platform");
	if (!path.isAbsolute(value)) return cacheFallback("relative");
	const dir = path.resolve(value);
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(dir);
	} catch {
		return cacheFallback("not a directory");
	}
	if (stat.isSymbolicLink()) return cacheFallback("symlink");
	if (!stat.isDirectory()) return cacheFallback("not a directory");
	if (typeof process.getuid === "function") {
		if (stat.uid !== process.getuid()) return cacheFallback("foreign owner");
		if ((stat.mode & 0o022) !== 0) return cacheFallback("group-or-other writable");
	}
	return dir;
}

async function loadExtensionModule(extensionPath: string, cacheToken?: ExtensionCacheToken) {
	if (isCurrentCacheToken(cacheToken)) {
		const cachedFactory = extensionCache.get(extensionPath);
		if (cachedFactory) {
			return cachedFactory;
		}
	}

	const createJitiImpl = await getCreateJiti();
	// Compiled binaries and the bundled Node distribution use embedded modules.
	// Source TypeScript reuses host modules and root tsconfig paths. Unbundled
	// Node builds use dist aliases and do not need the bundled virtual modules.
	const resolutionOptions = usesEmbeddedModules
		? { virtualModules: await getVirtualModules(), tryNative: false }
		: isTypeScriptSourceRuntime
			? { virtualModules: await getVirtualModules(), tsconfigPaths: true }
			: { alias: getAliases() };
	const jiti = createJitiImpl(import.meta.url, {
		moduleCache: false,
		// ponytail: jiti's env flag is boolean-only; pass the shared cache path explicitly.
		fsCache: jitiFsCache(),
		...resolutionOptions,
	});

	const module = await jiti.import(canonicalizePath(extensionPath), { default: true });
	const factory = module as ExtensionFactory;
	if (typeof factory !== "function") {
		return undefined;
	}
	if (isCurrentCacheToken(cacheToken)) {
		extensionCache.set(extensionPath, factory);
	}
	return factory;
}

/**
 * Create an Extension object with empty collections.
 */
function createExtension(extensionPath: string, resolvedPath: string): Extension {
	const source = getSyntheticPathSource(extensionPath) ?? "local";
	const baseDir = isSyntheticPath(extensionPath) ? undefined : path.dirname(resolvedPath);

	return {
		path: extensionPath,
		resolvedPath,
		sourceInfo: createSyntheticSourceInfo(extensionPath, { source, baseDir }),
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

async function initializeExtension(
	factory: ExtensionFactory,
	extensionPath: string,
	resolvedPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
): Promise<Extension> {
	const extension = createExtension(extensionPath, resolvedPath);
	const load = createExtensionAPI(extension, runtime, cwd, eventBus);
	const owner = runtimeOwners.get(runtime)?.owner;
	try {
		const invokeFactory = bindExtensionMetadataCallback(extensionPath, factory, true);
		await (owner ? owner.within(() => invokeFactory(load.api)) : invokeFactory(load.api));
		owner?.assertActive();
		load.commit();
	} catch (error) {
		load.discard();
		throw error;
	}
	time(`${extensionPath} factory`, "extensions");
	return extension;
}

async function loadExtension(
	extensionPath: string,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	cacheToken?: ExtensionCacheToken,
): Promise<{ extension: Extension | null; error: string | null }> {
	const resolvedPath = resolvePath(extensionPath, cwd, { normalizeUnicodeSpaces: true });

	try {
		const owner = runtimeOwners.get(runtime)?.owner;
		if (currentSessionOwnership() && !owner) throw new Error("OWNER_RUNTIME_OWNERSHIP");
		const importModule = bindExtensionMetadataCallback(
			extensionPath,
			() => loadExtensionModule(resolvedPath, cacheToken),
			true,
		);
		const factory = await (owner ? owner.within(importModule) : importModule());
		owner?.assertActive();
		time(`${extensionPath} module import`, "extensions");
		if (!factory) {
			return { extension: null, error: `Extension does not export a valid factory function: ${extensionPath}` };
		}

		const extension = await initializeExtension(factory, extensionPath, resolvedPath, cwd, eventBus, runtime);

		return { extension, error: null };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return { extension: null, error: `Failed to load extension: ${message}` };
	}
}

const originalSenseEntries = new WeakMap<OrdinaryOwnerContext, object>();
const originalSenseLoads = new WeakSet<OrdinaryOwnerContext>();
const operationalCompositionSpecifier = "@smarty/sense/pi/operational-composition";

/** Check original evaluated namespace identity, never its shape or a supplied verifier. */
export function assertOriginalSenseEntry(context: OrdinaryOwnerContext, entry: object): void {
	if (originalSenseEntries.get(context) !== entry) throw new Error("OWNER_SENSE_ORIGINAL_ENTRY_REQUIRED");
	assertOrdinaryOwner(context);
}

/** Load only the descriptor-pinned Sense entry with original private ports. */
export async function loadOwnedSenseExtension(context: OrdinaryOwnerContext): Promise<LoadExtensionsResult> {
	assertOrdinaryOwner(context);
	if (originalSenseLoads.has(context)) throw new Error("OWNER_SENSE_ORIGINAL_ENTRY_ONCE");
	originalSenseLoads.add(context);
	const extensionPath = context.decision.record.sense.path;
	const nativeRequire = createRequire(extensionPath);
	const compositionPath = nativeRequire.resolve(operationalCompositionSpecifier);
	context.holdSenseCompositionModule(compositionPath);
	// Native cache only: never fall back to another Jiti copy of the registry.
	// Original C3 startup admission must cover this same canonical external graph.
	const composition: unknown = bindExtensionMetadataCallback(
		extensionPath,
		() => nativeRequire(compositionPath),
		true,
	)();
	context.checkSenseCompositionModule();
	if (
		!composition ||
		typeof composition !== "object" ||
		!("receiveOrdinaryOperationalCollector" in composition) ||
		!("receiveOriginalOperationalCollector" in composition) ||
		typeof composition.receiveOriginalOperationalCollector !== "function"
	)
		throw new Error("OWNER_SENSE_COMPOSITION_MODULE_IDENTITY");
	const runtime = createOwnedExtensionRuntime(context.owner);
	const eventBus = createEventBus();
	const [createJitiImpl, virtualModules] = await context.within(() =>
		Promise.all([getCreateJiti(), getVirtualModules()]),
	);
	context.assertActive();
	// Same namespace object the extension virtual modules expose as the bundled ordinary entry.
	const bundledOrdinary = virtualModules["@earendil-works/pi-coding-agent/ordinary"];
	if (
		!bundledOrdinary ||
		typeof bundledOrdinary !== "object" ||
		!("receiveOrdinaryOperationalCollector" in bundledOrdinary) ||
		composition.receiveOrdinaryOperationalCollector !== bundledOrdinary.receiveOrdinaryOperationalCollector
	)
		throw new Error("OWNER_SENSE_COMPOSITION_MODULE_IDENTITY");
	const loader = createJitiImpl(import.meta.url, {
		fsCache: false,
		moduleCache: false,
		virtualModules: { ...virtualModules, [operationalCompositionSpecifier]: composition },
		tryNative: false,
		alias: {},
		nativeModules: [],
		transformModules: [],
		tsconfigPaths: false,
	});
	const loaded: unknown = context.within(
		bindExtensionMetadataCallback(
			extensionPath,
			() =>
				loader.evalModule(context.readSenseEntry(), {
					filename: extensionPath,
					async: false,
					forceTranspile: true,
				}),
			true,
		),
	);
	context.assertActive();
	if (!loaded || typeof loaded !== "object") throw new Error("OWNER_SENSE_ENTRY_REQUIRED");
	context.checkSenseCompositionModule();
	if (
		!("receiveOriginalOperationalCollector" in loaded) ||
		loaded.receiveOriginalOperationalCollector !== composition.receiveOriginalOperationalCollector
	)
		throw new Error("OWNER_SENSE_COMPOSITION_MODULE_IDENTITY");
	if (originalSenseEntries.has(context)) throw new Error("OWNER_SENSE_ORIGINAL_ENTRY_ONCE");
	originalSenseEntries.set(context, loaded);
	const factory = createOrdinarySenseExtension(context, loaded as OrdinarySenseEntry);
	const extension = await initializeExtension(
		factory,
		extensionPath,
		extensionPath,
		context.owner.manager.getCwd(),
		eventBus,
		runtime,
	);
	context.assertSenseInstalled();
	if (
		!extension.tools.has("sense") ||
		runtime.pendingProviderRegistrations.length ||
		runtime.pendingNativeProviderRegistrations.length ||
		runtime.pendingVirtualModelRegistrations.length ||
		runtime.mcpServers.list().length
	) {
		throw new Error("OWNER_SENSE_ENTRY_CONTRACT");
	}
	return { extensions: [extension], errors: [], runtime };
}

/**
 * Create an Extension from an inline factory function.
 */
export async function loadExtensionFromFactory(
	factory: ExtensionFactory,
	cwd: string,
	eventBus: EventBus,
	runtime: ExtensionRuntime,
	extensionPath = "<inline>",
): Promise<Extension> {
	const resolvedCwd = resolvePath(cwd);
	return initializeExtension(factory, extensionPath, extensionPath, resolvedCwd, eventBus, runtime);
}

/**
 * Load extensions from paths.
 */
async function loadExtensionsInternal(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
	useCache = false,
): Promise<LoadExtensionsResult> {
	const extensions: Extension[] = [];
	const errors: Array<{ path: string; error: string }> = [];
	const warnings: Array<{ path: string; warning: string }> = [];
	const cacheToken = useCache ? useExtensionCacheCwd(cwd) : undefined;
	const resolvedCwd = cacheToken?.cwd ?? resolvePath(cwd);
	const resolvedEventBus = eventBus ?? createEventBus();
	const resolvedRuntime = runtime ?? createExtensionRuntime();

	for (const extPath of paths) {
		const { extension, error } = await loadExtension(
			extPath,
			resolvedCwd,
			resolvedEventBus,
			resolvedRuntime,
			cacheToken,
		);
		if (pendingCacheWarning) {
			warnings.push({ path: "", warning: pendingCacheWarning });
			pendingCacheWarning = undefined;
		}

		if (error) {
			errors.push({ path: extPath, error });
			continue;
		}

		if (extension) {
			extensions.push(extension);
		}
	}

	return {
		extensions,
		errors,
		warnings,
		runtime: resolvedRuntime,
	};
}

export async function loadExtensions(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	return loadExtensionsInternal(paths, cwd, eventBus, runtime);
}

export async function loadExtensionsCached(
	paths: string[],
	cwd: string,
	eventBus?: EventBus,
	runtime?: ExtensionRuntime,
): Promise<LoadExtensionsResult> {
	return loadExtensionsInternal(paths, cwd, eventBus, runtime, true);
}

function isExtensionFile(name: string): boolean {
	return name.endsWith(".ts") || name.endsWith(".js");
}

/**
 * Resolve extension entry points from a directory.
 *
 * Checks for:
 * 1. package.json with "pi.extensions" field -> returns declared paths
 * 2. index.ts or index.js -> returns the index file
 *
 * Returns resolved paths or null if no entry points found.
 */
function resolveExtensionEntries(dir: string): string[] | null {
	// Check for package.json with "pi" field first
	const packageJsonPath = path.join(dir, "package.json");
	if (fs.existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const entries: string[] = [];
			for (const extPath of manifest.extensions) {
				const resolvedExtPath = path.resolve(dir, extPath);
				if (fs.existsSync(resolvedExtPath)) {
					entries.push(resolvedExtPath);
				}
			}
			if (entries.length > 0) {
				return entries;
			}
		}
	}

	// Check for index.ts or index.js
	const indexTs = path.join(dir, "index.ts");
	const indexJs = path.join(dir, "index.js");
	if (fs.existsSync(indexTs)) {
		return [indexTs];
	}
	if (fs.existsSync(indexJs)) {
		return [indexJs];
	}

	return null;
}

/**
 * Discover extensions in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/* /index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/* /package.json` with "pi" field → load what it declares
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 */
function discoverExtensionsInDir(dir: string): string[] {
	if (!fs.existsSync(dir)) {
		return [];
	}

	const discovered: string[] = [];

	try {
		const entries = fs.readdirSync(dir, { withFileTypes: true });

		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);

			// 1. Direct files: *.ts or *.js
			if ((entry.isFile() || entry.isSymbolicLink()) && isExtensionFile(entry.name)) {
				discovered.push(entryPath);
				continue;
			}

			// 2 & 3. Subdirectories
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				const entries = resolveExtensionEntries(entryPath);
				if (entries) {
					discovered.push(...entries);
				}
			}
		}
	} catch {
		return [];
	}

	return discovered;
}

/**
 * Discover and load extensions from standard locations.
 */
export async function discoverAndLoadExtensions(
	configuredPaths: string[],
	cwd: string,
	agentDir: string = getAgentDir(),
	eventBus?: EventBus,
): Promise<LoadExtensionsResult> {
	const resolvedCwd = resolvePath(cwd);
	const resolvedAgentDir = resolvePath(agentDir);
	const allPaths: string[] = [];
	const seen = new Set<string>();

	const addPaths = (paths: string[]) => {
		for (const p of paths) {
			const pathKey = getResourcePathKey(p);
			if (!seen.has(pathKey)) {
				seen.add(pathKey);
				allPaths.push(p);
			}
		}
	};

	// 1. Project-local extensions: cwd/${CONFIG_DIR_NAME}/extensions/
	const localExtDir = path.join(resolvedCwd, CONFIG_DIR_NAME, "extensions");
	addPaths(discoverExtensionsInDir(localExtDir));

	// 2. Global extensions: agentDir/extensions/
	const globalExtDir = path.join(resolvedAgentDir, "extensions");
	addPaths(discoverExtensionsInDir(globalExtDir));

	// 3. Explicitly configured paths
	for (const p of configuredPaths) {
		const resolved = resolvePath(p, resolvedCwd, { normalizeUnicodeSpaces: true });
		if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
			// Check for package.json with pi manifest or index.ts
			const entries = resolveExtensionEntries(resolved);
			if (entries) {
				addPaths(entries);
				continue;
			}
			// No explicit entries - discover individual files in directory
			addPaths(discoverExtensionsInDir(resolved));
			continue;
		}

		addPaths([resolved]);
	}

	return loadExtensions(allPaths, resolvedCwd, eventBus);
}

import { dirname, join } from "node:path";
import {
	type AnyModel,
	type Api,
	type ApiStreamOptions,
	type AssistantImages,
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type AuthCheck,
	type AuthInteraction,
	type AuthOperationOptions,
	type AuthResult,
	type AuthType,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierOptions,
	type ClassifierResult,
	type Context,
	type Credential,
	type CredentialInfo,
	type CredentialStore,
	clampThinkingLevel,
	createModels,
	createRequestImagesOmittedDiagnostic,
	type DeferredCancelOptions,
	type DeferredFetchOptions,
	type DeferredHandle,
	getOAuthDiagnosticSecrets,
	getOpenCodeSessionHeaders,
	type ImageApi,
	type ImageModel,
	type ImagesContext,
	type ImagesOptions,
	type LoginOptions,
	lazyStream,
	type Message,
	type Model,
	type Models,
	type ModelsApiStreamOptions,
	type ModelsClassifierOptions,
	type ModelsDeferredCancelOptions,
	type ModelsDeferredFetchOptions,
	ModelsError,
	type ModelsImagesOptions,
	type ModelsRefreshOptions,
	type ModelsRefreshResult,
	type ModelsRequestTransforms,
	type ModelsSimpleStreamOptions,
	type ModelsStore,
	type ModelThinkingLevel,
	type ModelType,
	type ModelTypeMap,
	type MutableModels,
	normalizeContext,
	type Provider,
	type ProviderHeaders,
	type ProviderRequestOptions,
	protectAssistantMessageStream,
	requestSetupError,
	SafeSetupError,
	type SimpleStreamOptions,
	type StreamOptions,
} from "@earendil-works/pi-ai";
import * as builtinProviderCatalog from "@earendil-works/pi-ai/providers/all";
import { personalizeOpenRouterCatalog } from "@earendil-works/pi-ai/providers/openrouter";
import {
	assertChatModel,
	assertClassifierInputSupported,
	assertClassifierModel,
	assertImageModel,
	classifierErrorResult,
	imageErrorResult,
	protectOperationError,
	protectOperationResult,
} from "@earendil-works/pi-ai/utils/model-operations";
import { fitRequestImages, RequestTooLargeError } from "@earendil-works/pi-ai/utils/request-size";
import { getAgentDir } from "../config.ts";
import { operationSignal, raceWithAbortSignal } from "../utils/abort.ts";
import { AuthStorage as DefaultAuthStorage, ReadOnlyAuthStorage } from "./auth-storage.ts";
import { withoutCatalogFallbacks } from "./catalog-fallback-policy.ts";
import { PI_GOOGLE_AI_ULTRA_CLIENT } from "./client-identity.ts";
import { ModelConfig } from "./model-config.ts";
import { ModelPolicyError, type ModelPolicyTarget } from "./model-policy.ts";
import { FileModelsStore, InMemoryCodingAgentModelsStore } from "./models-store.ts";
import { ORDINARY_CREDENTIAL_PLACEHOLDER } from "./ordinary-credential-delivery.ts";
import { assertOrdinaryOwner, type OrdinaryOwnerContext, ordinaryOwnerOf } from "./ordinary-owner-context.ts";
import {
	type AuthStatus,
	type CompatibilityRequestConfig,
	composeModelProvider,
	configuredRequestAuthStatus,
	type ProviderConfigInput,
	resolveCompatibilityRequestConfig,
	resolveConfiguredModelHeaders,
	validateExtensionProvider,
} from "./provider-composer.ts";
import { withPersonalizedCatalog, withRemoteCatalog } from "./remote-catalog-provider.ts";
import { RuntimeCredentials } from "./runtime-credentials.ts";
import { currentSessionOwnership } from "./session-ownership.ts";
import { SettingsManager } from "./settings-manager.ts";
import {
	createVirtualModel,
	findLatestResponse,
	isVirtualModel,
	type ModelRoute,
	type ModelRouteReason,
	type VirtualModelDefinition,
	withVirtualModels,
} from "./virtual-models.ts";

export { ModelPolicyError } from "./model-policy.ts";

interface RegisteredVirtualModel {
	model: Model<Api>;
	route: VirtualModelDefinition["route"];
}

interface ModelRuntimeSnapshot {
	all: readonly Model<Api>[];
	available: readonly Model<Api>[];
	configuredProviders: ReadonlySet<string>;
	storedProviders: ReadonlySet<string>;
	auth: ReadonlyMap<string, AuthCheck | undefined>;
}

export interface CreateModelRuntimeOptions {
	/** Credential storage. Defaults to the file at authPath. */
	credentials?: CredentialStore;
	authPath?: string;
	modelsPath?: string | null;
	modelsStore?: ModelsStore;
	modelsStorePath?: string;
	/** Allow create() to refresh model catalogs over the network. Defaults to false. */
	allowModelNetwork?: boolean;
	/** Timeout for the create-time network model refresh. */
	modelRefreshTimeoutMs?: number;
	catalogBaseUrl?: string;
	/** Optional caller cancellation for initial cache restoration and availability checks. */
	signal?: AbortSignal;
	/** Skip initial catalog and availability refresh. Static models remain available. */
	refreshOnCreate?: boolean;
	/** Settings used for request admission and model listings. Defaults to cwd and the runtime's agent directory. */
	settingsManager?: SettingsManager;
}

export interface ModelRuntimeAuthOverrides extends AuthOperationOptions {
	apiKey?: string;
	env?: Record<string, string>;
	/** Require this much remaining OAuth-token validity; defaults to five minutes. */
	minOAuthValidityMs?: number;
}

export type CredentialSynchronizationOperation = "login" | "logout" | "setRuntimeApiKey" | "removeRuntimeApiKey";

/** Credentials changed successfully, but the local model/auth snapshot could not be synchronized. */
export class CredentialSynchronizationError extends Error {
	readonly providerId: string;
	readonly operation: CredentialSynchronizationOperation;
	readonly credential: Credential | undefined;

	constructor(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		options: ErrorOptions,
	) {
		super(`Credential ${operation} committed for ${providerId}, but local synchronization failed`, options);
		this.name = "CredentialSynchronizationError";
		this.providerId = providerId;
		this.operation = operation;
		this.credential = credential;
	}
}

function mergeHeaders(
	base: ProviderHeaders | undefined,
	override: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
	if (!base && !override) return undefined;
	const merged = { ...base };
	for (const [name, value] of Object.entries(override ?? {})) {
		const lowerName = name.toLowerCase();
		for (const existingName of Object.keys(merged)) {
			if (existingName.toLowerCase() === lowerName) delete merged[existingName];
		}
		merged[name] = value;
	}
	return merged;
}

/**
 * Configured pi-ai Models collection used by coding-agent and SDK consumers.
 * Chat methods accept per-request settings as their fourth argument for image budgets, read at dispatch.
 * Omitted settings use the live create-time settings, independent of later model-policy registrations.
 */
export class ModelRuntime implements Models {
	/** One shared admission guard for an unattended dispatch, including warming and summaries. */
	providerRequestGuard?: { beforeProviderRequest: () => void; signal: AbortSignal };
	readonly #ordinaryOwner?: OrdinaryOwnerContext;
	private readonly models: MutableModels;
	private readonly policySettings = new Map<SettingsManager, number>();
	private readonly requestSettings: SettingsManager;
	private readonly credentials: RuntimeCredentials;
	private readonly defaultBuiltins: ReadonlyMap<string, Provider>;
	private readonly builtins = new Map<string, Provider>();
	private readonly nativeExtensionProviders = new Map<string, Provider>();
	private readonly extensionProviders = new Map<string, ProviderConfigInput>();
	/** Virtual models by provider id, then model id. */
	private readonly virtualModels = new Map<string, Map<string, RegisteredVirtualModel>>();
	private readonly compositionErrors = new Map<string, string>();
	private readonly modelsPath: string | undefined;
	private readonly modelNetworkEnabled: boolean;
	private config: ModelConfig;
	private snapshot: ModelRuntimeSnapshot = {
		all: [],
		available: [],
		configuredProviders: new Set(),
		storedProviders: new Set(),
		auth: new Map(),
	};
	private availabilityRefreshSeq = 0;
	private availabilityErrorSeq = 0;
	private readonly providerAvailabilitySeq = new Map<string, number>();
	private availabilityError: string | undefined;
	private readonly credentialOperations = new Map<string, Promise<unknown>>();

	private constructor(
		credentials: RuntimeCredentials,
		config: ModelConfig,
		modelsPath: string | undefined,
		modelsStore: ModelsStore,
		providers: readonly Provider[],
		modelNetworkEnabled: boolean,
		ordinaryOwner?: OrdinaryOwnerContext,
		requestSettings = SettingsManager.inMemory(),
	) {
		this.#ordinaryOwner = ordinaryOwner;
		this.requestSettings = requestSettings;
		this.credentials = credentials;
		this.config = config;
		this.modelsPath = modelsPath;
		this.modelNetworkEnabled = modelNetworkEnabled;
		this.defaultBuiltins = new Map(providers.map((provider) => [provider.id, provider]));
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		this.models = createModels({ credentials, modelsStore });
		this.rebuildProviders();
	}

	static async create(options: CreateModelRuntimeOptions = {}): Promise<ModelRuntime> {
		const owner = ordinaryOwnerOf(options);
		if (!owner && currentSessionOwnership()) throw new Error("OWNER_RUNTIME_OWNERSHIP");
		if (owner) {
			assertOrdinaryOwner(owner);
			options = Object.freeze({ ...options });
			if (
				options.credentials ||
				options.allowModelNetwork !== false ||
				options.refreshOnCreate !== false ||
				!(options.modelsStore instanceof InMemoryCodingAgentModelsStore)
			)
				throw new Error("OWNER_MODEL_RUNTIME_INPUT");
		}
		const credentials = new RuntimeCredentials(
			options.credentials ??
				(owner ? new ReadOnlyAuthStorage(options.authPath) : DefaultAuthStorage.create(options.authPath)),
		);
		const modelsPath =
			options.modelsPath === null ? undefined : (options.modelsPath ?? join(getAgentDir(), "models.json"));
		const config = await (owner ? owner.within(() => ModelConfig.load(modelsPath)) : ModelConfig.load(modelsPath));
		owner?.assertActive();
		const modelsStore =
			options.modelsStore ??
			(modelsPath
				? new FileModelsStore(options.modelsStorePath ?? join(dirname(modelsPath), "models-store.json"))
				: new InMemoryCodingAgentModelsStore());
		const builtinModelDataGeneratedAt = builtinProviderCatalog.getBuiltinModelDataGeneratedAt();
		const providers = [
			...builtinProviderCatalog.builtinProviders(),
			builtinProviderCatalog.googleAiUltraProvider(PI_GOOGLE_AI_ULTRA_CLIENT),
		].map((provider) => {
			if (provider.id === "radius") return provider;
			// OpenRouter narrows the catalog to the models, limits and prices of the user's key.
			if (provider.id === "openrouter") {
				return withPersonalizedCatalog(
					provider,
					personalizeOpenRouterCatalog,
					options.catalogBaseUrl,
					builtinModelDataGeneratedAt,
				);
			}
			return withRemoteCatalog(provider, options.catalogBaseUrl, builtinModelDataGeneratedAt);
		});
		const settingsManager =
			options.settingsManager ??
			SettingsManager.create(
				process.cwd(),
				options.authPath ? dirname(options.authPath) : modelsPath ? dirname(modelsPath) : getAgentDir(),
			);
		const runtime = new ModelRuntime(
			credentials,
			config,
			modelsPath,
			modelsStore,
			providers,
			!owner && process.env.PI_OFFLINE === undefined,
			owner,
			settingsManager,
		);
		runtime.addModelPolicy(settingsManager);
		runtime.configureRadiusProviders();
		runtime.rebuildProviders();
		const refreshFromNetwork = runtime.modelNetworkEnabled && options.allowModelNetwork === true;
		const controller =
			refreshFromNetwork && options.modelRefreshTimeoutMs !== undefined ? new AbortController() : undefined;
		const timeout = controller ? setTimeout(() => controller.abort(), options.modelRefreshTimeoutMs) : undefined;
		const signal = controller
			? options.signal
				? AbortSignal.any([options.signal, controller.signal])
				: controller.signal
			: options.signal;
		try {
			if (options.refreshOnCreate !== false) {
				await runtime.refresh({ allowNetwork: refreshFromNetwork, signal });
			}
		} finally {
			if (timeout) clearTimeout(timeout);
		}
		owner?.assertActive();
		return runtime;
	}

	private configureRadiusProviders(): void {
		this.builtins.clear();
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		for (const providerId of this.config.getProviderIds()) {
			const config = this.config.getProvider(providerId);
			if (config?.oauth !== "radius" || !config.baseUrl) continue;
			this.builtins.set(
				providerId,
				builtinProviderCatalog.radiusProvider({
					id: providerId,
					name: config.name ?? providerId,
					gateway: config.baseUrl.replace(/\/v1\/?$/u, ""),
				}),
			);
		}
	}

	private providerIds(): Set<string> {
		return new Set([
			...this.builtins.keys(),
			...this.nativeExtensionProviders.keys(),
			...this.config.getProviderIds(),
			...this.extensionProviders.keys(),
			...this.virtualModels.keys(),
		]);
	}

	/** Returns the provider without virtual models, or undefined when only virtual models define it. */
	private recomposeProvider(providerId: string): Provider | undefined {
		const provider = this.composeProvider(providerId);
		const virtualModels = [...(this.virtualModels.get(providerId)?.values() ?? [])].map((entry) => entry.model);
		if (virtualModels.length > 0) this.models.setProvider(withVirtualModels(providerId, provider, virtualModels));
		else if (provider) this.models.setProvider(provider);
		else this.models.deleteProvider(providerId);
		return provider;
	}

	/** The provider without virtual models, or undefined when nothing defines it. */
	private composeProvider(providerId: string): Provider | undefined {
		const builtin = this.builtins.get(providerId);
		// Catalog models carry no server-side refusal fallback; models.json can still set one.
		const base = this.nativeExtensionProviders.get(providerId) ?? (builtin && withoutCatalogFallbacks(builtin));
		const extension = this.extensionProviders.get(providerId);
		if (!this.config.getProvider(providerId) && !extension) {
			// No overlays: use the builtin as is (apart from the catalog fallbacks above) so its
			// auth/login/stream behavior is exact.
			this.compositionErrors.delete(providerId);
			return base;
		}
		try {
			const provider = composeModelProvider(providerId, base, this.config, extension);
			this.compositionErrors.delete(providerId);
			return provider;
		} catch (error) {
			this.compositionErrors.set(providerId, error instanceof Error ? error.message : String(error));
			return base;
		}
	}

	private rebuildProviders(): void {
		this.models.clearProviders();
		this.compositionErrors.clear();
		for (const providerId of this.providerIds()) this.recomposeProvider(providerId);
		this.updateModelSnapshot();
	}

	private updateModelSnapshot(): void {
		const all = [...this.models.getModels()];
		this.snapshot = {
			...this.snapshot,
			all,
			available: all.filter((model) => this.snapshot.configuredProviders.has(model.provider)),
		};
	}

	private async runAvailabilityRefresh(seq: number, errorSeq: number, signal: AbortSignal): Promise<void> {
		const providers = this.models.getProviders();
		const [available, checks, credentials] = await Promise.all([
			this.models.getAvailable(undefined, { signal }),
			Promise.all(
				providers.map(
					async (provider): Promise<[string, AuthCheck | undefined]> => [
						provider.id,
						await this.models.checkAuth(provider.id, { signal }),
					],
				),
			),
			this.credentials.list({ signal }),
		]);
		if (seq !== this.availabilityRefreshSeq) return;
		const auth = new Map(checks);
		const configuredProviders = new Set(
			checks
				.filter((entry): entry is [string, AuthCheck] => entry[1] !== undefined)
				.map(([providerId]) => providerId),
		);
		this.snapshot = {
			all: [...this.models.getModels()],
			available: [...available],
			configuredProviders,
			storedProviders: new Set(credentials.map((entry) => entry.providerId)),
			auth,
		};
		if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
	}

	private queueAvailabilityRefresh(signal?: AbortSignal): Promise<void> {
		const seq = ++this.availabilityRefreshSeq;
		for (const [providerId, providerSeq] of this.providerAvailabilitySeq) {
			this.providerAvailabilitySeq.set(providerId, providerSeq + 1);
		}
		const errorSeq = ++this.availabilityErrorSeq;
		const effectiveSignal = operationSignal(signal);
		return this.runAvailabilityRefresh(seq, errorSeq, effectiveSignal).catch((error) => {
			if (errorSeq === this.availabilityErrorSeq && !effectiveSignal.aborted) {
				this.availabilityError = error instanceof Error ? error.message : String(error);
			}
			throw error;
		});
	}

	private async refreshProviderAvailability(providerId: string, signal: AbortSignal): Promise<void> {
		// Invalidate any full availability pass that started before this credential change.
		++this.availabilityRefreshSeq;
		const providerSeq = (this.providerAvailabilitySeq.get(providerId) ?? 0) + 1;
		this.providerAvailabilitySeq.set(providerId, providerSeq);
		const errorSeq = ++this.availabilityErrorSeq;
		try {
			const [available, auth, credential] = await Promise.all([
				this.models.getAvailable(providerId, { signal }),
				this.models.checkAuth(providerId, { signal }),
				this.credentials.read(providerId, { signal }),
			]);
			signal.throwIfAborted();
			if (this.providerAvailabilitySeq.get(providerId) !== providerSeq) return;
			const configuredProviders = new Set(this.snapshot.configuredProviders);
			const storedProviders = new Set(this.snapshot.storedProviders);
			const authByProvider = new Map(this.snapshot.auth);
			if (auth) {
				configuredProviders.add(providerId);
				authByProvider.set(providerId, auth);
			} else {
				configuredProviders.delete(providerId);
				authByProvider.delete(providerId);
			}
			if (credential) storedProviders.add(providerId);
			else storedProviders.delete(providerId);
			const all = [...this.models.getModels()];
			const availableById = new Map(
				[...this.snapshot.available.filter((model) => model.provider !== providerId), ...available].map((model) => [
					`${model.provider}\0${model.id}`,
					model,
				]),
			);
			this.snapshot = {
				all,
				available: all.flatMap((model) => availableById.get(`${model.provider}\0${model.id}`) ?? []),
				configuredProviders,
				storedProviders,
				auth: authByProvider,
			};
			if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
		} catch (error) {
			if (
				this.providerAvailabilitySeq.get(providerId) === providerSeq &&
				errorSeq === this.availabilityErrorSeq &&
				!signal.aborted
			) {
				this.availabilityError = error instanceof Error ? error.message : String(error);
			}
			throw error;
		}
	}

	getProviders(): readonly Provider[] {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_HANDLE_SCOPE");
		return this.models.getProviders();
	}

	getProvider(providerId: string): Provider | undefined {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_HANDLE_SCOPE");
		return this.models.getProvider(providerId);
	}

	/** Bind settings until the returned disposer runs, preserving every other registration. */
	addModelPolicy(settingsManager: SettingsManager): () => void {
		this.policySettings.set(settingsManager, (this.policySettings.get(settingsManager) ?? 0) + 1);
		let disposed = false;
		return () => {
			if (disposed) return;
			disposed = true;
			const remaining = this.policySettings.get(settingsManager)! - 1;
			if (remaining === 0) this.policySettings.delete(settingsManager);
			else this.policySettings.set(settingsManager, remaining);
		};
	}

	isModelAllowed(model: ModelPolicyTarget): boolean {
		return [...this.policySettings.keys()].every((settings) => settings.isModelAllowed(model));
	}

	private assertModelAllowed(model: ModelPolicyTarget, handle?: DeferredHandle): void {
		if (!this.isModelAllowed(model)) throw new ModelPolicyError(model);
		if (handle) this.assertModelAllowed({ provider: handle.provider, id: handle.modelId });
	}

	/** includeDisallowed retains full metadata for explicit selection, never request admission. */
	getModels(providerId?: string, options?: { includeDisallowed?: boolean }): readonly Model<Api>[] {
		const models = this.models.getModels(providerId);
		return options?.includeDisallowed ? models : models.filter((model) => this.isModelAllowed(model));
	}

	getModel(providerId: string, modelId: string): Model<Api> | undefined {
		return this.models.getModel(providerId, modelId);
	}

	getModelsOfType<TType extends ModelType>(type: TType, providerId?: string): readonly ModelTypeMap[TType][] {
		return this.models.getModelsOfType(type, providerId).filter((model) => this.isModelAllowed(model));
	}

	getModelOfType<TType extends ModelType>(
		type: TType,
		providerId: string,
		modelId: string,
	): ModelTypeMap[TType] | undefined {
		return this.models.getModelOfType(type, providerId, modelId);
	}

	getAllModels(providerId?: string): readonly AnyModel[] {
		return this.models.getAllModels(providerId).filter((model) => this.isModelAllowed(model));
	}

	async getAvailableOfType<TType extends ModelType>(
		type: TType,
		providerId?: string,
		options?: AuthOperationOptions,
	): Promise<readonly ModelTypeMap[TType][]> {
		// The ordinary owner may use only its one allowed chat model.
		if (this.#ordinaryOwner)
			return type === "chat"
				? (this.getAvailable(providerId, options) as Promise<readonly ModelTypeMap[TType][]>)
				: this.getAvailable(providerId, options).then(() => []);
		return (await this.models.getAvailableOfType(type, providerId, options)).filter((model) =>
			this.isModelAllowed(model),
		);
	}

	async getAllAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]> {
		if (this.#ordinaryOwner) return this.getAvailable(providerId, options);
		return (await this.models.getAllAvailable(providerId, options)).filter((model) => this.isModelAllowed(model));
	}

	async checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined> {
		if (this.#ordinaryOwner) {
			this.#ordinaryOwner.assertCredentialBinding();
			options?.signal?.throwIfAborted();
			return providerId === this.#ordinaryOwner.decision.record.provider.provider
				? { type: "api_key", source: "protected H delivery" }
				: undefined;
		}
		return this.models.checkAuth(providerId, options);
	}

	async getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> {
		if (this.#ordinaryOwner) {
			this.#ordinaryOwner.assertCredentialBinding();
			options?.signal?.throwIfAborted();
			const allowed = this.#ordinaryOwner.decision.record.provider;
			return this.models
				.getModels(providerId)
				.filter(
					(model) =>
						model.provider === allowed.provider &&
						model.id === allowed.model &&
						model.api === allowed.api &&
						this.isModelAllowed(model),
				);
		}
		if (providerId) {
			const errorSeq = ++this.availabilityErrorSeq;
			try {
				const available = await this.models.getAvailable(providerId, options);
				if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
				return available.filter((model) => this.isModelAllowed(model));
			} catch (error) {
				if (errorSeq === this.availabilityErrorSeq && !options?.signal?.aborted) {
					this.availabilityError = error instanceof Error ? error.message : String(error);
				}
				throw error;
			}
		}
		await this.queueAvailabilityRefresh(options?.signal);
		return this.snapshot.available.filter((model) => this.isModelAllowed(model));
	}

	getAvailableSnapshot(): readonly Model<Api>[] {
		if (this.#ordinaryOwner) {
			this.#ordinaryOwner.assertCredentialBinding();
			const allowed = this.#ordinaryOwner.decision.record.provider;
			return this.snapshot.all.filter(
				(model) =>
					model.provider === allowed.provider &&
					model.id === allowed.model &&
					model.api === allowed.api &&
					this.isModelAllowed(model),
			);
		}
		return this.snapshot.available.filter((model) => this.isModelAllowed(model));
	}

	getError(): string | undefined {
		const errors: string[] = [];
		const configError = this.config.getError();
		if (configError) errors.push(configError);
		for (const [providerId, error] of this.compositionErrors) {
			errors.push(`Provider "${providerId}": ${error}`);
		}
		if (this.availabilityError) errors.push(`Availability refresh: ${this.availabilityError}`);
		return errors.length > 0 ? errors.join("\n\n") : undefined;
	}

	getRegisteredProviderConfig(providerId: string): ProviderConfigInput | undefined {
		return this.extensionProviders.get(providerId);
	}

	getRegisteredProviderIds(): readonly string[] {
		return [...new Set([...this.extensionProviders.keys(), ...this.nativeExtensionProviders.keys()])];
	}

	getRegisteredNativeProvider(providerId: string): Provider | undefined {
		return this.nativeExtensionProviders.get(providerId);
	}

	/** @internal Compatibility fallback for ModelRegistry when provider auth is unconfigured. */
	getCompatibilityRequestConfig(model: Model<Api>): CompatibilityRequestConfig {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_HANDLE_SCOPE");
		return resolveCompatibilityRequestConfig(
			model,
			this.config.getProvider(model.provider),
			this.extensionProviders.get(model.provider),
		);
	}

	isUsingOAuth(providerId: string): boolean {
		return this.snapshot.auth.get(providerId)?.type === "oauth";
	}

	isUsingSubscription(providerId: string): boolean {
		return this.isUsingOAuth(providerId) && this.models.getProvider(providerId)?.auth.oauth?.isSubscription === true;
	}

	hasConfiguredAuth(providerId: string): boolean {
		if (this.#ordinaryOwner) {
			this.#ordinaryOwner.assertCredentialBinding();
			return providerId === this.#ordinaryOwner.decision.record.provider.provider;
		}
		return this.snapshot.configuredProviders.has(providerId);
	}

	getAuth(providerId: string, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	getAuth(model: AnyModel, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	async getAuth(
		providerOrModel: string | AnyModel,
		overrides: ModelRuntimeAuthOverrides = {},
	): Promise<AuthResult | undefined> {
		// Auxiliary callers may resolve credentials before entering the stream boundary.
		if (typeof providerOrModel !== "string") this.assertModelAllowed(providerOrModel);
		const owner = this.#ordinaryOwner;
		if (owner) {
			owner.assertCredentialBinding();
			const allowed = owner.decision.record.provider;
			const providerId = typeof providerOrModel === "string" ? providerOrModel : providerOrModel.provider;
			if (
				providerId !== allowed.provider ||
				(overrides.apiKey !== undefined && overrides.apiKey !== ORDINARY_CREDENTIAL_PLACEHOLDER) ||
				overrides.env !== undefined ||
				(typeof providerOrModel !== "string" &&
					(providerOrModel.id !== allowed.model || providerOrModel.api !== allowed.api))
			) {
				throw new Error("OWNER_AUTH_SCOPE");
			}
			overrides.signal?.throwIfAborted();
			// The original transport alone receives the credential at final dispatch.
			return {
				auth: { apiKey: ORDINARY_CREDENTIAL_PLACEHOLDER, baseUrl: allowed.baseUrl },
				source: "protected H delivery",
			};
		}
		if (typeof providerOrModel === "string") return this.models.getAuth(providerOrModel, overrides);
		const resolution = await this.models.getAuth(providerOrModel, overrides);
		if (!resolution) return undefined;
		const configuredHeaders = resolveConfiguredModelHeaders(
			providerOrModel,
			this.config.getProvider(providerOrModel.provider),
			this.extensionProviders.get(providerOrModel.provider),
			{ ...(resolution.env ?? {}), ...(overrides.env ?? {}) },
		);
		return {
			...resolution,
			auth: {
				...resolution.auth,
				headers: mergeHeaders(resolution.auth.headers, configuredHeaders),
			},
		};
	}

	private enqueueCredentialOperation<T>(providerId: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
		const previous = this.credentialOperations.get(providerId) ?? Promise.resolve();
		let markStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const operation = (async () => {
			await previous.catch(() => {});
			signal.throwIfAborted();
			markStarted?.();
			return task();
		})();
		const tail = operation.catch(() => {});
		this.credentialOperations.set(providerId, tail);
		void tail.then(() => {
			if (this.credentialOperations.get(providerId) === tail) this.credentialOperations.delete(providerId);
		});
		return raceWithAbortSignal(started, signal).then(() => operation);
	}

	private async synchronizeCredentialState(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		signal: AbortSignal,
	): Promise<void> {
		try {
			signal.throwIfAborted();
			this.recomposeProvider(providerId);
			const compositionError = this.compositionErrors.get(providerId);
			if (compositionError) throw new Error(compositionError);
			const result = await this.models.refresh({ allowNetwork: false, providers: [providerId], signal });
			if (result.aborted) signal.throwIfAborted();
			const refreshError = result.errors.get(providerId);
			if (refreshError) throw refreshError;
			this.updateModelSnapshot();
			await this.refreshProviderAvailability(providerId, signal);
		} catch (cause) {
			throw new CredentialSynchronizationError(providerId, operation, credential, { cause });
		}
	}

	setRuntimeApiKey(providerId: string, apiKey: string, options: AuthOperationOptions = {}): Promise<void> {
		if (this.#ordinaryOwner) throw new Error("OWNER_AUTH_CHANGE_REQUIRES_RECEIVING");
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.setRuntimeApiKey(providerId, apiKey);
			await this.synchronizeCredentialState(
				providerId,
				"setRuntimeApiKey",
				{ type: "api_key", key: apiKey },
				signal,
			);
		});
	}

	removeRuntimeApiKey(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		if (this.#ordinaryOwner) throw new Error("OWNER_AUTH_CHANGE_REQUIRES_RECEIVING");
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.removeRuntimeApiKey(providerId);
			await this.synchronizeCredentialState(providerId, "removeRuntimeApiKey", undefined, signal);
		});
	}

	/**
	 * Wait until credential writes already in progress finish, such as an OAuth refresh started by a
	 * background catalog refresh. Call before the process exits so a rotated token is not lost.
	 */
	settleCredentialWrites(): Promise<void> {
		return this.credentials.settled();
	}

	listCredentials(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		if (this.#ordinaryOwner) {
			this.#ordinaryOwner.assertCredentialBinding();
			options?.signal?.throwIfAborted();
			return Promise.resolve([]);
		}
		return this.credentials.list(options);
	}

	getProviderAuthStatus(providerId: string): AuthStatus {
		if (this.#ordinaryOwner)
			return this.hasConfiguredAuth(providerId) ? { configured: true, source: "runtime" } : { configured: false };
		if (this.credentials.hasRuntimeApiKey(providerId)) return { configured: true, source: "runtime" };
		// A stored credential owns the provider, so it is configured only when it resolves. A failing
		// `!command` key leaves it unresolved, and requests fail with it (#12164). The source still says
		// that a stored credential exists, so the UI can tell this apart from no credential at all.
		if (this.snapshot.storedProviders.has(providerId)) {
			return { configured: this.snapshot.configuredProviders.has(providerId), source: "stored" };
		}
		const configured = configuredRequestAuthStatus(
			this.config.getProvider(providerId),
			this.extensionProviders.get(providerId),
		);
		if (configured) return configured;
		const check = this.snapshot.auth.get(providerId);
		return check ? { configured: true, source: "environment", label: check.source } : { configured: false };
	}

	/** Synchronous admission, outside stream/operation error conversion and before auth resolution. */
	private prepareRequest<
		TModel extends AnyModel,
		TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms,
	>(model: TModel, options: TOptions | undefined, handle?: DeferredHandle) {
		this.assertModelAllowed(model, handle);
		return async () => {
			options?.signal?.throwIfAborted();
			const prepared = await this.prepareAuthenticatedRequest(model, options);
			prepared.options.signal?.throwIfAborted();
			// Settings or model identity may change while auth/header transforms are awaiting.
			this.assertModelAllowed(prepared.model, handle);
			return prepared;
		};
	}

	private async prepareAuthenticatedRequest<
		TModel extends AnyModel,
		TOptions extends ProviderRequestOptions<TModel> & ModelsRequestTransforms,
	>(
		model: TModel,
		options: TOptions | undefined,
	): Promise<{
		provider: Provider;
		model: TModel;
		options: Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>;
	}> {
		const requestGuard = this.providerRequestGuard;
		options?.signal?.throwIfAborted();
		requestGuard?.signal.throwIfAborted();
		const owner = this.#ordinaryOwner;
		owner?.assertCredentialBinding();
		owner?.assertNativeTokenReservation();
		owner?.assertSubmission();
		owner?.assertPreparedFetch(options?.fetch);
		const provider = this.models.getProvider(model.provider);
		if (!provider) throw new SafeSetupError("provider");
		let resolution: AuthResult | undefined;
		try {
			resolution = await this.getAuth(model, {
				apiKey: options?.apiKey,
				env: options?.env,
				signal: options?.signal,
			});
		} catch (error) {
			// Auth resolution and OAuth refresh can echo credentials, also through a ModelsError cause.
			throw requestSetupError(error);
		}
		options?.signal?.throwIfAborted();
		requestGuard?.signal.throwIfAborted();
		if (!resolution) throw new SafeSetupError("auth");

		const { transformHeaders, ...rawProviderOptions } = options ?? {};
		const providerOptions = rawProviderOptions as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>;
		const apiKey = providerOptions.apiKey ?? resolution.auth.apiKey;
		const requestModel: TModel = resolution.auth.baseUrl ? { ...model, baseUrl: resolution.auth.baseUrl } : model;
		const sessionId =
			"sessionId" in providerOptions && typeof providerOptions.sessionId === "string"
				? providerOptions.sessionId
				: undefined;
		let headers = mergeHeaders(
			mergeHeaders(getOpenCodeSessionHeaders(requestModel, sessionId), resolution.auth.headers),
			providerOptions.headers,
		);
		const diagnosticSecrets = getOAuthDiagnosticSecrets(apiKey, headers ?? {}, [
			...(resolution.diagnosticSecrets ?? []),
			...(providerOptions.diagnosticSecrets ?? []),
		]);
		if (transformHeaders) {
			try {
				headers = await transformHeaders(headers ?? {});
				options?.signal?.throwIfAborted();
				requestGuard?.signal.throwIfAborted();
			} catch (error) {
				// The transform saw the authenticated headers; its failure is a value-free category.
				throw requestSetupError(error);
			}
			diagnosticSecrets.push(...getOAuthDiagnosticSecrets(apiKey, headers ?? {}));
		}
		const env =
			resolution.env || providerOptions.env
				? { ...(resolution.env ?? {}), ...(providerOptions.env ?? {}) }
				: undefined;
		if (owner) {
			owner.assertCredentialBinding();
			owner.assertNativeTokenReservation();
			owner.assertPreparedFetch(providerOptions.fetch);
			owner.assertSubmission();
			const allowed = owner.decision.record.provider;
			if (
				this.models.getProvider(model.provider) !== provider ||
				requestModel.provider !== allowed.provider ||
				requestModel.id !== allowed.model ||
				requestModel.api !== allowed.api ||
				requestModel.baseUrl !== allowed.baseUrl
			) {
				throw new Error("OWNER_PREPARED_PROVIDER_IDENTITY");
			}
		}
		return {
			provider,
			model: requestModel,
			options: {
				...providerOptions,
				apiKey,
				diagnosticSecrets,
				...(requestGuard
					? {
							beforeProviderRequest: () => {
								requestGuard.beforeProviderRequest();
								providerOptions.beforeProviderRequest?.();
							},
							signal: providerOptions.signal
								? AbortSignal.any([providerOptions.signal, requestGuard.signal])
								: requestGuard.signal,
						}
					: {}),
				headers,
				env,
			} as Omit<TOptions, "transformHeaders"> & ProviderRequestOptions<TModel>,
		};
	}

	/** Size the adapter's assembled payload after the caller's transform, without changing stored history. */
	private streamWithImageBudget(
		transcript: Context,
		options: StreamOptions,
		settingsManager: SettingsManager,
		dispatch: (options: StreamOptions) => AssistantMessageEventStream,
	): AsyncIterable<AssistantMessageEvent> & { result(): Promise<AssistantMessage> } {
		let imagesOmitted = 0;
		let bytesSaved = 0;
		let diagnostic: ReturnType<typeof createRequestImagesOmittedDiagnostic> | undefined;
		const source = dispatch({
			...options,
			onPayload: async (payload, requestModel) => {
				const transformed = await options.onPayload?.(payload, requestModel);
				try {
					const fitted = fitRequestImages(
						transformed === undefined ? payload : transformed,
						requestModel,
						transcript,
						settingsManager.getImageRequestBudgetBytes(),
					);
					imagesOmitted = Math.max(imagesOmitted, fitted.imagesOmitted);
					bytesSaved = Math.max(bytesSaved, fitted.bytesSaved);
					return fitted.payload;
				} catch (error) {
					if (error instanceof RequestTooLargeError) {
						imagesOmitted = Math.max(imagesOmitted, error.imagesOmitted);
						bytesSaved = Math.max(bytesSaved, error.bytesSaved);
					}
					throw error;
				}
			},
		});
		const terminal = (message: AssistantMessage): AssistantMessage => {
			if (imagesOmitted === 0) return message;
			diagnostic ??= createRequestImagesOmittedDiagnostic(imagesOmitted, bytesSaved);
			return {
				...message,
				diagnostics: [
					...(message.diagnostics ?? []).filter((entry) => entry.type !== "request_images_omitted"),
					diagnostic,
				],
			};
		};
		return {
			async *[Symbol.asyncIterator]() {
				for await (const event of source) {
					if (event.type === "done") yield { ...event, message: terminal(event.message) };
					else if (event.type === "error") yield { ...event, error: terminal(event.error) };
					else yield event;
				}
			},
			result: async () => terminal(await source.result()),
		};
	}

	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
		settingsManager = this.requestSettings,
	): AssistantMessageEventStream {
		const prepare = this.prepareRequest(model, options as (StreamOptions & ModelsRequestTransforms) | undefined);
		const transcript = normalizeContext(context);
		return lazyStream(
			model,
			async (outer) => {
				assertChatModel(model);
				const prepared = await prepare();
				prepared.options.signal?.throwIfAborted();
				protectAssistantMessageStream(outer, prepared.options.diagnosticSecrets);
				this.#ordinaryOwner?.assertSubmission();
				return this.streamWithImageBudget(transcript, prepared.options, settingsManager, (budgeted) =>
					prepared.provider.stream(prepared.model, transcript, budgeted as ApiStreamOptions<TApi>),
				);
			},
			undefined,
			options?.signal,
		);
	}

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
		settingsManager = this.requestSettings,
	): Promise<AssistantMessage> {
		return this.stream(model, context, options, settingsManager).result();
	}

	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
		settingsManager = this.requestSettings,
	): AssistantMessageEventStream {
		const prepare = this.prepareRequest(model, options);
		const transcript = normalizeContext(context);
		if (isVirtualModel(model)) {
			// Requests outside the agent loop are routed here. Callers sized them before routing, so
			// cap the output budget to the routed model.
			return lazyStream(
				model,
				async () => {
					const route = await this.resolveModel(model, transcript.messages, {
						reason: "direct",
						thinkingLevel: options?.reasoning ?? "off",
						signal: options?.signal,
					});
					options?.signal?.throwIfAborted();
					const { maxTokens: limit } = route.model;
					const maxTokens =
						options?.maxTokens && limit > 0 ? Math.min(options.maxTokens, limit) : options?.maxTokens;
					const reasoning = route.thinkingLevel === "off" ? undefined : route.thinkingLevel;
					// Caller credentials were resolved for the virtual model's provider. Another provider
					// resolves its own, so they are not sent to the wrong vendor.
					const { apiKey, headers, env, ...rest } = options ?? {};
					const auth = route.model.provider === model.provider ? { apiKey, headers, env } : {};
					return this.streamSimple(
						route.model,
						context,
						{ ...rest, ...auth, maxTokens, reasoning },
						settingsManager,
					);
				},
				undefined,
				options?.signal,
			);
		}
		return lazyStream(
			model,
			async (outer) => {
				assertChatModel(model);
				const prepared = await prepare();
				prepared.options.signal?.throwIfAborted();
				protectAssistantMessageStream(outer, prepared.options.diagnosticSecrets);
				this.#ordinaryOwner?.assertSubmission();
				return this.streamWithImageBudget(transcript, prepared.options, settingsManager, (budgeted) =>
					prepared.provider.streamSimple(prepared.model, transcript, budgeted as SimpleStreamOptions),
				);
			},
			undefined,
			options?.signal,
		);
	}

	completeSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelsSimpleStreamOptions,
		settingsManager = this.requestSettings,
	): Promise<AssistantMessage> {
		return this.streamSimple(model, context, options, settingsManager).result();
	}

	streamDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): AssistantMessageEventStream {
		const prepare = this.prepareRequest(model, options, handle);
		return lazyStream(
			model,
			async (outer) => {
				assertChatModel(model);
				const prepared = await prepare();
				prepared.options.signal?.throwIfAborted();
				protectAssistantMessageStream(outer, prepared.options.diagnosticSecrets);
				if (!prepared.provider.fetchDeferred) {
					throw new SafeSetupError("deferred");
				}
				return prepared.provider.fetchDeferred(prepared.model, handle, prepared.options as DeferredFetchOptions);
			},
			undefined,
			options?.signal,
		);
	}

	async fetchDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): Promise<AssistantMessage> {
		return this.streamDeferred(model, handle, options).result();
	}

	async cancelDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredCancelOptions,
	): Promise<void> {
		const prepare = this.prepareRequest(model, options, handle);
		let secrets: readonly string[] = [];
		try {
			assertChatModel(model);
			const prepared = await prepare();
			secrets = prepared.options.diagnosticSecrets ?? [];
			if (!prepared.provider.cancelDeferred) {
				throw new SafeSetupError("deferred");
			}
			await prepared.provider.cancelDeferred(prepared.model, handle, prepared.options as DeferredCancelOptions);
		} catch (error) {
			// The rejection is public SDK output: masked message only, never the raw error or its cause.
			throw protectOperationError(error, secrets);
		}
	}

	async generateImages(
		model: ImageModel<ImageApi>,
		context: ImagesContext,
		options?: ModelsImagesOptions,
	): Promise<AssistantImages> {
		const prepare = this.prepareRequest(model, options);
		let secrets: readonly string[] = [];
		try {
			assertImageModel(model);
			const prepared = await prepare();
			secrets = prepared.options.diagnosticSecrets ?? [];
			if (!prepared.provider.generateImages) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support image generation`);
			}
			return protectOperationResult(
				await prepared.provider.generateImages(prepared.model, context, prepared.options as ImagesOptions),
				secrets,
			);
		} catch (error) {
			return imageErrorResult(model, error, options?.signal?.aborted, secrets);
		}
	}

	async classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions,
	): Promise<ClassifierResult> {
		const prepare = this.prepareRequest(model, options);
		let secrets: readonly string[] = [];
		try {
			assertClassifierModel(model);
			assertClassifierInputSupported(model, context);
			const prepared = await prepare();
			secrets = prepared.options.diagnosticSecrets ?? [];
			if (!prepared.provider.classify) {
				throw new ModelsError("provider", `Provider ${model.provider} does not support classification`);
			}
			return protectOperationResult(
				await prepared.provider.classify(prepared.model, context, prepared.options as ClassifierOptions),
				secrets,
			);
		} catch (error) {
			return classifierErrorResult(model, error, options?.signal?.aborted, secrets);
		}
	}

	login(
		providerId: string,
		type: AuthType,
		interaction: AuthInteraction,
		options?: LoginOptions,
	): Promise<Credential> {
		if (this.#ordinaryOwner) throw new Error("OWNER_AUTH_CHANGE_REQUIRES_RECEIVING");
		const signal = operationSignal(interaction.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			const credential = await this.models.login(providerId, type, { ...interaction, signal }, options);
			await this.synchronizeCredentialState(providerId, "login", credential, signal);
			return credential;
		});
	}

	logout(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		if (this.#ordinaryOwner) throw new Error("OWNER_AUTH_CHANGE_REQUIRES_RECEIVING");
		const signal = operationSignal(options.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			await this.models.logout(providerId, { signal });
			await this.synchronizeCredentialState(providerId, "logout", undefined, signal);
		});
	}

	async refresh(options: ModelsRefreshOptions = {}): Promise<ModelsRefreshResult> {
		if (this.#ordinaryOwner) throw new Error("OWNER_MODEL_REFRESH_REQUIRES_RECEIVING");
		this.config = await ModelConfig.load(this.modelsPath);
		this.configureRadiusProviders();
		if (options.providers) {
			for (const providerId of new Set(options.providers)) this.recomposeProvider(providerId);
			this.updateModelSnapshot();
		} else {
			this.rebuildProviders();
		}
		const refreshOptions = {
			...options,
			allowNetwork: options.allowNetwork ?? this.modelNetworkEnabled,
		};
		// Published pi-ai builds before ModelsStore returned void and accepted a provider ID.
		// The fallback keeps source-mode CLI tests working without rebuilding workspace dependencies.
		const result = ((await this.models.refresh(refreshOptions)) as ModelsRefreshResult | undefined) ?? {
			aborted: refreshOptions.signal?.aborted ?? false,
			errors: new Map(),
		};
		const errors = new Map(result.errors);
		this.updateModelSnapshot();
		if (options.providers) {
			await Promise.all(
				[...new Set(options.providers)].map(async (providerId) => {
					try {
						await this.refreshProviderAvailability(providerId, operationSignal(options.signal));
					} catch (error) {
						if (!options.signal?.aborted) {
							errors.set(providerId, error instanceof Error ? error : new Error(String(error)));
						}
					}
				}),
			);
		} else {
			try {
				await this.queueAvailabilityRefresh(options.signal);
			} catch {
				// Availability errors are recorded by the latest pass; refreshed models remain usable.
			}
		}
		return { aborted: result.aborted || (options.signal?.aborted ?? false), errors };
	}

	registerNativeProvider(provider: Provider): void {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_CHANGE_REQUIRES_RECEIVING");
		if (!provider.id.trim()) throw new Error("Provider id must not be empty.");
		this.extensionProviders.delete(provider.id);
		this.nativeExtensionProviders.set(provider.id, provider);
		this.recomposeProvider(provider.id);
		this.updateModelSnapshot();
		this.markProvisionallyConfigured(
			provider.id,
			configuredRequestAuthStatus(this.config.getProvider(provider.id), undefined),
			provider.auth.oauth && !provider.auth.apiKey ? "oauth" : "api_key",
		);
		void this.refresh({ allowNetwork: false });
	}

	/**
	 * Mark a newly registered provider as configured when it has a stored credential or a configured
	 * API key. Availability checks run asynchronously, and callers such as initial model selection
	 * read the snapshot before they finish. The next availability pass replaces this entry.
	 */
	private markProvisionallyConfigured(
		providerId: string,
		configuredStatus: AuthStatus | undefined,
		type: AuthType,
	): void {
		if (!this.snapshot.storedProviders.has(providerId) && !configuredStatus?.configured) return;
		const configuredProviders = new Set(this.snapshot.configuredProviders).add(providerId);
		const auth = new Map(this.snapshot.auth);
		// Never clobber a real check result.
		if (!auth.get(providerId)) auth.set(providerId, { type, source: "configured provider" });
		this.snapshot = {
			...this.snapshot,
			auth,
			configuredProviders,
			available: this.snapshot.all.filter((model) => configuredProviders.has(model.provider)),
		};
	}

	registerProvider(providerId: string, config: ProviderConfigInput): void {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_CHANGE_REQUIRES_RECEIVING");
		// Validate the incoming registration on its own, like the legacy registry:
		// a broken re-registration must throw without touching the stored config.
		validateExtensionProvider(providerId, this.builtins.get(providerId), this.config.getProvider(providerId), config);
		this.nativeExtensionProviders.delete(providerId);
		// Re-registration merges defined values over the previous registration and
		// preserves undefined ones, matching the legacy ModelRegistry contract.
		const previous = this.extensionProviders.get(providerId);
		const effective: ProviderConfigInput = { ...previous };
		for (const [key, value] of Object.entries(config)) {
			if (value !== undefined) (effective as Record<string, unknown>)[key] = value;
		}
		this.extensionProviders.set(providerId, effective);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		this.markProvisionallyConfigured(
			providerId,
			configuredRequestAuthStatus(this.config.getProvider(providerId), effective),
			effective.oauth && !effective.apiKey ? "oauth" : "api_key",
		);
		void this.refresh({ allowNetwork: false });
	}

	unregisterProvider(providerId: string): void {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_CHANGE_REQUIRES_RECEIVING");
		this.extensionProviders.delete(providerId);
		this.nativeExtensionProviders.delete(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}

	/**
	 * Register a virtual model under `definition.provider`, which may also list physical models or
	 * several virtual models. Re-registering the same provider and id replaces the virtual model.
	 * Throws when the id belongs to a physical model of that provider.
	 */
	registerVirtualModel(definition: VirtualModelDefinition): void {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_CHANGE_REQUIRES_RECEIVING");
		const { provider: providerId, id } = definition;
		if (!providerId.trim() || !id.trim()) throw new Error("Virtual model provider and id must not be empty.");
		const existing = this.models.getModel(providerId, id);
		if (existing && !isVirtualModel(existing)) {
			throw new Error(`Virtual model ${providerId}/${id} conflicts with a physical model.`);
		}
		const models = this.virtualModels.get(providerId) ?? new Map<string, RegisteredVirtualModel>();
		models.set(id, { model: createVirtualModel(definition), route: (request) => definition.route(request) });
		this.virtualModels.set(providerId, models);
		if (!this.recomposeProvider(providerId) && !this.snapshot.configuredProviders.has(providerId)) {
			// A provider of only virtual models needs no credentials. Mark it configured now: session
			// restore checks auth before the refresh below lands.
			const auth = new Map(this.snapshot.auth).set(providerId, { type: "api_key", source: "virtual" });
			const configuredProviders = new Set(this.snapshot.configuredProviders).add(providerId);
			this.snapshot = { ...this.snapshot, auth, configuredProviders };
		}
		this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}

	unregisterVirtualModel(providerId: string, id: string): void {
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_CHANGE_REQUIRES_RECEIVING");
		const models = this.virtualModels.get(providerId);
		if (!models?.delete(id)) return;
		if (models.size === 0) this.virtualModels.delete(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		void this.refresh({ allowNetwork: false });
	}

	/**
	 * Ask a virtual model's router for the model and thinking level of one request. The router must
	 * return a physical catalog model whose provider has credentials; the thinking level is clamped
	 * to that model. Throws when routing fails.
	 *
	 * `previous` reports the latest successful response in `messages`. A retry passes the failed
	 * response as `options.failed`; `messages` no longer contains it. `options.state` is the router
	 * state stored by the caller, which also stores the returned state.
	 */
	async resolveModel(
		model: Model<Api>,
		messages: readonly Message[],
		options: {
			reason: ModelRouteReason;
			thinkingLevel: ModelThinkingLevel;
			signal?: AbortSignal;
			failed?: AssistantMessage;
			state?: unknown;
		},
	): Promise<ModelRoute> {
		options.signal?.throwIfAborted();
		this.assertModelAllowed(model);
		if (this.#ordinaryOwner) throw new Error("OWNER_PROVIDER_CHANGE_REQUIRES_RECEIVING");
		const name = `Virtual model ${model.provider}/${model.id}`;
		const virtual = this.virtualModels.get(model.provider)?.get(model.id);
		if (!virtual) throw new Error(`${name} is not registered.`);
		const { failed, ...request } = options;
		const latest = findLatestResponse(messages);
		const previousModel = latest && this.getPhysicalModel(latest.provider, latest.model);
		// A failed routing attempt names the virtual model; there is no physical request to report.
		const failedModel = failed && this.getPhysicalModel(failed.provider, failed.model);
		const route = await virtual.route({
			...request,
			model,
			previous: previousModel && { model: previousModel, thinkingLevel: latest?.thinkingLevel },
			failed: failedModel && failed && { model: failedModel, thinkingLevel: failed.thinkingLevel, message: failed },
			messages,
		});
		options.signal?.throwIfAborted();
		const target = this.getPhysicalModel(route.model.provider, route.model.id);
		const routed = `${name} routed to ${route.model.provider}/${route.model.id}`;
		if (!target) throw new Error(`${routed}, which is not a physical model.`);
		this.assertModelAllowed(target);
		if (!this.hasConfiguredAuth(target.provider)) throw new Error(`${routed}, which has no credentials.`);
		return { model: target, thinkingLevel: clampThinkingLevel(target, route.thinkingLevel), state: route.state };
	}

	/** A catalog chat model that is not virtual. */
	getPhysicalModel(providerId: string, modelId: string): Model<Api> | undefined {
		const model = this.models.getModel(providerId, modelId);
		return model && !isVirtualModel(model) ? model : undefined;
	}
}

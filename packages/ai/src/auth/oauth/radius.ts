/**
 * Radius gateway OAuth flow.
 *
 * Radius is a pi-messages gateway. OAuth client APIs live on the configured
 * gateway; only the interactive browser authorization endpoint is discovered.
 * Model catalog loading is owned by the Radius provider.
 *
 * NOTE: This module uses node:http (via callback-server.ts) for the OAuth callback server.
 * It is only intended for CLI use, not browser environments.
 */

import { normalizeRadiusGatewayUrl } from "../../providers/radius-config.ts";
import type { OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.ts";
import { startOAuthCallbackServer } from "./callback-server.ts";
import { oauthAuthorizationError, readOAuthCredentialResponse } from "./credential-response.ts";
import { pollOAuthDeviceCodeFlow } from "./device-code.ts";
import { generatePKCE } from "./pkce.ts";
import { trustedHttpUrl } from "./trusted-url.ts";

const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PORT = 1456;
const CALLBACK_PATH = "/oauth/callback";
const REDIRECT_URI = `http://${CALLBACK_HOST}:${CALLBACK_PORT}${CALLBACK_PATH}`;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const LOGIN_METHOD_BROWSER = "browser";
const LOGIN_METHOD_DEVICE_CODE = "device-code";
const OAUTH_CLIENT_ID = "pi-gateway";
const OAUTH_SCOPE = "gateway offline_access";
const OAUTH_DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

type RadiusOAuthDiscovery = {
	authorizationEndpoint: string;
};

type DeviceAuthorizationResponse = {
	device_code: string;
	user_code: string;
	verification_uri: string;
	expires_in: number;
	interval?: number;
};

async function loadRadiusOAuthDiscovery(gateway: string, signal: AbortSignal): Promise<RadiusOAuthDiscovery> {
	const response = await fetch(new URL("/v1/oauth", gateway), {
		headers: { accept: "application/json" },
		signal,
	}).catch(() => {
		throw new Error("Radius OAuth config request failed");
	});

	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new Error(`Could not load Radius OAuth config (HTTP ${response.status})`);
	}

	const discovery = (await readOAuthCredentialResponse(
		response,
		"Radius OAuth config",
	)) as Partial<RadiusOAuthDiscovery> | null;
	const authorizationEndpoint = trustedHttpUrl(discovery?.authorizationEndpoint);
	if (!authorizationEndpoint) {
		throw new Error(`Invalid Radius OAuth config from ${new URL(gateway).origin}`);
	}
	return { authorizationEndpoint };
}

class OAuthResponseError extends Error {
	readonly status: number;
	/** Safe display class only; the protocol decision remains private. */
	readonly oauthError?: string;
	readonly #protocolError?: string;

	constructor(status: number, protocolError: string | undefined, message: string, secrets: readonly string[]) {
		const safeCode = protocolError === undefined ? undefined : oauthAuthorizationError(protocolError, secrets);
		super(`${message}: ${safeCode ?? String(status)}`);
		this.status = status;
		this.oauthError = safeCode;
		this.#protocolError = protocolError;
	}

	matchesCode(code: string): boolean {
		return this.#protocolError === code;
	}
}

async function readOAuthResponseError(
	response: Response,
	message: string,
	secrets: readonly string[] = [],
): Promise<OAuthResponseError> {
	// A non-JSON or unreadable body is not shown; the raw `error` value is never retained.
	const data = await readOAuthCredentialResponse(response, message).catch(() => undefined);
	const error = data && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
	return new OAuthResponseError(
		response.status,
		typeof error === "string" ? oauthAuthorizationError(error) : undefined,
		message,
		secrets,
	);
}

async function requestOAuthToken(
	gateway: string,
	body: URLSearchParams,
	signal: AbortSignal,
): Promise<OAuthCredential> {
	let response: Response;
	try {
		response = await fetch(new URL("/v1/oauth/token", gateway), {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
			body,
			signal,
		});
	} catch {
		throw new Error(signal.aborted ? "Login cancelled" : "Radius OAuth request failed");
	}

	if (!response.ok) {
		throw await readOAuthResponseError(response, "Radius OAuth token request failed", [...body.values()]);
	}

	const data = (await readOAuthCredentialResponse(response, "Radius OAuth token")) as {
		access_token: string;
		refresh_token: string;
		expires_in: number;
		scope?: string;
	} | null;
	if (!data || typeof data !== "object") throw new Error("Radius OAuth token response is invalid");

	return {
		type: "oauth",
		access: data.access_token,
		refresh: data.refresh_token,
		expires: Date.now() + data.expires_in * 1000 - TOKEN_EXPIRY_SKEW_MS,
		scope: data.scope,
	};
}

async function loginWithBrowser(
	gateway: string,
	authorizationEndpoint: string,
	interaction: ProviderAuthInteraction,
): Promise<OAuthCredential> {
	const { verifier, challenge } = await generatePKCE();
	const state = crypto.randomUUID();
	const authorizeUrl = new URL(authorizationEndpoint);
	authorizeUrl.search = new URLSearchParams({
		response_type: "code",
		client_id: OAUTH_CLIENT_ID,
		redirect_uri: REDIRECT_URI,
		scope: OAUTH_SCOPE,
		code_challenge: challenge,
		code_challenge_method: "S256",
		handoff: "url",
		state,
	}).toString();

	const callback = await startOAuthCallbackServer({
		providerName: "Radius",
		host: CALLBACK_HOST,
		port: CALLBACK_PORT,
		path: CALLBACK_PATH,
		state,
		complete: (code) =>
			requestOAuthToken(
				gateway,
				new URLSearchParams({
					grant_type: "authorization_code",
					client_id: OAUTH_CLIENT_ID,
					redirect_uri: REDIRECT_URI,
					code,
					code_verifier: verifier,
				}),
				interaction.signal,
			),
		signal: interaction.signal,
	});
	interaction.notify({ type: "progress", message: `Listening for OAuth callback on ${REDIRECT_URI}` });
	interaction.notify({
		type: "auth_url",
		url: authorizeUrl.toString(),
		instructions: "Continue in your browser.",
	});

	try {
		const credential = await callback.wait();
		if (!credential) throw new Error("OAuth callback did not complete.");
		return credential;
	} finally {
		callback.close();
	}
}

async function requestDeviceAuthorization(gateway: string, signal: AbortSignal): Promise<DeviceAuthorizationResponse> {
	let response: Response;
	try {
		response = await fetch(new URL("/v1/oauth/device", gateway), {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ client_id: OAUTH_CLIENT_ID, scope: OAUTH_SCOPE }),
			signal,
		});
	} catch {
		throw new Error(signal.aborted ? "Login cancelled" : "Radius OAuth request failed");
	}

	if (!response.ok) {
		throw await readOAuthResponseError(response, "Radius OAuth device authorization failed");
	}

	const data = (await readOAuthCredentialResponse(
		response,
		"Radius OAuth device authorization",
	)) as Partial<DeviceAuthorizationResponse> | null;
	if (!data || typeof data !== "object") {
		throw new Error("Radius OAuth device authorization response is missing required fields");
	}
	if (!data.device_code || !data.user_code || !data.verification_uri || !data.expires_in) {
		throw new Error("Radius OAuth device authorization response is missing required fields");
	}
	const verificationUri = trustedHttpUrl(data.verification_uri);
	if (!verificationUri) {
		throw new Error("Untrusted verification_uri in Radius OAuth device authorization response");
	}

	return {
		device_code: data.device_code,
		user_code: data.user_code,
		verification_uri: verificationUri,
		expires_in: data.expires_in,
		interval: data.interval,
	};
}

async function loginWithDeviceCode(gateway: string, interaction: ProviderAuthInteraction): Promise<OAuthCredential> {
	const device = await requestDeviceAuthorization(gateway, interaction.signal);
	interaction.notify({
		type: "device_code",
		userCode: device.user_code,
		verificationUri: device.verification_uri,
		intervalSeconds: device.interval,
		expiresInSeconds: device.expires_in,
	});

	return pollOAuthDeviceCodeFlow<OAuthCredential>({
		intervalSeconds: device.interval,
		expiresInSeconds: device.expires_in,
		signal: interaction.signal,
		poll: async () => {
			try {
				const credentials = await requestOAuthToken(
					gateway,
					new URLSearchParams({
						grant_type: OAUTH_DEVICE_CODE_GRANT_TYPE,
						client_id: OAUTH_CLIENT_ID,
						device_code: device.device_code,
					}),
					interaction.signal,
				);
				return { status: "complete", value: credentials };
			} catch (error) {
				if (!(error instanceof OAuthResponseError)) {
					throw error;
				}
				// Display filtering must not turn a valid protocol response into a different poll decision.
				if (error.matchesCode("authorization_pending")) return { status: "pending" };
				if (error.matchesCode("slow_down")) return { status: "slow_down" };
				if (error.matchesCode("expired_token")) {
					return { status: "failed", message: "Device authorization expired." };
				}
				if (error.matchesCode("access_denied")) {
					return { status: "failed", message: "Device authorization was denied." };
				}
				throw error;
			}
		},
	});
}

export interface RadiusOAuthOptions {
	name: string;
	gateway: string;
}

export function createRadiusOAuth(options: RadiusOAuthOptions): OAuthAuth {
	const gateway = normalizeRadiusGatewayUrl(options.gateway);

	return {
		name: options.name,

		async login(interaction): Promise<OAuthCredential> {
			const loginMethod = await interaction.prompt({
				type: "select",
				message: `Sign in to ${options.name}:`,
				options: [
					{ id: LOGIN_METHOD_BROWSER, label: "Sign in with browser (recommended)" },
					{
						id: LOGIN_METHOD_DEVICE_CODE,
						label: "Sign in with device code (when signing in from another device)",
					},
				],
			});

			if (loginMethod === LOGIN_METHOD_DEVICE_CODE) {
				return loginWithDeviceCode(gateway, interaction);
			}
			if (loginMethod === LOGIN_METHOD_BROWSER) {
				const discovery = await loadRadiusOAuthDiscovery(gateway, interaction.signal);
				return loginWithBrowser(gateway, discovery.authorizationEndpoint, interaction);
			}
			throw new Error(`Unknown ${options.name} sign-in method: ${loginMethod}`);
		},

		async refresh(credential, signal): Promise<OAuthCredential> {
			const refreshed = await requestOAuthToken(
				gateway,
				new URLSearchParams({
					grant_type: "refresh_token",
					client_id: OAUTH_CLIENT_ID,
					refresh_token: credential.refresh,
				}),
				signal,
			);
			return refreshed;
		},

		async toAuth(credential) {
			return { apiKey: credential.access };
		},
	};
}

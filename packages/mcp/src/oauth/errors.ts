export class OAuthError extends Error {
	readonly code: string;
	readonly errorUri: string | undefined;

	constructor(code: string, message: string, errorUri?: string) {
		super(message || code);
		this.name = "OAuthError";
		this.code = code;
		this.errorUri = errorUri;
	}
}

export class OAuthIssuerMismatchError extends Error {
	/** `undefined` when no authorization server metadata was discovered. */
	readonly expected: string | undefined;
	/** `undefined` when an authorization response lacks the `iss` parameter its server promised (RFC 9207). */
	readonly received: string | undefined;

	constructor(expected: string | undefined, received: string | undefined) {
		const format = (issuer: string | undefined) => (issuer === undefined ? "none" : JSON.stringify(issuer));
		super(`OAuth issuer mismatch: expected ${format(expected)}, received ${format(received)}`);
		this.name = "OAuthIssuerMismatchError";
		this.expected = expected;
		this.received = received;
	}
}

/** Protected resource metadata names a resource other than the MCP server it was discovered for (RFC 9728 §3.3). */
export class OAuthResourceMismatchError extends Error {
	readonly expected: string;
	readonly received: string;

	constructor(expected: string, received: string) {
		super(`Protected resource ${received} does not match MCP server ${expected}`);
		this.name = "OAuthResourceMismatchError";
		this.expected = expected;
		this.received = received;
	}
}

/**
 * Authorization server metadata advertises an endpoint outside its issuer's origin (scheme, host, port), and that
 * origin is not in `allowedEndpointOrigins`.
 */
export class OAuthEndpointOriginError extends Error {
	readonly field: string;
	readonly endpoint: string;
	readonly issuer: string;

	constructor(field: string, endpoint: string, issuer: string) {
		super(
			`Refusing OAuth ${field} ${endpoint}: its origin ${new URL(endpoint).origin} is not the origin of issuer ${issuer} and is not in allowedEndpointOrigins`,
		);
		this.name = "OAuthEndpointOriginError";
		this.field = field;
		this.endpoint = endpoint;
		this.issuer = issuer;
	}
}

export class OAuthInsecureEndpointError extends Error {
	readonly endpoint: string;

	constructor(endpoint: string) {
		super(`Refusing to send OAuth credentials to non-HTTPS endpoint ${endpoint}`);
		this.name = "OAuthInsecureEndpointError";
		this.endpoint = endpoint;
	}
}

export class OAuthRedirectRefusedError extends Error {
	readonly endpoint: string;
	readonly status: number;

	constructor(endpoint: string, status: number, reason: string) {
		super(`Refusing OAuth redirect from ${endpoint} (HTTP ${status}): ${reason}`);
		this.name = "OAuthRedirectRefusedError";
		this.endpoint = endpoint;
		this.status = status;
	}
}

export class OAuthRegistrationError extends Error {
	readonly status: number;
	readonly body: string;

	constructor(status: number, body: string) {
		super(`OAuth dynamic client registration failed with status ${status}: ${body}`);
		this.name = "OAuthRegistrationError";
		this.status = status;
		this.body = body;
	}
}

export class McpOAuthAuthorizationRequiredError extends Error {
	constructor() {
		super("MCP OAuth authorization requires user interaction");
		this.name = "McpOAuthAuthorizationRequiredError";
	}
}

/**
 * Thrown by `McpOAuthServerStore.withRefreshLock()` when another process holds the refresh lock for the
 * whole wait. `startMcpSignIn()` then skips the refresh and goes to the browser step.
 */
export class McpRefreshLockBusyError extends Error {
	constructor() {
		super("Another process is refreshing the MCP server's tokens");
		this.name = "McpRefreshLockBusyError";
	}
}

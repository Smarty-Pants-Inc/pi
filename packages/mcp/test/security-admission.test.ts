import { expect, it } from "vitest";
import { McpClient, PipeTransport, StdioTransport, StreamableHttpTransport } from "../src/index.ts";
import {
	exchangeAuthorizationCode,
	refreshAuthorization,
	registerClient,
	startAuthorization,
} from "../src/oauth/flow.ts";
import {
	adaptOAuthProvider,
	authorizeMcp,
	completeMcpSignIn,
	createMcpAuthProvider,
	discoverAuthorizationServerMetadata,
	discoverOAuthServerInfo,
	discoverProtectedResourceMetadata,
	listenForLoopbackSignIn,
	McpOAuthProvider,
	OAuthCallbackServer,
	startMcpSignIn,
	waitForLoopbackSignIn,
} from "../src/oauth/index.ts";

const poison = new Proxy(
	{},
	{
		get() {
			throw new Error("INPUT_INSPECTED");
		},
	},
);
const refused = "MCP_SECURITY_REVIEW_REQUIRED";

// PR #131: public package admissions must refuse before input, process, network or store work.
it("refuses every public client, transport and provider constructor", () => {
	for (const construct of [
		() => new McpClient(poison as never),
		() => new PipeTransport(poison as never),
		() => new StdioTransport(poison as never),
		() => new StreamableHttpTransport(poison as never),
		() => new McpOAuthProvider(poison as never),
		() => createMcpAuthProvider(poison as never),
	]) {
		expect(construct).toThrow(refused);
	}
	expect(() => adaptOAuthProvider(poison as never)).toThrow(refused);
});

it("refuses callback binding, discovery and OAuth flows before reading injected fetch or storage", async () => {
	for (const run of [
		() => OAuthCallbackServer.listen(poison),
		() => listenForLoopbackSignIn(poison as never),
		() => waitForLoopbackSignIn(poison as never),
		() => startMcpSignIn(poison as never),
		() => completeMcpSignIn(poison as never),
		() => discoverProtectedResourceMetadata("https://example.invalid/mcp", poison),
		() => discoverAuthorizationServerMetadata("https://example.invalid", poison),
		() => discoverOAuthServerInfo("https://example.invalid/mcp", poison),
		() => startAuthorization("https://example.invalid", poison as never),
		() => registerClient("https://example.invalid", poison as never),
		() => exchangeAuthorizationCode("https://example.invalid", poison as never),
		() => refreshAuthorization("https://example.invalid", poison as never),
		() => authorizeMcp(poison as never, poison as never),
	])
		await expect(run()).rejects.toThrow(refused);
});

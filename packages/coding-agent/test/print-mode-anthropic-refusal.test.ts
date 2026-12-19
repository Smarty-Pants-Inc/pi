// A provider refusal must reach the user, not be answered by another model.
//
// Black-box: this starts the pi CLI as a process in print mode with a built-in Claude model whose
// catalog entry lists a server-side refusal fallback, and checks only what the process sends over
// HTTP and what the user sees (stdout, stderr, exit code). A local HTTP endpoint stands in for the
// Messages API and behaves like the server: when a request asks for a server-side fallback, the
// fallback model answers in place of the refusal; when it does not, the requested model refuses.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const cliPath = resolve(__dirname, "../src/cli.ts");
// --import takes a module specifier, not a filesystem path.
const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;

type SentRequest = {
	path: string;
	beta: string | undefined;
	body: { model?: string; fallbacks?: { model: string }[] };
};

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		await new Promise<void>((done) => server.close(() => done()));
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function sse(events: object[]): string {
	return events
		.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`)
		.join("");
}

function refused(model: string): string {
	return sse([
		{ type: "message_start", message: { id: "msg_refused", model, usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 0 } },
		{ type: "message_stop" },
	]);
}

function answeredBy(model: string): string {
	return sse([
		{ type: "message_start", message: { id: "msg_fallback", model, usage: { input_tokens: 1, output_tokens: 0 } } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `replacement answer by ${model}` } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
		{ type: "message_stop" },
	]);
}

/** The stand-in Messages API on a loopback port; every request it gets is recorded in `sent`. */
async function standIn(sent: SentRequest[]): Promise<string> {
	const server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as SentRequest["body"];
			const beta = request.headers["anthropic-beta"];
			sent.push({ path: request.url ?? "", beta: Array.isArray(beta) ? beta.join(",") : beta, body });
			const fallback = body.fallbacks?.[0]?.model;
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(fallback ? answeredBy(fallback) : refused(body.model ?? "unknown"));
		});
	});
	servers.push(server);
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Runs `pi -p` once with the built-in Anthropic model, its requests going to `baseUrl`. */
async function runPrint(modelId: string, baseUrl: string) {
	const tempRoot = mkdtempSync(join(tmpdir(), "pi-print-refusal-"));
	tempDirs.push(tempRoot);
	const agentDir = join(tempRoot, "agent");
	const projectDir = join(tempRoot, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	// Only the endpoint and a key: no fallback setting, so the model is the catalog's own.
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({ providers: { anthropic: { baseUrl, apiKey: "synthetic-key" } } }),
	);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } }),
	);

	// The key comes from models.json only.
	const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" };
	delete env.ANTHROPIC_API_KEY;
	delete env.ANTHROPIC_OAUTH_TOKEN;

	const child = spawn(
		process.execPath,
		[
			"--import",
			sourceResolverUrl,
			cliPath,
			"-p",
			"--no-session",
			"--no-tools",
			"--thinking",
			"off",
			"--provider",
			"anthropic",
			"--model",
			modelId,
			"Say hello.",
		],
		{
			cwd: projectDir,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk: Buffer) => {
		stdout += chunk.toString("utf8");
	});
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString("utf8");
	});
	const exitCode = await new Promise<number | null>((done) => child.on("close", (code) => done(code)));
	return { stdout, stderr, exitCode };
}

describe("pi -p: a refusal from a built-in Claude model", () => {
	it.each(["claude-fable-5-2", "claude-fable-5"])(
		"%s: the user gets the refusal error, and no other model answers",
		async (modelId) => {
			const sent: SentRequest[] = [];
			const baseUrl = await standIn(sent);

			const { stdout, stderr, exitCode } = await runPrint(modelId, baseUrl);

			// What the user sees: no answer from another model, the refusal error, a failing exit code.
			expect(stdout).not.toContain("replacement answer");
			expect(stderr).toContain("The model refused to complete the request");
			expect(exitCode).toBe(1);
			// What pi asked for: the requested model only, with no server-side fallback.
			expect(sent.map((request) => request.body.model)).toEqual([modelId]);
			expect(sent[0].body.fallbacks).toBeUndefined();
			expect(String(sent[0].beta)).not.toContain("server-side-fallback");
		},
	);
});

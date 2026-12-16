// Our build ships no Google sign-in and no Google OAuth client (Smarty-Pants-Inc/smarty-dev#25435).
// Google API-key access (Gemini API key, Vertex) stays; only the OAuth login is gone.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { ModelRuntime } from "../src/core/model-runtime.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

// Built from parts so this file never matches its own scan.
const GOOGLE_CLIENT_ID = new RegExp(`[0-9]+-[a-z0-9]+\\.apps\\.${"google"}usercontent\\.com`);
const GOOGLE_CLIENT_SECRET = new RegExp(`${"GOC"}SPX-[A-Za-z0-9_-]+`);
const GOOGLE_LOGIN_ID = /google|gemini|antigravity/i;

function* sourceFiles(dir: string): Generator<string> {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules") continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) yield* sourceFiles(path);
		else if (/\.(c|m)?(t|j)sx?$|\.json$|\.map$/.test(name)) yield path;
	}
}

function scannedRoots(): string[] {
	const roots: string[] = [];
	for (const group of ["packages", "apps"]) {
		const groupDir = join(repoRoot, group);
		if (!existsSync(groupDir)) continue;
		for (const pkg of readdirSync(groupDir)) {
			// Sources, plus built output when a build has run.
			for (const sub of ["src", "dist"]) {
				const dir = join(groupDir, pkg, sub);
				if (existsSync(dir) && statSync(dir).isDirectory()) roots.push(dir);
			}
		}
	}
	return roots;
}

describe("no Google login in our build (#25435)", () => {
	it("registers no Google OAuth login provider", async () => {
		const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
		const googleLogins = runtime
			.getProviders()
			.filter((provider) => provider.auth.oauth && GOOGLE_LOGIN_ID.test(provider.id))
			.map((provider) => provider.id);
		expect(googleLogins).toEqual([]);
		expect(runtime.getProviders().some((provider) => provider.id === "google-ai-ultra")).toBe(false);
	});

	it("ships no Google OAuth client id or secret in package sources or built output", () => {
		const hits: string[] = [];
		for (const root of scannedRoots()) {
			for (const file of sourceFiles(root)) {
				const text = readFileSync(file, "utf8");
				if (GOOGLE_CLIENT_ID.test(text)) hits.push(`${relative(repoRoot, file)}: Google OAuth client id`);
				if (GOOGLE_CLIENT_SECRET.test(text)) hits.push(`${relative(repoRoot, file)}: Google OAuth client secret`);
			}
		}
		expect(hits).toEqual([]);
	});
});

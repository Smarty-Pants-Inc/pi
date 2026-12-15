// A provider refusal must reach the user, not be answered by another model: no model that pi
// loads from the built-in catalog may turn on an Anthropic server-side refusal fallback by itself.
// A user who sets `compat.allowedFallbackModels` in models.json still gets it.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore, isModelType } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../src/core/models-store.ts";

let directory: string | undefined;
afterEach(() => {
	if (directory) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
});

async function runtime(modelsJson?: object): Promise<ModelRuntime> {
	let modelsPath: string | null = null;
	if (modelsJson) {
		directory = mkdtempSync(join(tmpdir(), "pi-catalog-fallback-"));
		modelsPath = join(directory, "models.json");
		writeFileSync(modelsPath, JSON.stringify(modelsJson));
	}
	return ModelRuntime.create({
		credentials: new InMemoryCredentialStore(),
		modelsPath,
		modelsStore: new InMemoryCodingAgentModelsStore(),
		refreshOnCreate: false,
		allowModelNetwork: false,
	});
}

function fallbacksOf(model: unknown): unknown {
	return (model as { compat?: { allowedFallbackModels?: unknown } } | undefined)?.compat?.allowedFallbackModels;
}

describe("built-in catalog server-side refusal fallback", () => {
	it("is set on no model that pi loads from the catalog", async () => {
		const models = await runtime();
		expect(models.getModel("anthropic", "claude-fable-5-2")).toBeDefined();
		const withFallbacks = models
			.getAllModels()
			.filter((model) => isModelType(model, "chat") && fallbacksOf(model) !== undefined)
			.map((model) => `${model.provider}/${model.id}`);
		expect(withFallbacks).toEqual([]);
	});

	it("is still set when models.json asks for it", async () => {
		const allowedFallbackModels = [
			{
				provider: "anthropic",
				model: "claude-opus-5",
				cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
			},
		];
		const models = await runtime({
			providers: {
				anthropic: { modelOverrides: { "claude-fable-5-2": { compat: { allowedFallbackModels } } } },
			},
		});
		expect(models.getError()).toBeUndefined();
		expect(fallbacksOf(models.getModel("anthropic", "claude-fable-5-2"))).toEqual(allowedFallbackModels);
		expect(fallbacksOf(models.getModel("anthropic", "claude-fable-5"))).toBeUndefined();
	});
});

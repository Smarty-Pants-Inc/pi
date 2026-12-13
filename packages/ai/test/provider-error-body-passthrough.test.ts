// Regression test for issues/provider-error-body-passthrough
//
// When an endpoint behind a proxy / gateway returns a non-2xx response with a
// body, surface the validated HTTP status without publishing the body.

import { describe, expect, it, vi } from "vitest";
import { generateImages } from "../src/images.ts";
import type { ImageModel, ImagesContext } from "../src/types.ts";

describe("provider error body passthrough", () => {
	it("surfaces the HTTP status as owned text instead of the opaque SDK message (openrouter chat images)", async () => {
		const model: ImageModel<"openrouter-chat-images"> = {
			type: "image",
			id: "google/gemini-2.5-flash-image",
			name: "Gemini 2.5 Flash Image",
			api: "openrouter-chat-images",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			input: ["text", "image"],
			output: ["image", "text"],
			cost: { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0.083333 },
		};
		const context: ImagesContext = {
			input: [{ type: "text", text: "Generate a dog" }],
		};

		const output = await generateImages(model, context, {
			apiKey: "test",
			maxRetries: 0,
			fetch: vi.fn<typeof fetch>().mockResolvedValue(
				new Response(JSON.stringify({ error: "blocked by gateway WAF" }), {
					status: 403,
					headers: { "content-type": "application/json" },
				}),
			),
		});

		expect(output.stopReason).toBe("error");
		// smarty-dev#5822 (pi#202 round 2): the status is surfaced as owned text; the body is never published.
		expect(output.errorMessage).toBe("Provider request failed (403)");
	});
});

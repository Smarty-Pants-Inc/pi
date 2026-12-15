import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import { processResponsesStream } from "../src/api/openai-responses-shared.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";

const model: Model<"openai-responses"> = {
	id: "gpt-5-mini",
	name: "GPT-5 Mini",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

function createOutput(): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

type Part = { type: "output_text"; text: string; annotations: [] } | { type: "refusal"; refusal: string };

async function* messageEvents(part: Part, streamDelta = true): AsyncIterable<ResponseStreamEvent> {
	yield {
		type: "response.output_item.added",
		sequence_number: 0,
		output_index: 0,
		item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
	} as unknown as ResponseStreamEvent;
	if (streamDelta) {
		yield (part.type === "refusal"
			? {
					type: "response.refusal.delta",
					sequence_number: 1,
					output_index: 0,
					content_index: 0,
					delta: part.refusal,
				}
			: {
					type: "response.output_text.delta",
					sequence_number: 1,
					output_index: 0,
					content_index: 0,
					delta: part.text,
				}) as unknown as ResponseStreamEvent;
	}
	yield {
		type: "response.output_item.done",
		sequence_number: 2,
		output_index: 0,
		item: { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [part] },
	} as unknown as ResponseStreamEvent;
	yield {
		type: "response.completed",
		sequence_number: 3,
		response: { id: "resp_1", status: "completed" },
	} as unknown as ResponseStreamEvent;
}

describe("OpenAI Responses refusal content", () => {
	it.each([true, false])("marks a refused message as a refusal failure (streamed delta: %s)", async (streamDelta) => {
		const output = createOutput();
		await processResponsesStream(
			messageEvents({ type: "refusal", refusal: "I can't help with that." }, streamDelta),
			output,
			new AssistantMessageEventStream(),
			model,
		);
		// Aligned with Anthropic's stop_reason "refusal": an error with an owned message and the raw reason.
		expect(output.stopReason).toBe("error");
		expect(output.rawStopReason).toBe("refusal");
		expect(output.errorMessage).toBe("The model refused to complete the request");
	});

	it("keeps an ordinary text answer a normal stop", async () => {
		const output = createOutput();
		await processResponsesStream(
			messageEvents({ type: "output_text", text: "hello", annotations: [] }),
			output,
			new AssistantMessageEventStream(),
			model,
		);
		expect(output.stopReason).toBe("stop");
		expect(output.rawStopReason).toBe("completed");
		expect(output.errorMessage).toBeUndefined();
		expect(output.content).toMatchObject([{ type: "text", text: "hello" }]);
	});
});

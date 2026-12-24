// What the model backends do when things don't go to plan, and how they say what is wrong.
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCodex } from "../src/server/providers/codex-api.js";
import { Lookout } from "../src/server/providers/common.js";
import { chatGemini, parseRetryDelayMs } from "../src/server/providers/gemini-api.js";
import { linkedProviders } from "../src/server/providers/index.js";

const signal = new AbortController().signal;
const nothing = () => {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const streams = (events: unknown[], status = 200) =>
  vi.stubGlobal("fetch", async () => new Response(status === 200 ? events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") : JSON.stringify(events[0]), { status }));

describe("looking for models", () => {
  it("looks one at a time, not again right away, and survives a failure", async () => {
    let looks = 0;
    vi.spyOn(console, "error").mockImplementation(nothing);
    const lookout = new Lookout(async () => {
      looks++;
      throw new Error("no luck");
    });
    expect(lookout.done).toBe(false);
    await Promise.all([lookout.refresh(), lookout.refresh(), lookout.ready()]);
    await lookout.refresh();
    expect(looks).toBe(1);
    expect(lookout.done).toBe(true);
  });

  it("offers every service's models before any of them has been looked for, with valid ids", () => {
    const none = { key: () => null, hint: "link a key", missing: "" };
    const providers = linkedProviders(() => none);
    const { models, providers: infos } = providers.choices("claude-opus-5-6", "high");
    expect(infos.map((p) => [p.id, p.setupHint])).toEqual(["claude", "codex", "gemini"].map((id) => [id, "link a key"]));
    for (const { id } of infos) expect(models.some((m) => m.provider === id), id).toBe(true);
    for (const m of models) expect(providers.for(m.id)?.id).toBe(m.provider);
  });
});

describe("Gemini API", () => {
  const ask = () => chatGemini({ apiKey: "k", model: "gemini-4-neon", system: "s", contents: [], tools: [], signal, onThinking: nothing, onText: nothing, onToolCall: nothing });

  it("doesn't count cached tokens twice", async () => {
    streams([{ candidates: [{ content: { parts: [{ text: "hi" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, cachedContentTokenCount: 100, candidatesTokenCount: 5 } }]);
    expect((await ask()).usage).toEqual({ input: 20, output: 5, cacheRead: 100 });
  });

  it("asks again after a garbled tool call, and explains a blocked request", async () => {
    streams([{ candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] }]);
    await expect(ask()).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("garbled") });
    streams([{ promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }]);
    expect(await ask()).toMatchObject({ stopReason: "refusal", explanation: expect.stringContaining("prohibited content") });
  });

  it("waits as long as Google asks", async () => {
    streams([{ error: { message: "slow down", details: [{ "@type": "RetryInfo", retryDelay: "17s" }] } }], 429);
    await expect(ask()).rejects.toMatchObject({ retryable: true, retryAfterMs: 17_000 });
    expect(parseRetryDelayMs("{}")).toBeUndefined();
  });
});

describe("OpenAI API", () => {
  const ask = () => chatCodex({ apiKey: "k", baseUrl: "http://x", model: "gpt-5.4", system: "s", input: [], tools: [], signal, onThinking: nothing, onText: nothing, onBlockStart: nothing, onBlockDone: nothing });

  it("asks again after a failure without a reason, not after one that will stay", async () => {
    streams([{ type: "error", message: "oops" }]);
    await expect(ask()).rejects.toMatchObject({ retryable: true });
    streams([{ type: "error", code: "invalid_prompt", message: "no" }]);
    await expect(ask()).rejects.toMatchObject({ retryable: false });
    streams([{ error: { message: "conflict" } }], 409);
    await expect(ask()).rejects.toMatchObject({ retryable: true });
  });

  it("calls a filtered reply a refusal", async () => {
    streams([{ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" } } }]);
    expect(await ask()).toMatchObject({ stopReason: "refusal", explanation: expect.stringContaining("content filter") });
  });
});

import type { BetaContentBlockParam, BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexProvider } from "../src/server/providers/codex.js";
import {
  buildCodexInput,
  chatCodex,
  CODEX_MODELS,
  codexModelEfforts,
  codexName,
  discoverCodex,
  isCodexModel,
  isReasoningModel,
  toCodexTools,
  type CodexInputItem,
} from "../src/server/providers/codex-api.js";
import {
  buildCodexExecArgs,
  CODEX_CLI_FALLBACK_MODELS,
  codexCliName,
  isCodexCliModel,
  parseCodexModelsJson,
  parseCodexStreamLine,
} from "../src/server/providers/codex-cli-api.js";

function sseResponse(events: Record<string, unknown>[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const ev of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status });
}

describe("codex Responses API helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.OPENAI_API_KEY;
  });

  it("identifies prefixes, reasoning models, and per-model efforts", () => {
    expect(isCodexModel("codex:gpt-5.4")).toBe(true);
    expect(isCodexModel("claude-opus-5-5")).toBe(false);
    expect(codexName("codex:gpt-5.4")).toBe("gpt-5.4");

    expect(isReasoningModel("gpt-5.4")).toBe(true);
    expect(isReasoningModel("gpt-5.3-codex")).toBe(true);
    expect(isReasoningModel("gpt-6-astra")).toBe(true);
    expect(isReasoningModel("o3")).toBe(true);
    expect(isReasoningModel("gpt-4.1")).toBe(false);

    expect(codexModelEfforts("gpt-5.4")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(codexModelEfforts("gpt-5.3-codex")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(codexModelEfforts("o3")).toEqual(["low", "medium", "high"]);
    expect(codexModelEfforts("gpt-4.1")).toEqual(["default"]);
  });

  it("wraps tools for the Responses API with strict: false and strips $schema", () => {
    const tools = toCodexTools([
      {
        name: "draw",
        description: "Draw strokes",
        parameters: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { tool: { type: "string" } },
        },
      },
    ]);
    expect(tools).toEqual([
      {
        type: "function",
        name: "draw",
        description: "Draw strokes",
        parameters: { type: "object", properties: { tool: { type: "string" } } },
        strict: false,
      },
    ]);
  });

  it("builds multimodal input, preserves encrypted reasoning before output, and drops orphaned reasoning", () => {
    const assistantContent: BetaContentBlockParam[] = [
      { type: "thinking", thinking: "plan", signature: "" },
      { type: "tool_use", id: "call_1", name: "look", input: { grid: true } },
    ];
    const rawMap = new WeakMap<BetaContentBlockParam[], CodexInputItem[]>();
    rawMap.set(assistantContent, [
      { type: "reasoning", id: "rs_1", encrypted_content: "ENC_1" },
      { type: "function_call", id: "fc_1", status: "completed", call_id: "call_1", name: "look", arguments: '{"grid":true}' },
      { type: "reasoning", id: "rs_orphan", encrypted_content: "ENC_ORPHAN" },
    ]);

    const messages: BetaMessageParam[] = [
      { role: "user", content: [{ type: "text", text: "Draw a lighthouse" }] },
      { role: "assistant", content: assistantContent },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: [
              { type: "text", text: "Whole canvas" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "IMGDATA" } } as never,
            ],
          },
          { type: "text", text: "Watch the horizon" },
        ],
      },
    ];

    const input = buildCodexInput(messages, rawMap);
    expect(input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Draw a lighthouse" }] },
      { type: "reasoning", id: "rs_1", encrypted_content: "ENC_1" },
      { type: "function_call", call_id: "call_1", name: "look", arguments: '{"grid":true}' },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: [
          { type: "input_text", text: "Whole canvas" },
          { type: "input_image", detail: "high", image_url: "data:image/png;base64,IMGDATA" },
        ],
      },
      { type: "message", role: "user", content: [{ type: "input_text", text: "Watch the horizon" }] },
    ]);
  });

  it("discovers OpenAI models, filters unsupported variants, and falls back without a key", async () => {
    expect(await discoverCodex(null)).toEqual(CODEX_MODELS);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "gpt-4o-audio-preview" },
              { id: "gpt-image-1" },
              { id: "gpt-5.3-codex" },
              { id: "gpt-5.4" },
              { id: "gpt-6-astra" },
              { id: "text-embedding-3-large" },
            ],
          }),
          { status: 200 },
        ),
      ),
    );
    expect(await discoverCodex("sk-test")).toEqual(["gpt-5.4", "gpt-5.3-codex", "gpt-6-astra"]);
  });

  it("streams reasoning summaries, text, tool calls, and non-double-counted usage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([
          { type: "response.reasoning_summary_text.delta", delta: "Planning sky" },
          { type: "response.reasoning_summary_part.done" },
          {
            type: "response.output_item.done",
            item: { type: "reasoning", id: "rs_1", encrypted_content: "ENC_XYZ", summary: [] },
          },
          { type: "response.output_item.added", item: { type: "message" } },
          { type: "response.output_text.delta", delta: "Starting." },
          {
            type: "response.output_item.done",
            item: { type: "message", id: "msg_1", status: "completed", content: [{ type: "output_text", text: "Starting." }] },
          },
          { type: "response.output_item.added", item: { type: "function_call", call_id: "call_9", name: "look" } },
          {
            type: "response.output_item.done",
            item: { type: "function_call", id: "fc_9", status: "completed", call_id: "call_9", name: "look", arguments: '{"grid":true}' },
          },
          {
            type: "response.completed",
            response: {
              status: "completed",
              usage: { input_tokens: 200, output_tokens: 50, input_tokens_details: { cached_tokens: 80 } },
            },
          },
        ]),
      ),
    );

    const thinking: string[] = [];
    const texts: string[] = [];
    const started: string[] = [];
    const done: string[] = [];
    const turn = await chatCodex({
      apiKey: "sk-test",
      model: "gpt-5.4",
      system: "sys",
      input: [],
      tools: [],
      effort: "high",
      signal: new AbortController().signal,
      onThinking: (d) => thinking.push(d),
      onText: (d) => texts.push(d),
      onBlockStart: (b) => started.push(`${b.type}:${b.name ?? ""}`),
      onBlockDone: (b) => done.push(b.name),
    });

    expect(thinking.join("")).toBe("Planning sky\n");
    expect(texts.join("")).toBe("Starting.");
    expect(started).toEqual(["text:", "tool_use:look"]);
    expect(done).toEqual(["look"]);
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.usage).toEqual({ input: 120, output: 50, cacheRead: 80 });
    expect(turn.rawItems.map((i) => i.type)).toEqual(["reasoning", "message", "function_call"]);
  });

  it("handles refusal and max_tokens stop reasons", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([
          { type: "response.refusal.delta", delta: "Cannot comply." },
          { type: "response.completed", response: { status: "completed" } },
        ]),
      ),
    );
    const refusal = await chatCodex({
      apiKey: "sk-test",
      model: "gpt-5.4",
      system: "sys",
      input: [],
      tools: [],
      signal: new AbortController().signal,
      onThinking: () => {},
      onText: () => {},
      onBlockStart: () => {},
      onBlockDone: () => {},
    });
    expect(refusal.stopReason).toBe("refusal");
    expect(refusal.explanation).toBe("Cannot comply.");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        sseResponse([
          { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } },
        ]),
      ),
    );
    const maxTok = await chatCodex({
      apiKey: "sk-test",
      model: "gpt-5.4",
      system: "sys",
      input: [],
      tools: [],
      signal: new AbortController().signal,
      onThinking: () => {},
      onText: () => {},
      onBlockStart: () => {},
      onBlockDone: () => {},
    });
    expect(maxTok.stopReason).toBe("max_tokens");
  });

  it("retries without reasoning summary when an unverified org rejects it", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    const bodies: Record<string, unknown>[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "Your organization must be verified to generate reasoning summaries." } }),
          { status: 400 },
        );
      }
      return sseResponse([
        { type: "response.output_text.delta", delta: "Done." },
        { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 5 } } },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const provider = new CodexProvider();
    const session = provider.open("codex:gpt-5.4", "high");
    if (session.kind !== "turns") throw new Error("expected turn session");
    const turn = await session.turn(
      { system: "sys", messages: [{ role: "user", content: "hi" }], signal: new AbortController().signal },
      { thinking: () => {}, text: () => {}, blockStart: () => {}, blockDone: () => {}, inputSnapshot: () => {}, note: () => {} },
    );

    expect(bodies).toHaveLength(2);
    expect((bodies[0].reasoning as Record<string, unknown>).summary).toBe("auto");
    expect((bodies[1].reasoning as Record<string, unknown>).summary).toBeUndefined();
    expect(turn.stopReason).toBe("end_turn");
  });

  it("includes reference image before canvas image during critique", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    let sentBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body));
        return sseResponse([
          { type: "response.output_text.delta", delta: "No changes needed." },
          { type: "response.completed", response: { status: "completed", usage: { input_tokens: 10, output_tokens: 3 } } },
        ]);
      }),
    );

    const provider = new CodexProvider();
    const session = provider.open("codex:gpt-5.4", "high");
    if (session.kind !== "turns") throw new Error("expected turn session");
    const res = await session.critique({
      system: "critic",
      text: "compare",
      reference: { data: "REFDATA", mediaType: "image/jpeg", width: 100, height: 100 },
      image: { data: "CANVASDATA", mediaType: "image/png", width: 100, height: 100 },
      signal: new AbortController().signal,
    });
    expect(res.text).toBe("No changes needed.");
    const msg = (sentBody!.input as { content: { type: string; image_url?: string }[] }[])[0];
    expect(msg.content[0].image_url).toBe("data:image/jpeg;base64,REFDATA");
    expect(msg.content[1].image_url).toBe("data:image/png;base64,CANVASDATA");
  });
});

describe("codex CLI helpers", () => {
  it("identifies codex-cli prefixes", () => {
    expect(isCodexCliModel("codex-cli:auto")).toBe(true);
    expect(isCodexCliModel("codex:gpt-5.4")).toBe(false);
    expect(codexCliName("codex-cli:gpt-6-luna")).toBe("gpt-6-luna");
  });

  it("parses codex debug models JSON, hides internal models, and falls back on invalid JSON", () => {
    const parsed = parseCodexModelsJson(
      JSON.stringify({
        models: [
          {
            slug: "gpt-6-luna",
            display_name: "GPT-6-Luna",
            visibility: "list",
            supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
          },
          { slug: "gpt-reserve", display_name: "Reserve", visibility: "hide" },
          { slug: "codex-auto-review", display_name: "Auto Review", visibility: "list" },
        ],
      }),
    );
    expect(parsed).toEqual([
      { id: "auto", label: "Auto (Codex CLI default)" },
      { id: "gpt-6-luna", label: "GPT-6-Luna", efforts: ["low", "high"] },
    ]);
    expect(parseCodexModelsJson("not-json")).toEqual(CODEX_CLI_FALLBACK_MODELS);
  });

  it("parses codex exec --json events without double-counting cached input tokens", () => {
    expect(parseCodexStreamLine('{"type":"thread.started","thread_id":"thr-1"}')).toEqual({ sessionId: "thr-1" });
    expect(parseCodexStreamLine('{"type":"item.started","item":{"type":"mcp_tool_call","tool":"draw"}}')).toEqual({ toolUse: "draw" });
    expect(parseCodexStreamLine('{"type":"item.completed","item":{"type":"reasoning","summary":[{"text":"sketch first"}]}}')).toEqual({
      thinking: "sketch first",
    });
    expect(parseCodexStreamLine('{"type":"item.completed","item":{"type":"agent_message","text":"Finished"}}')).toEqual({
      text: "Finished",
    });
    expect(parseCodexStreamLine('{"type":"item.completed","item":{"type":"mcp_tool_call","error":{"message":"bad tool"}}}')).toEqual({
      error: "bad tool",
    });
    expect(parseCodexStreamLine('{"type":"turn.failed","error":{"message":"rate limited"}}')).toEqual({
      error: "rate limited",
    });
    expect(
      parseCodexStreamLine('{"type":"turn.completed","usage":{"input_tokens":500,"cached_input_tokens":300,"output_tokens":75}}'),
    ).toEqual({
      usage: { input: 200, output: 75, cacheRead: 300 },
    });
    expect(parseCodexStreamLine("plain text")).toBeNull();
  });

  it("builds shell-safe codex exec and resume args and rejects unsafe inputs", () => {
    const execArgs = buildCodexExecArgs({
      mcpUrl: "http://127.0.0.1:4777/mcp",
      model: "gpt-6-luna",
      effort: "high",
      refFile: "reference.jpg",
    });
    expect(execArgs[0]).toBe("exec");
    expect(execArgs.slice(-3)).toEqual(["-i", "reference.jpg", "-"]);
    expect(execArgs).toContain("--ignore-user-config");
    expect(execArgs).toContain("mcp_servers.easel.url=http://127.0.0.1:4777/mcp");
    expect(execArgs).toContain("mcp_servers.easel.default_tools_approval_mode=approve");
    expect(execArgs).toContain("sandbox_mode=read-only");
    expect(execArgs).toContain("features.shell_tool=false");
    expect(execArgs).toContain("model_reasoning_effort=high");
    expect(execArgs).toContain("-m");
    expect(execArgs).toContain("gpt-6-luna");
    expect(execArgs.every((a) => !/[\s"']/.test(a))).toBe(true);

    const resumeArgs = buildCodexExecArgs({
      mcpUrl: "http://127.0.0.1:4777/mcp",
      model: "auto",
      effort: "default",
      resumeId: "thr_123",
    });
    expect(resumeArgs.slice(0, 2)).toEqual(["exec", "resume"]);
    expect(resumeArgs.slice(-2)).toEqual(["thr_123", "-"]);
    expect(resumeArgs).not.toContain("-m");
    expect(resumeArgs).not.toContain("-s");
    expect(resumeArgs).not.toContain("-C");

    expect(() => buildCodexExecArgs({ mcpUrl: "http://127.0.0.1:4777/mcp & calc", model: "auto", effort: "high" })).toThrow();
    expect(() => buildCodexExecArgs({ mcpUrl: "http://127.0.0.1:4777/mcp", model: "bad model", effort: "high" })).toThrow();
    expect(() => buildCodexExecArgs({ mcpUrl: "http://127.0.0.1:4777/mcp", model: "auto", effort: "high", resumeId: "a;b" })).toThrow();
    expect(() => buildCodexExecArgs({ mcpUrl: "http://127.0.0.1:4777/mcp", model: "auto", effort: "high", refFile: "../secret.png" })).toThrow();
  });
});

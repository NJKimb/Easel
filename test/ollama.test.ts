import type { BetaMessageParam } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { describe, expect, it } from "vitest";
import { buildMessages, ollamaUrl, type ContextWindow } from "../src/server/providers/ollama-api.js";

const img = (w = 1024, h = 768) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/webp" as const, data: "AAAA" }, width: w, height: h });

/** A history of n tool turns, each answered with a look image. */
function history(n: number): BetaMessageParam[] {
  const h: BetaMessageParam[] = [{ role: "user", content: [{ type: "text", text: "Please draw: a cat" }] }];
  for (let i = 0; i < n; i++) {
    h.push({ role: "assistant", content: [{ type: "text", text: `turn ${i}` }, { type: "tool_use", id: `t${i}`, name: "look", input: {} }] });
    h.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text: `look ${i}` }, img()] as never }] });
  }
  return h;
}

describe("ollama message building", () => {
  it("maps tool calls and results to native messages with images on the tool message", () => {
    const win: ContextWindow = { start: 1 };
    const { messages, trimmed } = buildMessages("sys", [], history(1), win, 16384);
    expect(trimmed).toBe(false);
    expect(messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(messages[2]!.tool_calls).toEqual([{ function: { name: "look", arguments: {} } }]);
    expect(messages[3]).toMatchObject({ role: "tool", tool_name: "look", content: "look 0", images: ["AAAA"] });
  });

  it("sends only the newest images, so earlier turns stay identical between requests", () => {
    const h = history(12);
    const win: ContextWindow = { start: 1 };
    const first = buildMessages("sys", [], h, win, 16384);
    expect(first.trimmed).toBe(false);
    expect(first.messages.filter((m) => m.images?.length)).toHaveLength(1);
    expect(first.messages[first.messages.length - 1]!.images).toEqual(["AAAA"]);
    expect(first.messages.filter((m) => m.content.includes("no longer shown"))).toHaveLength(11);

    // next turn: everything before the old last message is unchanged, so Ollama can reuse its cache
    h.push({ role: "assistant", content: [{ type: "tool_use", id: "x", name: "look", input: {} }] });
    h.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: [{ type: "text", text: "again" }, img()] as never }] });
    const second = buildMessages("sys", [], h, win, 16384);
    expect(second.messages.slice(0, first.messages.length - 1)).toEqual(first.messages.slice(0, -1));
    expect(second.messages.filter((m) => m.images?.length)).toHaveLength(1);
  });

  it("drops whole early turns when text alone overflows, and says so", () => {
    const h: BetaMessageParam[] = [{ role: "user", content: "Please draw: a cat" }];
    for (let i = 0; i < 60; i++) {
      h.push({ role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "draw", input: { strokes: "x".repeat(800) } }] });
      h.push({ role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: "y".repeat(400) }] });
    }
    const win: ContextWindow = { start: 1 };
    const { messages, estimate, trimmed } = buildMessages("sys", [], h, win, 8192);
    expect(trimmed).toBe(true);
    expect(win.start).toBeGreaterThan(1);
    expect(h[win.start]!.role).toBe("assistant");
    expect(estimate).toBeLessThanOrEqual(8192 * 0.5);
    expect(messages[1]!.content).toContain("Earlier turns were trimmed");
    expect(messages[2]!.role).toBe("assistant");
    // the following turn fits without another trim
    h.push({ role: "assistant", content: [{ type: "tool_use", id: "y", name: "undo", input: {} }] });
    h.push({ role: "user", content: [{ type: "tool_result", tool_use_id: "y", content: "Undid 1 mark." }] });
    const start = win.start;
    expect(buildMessages("sys", [], h, win, 8192).trimmed).toBe(false);
    expect(win.start).toBe(start);
  });

  it("normalizes OLLAMA_HOST forms", () => {
    expect(ollamaUrl(undefined)).toBe("http://127.0.0.1:11434");
    expect(ollamaUrl("0.0.0.0")).toBe("http://127.0.0.1:11434");
    expect(ollamaUrl("localhost:8080")).toBe("http://localhost:8080");
    expect(ollamaUrl("https://ollama.example.com")).toBe("https://ollama.example.com");
  });

  it("replaces a dropped user reference image with a note to call look_reference", () => {
    const h: BetaMessageParam[] = [
      { role: "user", content: [img(), { type: "text", text: "Please draw this reference." }] as never },
      { role: "assistant", content: [{ type: "tool_use", id: "t0", name: "look", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t0", content: [{ type: "text", text: "look 0" }, img()] as never }] },
    ];
    const win: ContextWindow = { start: 1 };
    const { messages } = buildMessages("sys", [], h, win, 16384);
    expect(messages[1]!.role).toBe("user");
    expect(messages[1]!.images).toBeUndefined();
    expect(messages[1]!.content).toContain("no longer shown; call look_reference");
    expect(messages[3]!.images).toEqual(["AAAA"]);
  });
});

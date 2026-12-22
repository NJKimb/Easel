// The pictures a replay needs from the server: which are missing for good, and which only for now.

import { afterEach, describe, expect, it, vi } from "vitest";
import { Pictures } from "../src/viewer/painter.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const answer = (status: number) => ({ status, ok: status === 200, blob: async () => new Blob() }) as Response;

function server(...answers: (Response | "down")[]) {
  const asked: string[] = [];
  vi.stubGlobal("createImageBitmap", async () => ({ close() {} }));
  vi.stubGlobal("fetch", async (url: string) => {
    asked.push(url);
    const a = answers[Math.min(asked.length, answers.length) - 1]!;
    if (a === "down") throw new TypeError("Failed to fetch");
    return a;
  });
  return asked;
}

describe("a recording's pictures", () => {
  it("are asked for again when the server was only away for a moment, and it says so meanwhile", async () => {
    vi.useFakeTimers();
    server("down", answer(503), answer(200));
    const told: boolean[] = [];
    const pictures: Pictures = new Pictures(8, () => told.push(pictures.stalled));
    for (let i = 0; i < 2; i++) {
      const load = pictures.load(["a.png"]);
      await vi.advanceTimersByTimeAsync(1000);
      await load;
      expect(pictures.get("a.png")).toBeUndefined();
    }
    await pictures.load(["a.png"]);
    expect(pictures.get("a.png")).toBeTruthy();
    expect(told).toEqual([true, false]);
  });

  it("are missing for good when the recording doesn't have them", async () => {
    const asked = server(answer(404));
    const pictures = new Pictures();
    await pictures.load(["gone.png"]);
    await pictures.load(["gone.png"]);
    expect(pictures.get("gone.png")).toBeNull();
    expect(asked).toHaveLength(1);
    expect(pictures.stalled).toBe(false);
  });
});

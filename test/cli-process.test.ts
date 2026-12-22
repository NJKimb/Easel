// Running other people's command-line agents: every way they can end.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { askCli, lineSplitter, makeWorkspace, removeWorkspace, runCli } from "../src/server/providers/cli-process.js";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "easel-cli-test-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(code: string, o: { signal?: AbortSignal; onLine?: (line: string) => void; input?: string } = {}) {
  return runCli({ command: process.execPath, args: ["-e", code], cwd: dir, env: process.env, input: o.input, signal: o.signal ?? new AbortController().signal, onLine: o.onLine ?? (() => {}) });
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("running a CLI", () => {
  it("passes on its lines, and keeps the end of what it complained about", async () => {
    const lines: string[] = [];
    const code = `process.stdin.on("data", (d) => console.log("got " + d)).on("end", () => { process.stdout.write("no newline"); process.stderr.write("x".repeat(9000) + "the reason"); process.exitCode = 3; });`;
    const { exitCode, stderr } = await run(code, { input: "hello", onLine: (l) => lines.push(l) });
    expect(lines).toEqual(["got hello", "no newline"]);
    expect(exitCode).toBe(3);
    expect(stderr).toMatch(/the reason$/);
    expect(stderr.length).toBeLessThanOrEqual(4096);
  });

  it("stops everything it started, too", async () => {
    const file = join(dir, "grandchild.pid");
    const code = `const { spawn } = require("node:child_process"); const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }); require("node:fs").writeFileSync(${JSON.stringify(file)}, String(c.pid)); console.log("up"); setInterval(() => {}, 1000);`;
    const abort = new AbortController();
    await expect(run(code, { signal: abort.signal, onLine: () => abort.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(existsSync(file)).toBe(true);
    const pid = Number(readFileSync(file, "utf8"));
    for (let i = 0; alive(pid) && i < 100; i++) await new Promise((r) => setTimeout(r, 20));
    expect(alive(pid)).toBe(false);
  });

  it("says so when there is no such command", async () => {
    const missing = runCli({ command: "easel-no-such-cli", args: [], cwd: dir, env: process.env, signal: new AbortController().signal, onLine: () => {} });
    await expect(missing).rejects.toThrow(/"easel-no-such-cli" isn't installed/);
    expect(await askCli("easel-no-such-cli", ["--version"], { timeout: 5000 })).toMatchObject({ ok: false, missing: true, timedOut: false });
  });

  it("tells a slow CLI from a missing one", async () => {
    expect(await askCli(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { timeout: 200 })).toMatchObject({ ok: false, missing: false, timedOut: true });
    expect(await askCli(process.execPath, ["--version"], { timeout: 5000 })).toMatchObject({ ok: true, stdout: expect.stringMatching(/^v\d+/) });
  });

  it("never hands a shell anything it could act on", async () => {
    const odd = runCli({ command: "echo", args: ["fine", "a & calc"], shell: true, cwd: dir, env: process.env, signal: new AbortController().signal, onLine: () => {} });
    await expect(odd).rejects.toThrow(/can't be passed to echo safely/);
  });

  it("puts lines back together, however they were cut", () => {
    const lines: string[] = [];
    const split = lineSplitter((l) => lines.push(l));
    for (const chunk of ['{"a":', '1}\n\n{"b"', ":2}\n{", '"c":3}']) split.push(chunk);
    split.end();
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it("clears its folders away", () => {
    const made = makeWorkspace("test");
    writeFileSync(join(made, "x"), "x");
    removeWorkspace(made);
    expect(existsSync(made)).toBe(false);
  });
});

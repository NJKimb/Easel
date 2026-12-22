// Claude Code as a drawing agent: what it is started with, and what is made of its stream.
// The stream lines are recorded from the real CLI (2.1.355), shortened.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildClaudeCodeArgs,
  claudeCodeEnv,
  claudeCodeInput,
  claudeCodeMcpConfig,
  ClaudeCodeStream,
  explainFailure,
  findClaude,
  isClaudeCodeModel,
  isTooOld,
  parseAuthStatus,
  runClaudeCode,
} from "../src/server/providers/claude-code-api.js";
import { ClaudeCodeProvider } from "../src/server/providers/claude-code.js";
import { removeWorkspace } from "../src/server/providers/cli-process.js";
import type { AgentEvents } from "../src/server/providers/common.js";
import type { TokenUsage } from "../src/shared/protocol.js";

const INIT = `{"type":"system","subtype":"init","session_id":"d525dc66-6ecf-47fd-92e6-f1872302542e","tools":["mcp__easel__draw","mcp__easel__finish"],"mcp_servers":[{"name":"easel","status":"connected"}],"model":"claude-haiku-5-5","apiKeySource":"none"}`;
const event = (e: unknown) => JSON.stringify({ type: "stream_event", event: e, session_id: "d525dc66-6ecf-47fd-92e6-f1872302542e", parent_tool_use_id: null });
const USED = { input_tokens: 2, cache_creation_input_tokens: 925, cache_read_input_tokens: 14288 };
const start = (id: string) => event({ type: "message_start", message: { id, role: "assistant", content: [], usage: { ...USED, output_tokens: 24 } } });
const block = (index: number, content_block: unknown) => event({ type: "content_block_start", index, content_block });
const delta = (index: number, d: unknown) => event({ type: "content_block_delta", index, delta: d });
const end = (output: number) => event({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { ...USED, output_tokens: output } });
const whole = (id: string, content: unknown[]) => JSON.stringify({ type: "assistant", message: { id, role: "assistant", content, usage: { ...USED, output_tokens: 24 } }, parent_tool_use_id: null });
const result = (o: Record<string, unknown>) => JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "d525dc66-6ecf-47fd-92e6-f1872302542e", ...o });
const failed = (error: string, text: string, status?: number) => [
  JSON.stringify({ type: "assistant", message: { id: "x", model: "<synthetic>", content: [{ type: "text", text }], usage: { input_tokens: 0, output_tokens: 0 } }, error, is_api_error_message: true }),
  result({ is_error: true, result: text, api_error_status: status ?? null, usage: {} }),
];

/** Read a stream, and give back everything that was reported. */
function read(lines: string[], said = {}) {
  const heard: string[] = [];
  const tokens: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const stream = new ClaudeCodeStream(listener(heard, tokens), said);
  for (const l of lines) stream.push(l);
  return { heard, tokens, stream };
}
function listener(heard: string[], tokens?: TokenUsage): AgentEvents {
  return {
    thinking: (d) => heard.push(`thinks ${d}`),
    text: (d) => heard.push(`says ${d}`),
    toolUse: (n) => heard.push(`uses ${n}`),
    error: (m) => heard.push(`error ${m}`),
    usage: (u) => {
      if (tokens) for (const k of Object.keys(u) as (keyof TokenUsage)[]) tokens[k] += u[k] ?? 0;
    },
  };
}
const explain = (lines: string[], o: { model?: string; stderr?: string } = {}) => {
  const { stream } = read(lines);
  return explainFailure({ model: o.model ?? "opus", failure: stream.failure, stderr: o.stderr ?? "", exitCode: 1, usesApiKey: stream.usesApiKey, limitResetsAt: stream.limitResetsAt });
};

describe("starting Claude Code", () => {
  const files = { mcpFile: "mcp-1.json", systemFile: "briefing-1.md" };

  it("gives it Easel's tools and nothing else", () => {
    const args = buildClaudeCodeArgs({ model: "haiku", effort: "low", ...files });
    expect(args).toContain("--tools="); // none of its own
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--setting-sources="); // no hooks, plugins or settings of the person's
    expect(args.join(" ")).toContain("--allowedTools mcp__easel --permission-mode dontAsk");
    expect(args.join(" ")).toContain("--model haiku --effort low");
    expect(args).not.toContain("--resume");
  });

  it("leaves the model to the CLI for auto, and resumes a conversation", () => {
    const args = buildClaudeCodeArgs({ model: "auto", effort: "high", ...files, resumeId: "d525dc66-6ecf" });
    expect(args).not.toContain("--model");
    expect(args.slice(-2)).toEqual(["--resume", "d525dc66-6ecf"]);
  });

  it("refuses names that could mean something to a shell or pass for an option", () => {
    for (const model of ["opus & calc", "--settings", "a b", 'x"y', "%PATH%"]) {
      expect(isClaudeCodeModel(`claude-code:${model}`)).toBe(false);
      expect(() => buildClaudeCodeArgs({ model, effort: "low", ...files })).toThrow();
    }
    expect(() => buildClaudeCodeArgs({ model: "opus", effort: "low", ...files, resumeId: "a;b" })).toThrow();
    expect(isClaudeCodeModel("claude-code:claude-opus-5-6[1m]")).toBe(true);
    expect(isClaudeCodeModel("claude-opus-5-6")).toBe(false);
  });

  it("keeps the token out of the config file", () => {
    const config = claudeCodeMcpConfig("http://127.0.0.1:4777/mcp");
    expect(JSON.parse(config).mcpServers.easel.headers.Authorization).toBe("Bearer ${EASEL_MCP_TOKEN}");
    expect(claudeCodeEnv({}, "secret").EASEL_MCP_TOKEN).toBe("secret");
  });

  it("drops what belongs to an outer Claude Code session, and keeps the person's sign-in", () => {
    const env = claudeCodeEnv({
      PATH: "/bin",
      CLAUDECODE: "1",
      Claude_Code_Session_Id: "outer",
      CLAUDE_CODE_CHILD_SESSION: "1",
      CLAUDE_CODE_EFFORT_LEVEL: "max",
      AI_AGENT: "claude",
      MCP_TOOL_TIMEOUT: "1000",
      ANTHROPIC_API_KEY: "key",
      CLAUDE_CODE_OAUTH_TOKEN: "token",
      CLAUDE_CONFIG_DIR: "/elsewhere",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    expect(env).toMatchObject({ PATH: "/bin", ANTHROPIC_API_KEY: "key", CLAUDE_CODE_OAUTH_TOKEN: "token", CLAUDE_CONFIG_DIR: "/elsewhere", CLAUDE_CODE_USE_BEDROCK: "1" });
    for (const gone of ["CLAUDECODE", "Claude_Code_Session_Id", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_EFFORT_LEVEL", "AI_AGENT"]) expect(env).not.toHaveProperty(gone);
    expect(Number(env.MCP_TOOL_TIMEOUT)).toBeGreaterThan(3_600_000); // a paused drawing keeps a tool call waiting
  });

  it("puts the reference image in front of the request", () => {
    const reference = { data: "QUJD", mediaType: "image/png", width: 4, height: 4 };
    const sent = JSON.parse(claudeCodeInput({ message: "Please draw: a cat", reference }));
    expect(sent.message.content.map((c: { type: string }) => c.type)).toEqual(["image", "text"]);
    expect(JSON.parse(claudeCodeInput({ message: "hi" })).message.content).toEqual([{ type: "text", text: "hi" }]);
  });

  it("finds the CLI on the PATH, whichever way it was installed", () => {
    const env = { Path: ["/one", "/two"].join(delimiter) };
    const only = (...paths: string[]) => (p: string) => paths.includes(p);
    expect(findClaude(env, true, only(join("/two", "claude.exe")))).toEqual({ command: join("/two", "claude.exe"), shell: false });
    expect(findClaude(env, true, only(join("/one", "claude.cmd"), join("/two", "claude.exe")))).toEqual({ command: "claude", shell: true });
    expect(findClaude(env, false, only(join("/one", "claude")))).toEqual({ command: join("/one", "claude"), shell: false });
    expect(findClaude(env, true, only())).toBeNull();
  });

  it("knows a version that is too old, and what the sign-in looks like", () => {
    expect(isTooOld("2.1.40 (Claude Code)")).toBe(true);
    expect(isTooOld("2.1.41 (Claude Code)")).toBe(false);
    expect(isTooOld("3.0.0 (Claude Code)")).toBe(false);
    expect(isTooOld("1.9.99 (Claude Code)")).toBe(true);
    expect(parseAuthStatus('{"loggedIn":true,"authMethod":"claude.ai"}')).toEqual({ signedIn: true, usesApiKey: false });
    expect(parseAuthStatus('{"loggedIn":true,"apiKeySource":"ANTHROPIC_API_KEY"}')).toEqual({ signedIn: true, usesApiKey: true });
    expect(parseAuthStatus('{"loggedIn":false}').signedIn).toBe(false);
    expect(parseAuthStatus("something new").signedIn).toBe(true);
  });

  it("offers its models before anyone has looked for it, without a hint that something is missing", () => {
    const provider = new ClaudeCodeProvider();
    expect(provider.info().setupHint).toBeUndefined();
    expect(provider.models("claude-code:claude-opus-5-5").map((m) => m.id)).toEqual(["claude-code:auto", "claude-code:opus", "claude-code:sonnet", "claude-code:haiku", "claude-code:fable", "claude-code:claude-opus-5-5"]);
  });
});

describe("reading Claude Code's stream", () => {
  const turn = [
    INIT,
    start("msg_1"),
    block(0, { type: "thinking", thinking: "" }),
    delta(0, { type: "thinking_delta", thinking: "Plan the " }),
    delta(0, { type: "thinking_delta", thinking: "circle." }),
    delta(0, { type: "signature_delta", signature: "c2ln" }),
    whole("msg_1", [{ type: "thinking", thinking: "Plan the circle." }]),
    block(1, { type: "thinking", thinking: "" }),
    delta(1, { type: "thinking_delta", thinking: "Then a dot." }),
    block(2, { type: "text", text: "" }),
    delta(2, { type: "text_delta", text: "Here goes." }),
    whole("msg_1", [{ type: "text", text: "Here goes." }]),
    block(3, { type: "tool_use", id: "toolu_1", name: "mcp__easel__draw", input: {} }),
    delta(3, { type: "input_json_delta", partial_json: '{"tool":"ink"}' }),
    whole("msg_1", [{ type: "tool_use", id: "toolu_1", name: "mcp__easel__draw", input: { tool: "ink" } }]),
    end(235),
  ];

  it("tells thoughts, words and tool calls once each, though the CLI sends them twice", () => {
    const { heard, stream } = read(turn);
    expect(heard).toEqual(["thinks Plan the ", "thinks circle.", "thinks \n\nThen a dot.", "says Here goes.", "uses mcp__easel__draw"]);
    expect(stream.sessionId).toBe("d525dc66-6ecf-47fd-92e6-f1872302542e");
    expect(stream.failure).toBeNull();
  });

  it("counts every token once", () => {
    const one = read(turn).tokens;
    expect(one).toEqual({ input: 2, output: 235, cacheRead: 14288, cacheWrite: 925 }); // not the 24 that opened the message
    const total = { input_tokens: 4, output_tokens: 288, cache_read_input_tokens: 14288, cache_creation_input_tokens: 15213 };
    expect(read([...turn, result({ usage: total })]).tokens).toEqual({ input: 4, output: 288, cacheRead: 14288, cacheWrite: 15213 });
  });

  it("takes a message whole if it was never streamed", () => {
    const { heard } = read([INIT, whole("msg_9", [{ type: "text", text: "Done." }, { type: "tool_use", id: "t", name: "mcp__easel__finish", input: {} }])]);
    expect(heard).toEqual(["says Done.", "uses mcp__easel__finish"]);
  });

  it("skips lines that aren't for it", () => {
    expect(read(["", "Warning: something", "[1]", "null", '{"type":"system","subtype":"ui_invalidate"}', '{"type":"new_thing"}']).heard).toEqual([]);
  });

  it("refuses a CLI that has tools of its own, or can't reach Easel's", () => {
    const init = (tools: string[], status = "connected") => JSON.stringify({ type: "system", subtype: "init", session_id: "s", tools, mcp_servers: [{ name: "easel", status }] });
    expect(() => read([init(["mcp__easel__draw", "Bash"])])).toThrow(/tools of its own \(Bash\)/);
    expect(() => read([init([], "failed")])).toThrow(/couldn't connect to Easel's drawing tools/);
    expect(() => read([init(["mcp__easel__draw", "ToolSearch"])])).not.toThrow();
  });

  it("says once that it keeps retrying, and once that the plan is nearly used up", () => {
    const retry = (attempt: number) => JSON.stringify({ type: "system", subtype: "api_retry", attempt, max_retries: 10, error_status: 529, error: "overloaded" });
    expect(read([retry(1), retry(2), retry(3)]).heard).toEqual(["error Claude answered with error 529 (overloaded). Trying again."]);
    const limit = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed_warning", resetsAt: 1797936600, rateLimitType: "five_hour", utilization: 0.98 } });
    const said = {};
    expect(read([limit, limit], said).heard).toEqual([expect.stringContaining("98% of your Claude plan's 5-hour limit is used")]);
    expect(read([limit], said).heard).toEqual([]);
  });
});

describe("when Claude Code fails", () => {
  it("says what to do about it", () => {
    expect(explain(failed("authentication_failed", "Not logged in · Please run /login"))).toMatch(/isn't signed in. Run 'claude auth login'/);
    expect(explain([INIT.replace('"none"', '"ANTHROPIC_API_KEY"'), ...failed("authentication_failed", "Failed to authenticate. API Error: 401", 401)])).toMatch(/ANTHROPIC_API_KEY .* refused/);
    expect(explain(failed("unknown", "There's an issue with the selected model (opuss). It may not exist", 404), { model: "opuss" })).toMatch(/can't use the model "opuss"/);
    expect(explain(failed("overloaded", "API Error: 529 Overloaded", 529))).toMatch(/servers are having trouble/);
    expect(explain([], { stderr: "error: unknown option '--setting-sources='" })).toMatch(/too old for Easel. Run 'claude update'/);
    expect(explain([])).toBe("Claude Code stopped with an error. Exit code 1.");
  });

  it("says when a used-up limit resets", () => {
    const rejected = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1797936600, rateLimitType: "five_hour" } });
    expect(explain([rejected, ...failed("rate_limit", "You've hit your limit", 429)])).toMatch(/reached its usage limit\. It resets .+ It said: You've hit your limit/);
  });

  it("doesn't count an error it got over", () => {
    expect(read([...failed("overloaded", "busy").slice(0, 1), result({ usage: {} })]).stream.failure).toBeNull();
  });
});

describe("running Claude Code", () => {
  let dir: string;
  let workspace = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "easel-claude-test-"));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    if (workspace) removeWorkspace(workspace);
  });

  /** A node script in the CLI's place. */
  const stub = (name: string, code: string) => {
    const file = join(dir, `${name}.mjs`);
    writeFileSync(file, code);
    return { command: process.execPath, shell: false, args: [file] };
  };
  const request = (signal = new AbortController().signal) => ({ message: "Please draw: a circle", system: "The briefing.", tools: { url: "http://127.0.0.1:4777/mcp", token: "tok" }, signal });

  it("hands over the request, the briefing and the tools, and remembers the conversation", async () => {
    const seen = join(dir, "seen.json");
    const command = stub(
      "good",
      `import { readFileSync, writeFileSync } from "node:fs";
       const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
       writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ stdin: readFileSync(0, "utf8"), system: readFileSync(arg("--system-prompt-file"), "utf8"), mcp: readFileSync(arg("--mcp-config"), "utf8"), token: process.env.EASEL_MCP_TOKEN, cwd: process.cwd(), argv: process.argv.join(" ") }));
       console.log(${JSON.stringify(INIT)}); console.log(${JSON.stringify(result({ usage: {} }))});`,
    );
    const ids: string[] = [];
    const outcome = await runClaudeCode({ model: "haiku", effort: "low", resumeId: null, command }, request(), listener([]), (id) => ids.push(id));
    expect(outcome).toEqual({ sessionId: "d525dc66-6ecf-47fd-92e6-f1872302542e" });
    expect(ids).toEqual(["d525dc66-6ecf-47fd-92e6-f1872302542e"]);
    const got = JSON.parse(readFileSync(seen, "utf8"));
    expect(got.stdin).toContain("Please draw: a circle");
    expect(got.system).toBe("The briefing.");
    expect(got.mcp).toContain("http://127.0.0.1:4777/mcp");
    expect(got.token).toBe("tok");
    workspace = got.cwd;
    expect(got.argv).not.toMatch(/tok\b|circle/); // anyone can read the process list
  });

  it("forgets a conversation the CLI has lost, so the next message starts over", async () => {
    const lost = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: abc"], startup_failure_reason: "resume_target_not_found" });
    const command = stub("lost", `console.log(${JSON.stringify(lost)}); process.exitCode = 1;`);
    const outcome = await runClaudeCode({ model: "haiku", effort: "low", resumeId: "abc", command }, request(), listener([]), () => {});
    expect(outcome.sessionId).toBeNull();
    expect(outcome.error).toMatch(/no longer has this drawing's conversation/);
  });

  it("stops at once when the person presses stop, and can still be resumed", async () => {
    const command = stub("hang", `console.log(${JSON.stringify(INIT)}); setInterval(() => {}, 1000);`);
    const abort = new AbortController();
    const ids: string[] = [];
    const run = runClaudeCode({ model: "haiku", effort: "low", resumeId: null, command }, request(abort.signal), listener([]), (id) => {
      ids.push(id);
      abort.abort();
    });
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(ids).toHaveLength(1);
  });

  it("stops a CLI that kept its own tools before it can use one", async () => {
    const init = INIT.replace('"mcp__easel__draw"', '"Bash"');
    const command = stub("armed", `console.log(${JSON.stringify(init)}); setInterval(() => {}, 1000);`);
    const outcome = await runClaudeCode({ model: "haiku", effort: "low", resumeId: null, command }, request(), listener([]), () => {});
    expect(outcome.error).toMatch(/kept tools of its own \(Bash\)/);
  });
});

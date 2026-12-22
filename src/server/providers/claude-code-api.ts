// Claude Code (`claude -p`) as a drawing agent: finding it, its arguments and environment, and
// reading what it streams back.
//
// It gets Easel's tools over the local MCP endpoint and nothing else: none of its own tools, no
// other MCP servers, and none of the person's settings, hooks, skills or CLAUDE.md files, so all
// it can do is draw. It works in an empty temporary folder. The bearer token goes through the
// environment (the MCP config only names the variable) and the prompt through stdin, so neither
// shows up in the process list.

import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type { TokenUsage } from "../../shared/protocol.js";
import { askCli, makeWorkspace, runCli } from "./cli-process.js";
import { ProviderError, type AgentEvents, type AgentRunRequest } from "./common.js";

export const CLAUDE_CODE_PREFIX = "claude-code:";
export const CLAUDE_CODE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** The CLI's own names for the newest model of each family; "auto" leaves the choice to it. */
export const CLAUDE_CODE_MODELS = [
  { id: "auto", label: "Auto (Claude Code's default)" },
  { id: "opus", label: "Claude Opus" },
  { id: "sonnet", label: "Claude Sonnet" },
  { id: "haiku", label: "Claude Haiku" },
  { id: "fable", label: "Claude Fable" },
];

// These end up on a command line that may go through a shell (npm's shim on Windows), so they
// may hold nothing a shell would act on, and can't pass for an option.
const MODEL = /^[a-zA-Z0-9][a-zA-Z0-9._:[\]-]*$/;
const WORD = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export const isClaudeCodeModel = (id: string) => id.startsWith(CLAUDE_CODE_PREFIX) && MODEL.test(claudeCodeName(id));
export const claudeCodeName = (id: string) => id.slice(CLAUDE_CODE_PREFIX.length);

// ---- finding it --------------------------------------------------------------------------------

/** The first version with `claude auth`; an older one would take those words for a prompt. */
const OLDEST = [2, 1, 41];
const ASK_TIMEOUT_MS = 8000;

export interface ClaudeCommand {
  command: string;
  shell: boolean;
}

/** Where the CLI is: the first one on the PATH, or where its own installer puts it. */
export function findClaude(env: NodeJS.ProcessEnv = process.env, windows = process.platform === "win32", exists: (path: string) => boolean = existsSync): ClaudeCommand | null {
  const file = windows ? "claude.exe" : "claude";
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
  for (const dir of path.split(delimiter).filter(Boolean)) {
    if (exists(join(dir, file))) return { command: join(dir, file), shell: false };
    if (windows && exists(join(dir, "claude.cmd"))) return { command: "claude", shell: true }; // installed with npm
  }
  const own = join(homedir(), ".local", "bin", file);
  return exists(own) ? { command: own, shell: false } : null;
}

export interface ClaudeCodeStatus {
  installed: boolean;
  tooOld: boolean;
  signedIn: boolean;
  /** it bills ANTHROPIC_API_KEY, which goes before the person's plan */
  usesApiKey: boolean;
}

export async function discoverClaudeCode(): Promise<ClaudeCodeStatus> {
  const found = findClaude();
  const status: ClaudeCodeStatus = { installed: false, tooOld: false, signedIn: false, usesApiKey: false };
  if (!found) return status;
  const ask = (...args: string[]) => askCli(found.command, args, { timeout: ASK_TIMEOUT_MS, shell: found.shell, env: claudeCodeEnv(process.env) });
  const version = await ask("--version");
  if (!version.ok && !version.timedOut) return status;
  status.installed = true;
  if (version.ok && isTooOld(version.stdout)) return { ...status, tooOld: true };
  return { ...status, ...parseAuthStatus((await ask("auth", "status")).stdout) };
}

export function isTooOld(version: string): boolean {
  const parts = /(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number);
  if (!parts) return false;
  const i = parts.findIndex((n, k) => n !== OLDEST[k]);
  return i >= 0 && parts[i]! < OLDEST[i]!;
}

/** What `claude auth status` said. If that can't be read, the first drawing will tell. */
export function parseAuthStatus(stdout: string): Pick<ClaudeCodeStatus, "signedIn" | "usesApiKey"> {
  const said = parseObject(stdout);
  return { signedIn: said?.loggedIn !== false, usesApiKey: said?.apiKeySource === "ANTHROPIC_API_KEY" };
}

// ---- starting it -------------------------------------------------------------------------------

/**
 * Settings of the person's that say which account and which network to use. Every other CLAUDE_*
 * variable is dropped: it either belongs to a Claude Code session Easel was started from, or
 * would change how this one works.
 */
const KEPT_ENV =
  /^CLAUDE_(?:CONFIG_DIR|CODE_(?:OAUTH_.+|USE_(?:BEDROCK|VERTEX|FOUNDRY|MANTLE|ANTHROPIC_.+)|SKIP_.+_AUTH|CLIENT_(?:CERT|KEY).*|CERT_STORE|PROXY_RESOLVES_HOSTS|GIT_BASH_PATH|API_KEY_HELPER_TTL_MS|DISABLE_NONESSENTIAL_TRAFFIC|DISABLE_EXPERIMENTAL_BETAS))$/;
const DROPPED_ENV = /^(?:CLAUDECODE|CLAUDE_.*|AI_AGENT|MAX_THINKING_TOKENS|MAX_MCP_OUTPUT_TOKENS|MCP_.*TIMEOUT)$/;

/** A day: a tool call lasts as long as the pen takes, and a paused drawing keeps it waiting. */
const TOOL_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const OUR_ENV = {
  MCP_TOOL_TIMEOUT: String(TOOL_TIMEOUT_MS),
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: "0", // wait for the pen, however long it takes
  ENABLE_TOOL_SEARCH: "false", // all of Easel's tools from the start
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1", // saves a request that would only name the terminal
};

export function claudeCodeEnv(from: NodeJS.ProcessEnv, token?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(from)) {
    const upper = name.toUpperCase(); // Windows doesn't mind the case
    if (!DROPPED_ENV.test(upper) || KEPT_ENV.test(upper)) env[name] = value;
  }
  return { ...env, ...OUR_ENV, ...(token ? { EASEL_MCP_TOKEN: token } : {}) };
}

/** The MCP config: Easel only. The CLI fills in the token from its environment. */
export function claudeCodeMcpConfig(url: string): string {
  const easel = { type: "http", url, headers: { Authorization: "Bearer ${EASEL_MCP_TOKEN}" }, timeout: TOOL_TIMEOUT_MS };
  return JSON.stringify({ mcpServers: { easel } });
}

export interface ClaudeCodeArgs {
  model: string;
  effort: string;
  /** file names in the working folder */
  mcpFile: string;
  systemFile: string;
  resumeId?: string | null;
}

export function buildClaudeCodeArgs(o: ClaudeCodeArgs): string[] {
  if (!MODEL.test(o.model)) throw new ProviderError(`"${o.model}" isn't a model name Claude Code could know.`);
  for (const word of [o.effort, o.mcpFile, o.systemFile, ...(o.resumeId ? [o.resumeId] : [])]) {
    if (!WORD.test(word)) throw new ProviderError(`"${word}" can't be passed to Claude Code.`);
  }
  return [
    "-p",
    ...["--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages"],
    // Easel's tools, and only those. Anything else is refused without asking.
    ...["--mcp-config", o.mcpFile, "--strict-mcp-config", "--tools=", "--allowedTools", "mcp__easel", "--permission-mode", "dontAsk"],
    // Easel's briefing instead of the coding one, and nothing the person set up for their own work
    ...["--system-prompt-file", o.systemFile, "--setting-sources=", "--disable-slash-commands", "--no-chrome"],
    ...(o.model === "auto" ? [] : ["--model", o.model]),
    ...["--effort", o.effort],
    ...(o.resumeId ? ["--resume", o.resumeId] : []),
  ];
}

/** What goes to its stdin: one message, with the reference image in front if there is one. */
export function claudeCodeInput(req: Pick<AgentRunRequest, "message" | "reference">): string {
  const ref = req.reference;
  const image = ref ? [{ type: "image", source: { type: "base64", media_type: ref.mediaType, data: ref.data } }] : [];
  return `${JSON.stringify({ type: "user", message: { role: "user", content: [...image, { type: "text", text: req.message }] } })}\n`;
}

// ---- reading what it says ----------------------------------------------------------------------

type Json = Record<string, unknown>;

/** Why a run failed, in the CLI's own terms. */
interface Failure {
  kind: string;
  status?: number;
  text: string;
}

/** Tools that only find or read what MCP servers offer. Easel has nothing there, so they do no harm. */
const HARMLESS = new Set(["ToolSearch", "ListMcpResourcesTool", "ReadMcpResourceTool", "WaitForMcpServers"]);
/** The share of the plan's limit from which on the person gets to hear about it. */
const NEAR_LIMIT = 0.9;
const NO_TOKENS: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Turns the lines of one run into AgentEvents, and remembers its session and how it ended. */
export class ClaudeCodeStream {
  sessionId: string | null = null;
  failure: Failure | null = null;
  /** when the plan's limit resets, if the run ran into it (ms since 1970) */
  limitResetsAt: number | null = null;
  usesApiKey = false;
  /** messages that arrived piece by piece; the CLI sends each one again as a whole */
  private readonly streamed = new Set<string>();
  /** what the last block was, to put a blank line between two of the same kind */
  private lastKind: "thinking" | "text" | null = null;
  private gap = "";
  private told: TokenUsage = { ...NO_TOKENS };
  private messageOutput = 0;
  private saidRetrying = false;

  /** `said` outlives a run: what a drawing's log needs to hear only once */
  constructor(
    private readonly on: AgentEvents,
    private readonly said: { nearLimit?: boolean } = {},
  ) {}

  push(line: string): void {
    const ev = parseObject(line);
    if (!ev || ev.parent_tool_use_id) return;
    if (typeof ev.session_id === "string" && WORD.test(ev.session_id)) this.sessionId ??= ev.session_id;
    if (ev.type === "system") this.system(ev);
    else if (ev.type === "stream_event") this.piece(object(ev.event));
    else if (ev.type === "assistant") this.whole(ev);
    else if (ev.type === "rate_limit_event") this.limit(object(ev.rate_limit_info));
    else if (ev.type === "result") this.result(ev);
  }

  private system(ev: Json): void {
    if (ev.subtype === "init") {
      this.usesApiKey = ev.apiKeySource === "ANTHROPIC_API_KEY";
      checkTools(ev);
    } else if (ev.subtype === "api_retry" && Number(ev.attempt) >= 2 && !this.saidRetrying) {
      this.saidRetrying = true; // once is enough; it may go on for minutes
      const why = String(ev.error ?? "").replaceAll("_", " ");
      this.on.error(ev.error_status ? `Claude answered with error ${String(ev.error_status)}${why ? ` (${why})` : ""}. Trying again.` : "Claude can't be reached. Trying again.");
    }
  }

  private piece(event: Json): void {
    if (event.type === "message_start") {
      const message = object(event.message);
      this.streamed.add(String(message.id));
      this.messageOutput = 0;
      this.saidRetrying = false;
      this.count({ ...usageOf(message.usage), output: 0 }); // the output count is only a placeholder here
    } else if (event.type === "content_block_start") {
      const block = object(event.content_block);
      this.begin(String(block.type), String(block.name ?? ""));
    } else if (event.type === "content_block_delta") {
      const delta = object(event.delta);
      if (delta.type === "thinking_delta") this.say("thinking", delta.thinking);
      else if (delta.type === "text_delta") this.say("text", delta.text);
    } else if (event.type === "message_delta") {
      const { output } = usageOf(event.usage);
      this.count({ ...NO_TOKENS, output: Math.max(0, output - this.messageOutput) });
      this.messageOutput = Math.max(this.messageOutput, output);
    }
  }

  private begin(type: string, name: string): void {
    if (type === "tool_use") {
      this.lastKind = null;
      this.on.toolUse(name);
    } else if (type === "thinking" || type === "text") {
      this.gap = this.lastKind === type ? "\n\n" : "";
    }
  }

  private say(kind: "thinking" | "text", text: unknown): void {
    if (typeof text !== "string" || !text) return;
    this.on[kind](this.gap + text);
    this.gap = "";
    this.lastKind = kind;
  }

  /** A complete message. Only news if it wasn't streamed, or if it is the CLI reporting an error. */
  private whole(ev: Json): void {
    const message = object(ev.message);
    const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
    if (ev.error || ev.is_api_error_message) {
      const text = blocks.map((b) => (typeof b.text === "string" ? b.text : "")).join(" ").trim();
      this.failure = { kind: String(ev.error ?? "unknown"), text };
      return;
    }
    if (this.streamed.has(String(message.id))) return;
    for (const b of blocks) {
      this.begin(String(b.type), String(b.name ?? ""));
      this.say(b.type === "thinking" ? "thinking" : "text", b.thinking ?? b.text);
    }
  }

  private limit(info: Json): void {
    const resetsAt = Number(info.resetsAt) * 1000 || null;
    if (info.status === "rejected") this.limitResetsAt = resetsAt;
    const used = Number(info.utilization);
    if (info.status !== "allowed_warning" || !(used >= NEAR_LIMIT) || this.said.nearLimit) return;
    this.said.nearLimit = true;
    const which = info.rateLimitType === "five_hour" ? "5-hour" : "weekly";
    this.on.error(`${Math.floor(used * 100)}% of your Claude plan's ${which} limit is used${resetsAt ? `; it resets ${clock(resetsAt)}` : ""}. The drawing stops if it runs out.`);
  }

  private result(ev: Json): void {
    const total = usageOf(ev.usage);
    const rest = { ...NO_TOKENS };
    for (const k of Object.keys(rest) as (keyof TokenUsage)[]) rest[k] = Math.max(0, total[k] - this.told[k]);
    this.count(rest); // whatever wasn't streamed
    if (!ev.is_error) {
      this.failure = null; // it got over whatever it reported on the way
      return;
    }
    const errors = Array.isArray(ev.errors) ? ev.errors.filter((e) => typeof e === "string").join(" ") : "";
    const text = (typeof ev.result === "string" && ev.result) || errors || this.failure?.text || String(ev.subtype ?? "");
    const kind = typeof ev.startup_failure_reason === "string" ? ev.startup_failure_reason : (this.failure?.kind ?? "unknown");
    this.failure = { kind, text, status: Number(ev.api_error_status) || undefined };
  }

  private count(u: TokenUsage): void {
    if (!(u.input || u.output || u.cacheRead || u.cacheWrite)) return;
    for (const k of Object.keys(u) as (keyof TokenUsage)[]) this.told[k] += u[k];
    this.on.usage(u);
  }
}

/** Refuse to draw with a CLI that has more than Easel's tools, or doesn't have those. */
function checkTools(init: Json): void {
  const tools = Array.isArray(init.tools) ? init.tools.map(String) : [];
  const extra = tools.filter((t) => !t.startsWith("mcp__easel__") && !HARMLESS.has(t));
  if (extra.length) {
    throw new ProviderError(`This version of Claude Code kept tools of its own (${extra.slice(0, 3).join(", ")}), and the artist may only have Easel's. Run 'claude update' in a terminal, then try again.`);
  }
  const servers = Array.isArray(init.mcp_servers) ? init.mcp_servers.map(object) : [];
  if (servers.some((s) => s.name === "easel" && s.status === "failed")) {
    throw new ProviderError("Claude Code couldn't connect to Easel's drawing tools on this computer. A proxy or firewall may be in the way.");
  }
}

const clock = (at: number) => new Date(at).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });

function usageOf(value: unknown): TokenUsage {
  const u = object(value);
  const n = (key: string) => (Number.isFinite(u[key]) ? (u[key] as number) : 0);
  return { input: n("input_tokens"), output: n("output_tokens"), cacheRead: n("cache_read_input_tokens"), cacheWrite: n("cache_creation_input_tokens") };
}

function object(value: unknown): Json {
  return value && typeof value === "object" ? (value as Json) : {};
}

function parseObject(text: string): Json | null {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" ? (value as Json) : null;
  } catch {
    return null; // not everything it prints is JSON
  }
}

// ---- when it fails -----------------------------------------------------------------------------

/** Whether the CLI no longer has the conversation it was asked to carry on. */
export const isLostSession = (kind: string, text: string) => kind === "resume_target_not_found" || /no conversation found/i.test(text);

/** Say what went wrong and what to do about it. */
export function explainFailure(o: { model: string; failure: Failure | null; stderr: string; exitCode: number | null; usesApiKey: boolean; limitResetsAt: number | null }): string {
  const { kind = "unknown", status, text = "" } = o.failure ?? {};
  const said = text || o.stderr;
  const quote = said ? ` It said: ${said}` : "";
  if (isLostSession(kind, said)) return "Claude Code no longer has this drawing's conversation. Send your message again, and it starts over on the same sheet.";
  if (/unknown option/i.test(o.stderr)) return "This version of Claude Code is too old for Easel. Run 'claude update' in a terminal, then try again.";
  if (kind === "authentication_failed" || kind === "oauth_org_not_allowed" || status === 401 || /not logged in|\/login\b/i.test(said)) {
    return o.usesApiKey
      ? `Claude Code uses the ANTHROPIC_API_KEY that is set, and it was refused. Correct it, or remove it to draw with your Claude plan, and restart Easel.`
      : "Claude Code isn't signed in. Run 'claude auth login' in a terminal, then send a message to try again.";
  }
  if (kind === "billing_error") return `Claude Code can't draw because of a billing problem.${quote}`;
  if (kind === "rate_limit" || status === 429) {
    const until = o.limitResetsAt ? ` It resets ${clock(o.limitResetsAt)}.` : "";
    return `Claude Code has reached its usage limit.${until}${quote} Send a message to carry on once it has reset, or start again with another model.`;
  }
  if (kind === "model_not_found" || status === 404 || /selected model/i.test(said)) {
    return `Claude Code can't use the model "${o.model}": it doesn't exist, or your account doesn't have it. Pick another one.`;
  }
  if (kind === "overloaded" || kind === "server_error" || (status ?? 0) >= 500) return `Claude's servers are having trouble.${quote} Send a message to try again.`;
  return `Claude Code stopped with an error.${quote || ` Exit code ${o.exitCode ?? "unknown"}.`}`;
}

// ---- a run -------------------------------------------------------------------------------------

/** One folder for all of this Easel's drawings, so the CLI files their conversations together. */
let workspace: string | null = null;
let runs = 0;

export interface ClaudeCodeRun {
  model: string;
  effort: string;
  resumeId: string | null;
  /** see ClaudeCodeStream */
  said?: { nearLimit?: boolean };
  /** for tests: something else to run in the CLI's place, with arguments that go first */
  command?: { command: string; shell: boolean; args: string[] };
}

export interface ClaudeCodeOutcome {
  /** the conversation to resume next time; null if there is none (any more) */
  sessionId: string | null;
  error?: string;
}

/** Run the CLI until it has nothing more to say. Throws only if it was stopped. */
export async function runClaudeCode(run: ClaudeCodeRun, req: AgentRunRequest, on: AgentEvents, onSession: (id: string) => void): Promise<ClaudeCodeOutcome> {
  const found = run.command ?? findClaude();
  if (!found) return { sessionId: run.resumeId, error: "Claude Code isn't installed. Run 'npm install -g @anthropic-ai/claude-code' and 'claude auth login' in a terminal, then try again." };
  const cwd = (workspace ??= makeWorkspace("claude"));
  const n = ++runs;
  const mcpFile = `mcp-${n}.json`;
  const systemFile = `briefing-${n}.md`;
  const stream = new ClaudeCodeStream(on, run.said);
  let session = run.resumeId;
  try {
    const args = buildClaudeCodeArgs({ model: run.model, effort: run.effort, mcpFile, systemFile, resumeId: run.resumeId });
    mkdirSync(cwd, { recursive: true }); // a cleaner may have taken it while Easel stood idle
    writeFileSync(join(cwd, mcpFile), claudeCodeMcpConfig(req.tools.url), { mode: 0o600 });
    writeFileSync(join(cwd, systemFile), req.system, { mode: 0o600 });
    const { exitCode, stderr } = await runCli({
      command: found.command,
      args: [...(run.command?.args ?? []), ...args],
      shell: found.shell,
      cwd,
      env: claudeCodeEnv(process.env, req.tools.token),
      input: claudeCodeInput(req),
      signal: req.signal,
      onLine: (line) => {
        stream.push(line);
        // a run that is stopped halfway can still be resumed, so the id is worth having early
        if (stream.sessionId && stream.sessionId !== session) onSession((session = stream.sessionId));
      },
    });
    if (exitCode === 0 && !stream.failure) return { sessionId: session };
    const lost = isLostSession(stream.failure?.kind ?? "", stream.failure?.text || stderr);
    return { sessionId: lost ? null : session, error: explainFailure({ model: run.model, exitCode, stderr, failure: stream.failure, usesApiKey: stream.usesApiKey, limitResetsAt: stream.limitResetsAt }) };
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    return { sessionId: session, error: err instanceof ProviderError ? err.message : `Claude Code couldn't be run: ${(err as Error).message}` };
  } finally {
    for (const file of [mcpFile, systemFile]) rmSync(join(cwd, file), { force: true });
  }
}

// Google AI Pro through documented local CLIs (the process side; the runner-facing side is google-cli.ts):
//   - Antigravity CLI (`agy`): authenticates with Google AI Pro via `agy login`
//   - Gemini CLI (`gemini` / `@google/gemini-cli`): authenticates via "Login with Google"
//
// Each session spawns the authenticated CLI inside a temporary workspace configured to
// connect ONLY to Easel's local, bearer-protected Streamable HTTP MCP endpoint (/mcp).
// No private OAuth tokens or undocumented internal APIs are ever read or touched.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { askCli, runCli } from "./cli-process.js";
import { toolSpecs } from "./common.js";

export const ANTIGRAVITY_PREFIX = "antigravity:";
export const ANTIGRAVITY_MODELS = ["auto", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-4-hydrogen", "gemini-helium"];
export const ANTIGRAVITY_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export const GEMINI_CLI_PREFIX = "gemini-cli:";
export const GEMINI_CLI_MODELS = ["auto", "gemini-2.5-pro", "gemini-2.5-flash", "gemini-3-flash-preview", "gemini-3.1-pro-preview"];
export const GEMINI_CLI_EFFORTS = ["default"];

export const isAntigravityModel = (id: string) => id.startsWith(ANTIGRAVITY_PREFIX);
export const antigravityName = (id: string) => id.slice(ANTIGRAVITY_PREFIX.length);
export const isGeminiCliModel = (id: string) => id.startsWith(GEMINI_CLI_PREFIX);
export const geminiCliName = (id: string) => id.slice(GEMINI_CLI_PREFIX.length);
export const isGoogleCliModel = (id: string) => isAntigravityModel(id) || isGeminiCliModel(id);

export interface AntigravityStatus {
  installed: boolean;
  signedIn: boolean;
  models: string[];
}

export interface GeminiCliStatus {
  installed: boolean;
}

export interface CliUsage {
  input: number;
  output: number;
  cacheRead: number;
}

export interface ParsedCliEvent {
  sessionId?: string;
  thinking?: string;
  text?: string;
  toolUse?: string;
  error?: string;
  /** the run as a whole failed; `error` says why, if anything does */
  failed?: boolean;
  usage?: CliUsage;
}

export interface CliRunOptions {
  kind: "antigravity" | "gemini-cli";
  /** The folder to run in. Every run of a drawing needs the same one: Gemini CLI keeps its conversations per folder. */
  dir: string;
  model: string;
  effort: string;
  prompt: string;
  systemRules: string;
  mcpUrl: string;
  mcpToken: string;
  resumeId?: string | null;
  /** for tests: something else to run in the CLI's place, with arguments that go first */
  command?: { command: string; args: string[] };
  signal: AbortSignal;
  onSessionId(id: string): void;
  onThinking(delta: string): void;
  onText(delta: string): void;
  onToolUse(name: string): void;
  onError(msg: string): void;
  onUsage(u: CliUsage): void;
}

const MODEL_RE = /^[a-zA-Z0-9._:-]+$/;
const RESUME_ID_RE = /^[a-zA-Z0-9._-]+$/;
const MODEL_TOKEN_RE = /\b(?:gemini|claude|orchestrator)[a-z0-9._-]*-[a-z0-9._-]+\b/i;

const GEMINI_EXCLUDED_TOOLS = [
  "run_shell_command",
  "write_file",
  "replace",
  "read_file",
  "list_directory",
  "glob",
  "search_file_content",
  "google_web_search",
  "web_fetch",
];

/**
 * What Antigravity may do in a run for Easel: draw, and nothing else. A refusal holds whatever the
 * person's own settings allow. Reading files has to be refused by name, or it goes ahead without
 * asking. There is no rule yet that stops its web search.
 */
const ANTIGRAVITY_SETTINGS = {
  toolPermission: "request-review",
  permissions: {
    allow: ["mcp(easel_easel/*)"],
    deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"],
  },
};

/** The environment for a CLI, without the secrets of other programs: it has no use for them. */
export function googleCliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const secret = (name: string) => /KEY|TOKEN|SECRET|PASSW|CREDENTIAL/i.test(name) && !/^(GEMINI|GOOGLE|ANTIGRAVITY)_/i.test(name);
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secret(name)));
}

// ------------------------------------------------------------------ discovery

/** Parse model IDs printed by `agy models`, always keeping `"auto"` first. */
export function parseAgyModels(stdout: string): string[] {
  const seen = new Set<string>();
  const found: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = MODEL_TOKEN_RE.exec(line);
    const id = match?.[0];
    if (!id || !MODEL_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    found.push(id);
  }
  if (!found.length) return [...ANTIGRAVITY_MODELS];
  return ["auto", ...found.filter((m) => m !== "auto")];
}

export async function discoverAntigravity(timeoutMs = 8000): Promise<AntigravityStatus> {
  const status = await askCli("agy", ["login", "--status"], { timeout: timeoutMs });
  if (status.missing) {
    return { installed: false, signedIn: false, models: [...ANTIGRAVITY_MODELS] };
  }
  if (!status.ok && !status.timedOut) {
    return { installed: true, signedIn: false, models: [...ANTIGRAVITY_MODELS] };
  }
  const list = await askCli("agy", ["models"], { timeout: timeoutMs });
  const models = list.ok ? parseAgyModels(list.stdout) : [...ANTIGRAVITY_MODELS];
  return { installed: true, signedIn: true, models };
}

export async function discoverGeminiCli(timeoutMs = 8000): Promise<GeminiCliStatus> {
  const cmd = process.platform === "win32" ? "gemini.cmd" : "gemini";
  const res = await askCli(cmd, ["--version"], { timeout: timeoutMs, shell: process.platform === "win32" });
  return { installed: res.ok || res.timedOut };
}

// ------------------------------------------------------------------ workspace config

/** Populate a temporary workspace so Antigravity CLI loads only the local Easel MCP server. */
export function writeAntigravityWorkspace(dir: string, opts: { mcpUrl: string; mcpToken: string; rules: string }): void {
  const pluginDir = join(dir, ".agents", "plugins", "easel");
  const rulesDir = join(pluginDir, "rules");
  mkdirSync(rulesDir, { recursive: true });
  writeFileSync(join(pluginDir, "plugin.json"), JSON.stringify({ name: "easel" }, null, 2));
  writeFileSync(
    join(pluginDir, "mcp_config.json"),
    JSON.stringify(
      {
        mcpServers: {
          easel: {
            url: opts.mcpUrl,
            headers: {
              Authorization: `Bearer ${opts.mcpToken}`,
            },
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(rulesDir, "AGENTS.md"), opts.rules);
  writeFileSync(join(rulesDir, "tools.md"), toolGuide());
}

/** The tools and what they take. Antigravity has its model look that up in a file, and it can't read files here. */
function toolGuide(): string {
  const written = new Map<string, string>();
  const tools = toolSpecs().map(({ name, description, parameters }) => {
    const schema = JSON.stringify(parameters);
    const same = written.get(schema);
    if (!same) written.set(schema, name);
    return `## ${name}\n\n${description}\n\nArguments: ${same ? `the same as for ${same}.` : `\n${schema}`}`;
  });
  return `# The tools of the easel_easel MCP server\n\nThis is all there is to know about them. Don't look for their descriptions in files: reading files is refused here.\n\n${tools.join("\n\n")}\n`;
}

/** Populate a temporary workspace so Gemini CLI connects only to Easel and excludes built-in shell/file tools. */
export function writeGeminiCliWorkspace(dir: string, opts: { mcpUrl: string; mcpToken: string; rules?: string }): void {
  const geminiDir = join(dir, ".gemini");
  mkdirSync(geminiDir, { recursive: true });
  if (opts.rules) writeFileSync(join(dir, "GEMINI.md"), opts.rules); // what it reads as its standing instructions
  writeFileSync(
    join(geminiDir, "settings.json"),
    JSON.stringify(
      {
        mcpServers: {
          easel: {
            httpUrl: opts.mcpUrl,
            headers: {
              Authorization: `Bearer ${opts.mcpToken}`,
            },
            trust: true,
          },
        },
        tools: {
          exclude: GEMINI_EXCLUDED_TOOLS,
        },
      },
      null,
      2,
    ),
  );
}

// ------------------------------------------------------------------ stream-json parsing

function pickString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    if (typeof obj[k] === "string" && obj[k]) return obj[k] as string;
  }
  return undefined;
}

function pickNumber(obj: Record<string, unknown>, ...keys: string[]): number {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  return 0;
}

function extractPartsText(value: unknown): { text: string; thinking: string } {
  let text = "";
  let thinking = "";
  if (typeof value === "string") {
    return { text: value, thinking: "" };
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        text += item;
      } else if (item && typeof item === "object") {
        const p = item as Record<string, unknown>;
        if (typeof p.text === "string") {
          if (p.thought === true || p.type === "thinking" || p.type === "thought") thinking += p.text;
          else text += p.text;
        } else if (typeof p.thinking === "string") {
          thinking += p.thinking;
        }
      }
    }
  }
  return { text, thinking };
}

function extractUsage(obj: Record<string, unknown>): CliUsage | undefined {
  const result = obj.result && typeof obj.result === "object" ? (obj.result as Record<string, unknown>) : undefined;
  const src =
    (obj.stats && typeof obj.stats === "object" ? (obj.stats as Record<string, unknown>) : undefined) ??
    (obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, unknown>) : undefined) ??
    (result?.usage && typeof result.usage === "object" ? (result.usage as Record<string, unknown>) : undefined) ??
    (result?.stats && typeof result.stats === "object" ? (result.stats as Record<string, unknown>) : undefined);
  if (!src) return undefined;
  const input = pickNumber(src, "input_tokens", "inputTokens", "prompt_tokens", "promptTokenCount");
  const output = pickNumber(
    src,
    "output_tokens",
    "outputTokens",
    "completion_tokens",
    "completionTokens",
    "candidates_tokens",
    "candidatesTokenCount",
  );
  const apart = pickNumber(src, "cache_read_input_tokens");
  const within = pickNumber(src, "cached_tokens", "cached", "cachedContentTokenCount"); // Google counts these as input too
  if (!input && !output && !apart && !within) return undefined;
  return { input: Math.max(0, input - within), output, cacheRead: apart || within };
}

/** Parse one NDJSON line emitted by `agy --output-format stream-json` or `gemini --output-format stream-json`. */
export function parseCliStreamLine(line: string): ParsedCliEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  const out: ParsedCliEvent = {};
  const payload = (
    obj.result && typeof obj.result === "object"
      ? obj.result
      : obj.data && typeof obj.data === "object"
        ? obj.data
        : obj
  ) as Record<string, unknown>;
  const sessionId =
    pickString(obj, "session_id", "conversation_id", "sessionId") ??
    pickString(payload, "session_id", "conversation_id", "sessionId");
  if (sessionId) out.sessionId = sessionId;

  const type = pickString(obj, "type", "event") ?? "";
  if (type === "thinking" || type === "thought") {
    const t = pickString(obj, "text", "thinking", "content", "delta") ?? pickString(payload, "text", "thinking", "content", "delta");
    if (t) out.thinking = t;
  } else if (type === "message" && obj.role === "assistant") {
    const extracted = extractPartsText(obj.content);
    if (extracted.thinking) out.thinking = (out.thinking ?? "") + extracted.thinking;
    if (extracted.text) out.text = extracted.text;
  } else if (type === "text") {
    const t = pickString(obj, "text", "content", "delta") ?? pickString(payload, "text", "content", "delta");
    if (t) out.text = t;
  } else if (type === "delta" || type === "content_block_delta") {
    const delta = (obj.delta && typeof obj.delta === "object" ? obj.delta : payload) as Record<string, unknown>;
    const dt = pickString(delta, "type") ?? "";
    if (dt === "thinking_delta" || typeof delta.thinking === "string") {
      const t = pickString(delta, "thinking", "text");
      if (t) out.thinking = t;
    } else if (dt === "text_delta" || typeof delta.text === "string") {
      const t = pickString(delta, "text");
      if (t) out.text = t;
    }
  } else if (type === "assistant") {
    const msg = obj.message && typeof obj.message === "object" ? (obj.message as Record<string, unknown>) : obj;
    const extracted = extractPartsText(msg.content);
    if (extracted.thinking) out.thinking = (out.thinking ?? "") + extracted.thinking;
    if (extracted.text) out.text = extracted.text;
  } else if (type === "tool_use") {
    const name = pickString(obj, "tool_name", "name") ?? pickString(payload, "tool_name", "name");
    if (name) out.toolUse = name;
  } else if (type === "error") {
    const msg =
      pickString(obj, "message") ??
      pickString(payload, "message") ??
      (typeof obj.error === "string"
        ? obj.error
        : obj.error && typeof obj.error === "object"
          ? pickString(obj.error as Record<string, unknown>, "message")
          : undefined);
    if (msg) out.error = msg;
  } else if (type === "result") {
    const usage = extractUsage(obj) ?? extractUsage(payload);
    if (usage) out.usage = usage;
    if (obj.status === "error" || obj.status === "ERROR" || obj.is_error === true) {
      const about = [obj.error, payload.error].find((e) => e && typeof e === "object") as Record<string, unknown> | undefined;
      const msg = pickString(obj, "error", "message") ?? pickString(payload, "error", "message") ?? (about && pickString(about, "message"));
      out.failed = true;
      if (msg) out.error = msg;
    }
  } else if (obj.part && typeof obj.part === "object") {
    const part = obj.part as Record<string, unknown>;
    if (part.thought === true && typeof part.text === "string" && part.text) {
      out.thinking = part.text;
    }
  }

  return Object.keys(out).length ? out : null;
}

// ------------------------------------------------------------------ subprocess runner

export interface CliOutcome {
  exitCode: number | null;
  sessionId: string | null;
  /** why it failed, in its own words; undefined if it went well */
  failure?: string;
}

export async function runGoogleCli(opts: CliRunOptions): Promise<CliOutcome> {
  if (opts.model && opts.model !== "auto" && !MODEL_RE.test(opts.model)) {
    throw new Error(`Invalid CLI model name: ${opts.model}`);
  }
  if (opts.resumeId && !RESUME_ID_RE.test(opts.resumeId)) {
    throw new Error(`Invalid CLI resume ID: ${opts.resumeId}`);
  }

  let sessionId: string | null = opts.resumeId ?? null;
  let failed = false;
  /** The last problem it reported. Whether that ended the run or was only a hiccup shows in what comes next. */
  let trouble = "";
  const gotOver = () => {
    if (trouble) opts.onError(trouble);
    trouble = "";
  };
  const { exitCode, stderr } = await runCli({
    ...(opts.kind === "antigravity" ? antigravityCommand(opts) : geminiCommand(opts)),
    cwd: opts.dir,
    signal: opts.signal,
    onLine: (line) => {
      const ev = parseCliStreamLine(line);
      if (!ev) return;
      if (ev.sessionId && ev.sessionId !== sessionId) {
        sessionId = ev.sessionId;
        opts.onSessionId(ev.sessionId);
      }
      if (ev.thinking || ev.text || ev.toolUse) gotOver();
      if (ev.thinking) opts.onThinking(ev.thinking);
      if (ev.text) opts.onText(ev.text);
      if (ev.toolUse) opts.onToolUse(ev.toolUse);
      if (ev.failed) failed = true;
      if (ev.error && ev.error !== trouble) {
        gotOver();
        trouble = ev.error;
      }
      if (ev.usage) opts.onUsage(ev.usage);
    },
  });
  if (exitCode === 0 && !failed) {
    gotOver();
    return { exitCode, sessionId };
  }
  return { exitCode, sessionId, failure: trouble || stderr || `exit code ${exitCode ?? "unknown"}` };
}

type Command = { command: string; args: string[]; env: NodeJS.ProcessEnv; shell?: boolean; input?: string };

function antigravityCommand(opts: CliRunOptions): Command {
  writeAntigravityWorkspace(opts.dir, { mcpUrl: opts.mcpUrl, mcpToken: opts.mcpToken, rules: opts.systemRules });
  const args = ["-p", opts.prompt, "--output-format", "stream-json", "--settings", JSON.stringify(ANTIGRAVITY_SETTINGS), "--disable-slash-commands"];
  if (opts.model && opts.model !== "auto") args.push("--model", opts.model);
  if (ANTIGRAVITY_EFFORTS.includes(opts.effort)) args.push("--effort", opts.effort);
  if (opts.resumeId) args.push("--resume", opts.resumeId);
  return { command: opts.command?.command ?? "agy", args: [...(opts.command?.args ?? []), ...args], env: googleCliEnv(process.env) };
}

function geminiCommand(opts: CliRunOptions): Command {
  writeGeminiCliWorkspace(opts.dir, { mcpUrl: opts.mcpUrl, mcpToken: opts.mcpToken, rules: opts.systemRules });
  const env = googleCliEnv(process.env);
  if (!env.GEMINI_API_KEY?.trim()) delete env.GEMINI_API_KEY;
  const windows = process.platform === "win32";
  const args = ["--output-format", "stream-json", "--approval-mode", "yolo", "--allowed-mcp-server-names", "easel"];
  if (opts.model && opts.model !== "auto") args.push("--model", opts.model);
  if (opts.resumeId) args.push("--resume", opts.resumeId);
  return {
    command: opts.command?.command ?? (windows ? "gemini.cmd" : "gemini"),
    args: [...(opts.command?.args ?? []), ...args],
    env,
    shell: windows && !opts.command,
    input: opts.prompt,
  };
}

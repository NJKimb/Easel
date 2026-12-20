// OpenAI Codex CLI (`codex exec`) subprocess runner and stream parser.
//
// Each session spawns `codex exec` (and `codex exec resume` for follow-ups) inside an
// empty temporary workspace containing AGENTS.md (and the optional reference image),
// configured via `-c` overrides to connect only to Easel's local bearer-protected MCP
// endpoint (/mcp) with shell/file/app/browser/image-generation features disabled.
//
// Arguments are kept free of spaces, quotes, and shell metacharacters so spawning
// `codex` through `cmd.exe` on Windows is safe and predictable.

import { execFile, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VisionImage } from "../vision.js";

export const CODEX_CLI_PREFIX = "codex-cli:";
export const CODEX_CLI_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export interface CodexCliModel {
  id: string;
  label: string;
  efforts?: string[];
}

export const CODEX_CLI_FALLBACK_MODELS: CodexCliModel[] = [
  { id: "auto", label: "Auto (Codex CLI default)" },
  { id: "gpt-5.4", label: "GPT-5.4" },
  { id: "gpt-5.3-codex", label: "GPT-5.3-Codex" },
  { id: "gpt-5.2-codex", label: "GPT-5.2-Codex" },
];

export const isCodexCliModel = (id: string) => id.startsWith(CODEX_CLI_PREFIX);
export const codexCliName = (id: string) => id.slice(CODEX_CLI_PREFIX.length);

export interface CodexCliStatus {
  installed: boolean;
  signedIn: boolean;
  models: CodexCliModel[];
}

export interface CodexCliUsage {
  input: number;
  output: number;
  cacheRead: number;
}

export interface ParsedCodexEvent {
  sessionId?: string;
  thinking?: string;
  text?: string;
  toolUse?: string;
  error?: string;
  terminalError?: string;
  usage?: CodexCliUsage;
}

export interface CodexCliRunOptions {
  model: string;
  effort: string;
  prompt: string;
  systemRules: string;
  mcpUrl: string;
  mcpToken: string;
  resumeId?: string | null;
  reference?: VisionImage;
  /** Optional executable override for testing with a local stub script. */
  command?: string;
  commandArgsPrefix?: string[];
  useShell?: boolean;
  signal: AbortSignal;
  onSessionId(id: string): void;
  onThinking(delta: string): void;
  onText(delta: string): void;
  onToolUse(name: string): void;
  onError(msg: string): void;
  onUsage(u: CodexCliUsage): void;
}

const MODEL_RE = /^[a-zA-Z0-9._:-]+$/;
const RESUME_ID_RE = /^[a-zA-Z0-9._-]+$/;
const MCP_URL_RE = /^https?:\/\/[a-zA-Z0-9.:_-]+(\/[a-zA-Z0-9._~/-]*)?$/;
const REF_FILE_RE = /^reference\.(png|jpg|webp)$/;
const STDERR_CAP = 4096;

// ------------------------------------------------------------------ discovery

function runExecFile(
  cmd: string,
  args: string[],
  opts: { timeout: number; shell?: boolean },
): Promise<{ ok: boolean; code: number | null; stdout: string; stderr: string; enoent: boolean }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: opts.timeout, shell: opts.shell ?? false, windowsHide: true }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { code?: string | number }) | null;
      const enoent = e?.code === "ENOENT";
      const exitCode = !err ? 0 : typeof e?.code === "number" ? e.code : null;
      resolve({ ok: !err, code: exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), enoent });
    });
  });
}

function tryParseCodexModelsJson(stdout: string): CodexCliModel[] | null {
  let parsed: {
    models?: {
      slug?: string;
      display_name?: string;
      visibility?: string;
      supported_reasoning_levels?: { effort?: string }[];
    }[];
  };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const seen = new Set<string>();
  const models: CodexCliModel[] = [];
  for (const m of parsed.models ?? []) {
    if (!m || typeof m.slug !== "string" || !MODEL_RE.test(m.slug)) continue;
    if (m.visibility === "hide" || m.slug === "codex-auto-review") continue;
    if (seen.has(m.slug)) continue;
    seen.add(m.slug);
    const efforts = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
          .map((r) => (r && typeof r.effort === "string" ? r.effort : ""))
          .filter((e) => e.length > 0 && MODEL_RE.test(e))
      : [];
    models.push({
      id: m.slug,
      label: typeof m.display_name === "string" && m.display_name.trim() ? m.display_name.trim() : m.slug,
      ...(efforts.length ? { efforts } : {}),
    });
  }
  if (!models.length) return null;
  return [{ id: "auto", label: "Auto (Codex CLI default)" }, ...models.filter((m) => m.id !== "auto")];
}

/** Parse JSON emitted by `codex debug models`, always keeping `"auto"` first. */
export function parseCodexModelsJson(stdout: string): CodexCliModel[] {
  return tryParseCodexModelsJson(stdout) ?? [...CODEX_CLI_FALLBACK_MODELS];
}

export async function discoverCodexCli(timeoutMs = 4000): Promise<CodexCliStatus> {
  const shell = process.platform === "win32";
  const version = await runExecFile("codex", ["--version"], { timeout: timeoutMs, shell });
  if (version.enoent || !version.ok) {
    return { installed: false, signedIn: false, models: [...CODEX_CLI_FALLBACK_MODELS] };
  }
  const login = await runExecFile("codex", ["login", "status"], { timeout: timeoutMs, shell });
  const signedIn = login.ok || Boolean(process.env.CODEX_API_KEY?.trim());
  const list = await runExecFile("codex", ["debug", "models"], { timeout: timeoutMs, shell });
  let models = list.ok ? tryParseCodexModelsJson(list.stdout) : null;
  if (!models) {
    const bundled = await runExecFile("codex", ["debug", "models", "--bundled"], { timeout: timeoutMs, shell });
    if (bundled.ok) models = tryParseCodexModelsJson(bundled.stdout);
  }
  return { installed: true, signedIn, models: models ?? [...CODEX_CLI_FALLBACK_MODELS] };
}

// ------------------------------------------------------------------ JSONL parsing

function joinSummaryOrContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
        return (part as Record<string, unknown>).text as string;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function extractErrorMessage(err: unknown): string | undefined {
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  return undefined;
}

/** Parse one JSONL line emitted by `codex exec --json`. */
export function parseCodexStreamLine(line: string): ParsedCodexEvent | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object") return null;

  const out: ParsedCodexEvent = {};
  const type = typeof obj.type === "string" ? obj.type : "";
  const item = obj.item && typeof obj.item === "object" ? (obj.item as Record<string, unknown>) : null;

  if (type === "thread.started") {
    if (typeof obj.thread_id === "string" && obj.thread_id) out.sessionId = obj.thread_id;
  } else if (type === "item.started" && item?.type === "mcp_tool_call") {
    const name = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : "";
    if (name) out.toolUse = name;
  } else if (type === "item.completed" && item) {
    const itemType = typeof item.type === "string" ? item.type : "";
    if (itemType === "reasoning") {
      const text = typeof item.text === "string" && item.text ? item.text : joinSummaryOrContent(item.summary);
      if (text) out.thinking = text;
    } else if (itemType === "agent_message") {
      const text = typeof item.text === "string" && item.text ? item.text : joinSummaryOrContent(item.content);
      if (text) out.text = text;
    } else if (itemType === "mcp_tool_call") {
      const errMsg = extractErrorMessage(item.error);
      if (errMsg) out.error = errMsg;
    } else if (itemType === "error") {
      const errMsg = extractErrorMessage(item.message ?? item.error);
      if (errMsg) out.error = errMsg;
    }
  } else if (type === "turn.completed") {
    const usage = obj.usage && typeof obj.usage === "object" ? (obj.usage as Record<string, unknown>) : null;
    if (usage) {
      const rawInput = typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens) ? usage.input_tokens : 0;
      const cached = typeof usage.cached_input_tokens === "number" && Number.isFinite(usage.cached_input_tokens) ? usage.cached_input_tokens : 0;
      const output = typeof usage.output_tokens === "number" && Number.isFinite(usage.output_tokens) ? usage.output_tokens : 0;
      const input = Math.max(0, rawInput - cached);
      if (input || output || cached) out.usage = { input, output, cacheRead: cached };
    }
  } else if (type === "turn.failed" || type === "error") {
    const errMsg = extractErrorMessage(obj.error) ?? extractErrorMessage(obj.message);
    if (errMsg && !(type === "error" && /^Reconnecting\.{0,3}\b/i.test(errMsg))) {
      out.terminalError = errMsg;
    }
  } else if (type === "agent_message_delta") {
    const delta = typeof obj.delta === "string" ? obj.delta : typeof obj.text === "string" ? obj.text : "";
    if (delta) out.text = delta;
  } else if (type === "reasoning_delta") {
    const delta = typeof obj.delta === "string" ? obj.delta : typeof obj.text === "string" ? obj.text : "";
    if (delta) out.thinking = delta;
  }

  return Object.keys(out).length ? out : null;
}

// ------------------------------------------------------------------ args & subprocess

/** Build shell-safe `codex exec` / `codex exec resume` argument list. */
export function buildCodexExecArgs(opts: {
  mcpUrl: string;
  model: string;
  effort: string;
  resumeId?: string | null;
  refFile?: string | null;
}): string[] {
  if (!MCP_URL_RE.test(opts.mcpUrl)) {
    throw new Error(`Invalid MCP URL for Codex CLI: ${opts.mcpUrl}`);
  }
  if (opts.model && opts.model !== "auto" && !MODEL_RE.test(opts.model)) {
    throw new Error(`Invalid Codex CLI model name: ${opts.model}`);
  }
  if (opts.effort && opts.effort !== "default" && !MODEL_RE.test(opts.effort)) {
    throw new Error(`Invalid Codex CLI effort: ${opts.effort}`);
  }
  if (opts.resumeId && !RESUME_ID_RE.test(opts.resumeId)) {
    throw new Error(`Invalid Codex CLI resume ID: ${opts.resumeId}`);
  }
  if (opts.refFile && !REF_FILE_RE.test(opts.refFile)) {
    throw new Error(`Invalid Codex CLI reference filename: ${opts.refFile}`);
  }

  const shared = [
    "--json",
    "--ignore-user-config",
    "--skip-git-repo-check",
    "-c",
    `mcp_servers.easel.url=${opts.mcpUrl}`,
    "-c",
    "mcp_servers.easel.bearer_token_env_var=EASEL_MCP_TOKEN",
    "-c",
    "mcp_servers.easel.required=true",
    "-c",
    "mcp_servers.easel.default_tools_approval_mode=approve",
    "-c",
    "mcp_servers.easel.tool_timeout_sec=86400",
    "-c",
    "approval_policy=never",
    "-c",
    "sandbox_mode=read-only",
    "-c",
    "model_reasoning_summary=auto",
    "-c",
    "features.shell_tool=false",
    "-c",
    "features.image_generation=false",
    "-c",
    "features.apps=false",
    "-c",
    "features.browser_use=false",
    "-c",
    "features.computer_use=false",
  ];
  if (opts.model && opts.model !== "auto") shared.push("-m", opts.model);
  if (opts.effort && opts.effort !== "default") shared.push("-c", `model_reasoning_effort=${opts.effort}`);

  if (opts.resumeId) {
    return ["exec", "resume", ...shared, opts.resumeId, "-"];
  }
  return ["exec", ...(opts.refFile ? [`--image=${opts.refFile}`] : []), ...shared, "-"];
}

function refExtension(mediaType: string): "png" | "webp" | "jpg" {
  if (mediaType === "image/png") return "png";
  if (mediaType === "image/webp") return "webp";
  return "jpg";
}

function killChildTree(pid: number | undefined, fallback: () => void): void {
  if (!pid) {
    fallback();
    return;
  }
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).unref();
      return;
    } catch {
      // fall through
    }
  }
  fallback();
}

export async function runCodexCli(
  opts: CodexCliRunOptions,
): Promise<{ exitCode: number | null; stderr: string; sessionId: string | null }> {
  const dir = mkdtempSync(join(tmpdir(), "easel-codex-"));
  let sessionId: string | null = opts.resumeId ?? null;
  let stderr = "";
  let terminalError = "";
  let itemError = "";

  try {
    writeFileSync(join(dir, "AGENTS.md"), opts.systemRules);
    let refFile: string | null = null;
    if (opts.reference && !opts.resumeId) {
      refFile = `reference.${refExtension(opts.reference.mediaType)}`;
      writeFileSync(join(dir, refFile), Buffer.from(opts.reference.data, "base64"));
    }

    const args = buildCodexExecArgs({
      mcpUrl: opts.mcpUrl,
      model: opts.model,
      effort: opts.effort,
      resumeId: opts.resumeId,
      refFile,
    });
    const env: NodeJS.ProcessEnv = { ...process.env, EASEL_MCP_TOKEN: opts.mcpToken };
    if (!env.CODEX_API_KEY?.trim()) delete env.CODEX_API_KEY;
    const command = opts.command ?? "codex";
    const fullArgs = [...(opts.commandArgsPrefix ?? []), ...args];
    const shell = opts.useShell ?? (!opts.command && process.platform === "win32");

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      if (opts.signal.aborted) {
        const abortErr = new Error("Aborted");
        abortErr.name = "AbortError";
        reject(abortErr);
        return;
      }

      const child = spawn(command, fullArgs, {
        cwd: dir,
        env,
        shell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      const onAbort = () => {
        killChildTree(child.pid, () => {
          try {
            child.kill();
          } catch {}
        });
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });

      let buf = "";
      const emittedErrors = new Set<string>();
      const handleLine = (raw: string) => {
        const ev = parseCodexStreamLine(raw);
        if (!ev) return;
        if (ev.sessionId && ev.sessionId !== sessionId) {
          sessionId = ev.sessionId;
          opts.onSessionId(ev.sessionId);
        }
        if (ev.thinking) opts.onThinking(ev.thinking);
        if (ev.text) opts.onText(ev.text);
        if (ev.toolUse) opts.onToolUse(ev.toolUse);
        if (ev.terminalError) {
          terminalError = ev.terminalError;
        } else if (ev.error && !emittedErrors.has(ev.error)) {
          emittedErrors.add(ev.error);
          itemError = ev.error;
          opts.onError(ev.error);
        }
        if (ev.usage) opts.onUsage(ev.usage);
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          handleLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        if (stderr.length < STDERR_CAP) {
          stderr = (stderr + chunk).slice(0, STDERR_CAP);
        }
      });

      child.on("error", (err) => {
        opts.signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        opts.signal.removeEventListener("abort", onAbort);
        if (buf.trim()) handleLine(buf);
        if (opts.signal.aborted) {
          const abortErr = new Error("Aborted");
          abortErr.name = "AbortError";
          reject(abortErr);
          return;
        }
        resolve(code);
      });

      child.stdin?.on("error", () => {});
      child.stdin?.end(opts.prompt);
    });

    return { exitCode, stderr: terminalError || stderr.trim() || itemError, sessionId };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors on Windows
    }
  }
}

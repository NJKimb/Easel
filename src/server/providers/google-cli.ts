// Google AI Pro through its local CLIs (Antigravity CLI and Gemini CLI), using the
// process side in google-cli-api.ts. Each CLI is an agent: it runs its own loop and draws
// through Easel's local MCP endpoint, so these providers open agent sessions.

import type { ModelChoice, ProviderInfo } from "../../shared/protocol.js";
import { makeWorkspace } from "./cli-process.js";
import { Lookout, type AgentEvents, type AgentRunRequest, type AgentSession, type Provider } from "./common.js";
import { formatGeminiLabel, groupGeminiModels, resolveGeminiVariant, splitEffortVariant, type GeminiModelGroup } from "./gemini-models.js";
import {
  ANTIGRAVITY_EFFORTS,
  ANTIGRAVITY_MODELS,
  ANTIGRAVITY_PREFIX,
  antigravityName,
  discoverAntigravity,
  discoverGeminiCli,
  GEMINI_CLI_EFFORTS,
  GEMINI_CLI_MODELS,
  GEMINI_CLI_PREFIX,
  runGoogleCli,
  type AntigravityStatus,
  type GeminiCliStatus,
} from "./google-cli-api.js";

export { ANTIGRAVITY_EFFORTS, ANTIGRAVITY_PREFIX, GEMINI_CLI_EFFORTS, GEMINI_CLI_PREFIX };

type CliKind = "antigravity" | "gemini-cli";

/** Words that mean "sign in first". Not just "auth": that is in the stack trace of every failed Google request. */
const SIGN_IN_TROUBLE = /\b(?:not (?:signed|logged) in|(?:sign|log) ?in (?:required|again|first|to)|please (?:sign|log) ?in|signed out|unauthenticated|unauthorized|(?:authentication|authorization) (?:is )?(?:required|failed)|set an auth method|401)\b/i;

/** The model list for one CLI: its known models, plus the configured default if missing. */
function cliModels(p: Provider, prefix: string, names: readonly string[], defaultModel: string, extra: Pick<ModelChoice, "usable" | "note">): ModelChoice[] {
  const models: ModelChoice[] = names.map((name) => ({ id: prefix + name, label: formatGeminiLabel(name), provider: p.id, ...extra }));
  if (p.owns(defaultModel) && !models.some((m) => m.id === defaultModel)) {
    models.push({ id: defaultModel, label: formatGeminiLabel(defaultModel.slice(prefix.length)), provider: p.id, usable: extra.usable });
  }
  return models;
}

export class AntigravityProvider implements Provider {
  readonly id = "antigravity" as const;
  readonly efforts = ANTIGRAVITY_EFFORTS;
  readonly defaultEffort = "high";
  /** until it has been looked for, take it to be there */
  private status: AntigravityStatus = { installed: true, signedIn: true, models: [...ANTIGRAVITY_MODELS] };
  private readonly lookout = new Lookout(async () => {
    this.status = await discoverAntigravity();
  });

  private groups(): GeminiModelGroup[] {
    return groupGeminiModels(this.status.models);
  }

  owns(model: string): boolean {
    return model.startsWith(ANTIGRAVITY_PREFIX);
  }

  normalize(model: string, effort?: string): { model: string; effort?: string } {
    const { base, effort: suffixed } = splitEffortVariant(antigravityName(model));
    if (suffixed && this.groups().some((g) => g.id === base)) {
      return { model: ANTIGRAVITY_PREFIX + base, effort: effort ?? suffixed };
    }
    return { model, effort };
  }

  effortsFor(model: string): readonly string[] | undefined {
    const name = antigravityName(model);
    return this.groups().find((g) => g.id === name)?.efforts;
  }

  refresh(): Promise<void> {
    return this.lookout.refresh();
  }

  info(): ProviderInfo {
    const { installed, signedIn } = this.status;
    return {
      id: this.id,
      label: "Google AI Pro (Antigravity CLI)",
      effortLabel: "Thinking",
      efforts: ANTIGRAVITY_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: !installed
        ? "Antigravity CLI (<code>agy</code>) isn't installed on this machine."
        : !signedIn
          ? "Run <code>agy login</code> in a terminal to sign in with your Google AI Pro account, then reload."
          : undefined,
    };
  }

  models(defaultModel: string): ModelChoice[] {
    const { installed, signedIn } = this.status;
    const note = !installed ? "agy CLI not installed" : !signedIn ? "run agy login" : undefined;
    const groups = this.groups();
    const models: ModelChoice[] = groups.map((g) => ({
      id: ANTIGRAVITY_PREFIX + g.id,
      label: g.label,
      provider: this.id,
      usable: installed,
      note,
      efforts: g.efforts,
    }));
    if (this.owns(defaultModel)) {
      const name = antigravityName(defaultModel);
      const covered = groups.some((g) => g.id === name || Object.values(g.variants).includes(name));
      if (!covered) {
        models.push({ id: defaultModel, label: formatGeminiLabel(name), provider: this.id, usable: installed });
      }
    }
    return models;
  }

  open(model: string, effort: string): AgentSession {
    const raw = antigravityName(model);
    // some models only exist with an effort in their name, which only agy's own list tells
    const settle = async () => {
      if (raw !== "auto") await this.lookout.ready();
      return resolveGeminiVariant(this.groups(), raw, effort);
    };
    return new CliSession("antigravity", settle, formatGeminiLabel(raw));
  }
}

export class GeminiCliProvider implements Provider {
  readonly id = "gemini-cli" as const;
  readonly efforts = GEMINI_CLI_EFFORTS;
  readonly defaultEffort = "default";
  private status: GeminiCliStatus = { installed: true };
  private readonly lookout = new Lookout(async () => {
    this.status = await discoverGeminiCli();
  });

  owns(model: string): boolean {
    return model.startsWith(GEMINI_CLI_PREFIX);
  }

  refresh(): Promise<void> {
    return this.lookout.refresh();
  }

  info(): ProviderInfo {
    return {
      id: this.id,
      label: "Google AI Pro (Gemini CLI)",
      effortLabel: "Effort",
      efforts: GEMINI_CLI_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: this.status.installed
        ? undefined
        : "Install with <code>npm install -g @google/gemini-cli</code>, run <code>gemini</code> once to sign in with Google AI Pro, then reload.",
    };
  }

  models(defaultModel: string): ModelChoice[] {
    const { installed } = this.status;
    return cliModels(this, GEMINI_CLI_PREFIX, GEMINI_CLI_MODELS, defaultModel, { usable: installed, note: installed ? undefined : "gemini CLI not installed" });
  }

  open(model: string, effort: string): AgentSession {
    const name = model.slice(GEMINI_CLI_PREFIX.length);
    return new CliSession("gemini-cli", async () => ({ model: name, effort }), formatGeminiLabel(name));
  }
}

/** One drawing with a CLI. Later runs resume the CLI's own session, so it keeps its context. */
class CliSession implements AgentSession {
  readonly kind = "agent" as const;
  readonly who: string;
  private sessionId: string | null = null;
  private dir: string | null = null;

  constructor(
    private readonly cli: CliKind,
    /** the model and effort to ask the CLI for */
    private readonly settle: () => Promise<{ model: string; effort: string }>,
    displayName: string,
  ) {
    this.who = `${cli === "antigravity" ? "Antigravity" : "Gemini CLI"} (${displayName})`;
  }

  get resumable(): boolean {
    return this.sessionId !== null;
  }

  async run(req: AgentRunRequest, on: AgentEvents): Promise<{ error?: string }> {
    const systemRules =
      this.cli === "antigravity"
        ? `${req.system}\n\nAlways call tools on the "easel_easel" MCP server (never a global "easel" server).`
        : req.system;
    const result = await runGoogleCli({
      kind: this.cli,
      dir: (this.dir ??= makeWorkspace(this.cli)),
      ...(await this.settle()),
      prompt: req.message,
      systemRules,
      mcpUrl: req.tools.url,
      mcpToken: req.tools.token,
      resumeId: this.sessionId,
      signal: req.signal,
      onSessionId: (id) => {
        this.sessionId = id;
      },
      onThinking: on.thinking,
      onText: on.text,
      onToolUse: on.toolUse,
      onError: on.error,
      onUsage: on.usage,
    });
    if (result.sessionId) this.sessionId = result.sessionId;
    if (result.failure === undefined) return {};
    if (SIGN_IN_TROUBLE.test(result.failure)) {
      return {
        error:
          this.cli === "antigravity"
            ? "Run 'agy login' in a terminal to sign in with your Google AI Pro account, then try again."
            : "Run 'gemini' in a terminal to sign in with your Google AI Pro account, then try again.",
      };
    }
    return { error: `${this.who} stopped with an error: ${result.failure}` };
  }
}

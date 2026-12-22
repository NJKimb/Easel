// OpenAI Codex through the local `codex` CLI, using the subprocess runner in codex-cli-api.ts.
// Codex runs its own agent loop and draws strictly through Easel's local MCP endpoint.

import type { ModelChoice, ProviderInfo } from "../../shared/protocol.js";
import {
  CODEX_CLI_EFFORTS,
  CODEX_CLI_FALLBACK_MODELS,
  CODEX_CLI_PREFIX,
  codexCliName,
  discoverCodexCli,
  isCodexCliModel,
  runCodexCli,
  type CodexCliStatus,
} from "./codex-cli-api.js";
import { Lookout, pickEffort, type AgentEvents, type AgentRunRequest, type AgentSession, type Provider } from "./common.js";

export { CODEX_CLI_EFFORTS, CODEX_CLI_PREFIX };

const SIGN_IN_TROUBLE = /\b(?:not logged in|not signed in|please sign in|sign in again|unauthorized|invalid_api_key|authentication failed|401)\b/i;
const CODEX_SINGLE_CALL_RULE =
  "When calling Easel MCP tools through your exec runner, make one Easel tool call per exec invocation. Never use loops, arrays of generated coordinates, or scripts to compute strokes or batch multiple Easel calls — draw by hand, one deliberate gesture at a time.";

export class CodexCliProvider implements Provider {
  readonly id = "codex-cli" as const;
  readonly efforts = CODEX_CLI_EFFORTS;
  readonly defaultEffort = "high";
  /** until it has been looked for, take it to be there */
  private status: CodexCliStatus = { installed: true, signedIn: true, models: [...CODEX_CLI_FALLBACK_MODELS] };
  private readonly lookout = new Lookout(async () => {
    this.status = await discoverCodexCli();
  });

  owns(model: string): boolean {
    return isCodexCliModel(model);
  }

  effortsFor(model: string): readonly string[] | undefined {
    const name = codexCliName(model);
    return this.status.models.find((m) => m.id === name)?.efforts;
  }

  refresh(): Promise<void> {
    return this.lookout.refresh();
  }

  info(): ProviderInfo {
    const { installed, signedIn } = this.status;
    return {
      id: this.id,
      label: "Codex (CLI)",
      effortLabel: "Effort",
      efforts: CODEX_CLI_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: !installed
        ? "Install with <code>npm install -g @openai/codex</code>, run <code>codex login</code> in a terminal, then reload."
        : !signedIn
          ? "Run <code>codex login</code> in a terminal (or set <code>CODEX_API_KEY</code>), then reload."
          : undefined,
    };
  }

  models(defaultModel: string): ModelChoice[] {
    const { installed, signedIn } = this.status;
    const note = !installed ? "codex CLI not installed" : !signedIn ? "run codex login" : undefined;
    const models: ModelChoice[] = this.status.models.map((m) => ({
      id: CODEX_CLI_PREFIX + m.id,
      label: m.label,
      provider: this.id,
      usable: installed,
      note,
      efforts: m.efforts,
    }));
    if (this.owns(defaultModel) && !models.some((m) => m.id === defaultModel)) {
      models.push({ id: defaultModel, label: codexCliName(defaultModel), provider: this.id, usable: installed });
    }
    return models;
  }

  open(model: string, effort: string): AgentSession {
    // which efforts a model takes is only known once Codex has listed its models
    const settle = async () => {
      if (codexCliName(model) !== "auto") await this.lookout.ready();
      return pickEffort({ efforts: this.effortsFor(model) ?? this.efforts, defaultEffort: this.defaultEffort }, effort);
    };
    return new CodexCliSession(codexCliName(model), settle);
  }
}

class CodexCliSession implements AgentSession {
  readonly kind = "agent" as const;
  readonly who: string;
  private sessionId: string | null = null;
  /** `turn.completed.usage` is cumulative per thread across resumes; emit deltas only. */
  private seenRawInput = 0;
  private seenCacheRead = 0;
  private seenOutput = 0;

  constructor(
    private readonly model: string,
    private readonly effort: () => Promise<string>,
  ) {
    this.who = `Codex CLI (${model})`;
  }

  get resumable(): boolean {
    return this.sessionId !== null;
  }

  async run(req: AgentRunRequest, on: AgentEvents): Promise<{ error?: string }> {
    const result = await runCodexCli({
      model: this.model,
      effort: await this.effort(),
      prompt: req.message,
      systemRules: `${req.system}\n\n${CODEX_SINGLE_CALL_RULE}`,
      mcpUrl: req.tools.url,
      mcpToken: req.tools.token,
      resumeId: this.sessionId,
      reference: this.sessionId ? undefined : req.reference,
      signal: req.signal,
      onSessionId: (id) => {
        this.sessionId = id;
      },
      onThinking: on.thinking,
      onText: on.text,
      onToolUse: on.toolUse,
      onError: on.error,
      onUsage: (u) => {
        const rawInput = u.input + u.cacheRead;
        const dRawInput = Math.max(0, rawInput - this.seenRawInput);
        const dCacheRead = Math.max(0, u.cacheRead - this.seenCacheRead);
        const dInput = Math.max(0, dRawInput - dCacheRead);
        const dOutput = Math.max(0, u.output - this.seenOutput);
        this.seenRawInput = Math.max(this.seenRawInput, rawInput);
        this.seenCacheRead = Math.max(this.seenCacheRead, u.cacheRead);
        this.seenOutput = Math.max(this.seenOutput, u.output);
        if (dInput || dOutput || dCacheRead) {
          on.usage({ input: dInput, output: dOutput, cacheRead: dCacheRead });
        }
      },
    });
    if (result.sessionId) this.sessionId = result.sessionId;
    if (result.exitCode === 0) return {};
    const detail = result.stderr || `exit code ${result.exitCode ?? "unknown"}`;
    if (SIGN_IN_TROUBLE.test(detail)) {
      return { error: "Run 'codex login' in a terminal (or set CODEX_API_KEY), then try again." };
    }
    return { error: `${this.who} exited with an error: ${detail}` };
  }
}

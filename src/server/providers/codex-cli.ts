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
import type { AgentEvents, AgentRunRequest, AgentSession, Provider } from "./common.js";

export { CODEX_CLI_EFFORTS, CODEX_CLI_PREFIX };

const SIGN_IN_TROUBLE = /sign\s*in|not logged in|login|unauthorized|401|auth/i;

export class CodexCliProvider implements Provider {
  readonly id = "codex-cli" as const;
  readonly efforts = CODEX_CLI_EFFORTS;
  readonly defaultEffort = "high";
  private status: CodexCliStatus = { installed: false, signedIn: false, models: [...CODEX_CLI_FALLBACK_MODELS] };

  owns(model: string): boolean {
    return isCodexCliModel(model);
  }

  effortsFor(model: string): readonly string[] | undefined {
    const name = codexCliName(model);
    return this.status.models.find((m) => m.id === name)?.efforts;
  }

  async refresh(): Promise<void> {
    this.status = await discoverCodexCli();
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
          ? "Run <code>codex login</code> in a terminal (or set <code>OPENAI_API_KEY</code>), then reload."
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
    return new CodexCliSession(codexCliName(model), effort);
  }
}

class CodexCliSession implements AgentSession {
  readonly kind = "agent" as const;
  readonly who: string;
  private sessionId: string | null = null;

  constructor(
    private readonly model: string,
    private readonly effort: string,
  ) {
    this.who = `Codex CLI (${model})`;
  }

  get resumable(): boolean {
    return this.sessionId !== null;
  }

  async run(req: AgentRunRequest, on: AgentEvents): Promise<{ error?: string }> {
    const result = await runCodexCli({
      model: this.model,
      effort: this.effort,
      prompt: req.message,
      systemRules: req.system,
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
      onUsage: on.usage,
    });
    if (result.sessionId) this.sessionId = result.sessionId;
    if (result.exitCode === 0) return {};
    const detail = result.stderr || `exit code ${result.exitCode ?? "unknown"}`;
    if (SIGN_IN_TROUBLE.test(detail)) {
      return { error: "Run 'codex login' in a terminal (or set OPENAI_API_KEY), then try again." };
    }
    return { error: `${this.who} exited with an error: ${detail}` };
  }
}

// Claude on a person's own Claude plan, through the Claude Code CLI that is signed in to it.
// Claude Code runs its own agent loop and draws strictly through Easel's local MCP endpoint;
// claude-code-api.ts has the details of running it.

import type { ModelChoice, ProviderInfo } from "../../shared/protocol.js";
import {
  CLAUDE_CODE_EFFORTS,
  CLAUDE_CODE_MODELS,
  CLAUDE_CODE_PREFIX,
  claudeCodeName,
  discoverClaudeCode,
  isClaudeCodeModel,
  runClaudeCode,
  type ClaudeCodeStatus,
} from "./claude-code-api.js";
import { Lookout, type AgentEvents, type AgentRunRequest, type AgentSession, type Provider } from "./common.js";

export { CLAUDE_CODE_EFFORTS, CLAUDE_CODE_PREFIX };

export class ClaudeCodeProvider implements Provider {
  readonly id = "claude-code" as const;
  readonly efforts = CLAUDE_CODE_EFFORTS;
  readonly defaultEffort = "high";
  /** until it has been looked for, take it to be there */
  private status: ClaudeCodeStatus = { installed: true, tooOld: false, signedIn: true, usesApiKey: false };
  private readonly lookout = new Lookout(async () => {
    this.status = await discoverClaudeCode();
  });

  owns(model: string): boolean {
    return isClaudeCodeModel(model);
  }

  refresh(): Promise<void> {
    return this.lookout.refresh();
  }

  info(): ProviderInfo {
    return {
      id: this.id,
      label: "Claude Pro / Max (Claude Code CLI)",
      effortLabel: "Effort",
      efforts: CLAUDE_CODE_EFFORTS,
      defaultEffort: this.defaultEffort,
      setupHint: this.setupHint(),
    };
  }

  private setupHint(): string | undefined {
    const { installed, tooOld, signedIn, usesApiKey } = this.status;
    if (!installed) return "Install with <code>npm install -g @anthropic-ai/claude-code</code>, run <code>claude auth login</code> in a terminal, then reload.";
    if (tooOld) return "Easel needs a newer Claude Code. Run <code>claude update</code> in a terminal, then reload.";
    if (!signedIn) return "Run <code>claude auth login</code> in a terminal, then reload.";
    if (usesApiKey) return "<code>ANTHROPIC_API_KEY</code> is set, so Claude Code bills that key instead of your Claude plan. Remove it and restart Easel to use the plan.";
    return undefined;
  }

  models(defaultModel: string): ModelChoice[] {
    const { installed, tooOld, signedIn } = this.status;
    const usable = installed && !tooOld;
    const note = !installed ? "Claude Code not installed" : tooOld ? "Claude Code too old" : !signedIn ? "run claude auth login" : undefined;
    const names = CLAUDE_CODE_MODELS.map((m) => ({ ...m, id: CLAUDE_CODE_PREFIX + m.id }));
    if (this.owns(defaultModel) && !names.some((m) => m.id === defaultModel)) names.push({ id: defaultModel, label: claudeCodeName(defaultModel) });
    return names.map((m) => ({ ...m, provider: this.id, usable, note }));
  }

  open(model: string, effort: string): AgentSession {
    return new ClaudeCodeSession(claudeCodeName(model), effort);
  }
}

class ClaudeCodeSession implements AgentSession {
  readonly kind = "agent" as const;
  readonly who: string;
  private sessionId: string | null = null;
  private readonly said = {};

  constructor(
    private readonly model: string,
    private readonly effort: string,
  ) {
    this.who = `Claude Code (${model})`;
  }

  get resumable(): boolean {
    return this.sessionId !== null;
  }

  async run(req: AgentRunRequest, on: AgentEvents): Promise<{ error?: string }> {
    const run = { model: this.model, effort: this.effort, resumeId: this.sessionId, said: this.said };
    const { sessionId, error } = await runClaudeCode(run, req, on, (id) => {
      this.sessionId = id;
    });
    this.sessionId = sessionId;
    return { error };
  }
}

# Setting up a model

Easel can be drawn with by nine kinds of model. Pick one, set it up below, then run `npm run serve -- --open` and choose it in the viewer. The viewer shows a hint under the start form when the model you picked still needs setting up.

To see how several models handle the same prompt, set each one up and name them all: `npm run draw -- "a fox in the snow" --model <id> --model <id>`. See [drawing from the command line](reference.md#drawing-from-the-command-line).

- [Claude, with an API account](#claude)
- [Claude Code (Claude Pro or Max plan)](#claude-code-claude-pro-or-max-plan)
- [Codex CLI (ChatGPT login)](#codex-cli-chatgpt-login)
- [Codex / OpenAI API](#codex--openai-api)
- [Google AI Pro, through the Antigravity CLI or the Gemini CLI](#google-ai-pro-no-api-key)
- [Gemini API](#gemini-api)
- [Local models with Ollama](#local-models-ollama)
- [Any MCP client: Claude Code, Claude Desktop, Antigravity, Gemini CLI…](#mcp-clients)

## Claude

Sign in, or set an API key:

```
ant auth login                 # browser sign-in to a Claude Console account, or
set ANTHROPIC_API_KEY=sk-...   # an API key (PowerShell: $env:ANTHROPIC_API_KEY="sk-...")
```

In the viewer, these are under **Claude (API)**. The default is `claude-opus-5-6` at `high` effort.

Good to know:
- Each request streams with adaptive thinking, and summaries of the reasoning appear in the studio log.
- Requests use automatic prompt caching.
- On models that support it, a refused turn can be retried on a fallback model (Anthropic's server-side refusal fallback).
- If you run Easel from Claude Code and it warns that its own `/login` is expiring or has ended, run `/login` first. Otherwise Claude Code can switch to the Console sign-in above without asking, which bills the Console organization.

## Claude Code (Claude Pro or Max plan)

Draws on your Claude plan, through the Claude Code CLI. No API key is needed.

1. Install Claude Code (2.1.41 or newer) and sign in:
   ```
   npm install -g @anthropic-ai/claude-code
   claude auth login
   ```
2. In the viewer, pick a model under **Claude Pro / Max (Claude Code CLI)**: Opus, Sonnet, Haiku, Fable, or **Auto** for the one Claude Code picks for your plan. **Effort** goes from `low` to `max`.

To make it the default: `npm run serve -- --model claude-code:opus`. A full model name works too, such as `claude-code:claude-opus-5-5`.

Good to know:
- A drawing counts toward your plan's usage limits, the same ones you work with in Claude Code. The studio log warns you once when 90% of a limit is used, and says when it resets if you run out. Fable may need extra usage credits.
- If `ANTHROPIC_API_KEY` is set, Claude Code bills that key instead of your plan. The start form says so. Remove the variable and restart Easel to use the plan.
- Claude Code keeps its own copy of each conversation, pictures included, in `~/.claude/projects`, in folders with `easel-claude` in their name. It normally clears them after 30 days.

How it works: Easel runs `claude -p` in an empty temporary folder, connected only to Easel's local MCP endpoint (`/mcp`). Claude Code's own tools are off, so it can't run commands or read and write files. Your settings, hooks, plugins, skills and `CLAUDE.md` files are left out too. If a version of Claude Code ever starts with tools of its own, Easel stops it before it draws.

## Codex CLI (ChatGPT login)

1. Install the Codex CLI and sign in:
   ```
   npm install -g @openai/codex
   codex login
   ```
   (It also accepts `CODEX_API_KEY`; `OPENAI_API_KEY` is used only by **Codex / OpenAI API** below.)
2. In the viewer, pick a model under **Codex (CLI)**. **Effort** sets the reasoning effort (`low` to `max`, depending on the model).

To make it the default: `npm run serve -- --model codex-cli:auto`.

How it works: Easel runs `codex exec --json` in an empty temporary folder with `--ignore-user-config`, disabling shell/app/browser/image-generation tools and connecting only to Easel's local bearer-protected MCP endpoint (`/mcp`). Because current Codex models reach MCP tools through a JS `exec` runner (`code_mode_only`), Easel instructs the model to make one hand-crafted Easel call per `exec` without loops or generated coordinates.

## Codex / OpenAI API

1. Set an API key:
   ```
   set OPENAI_API_KEY=sk-...       # PowerShell: $env:OPENAI_API_KEY="sk-..."
   ```
   Optionally set `OPENAI_BASE_URL` for a compatible Responses API endpoint.
2. In the viewer, pick a model under **Codex / OpenAI (API key)**. The list shows the models your key can use. **Effort** sets the reasoning effort (`low` to `xhigh` on reasoning models).

To make one the default: `npm run serve -- --model codex:gpt-5.4`.

## Google AI Pro (no API key)

A Google AI Pro subscription doesn't come with a key for the Gemini REST API, so Easel works through Google's own command-line tools instead.

**Antigravity CLI (`agy`)**

1. Sign in: `agy login`
2. In the viewer, pick a model under **Google AI Pro (Antigravity CLI)**. **Thinking** sets its effort, `low` to `max`.

**Gemini CLI**

1. Install it and sign in:
   ```
   npm install -g @google/gemini-cli
   gemini          # choose "Login with Google"
   ```
2. In the viewer, pick a model under **Google AI Pro (Gemini CLI)**.

To make one the default: `npm run serve -- --model antigravity:auto` (or `gemini-cli:auto`).

How it works: Easel runs the CLI you chose in an empty temporary folder, set up to load only Easel's tools from a local MCP endpoint (`/mcp`) that needs a random token. Easel never reads the CLI's sign-in tokens, and doesn't pass on the API keys and other secrets in its own environment, except Google's.

Easel starts `agy` with settings that let it use Easel's tools and refuse it commands, files and web pages, whatever your own `agy` settings allow. They hold for that run only and are never saved. Two things they don't cover: `agy` has no setting yet that turns off its web search, and MCP servers that you have allowed in your own settings may stay allowed.

## Gemini API

1. Set an API key:
   ```
   set GEMINI_API_KEY=AIza...      # or GOOGLE_API_KEY (PowerShell: $env:GEMINI_API_KEY="AIza...")
   ```
2. In the viewer, pick a model under **Gemini API (API key)**. The list shows the models your key can use. **Thinking** sets the depth, `minimal` to `xhigh`.

To make one the default: `npm run serve -- --model gemini:gemini-4-hydrogen`.

## Local models (Ollama)

1. Start [Ollama](https://ollama.com) and pull a model with both **vision** and **tool calling**:
   ```
   ollama pull qwen3-vl:8b
   ```
2. In the viewer, your models appear under **Ollama (local)**. **Thinking** switches thinking off or on, for models that can think.
   - A model without vision is marked "draws blind".
   - A model without tool calling is listed but can't be chosen.

To make one the default: `npm run serve -- --model ollama:qwen3-vl:8b`. If Ollama runs on another machine or port, use `--ollama-url` (or `OLLAMA_HOST`).

**What to expect.** Drawing takes a model that can read images and write long, nested tool calls.
- Models of 7–9B and up are the practical minimum. A 2B model on a CPU-only laptop produced dots and runaway tool calls rather than a drawing.
- A GPU helps a lot, because each turn re-reads the newest image.

**How Easel helps small models along:**
- **Context size.** Easel asks Ollama for a 16k-token context; Ollama's own default of 4k can't hold the instructions plus one look at the canvas. Change it with `--ollama-context`.
- **Images.** Only the newest image is sent; older ones become a short note. This keeps each turn about the same size.
- **Long sessions.** When the conversation outgrows the context, the earliest turns are dropped and the model is told to look at the canvas again.
- **Recovery.**
  - A model that stops talking instead of drawing is told to carry on, twice at most.
  - A reply that runs past 2,048 tokens (usually a tool call that never closes) is dropped and asked again.
  - A reply Ollama can't read is retried.
- **Patience.** Easel waits as long as the model needs, even when a slow computer takes many minutes for a reply.

### Running Claude Code itself on an Ollama model

You can also run Claude Code on an Ollama model and have it draw through Easel's MCP server. Start it from the Easel folder so it picks up the `.mcp.json` here:

```
cd /path/to/Easel
ollama launch claude
```

Or set the variables yourself (PowerShell):

```
$env:ANTHROPIC_BASE_URL = "http://localhost:11434"
$env:ANTHROPIC_AUTH_TOKEN = "ollama"
$env:ANTHROPIC_API_KEY = ""
claude --model qwen3-vl:8b
```

- Claude Code's own instructions are long. Ollama suggests a context of 64k or more, set in Ollama's settings or with `OLLAMA_CONTEXT_LENGTH` before Ollama starts.
- Choose a model with vision and tool calling, or it can't see what it draws.
- Anthropic doesn't support routing Claude Code to non-Claude models, so expect rough edges.

## MCP clients

Easel is also an MCP server. In this mode the client's own model does the drawing, and no API key is needed. (To start drawings from Easel's own page with your Claude plan, see [Claude Code](#claude-code-claude-pro-or-max-plan) above.) Run `npm run build` first.

**Claude Code:** start Claude Code in the Easel folder; the `.mcp.json` here offers the `easel` server. From anywhere else:

```
claude mcp add easel -- node /path/to/Easel/dist/server/index.js mcp --open
```

**Claude Desktop:** add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "easel": {
      "command": "node",
      "args": ["/path/to/Easel/dist/server/index.js", "mcp", "--open"]
    }
  }
}
```

**Antigravity (`agy`):** register Easel once:

```
agy mcp add easel -- node /path/to/Easel/dist/server/index.js mcp --open
```

Verify with `agy mcp list`, then start a new `agy` session.

**Gemini CLI:** run `gemini` in the Easel folder; `.gemini/settings.json` registers Easel for it.

Then ask: *"Use easel to draw a fox in the snow."*
- With `--open`, the viewer opens on the first tool call.
- After the model calls `finish`, its next drawing starts on a fresh sheet. The finished piece is saved.

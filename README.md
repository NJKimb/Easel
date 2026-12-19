# Easel

A harness that lets LLMs draw the way people do: one gesture at a time, looking at the work as it builds up, while you watch live in your browser.

The model never writes a program that draws for it. It holds one tool at a time and makes strokes by hand. Each stroke is a few waypoints, and Easel turns them into real pen motion that plays out in real time. Between strokes the model can step back and look at the canvas, lean in on details, fix mistakes, and listen to you.

## Quick start

You need [Node.js](https://nodejs.org) 20 or later.

```
npm install
npm run build
npm run serve -- --open      # opens http://127.0.0.1:4777
```

In the viewer, pick a model, say what to draw, and press **Start drawing**. Each kind of model needs a little setup first:

| Way to draw | What you need | Setup |
|---|---|---|
| **Claude** | Anthropic API credentials | [Claude](#claude) |
| **Google AI Pro**, through the Antigravity CLI | `agy`, signed in | [Google AI Pro](#google-ai-pro-no-api-key) |
| **Google AI Pro**, through the Gemini CLI | `gemini`, signed in | [Google AI Pro](#google-ai-pro-no-api-key) |
| **Gemini API** | a Gemini API key | [Gemini API](#gemini-api) |
| **Local models** | [Ollama](https://ollama.com) and a model with vision and tool calling | [Ollama](#local-models-ollama) |
| **Any MCP client** (Claude Code, Claude Desktop, Antigravity, Gemini CLI…) | nothing extra: the client's own model draws | [MCP clients](#mcp-clients) |

The viewer shows a hint under the start form when the model you picked still needs setting up.

## Watching and steering

While the artist works you can:
- **Nudge** it. Your message reaches it with its next tool result, or starts a new turn if it is idle.
- **Pause** it. The pen freezes mid-stroke.
- **Stop** it, and resume later.
- **Change the pen speed**, from ¼× to instant.
- **Download** the picture.

The studio log beside the canvas shows the artist's notes, its reasoning summaries, every look it takes, and any tool call that was turned down and why. Every session is recorded; open **Replays** to watch one again as a timelapse.

## Setting up a model

### Claude

The built-in runner needs Claude API credentials. Either:

```
ant auth login                 # browser sign-in to a Claude Console account, or
set ANTHROPIC_API_KEY=sk-...   # an API key (PowerShell: $env:ANTHROPIC_API_KEY="sk-...")
```

If you run this from Claude Code and it warns that its own `/login` is expiring or has ended, run `/login` first. Otherwise Claude Code can switch to the Console sign-in above without asking, which bills the Console organization.

The default model is `claude-opus-5-5` at `high` effort. Each request streams with adaptive thinking (summaries appear in the studio log), uses automatic prompt caching, and enables Anthropic's server-side refusal fallback on models that support it, so a refused turn can be retried on a fallback model.

### Google AI Pro (no API key)

Google AI Pro subscriptions don't come with a key for the Gemini REST API, so Easel works through Google's own local CLIs instead. Easel runs the CLI you choose in an empty temporary folder, configured to load only Easel's tools from a local MCP endpoint (`/mcp`) protected by a random token. Easel never reads or extracts the CLI's sign-in tokens.

**Antigravity CLI (`agy`)**

1. Sign in with your Google AI Pro account: `agy login`
2. Run `npm run serve`, and pick a model under **Google AI Pro (Antigravity CLI)**. **Thinking** sets its effort, `low` to `max`.

**Gemini CLI (`@google/gemini-cli`)**

1. Install it and sign in:
   ```
   npm install -g @google/gemini-cli
   gemini          # choose "Login with Google"
   ```
2. Run `npm run serve`, and pick a model under **Google AI Pro (Gemini CLI)**.

To make one the default: `npm run serve -- --model antigravity:auto` (or `gemini-cli:auto`).

Both CLIs also work the other way round: run `agy` or `gemini` in this folder and it picks up Easel as an MCP server from `.agents/plugins/easel/mcp_config.json` or `.gemini/settings.json`. See [MCP clients](#mcp-clients).

### Gemini API

With an API key, the runner talks to the Gemini REST API directly, with streamed thoughts, thought signatures across tool calls, and images in tool results.

1. Set the key:
   ```
   set GEMINI_API_KEY=AIza...      # or GOOGLE_API_KEY (PowerShell: $env:GEMINI_API_KEY="AIza...")
   ```
2. Run `npm run serve`, and pick a model under **Gemini API (API key)**. The list holds the models your key can use. **Thinking** sets the depth, `minimal` to `xhigh`.

To make one the default: `npm run serve -- --model gemini:gemini-4-hydrogen`.

### Local models (Ollama)

1. Start Ollama and pull a model with both **vision** and **tool calling**, for example:
   ```
   ollama pull qwen3-vl:8b
   ```
2. Run `npm run serve`. Your pulled models appear under **Ollama (local)**. A model without vision is marked "draws blind"; a model without tool calling is listed but can't be chosen. **Thinking** switches thinking off or on, for models that can think.

To make one the default: `npm run serve -- --model ollama:qwen3-vl:8b`. If Ollama runs elsewhere, use `--ollama-url` (or `OLLAMA_HOST`).

**What to expect.** Drawing well takes a model that can read images and write long, nested tool inputs. Models of 7–9B and up are the practical floor. A 2B model tried on a CPU-only laptop reached Easel's tools but produced dots and runaway tool calls rather than a drawing. A GPU helps a lot, because each turn re-reads the newest image.

How Easel adapts to local models:
- **Context size:** Easel uses Ollama's native `/api/chat` and asks for a 16k-token context. Ollama's own default, 4k, can't hold the instructions plus one look at the canvas. Change it with `--ollama-context`.
- **Images:** only the newest image is sent; earlier looks and glimpses become a short note. Reading images is the slowest part of a local turn, and this keeps each turn about the same size.
- **Long sessions:** when the conversation outgrows the context, the earliest turns are dropped in one step, and the model is told to `look` to see where it is.
- **Recovery:** a model that stops without a tool call is told to carry on, at most twice before the session waits for you. A reply that runs past 2,048 output tokens (usually a tool call that never closes) is dropped and asked again. A reply Ollama can't parse is retried.

<details>
<summary><strong>Running Claude Code itself on an Ollama model</strong></summary>

To have Claude Code run on an Ollama model and draw through Easel's MCP server, start it from this folder with Ollama's launcher, so it picks up the `.mcp.json` here:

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
- Claude Code's documentation says Anthropic doesn't support routing Claude Code to non-Claude models, so expect rough edges.

</details>

### MCP clients

Easel is also an MCP server: `easel mcp` serves the same tools over stdio, and the client's own model does the drawing. No API key is needed.

**Claude Code:** this repo ships a `.mcp.json`, so starting Claude Code in this folder (after `npm run build`) offers the `easel` server. From anywhere else:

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

**Antigravity and Gemini CLI:** run `agy` or `gemini` in this folder; the configs here register Easel for them.

Then ask: *"Use easel to draw a fox in the snow."* With `--open`, the viewer opens on the first tool call, and the first tool result tells the model where you are watching. After `finish`, the next call that marks the paper starts a fresh sheet; the finished piece is saved.

## How it works

**The hand.** A stroke is one of:
- 1–48 waypoints;
- an `ellipse` or `arc` gesture;
- a `path`: SVG path data with a single M, using L, H, V, C, S, Q, T, A or Z.

The motion model draws a smooth curve through every waypoint. Where the line turns more than about 55° the pen stops and changes direction. In a `path`, straight segments stay straight and real corners stay sharp, as SVG means them. Each movement accelerates and decelerates like a real arm. A small seeded tremor and natural pressure (tapered ends, lighter when fast) make the line look hand-drawn. The pen hovers between strokes, and you see it travel.

**The kit.** Nine tools on four layers:

| Tool | Character | Default layer |
|---|---|---|
| pencil | grainy graphite, pressure-sensitive | sketch |
| ink | crisp, swells with pressure, tapered ends | lines |
| marker | translucent and even; overlapping passes darken | paint |
| brush | smooth feathered paint brush, up to 240 px | paint |
| charcoal | rich toothy grain, pressure-sensitive darks | paint |
| pastel | broken dry-media bristle stroke | paint |
| rake | parallel multi-bristle strands (hair, fur, grass) | paint |
| smudge | blends and softens existing paint along the stroke | paint |
| eraser | removes marks | all layers |

Layers stack paint → lines → highlights → sketch, and the sketch layer is shown faded. A stroke's `blend` (`normal`, `multiply`, `screen`, `lighter`, or `clip` to paint only inside marks already on the layer) and `taper` (`both`, `start`, `end`, `none`) help model form, shadows and rim lights. `fill` floods an area bounded by the ink on the lines layer, in a flat color or a linear or radial `gradient`, at any `opacity`. It bridges small gaps in the outline and tucks the color under the lines, so there is no halo.

**The eyes.**
- `look` returns the whole sheet at exactly canvas size, so an image pixel is a canvas pixel. Rulers on the edges are numbered every 128 px.
- `look_closer` magnifies a region up to 8×, with rulers still in canvas coordinates.
- Every `draw`, `fill` and `undo` result carries a small **glimpse** of the area it touched.

All canvas presets fit within Claude's image limits, so full looks are never resized and coordinates read straight off the image.

**Accuracy aids.** Reading exact positions off an image is the weakest part of drawing by eye, so the model doesn't have to guess:
- **`measure`** reports exact numbers about what's on the paper: where the marks are, the separate shapes (bounds, center, size, color), and where a row or column crosses marks.
- **`preview`** takes the same input as `draw` and shows the strokes as a numbered magenta ghost on a copy of the canvas. Nothing is drawn and no marks are used.
- **Stroke ends.** Every `draw` result says where each stroke started and ended, and flags **near misses**: ends that stopped within a few pixels of other ink without touching. Those are the gaps that make fills leak.

**Review before signing.** The first time the artist calls `finish`, it gets review notes back instead:
- With Claude, the Gemini API or Ollama, the same model looks at the canvas with fresh eyes, without the drawing's history, and lists up to six concrete problems with coordinates.
- In MCP mode, Easel asks the client's own model through MCP sampling, if the client supports it.
- Otherwise (including the Google AI Pro CLIs), the artist is shown the canvas and asked to review its own work.

The artist fixes what it agrees with, then calls `finish` again. Turn this off with `--no-critique`.

**Live ink.** Strokes start drawing before the model's turn is over. With Claude, each stroke goes onto the pen as soon as its JSON is complete in the stream, so you see the first line while the model is still writing the last. With the Gemini API and Ollama, each `draw` call starts as soon as it arrives. If the finished call differs from what streamed in, or the turn fails, those strokes are taken back. Turn this off with `--no-live-ink`.

### Keeping it hand-made

- **Only Easel's tools.** The built-in runner gives Claude, Gemini API and Ollama models no tools but Easel's: no code execution, no shell. The Google AI Pro CLIs are agents with tools of their own. Gemini CLI runs with its shell, file and web tools turned off. Antigravity's own tools are not switched off; its rules tell it to use only Easel's tools.
- **Gesture limits on every call:** at most 16 strokes per `draw` and 48 waypoints per stroke, coordinates on the paper, and a mark budget per session.
- **Real time:** the pen runs on a real clock and `draw` returns only after the strokes have played, so flooding the canvas gains nothing.
- **A read-only viewer:** the browser socket accepts only viewer controls, binds to 127.0.0.1 and rejects other origins. In MCP mode the canvas changes only through MCP tool calls, and the instructions tell the client model to make every mark itself.

## Reference

### Tools

| Tool | What it does |
|---|---|
| `draw` | Pick up one tool and make 1–16 strokes (`points`, `ellipse`, `arc` or `path`, each with optional `pace` and `taper`), with optional `color`, `size`, `opacity`, `layer`, `blend` and `note`. Reports where each stroke started and ended, and near misses |
| `fill` | Bucket fill at (x, y), bounded by the ink outlines, with `opacity`, an optional linear or radial `gradient`, `tolerance` and `gap_close` |
| `look` | The whole sheet at 1:1 with edge rulers; optional `grid`, or only some `layers` |
| `look_closer` | A magnified region, rulers in canvas coordinates |
| `measure` | Exact bounds, shapes (size, center, color) and row/column crossings of the marks in a region |
| `preview` | Strokes as a numbered ghost on a copy of the canvas, without drawing them |
| `sample_color` | Eyedropper |
| `undo` | Take back the last 1–10 marks |
| `clear_layer` | Wipe a layer (e.g. the sketch) |
| `set_paper` | Paper color |
| `finish` | Sign the piece with a title (and an optional statement). The first call may return review notes instead |

### Options

```
easel serve [options]     viewer + built-in runner
easel mcp [options]       MCP server over stdio (and the viewer)

  --port <n>            viewer port (default 4777; the next free one is used if taken)
  --host <addr>         interface to bind (default 127.0.0.1)
  --open                open the viewer (mcp: on the first tool call)
  --canvas <preset>     landscape 1024x768 | portrait 768x1024 | square 896x896
  --paper <color>       paper color (default #fbf8f1)
  --speed <x>           pen speed multiplier, 0 = instant (default 1)
  --max-marks <n>       marks per session (default 1500)
  --max-turns <n>       model turns per session, serve only (default 160)
  --model <id>          default model, serve only (default claude-opus-5-5):
                          claude-opus-5-5, claude-sonnet-5-5, …
                          antigravity:<name>   e.g. antigravity:auto
                          gemini-cli:<name>    e.g. gemini-cli:auto
                          gemini:<name>        e.g. gemini:gemini-4-hydrogen
                          ollama:<name>        e.g. ollama:qwen3-vl:8b
  --effort <level>      default effort, serve only (default high):
                          Claude and Antigravity: low | medium | high | xhigh | max
                          Gemini API: minimal | low | medium | high | xhigh
                          Ollama: off | on       Gemini CLI: default
  --ollama-url <url>    where Ollama listens (default $OLLAMA_HOST or http://127.0.0.1:11434)
  --ollama-context <n>  context size Easel asks Ollama for (default 16384)
  --image-format <f>    png | webp | jpeg for what the model sees (serve: webp, mcp: png)
  --no-glimpse          no glimpse image in draw/fill/undo results
  --no-live-ink         wait for each draw call to finish streaming before drawing
  --no-critique         skip the review before a drawing is signed
  --sessions-dir <dir>  where recordings go (default sessions/ in the Easel folder)
```

With `npm run serve`, put options after `--`: `npm run serve -- --canvas portrait --speed 2`.

### Recordings

Each session is saved in `sessions/<timestamp>-<slug>/`:
- `session.json`: the prompt, model, title and timing;
- `events.jsonl`: every viewer event with its time;
- `files/`: every image the model saw, and layer snapshots;
- `final.png`: the finished picture.

## Development

```
npm test            # vitest
npm run typecheck
npm run dev         # build the viewer and serve with --open
npm run build       # viewer (esbuild) and server (tsc) into dist/
```

```
src/shared/     runs in Node and the browser
  motion.ts       the hand: waypoints → timed pen samples
  svgpath.ts      SVG path data → waypoints, with corners marked
  raster.ts       dab brush engine with wet-stroke drying and paper grain
  brushes.ts      brush presets
  fill.ts         flood fill with gap closing and line-art tuck
  digits.ts       pixel font for ruler labels
  types.ts        marks, layers, blend modes and geometry helpers
  protocol.ts     viewer WebSocket messages
src/server/
  index.ts        command line and wiring
  studio.ts       the official canvas: layers, mark log, undo, pause/stop, nudges
  pen.ts          plays strokes on a real clock
  tools.ts        the tools, shared by the runner and MCP; validate.ts checks their input
  vision.ts       look / look_closer / glimpse / preview rendering
  measure.ts      the measure tool: shapes, bounds, crossings
  prompts.ts      the artist's briefing and the reviewer's
  runner.ts       the agent loop for every backend; live-ink.ts streams strokes early
  providers/      one module per model backend (see below)
  controls.ts     what the viewer's buttons do
  mcp.ts          MCP over stdio, and the local /mcp endpoint the CLI agents draw through
  http.ts         viewer + WebSocket hub
  recorder.ts     session recordings
src/viewer/     the live viewer
```

### Adding a model backend

Each backend is a `Provider` (`src/server/providers/common.ts`) in its own file, listed in `providers/index.ts`. The runner, the command line and the viewer's start form all work from that list, so a new backend needs no changes anywhere else. A provider says which model ids it owns, which effort levels it takes, which models to offer and what setup hint to show, and opens a session for each drawing. A session is one of two kinds:

- **turns** (Claude, Gemini API, Ollama): the runner sends the conversation, the provider streams one reply back, and the runner runs the tool calls, retries broken streams, and feeds live ink. The provider only speaks its API.
- **agent** (the Google AI Pro CLIs): the backend runs its own loop and calls Easel's tools through the local `/mcp` endpoint. The runner starts it with the request and wakes it again with each of your messages.

### Adding a brush

Add its name to `BRUSHES` in `src/shared/types.ts` and a preset to `BRUSH_PRESETS` in `src/shared/brushes.ts`, with the lines the model reads (`brief` for the briefing, `blurb` for the `draw` tool) and its defaults. The tool schema, the briefing and the viewer pick it up from there. A brush with a new kind of tip also needs a dab function in the `tips` table in `src/shared/raster.ts`.

# Easel

A harness that lets LLMs draw the way people do: one gesture at a time, looking at the work as it builds up, while you watch live in your browser.

The model never writes a program that draws for it. It holds one tool at a time and makes strokes by hand. Each stroke is a few waypoints, and Easel turns them into real pen motion that plays out in real time. Between strokes the model can step back and look at the canvas, lean in on details, fix mistakes, and listen to you.

```
npm install
npm run build
npm run serve          # open http://127.0.0.1:4777, pick Claude, Google AI Pro (CLIs), Gemini API, or Ollama, say what to draw
```

## How it works

**The hand.** A stroke is one of:
- 1–48 waypoints;
- an `ellipse` or `arc` gesture;
- a `path`: SVG path data with a single M, using L, H, V, C, S, Q, T, A or Z.

The motion model draws a smooth curve through every waypoint. Where the line turns more than ~55° the pen stops and changes direction. In a `path`, straight segments stay straight and every real corner is kept sharp, as SVG means them. Each movement accelerates and decelerates like a real arm. A small seeded tremor and natural pressure (tapered ends, lighter when fast) make the line look hand-drawn. The pen hovers between strokes, and you see it travel.

**The kit.** Nine tools, four layers:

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

Layers are stacked paint → lines → highlights → sketch; the sketch layer is shown faded. Use `blend` (`normal`, `multiply`, `screen`, `lighter`, or `clip` to paint strictly inside existing marks on a layer) and `taper` (`both`, `start`, `end`, `none`) to model form, shadows, and rim lights. `fill` floods an area bounded by the ink on the lines layer with optional `opacity` and linear/radial `gradient` support. It bridges small gaps in the outline and tucks the color under the lines, so there is no halo. When the drawing is complete, the model can clear the sketch layer.

**The eyes.**
- `look` returns the whole sheet at exactly canvas size, so an image pixel is a canvas pixel. Rulers on the edges are numbered every 128 px.
- `look_closer` magnifies a region up to 8×, with rulers still in canvas coordinates.
- Every `draw`, `fill` and `undo` result carries a small **glimpse** of the area it touched.

**Accuracy aids.** Reading exact positions off an image is the weakest part of drawing by eye, so the model doesn't have to guess:
- **`measure`** reports exact numbers about what's on the paper: where the marks are, the separate shapes (bounds, center, size, color), and where a horizontal row or vertical column crosses marks.
- **`preview`** takes the same input as `draw` and shows the strokes as a numbered magenta ghost on a copy of the canvas. Nothing is drawn and no marks are used.
- **Stroke ends.** Every `draw` result says where each stroke started and ended, and flags **near misses**: ends that stopped within a few pixels of other ink without touching. Those are the gaps that make fills leak.

**Review before signing.** The first time the artist calls `finish`, it gets review notes back instead of finishing:
- **In the built-in runner,** the same model looks at the canvas with fresh eyes, without the drawing's history, and lists up to six concrete problems with coordinates.
- **In MCP mode,** Easel asks the client's own model through MCP sampling, if the client supports it. Otherwise the artist is asked to review its own work.

The notes appear in the studio log. The artist fixes what it agrees with, then calls `finish` again. Turn this off with `--no-critique`.

**Live ink.** In the built-in runner, strokes start drawing while Claude is still writing the `draw` call. You see the first line while the model composes the last. If the finished call differs from what streamed in, or the turn fails, those strokes are taken back.

**You, watching.** You can do any of these at any time:
- **Nudge** the artist. The message arrives at the end of its next tool result, or starts a new turn if it is idle.
- **Pause** it. The pen freezes mid-stroke.
- **Stop** it.
- **Change the pen speed**, from ¼× to instant.
- **Download** the picture.

Every session is recorded and can be replayed as a timelapse.

### Keeping it hand-made

- **Built-in runner:** Claude's only tools are Easel's. It has no code execution and no shell.
- **Gesture limits on every call:**
  - at most 16 strokes per `draw`;
  - at most 48 waypoints per stroke;
  - coordinates must stay on the paper;
  - each session has a mark budget.
- **Real time:** the pen runs on a real clock and `draw` returns only after the strokes have played, so flooding the canvas gains nothing.
- **Read-only viewer:** the browser socket accepts only viewer controls. It binds to 127.0.0.1 and rejects other origins. In MCP mode the canvas changes only through MCP tool calls, and the instructions tell the client model to make every mark itself.

## Drawing with the built-in Claude runner

The runner needs Claude API credentials. Either:

```
ant auth login                 # browser sign-in to a Claude Console account, or
set ANTHROPIC_API_KEY=sk-...   # an API key (PowerShell: $env:ANTHROPIC_API_KEY="sk-...")
```

If you run this from Claude Code and it warns that its own `/login` is expiring or has ended, run `/login` first. Otherwise Claude Code can switch to the Console sign-in above without asking, which bills the Console organization.

Then `npm run serve` (add `-- --open` to launch the browser). In the viewer:
1. Write a prompt.
2. Choose the model (default `claude-opus-5-5`), effort (default `high`), paper size and paper color.
3. Press **Start drawing**.

Each request:
- streams with adaptive thinking, and summaries of the reasoning appear in the studio log;
- uses automatic prompt caching;
- enables Anthropic's server-side refusal fallback (`fallbacks: "default"`) on models that support it, so a refused turn can be retried on a fallback model.

## Drawing with Google AI Pro (no API key)

Google AI Pro subscriptions don't issue a Gemini API key for the raw REST endpoint, so Easel integrates with Google's official local CLIs over a local, bearer-protected Streamable HTTP MCP endpoint (`/mcp`). No private OAuth tokens are ever extracted or read.

### Option A: Antigravity CLI (`agy`)

1. Sign in with your Google AI Pro account:
   ```
   agy login
   ```
2. Run `npm run serve` (or pass `--model antigravity:auto`).
3. In the viewer, pick any model under **Google AI Pro (Antigravity CLI)** and choose the **Thinking** depth (`low`–`max`).

You can also run `agy` (or Antigravity App/IDE) directly in this repo — it picks up `.agents/plugins/easel/mcp_config.json` automatically.

### Option B: Gemini CLI (`@google/gemini-cli`)

1. Install and sign in with your Google account:
   ```
   npm install -g @google/gemini-cli
   gemini          # choose "Login with Google"
   ```
2. Run `npm run serve` (or pass `--model gemini-cli:auto`).
3. In the viewer, pick a model under **Google AI Pro (Gemini CLI)**.

You can also run `gemini` directly in this repo — it picks up `.gemini/settings.json` automatically.

## Drawing with Google Gemini (API key)

The built-in runner also supports Google Gemini models directly via the Gemini REST API (streaming thoughts, `thoughtSignature` multi-turn tool calling, and multimodal tool results).

1. Set an API key in your environment:
   ```
   set GEMINI_API_KEY=AIza...      # or GOOGLE_API_KEY (PowerShell: $env:GEMINI_API_KEY="AIza...")
   ```
2. Run `npm run serve` (or pass `--model gemini:gemini-4-hydrogen --effort high`).
3. In the viewer, pick any **Gemini** model (`gemini-4-hydrogen`, `gemini-4-neon`, `gemini-4-carbon`, `gemini-helium`, `gemini-3.8-flash`, `gemini-3.5-flash`, `gemini-3.1-pro`, or discovered models) and choose the **Thinking** depth (`minimal`, `low`, `medium`, `high`, `xhigh`).

## Drawing with local models (Ollama)

The built-in runner also drives models running in [Ollama](https://ollama.com). No API key is needed.

1. Start Ollama and pull a model that has both **vision** and **tool calling**. For example:
   ```
   ollama pull qwen3-vl:8b
   ```
2. Run `npm run serve` and open the viewer. Pulled models appear in the model list under **Ollama (local)**. A model without vision is marked "draws blind". A model without tool calling is listed but can't be chosen.
3. For local models the **Effort** control becomes **Thinking** (off/on), for models that can think.

To make a local model the default: `npm run serve -- --model ollama:qwen3-vl:8b`. If Ollama runs elsewhere, use `--ollama-url` (or `OLLAMA_HOST`).

How Easel adapts to local models:
- **Context size:** Easel uses Ollama's native `/api/chat` and asks for a 16k-token context. Ollama's own default, 4k, can't hold the instructions plus one look at the canvas. Change it with `--ollama-context`.
- **Images:** only the newest image is sent; earlier looks and glimpses become a short note. Reading images is the slowest part of a local turn, and this keeps each turn's work about the same size.
- **Long sessions:** when the conversation outgrows the context, the earliest turns are dropped in one step, and the model is told to `look` to see where it is.
- **Recovery:**
  - If the model stops without a tool call, it is told to carry on, twice at most before the session waits for you.
  - A reply that runs past 2,048 output tokens (usually a tool call that never closes) is dropped and the turn is asked again.
  - A reply Ollama can't parse is retried.
- **Visible mistakes:** a rejected tool call shows in the studio log with the reason, so you can see when a model is struggling.

**What to expect.** Drawing well takes a model that can read images and write long, nested tool inputs. Models of 7–9B and up are the practical floor. A 2B model was tried on a CPU-only laptop: Easel's tools reached it, but it produced dots and runaway tool calls rather than a drawing. A GPU helps a lot, because each turn re-reads the newest image.

### Claude Code on an Ollama model

To have Claude Code itself run on an Ollama model and draw through Easel's MCP server, start it from this folder with Ollama's launcher. Claude Code then picks up the `.mcp.json` here:

```
cd C:/Projects/Draw-Harness
ollama launch claude
```

Or set the variables yourself (PowerShell):

```
$env:ANTHROPIC_BASE_URL = "http://localhost:11434"
$env:ANTHROPIC_AUTH_TOKEN = "ollama"
$env:ANTHROPIC_API_KEY = ""
claude --model qwen3-vl:8b
```

Things to know:
- Claude Code's own instructions are long. Ollama suggests a context of 64k or more, set in Ollama's settings or with the `OLLAMA_CONTEXT_LENGTH` environment variable before Ollama starts.
- Choose a model with vision and tool calling, or it can't see what it draws.
- Claude Code's documentation says Anthropic doesn't support routing Claude Code to non-Claude models, so expect rough edges.

## Drawing from Claude Code, Claude Desktop or any MCP client

Easel is also an MCP server. In MCP mode no API key is needed; the client's own model does the drawing.

**Claude Code:** this repo ships a `.mcp.json`, so starting Claude Code in this folder offers the `easel` server. Elsewhere:

```
claude mcp add easel -- node C:/Projects/Draw-Harness/dist/server/index.js mcp --open
```

**Claude Desktop:** add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "easel": {
      "command": "node",
      "args": ["C:/Projects/Draw-Harness/dist/server/index.js", "mcp", "--open"]
    }
  }
}
```

Then ask: *"Use easel to draw a fox in the snow."* With `--open`, the viewer opens on the first tool call. The first tool result also tells the model the viewer URL. After `finish`, the next marking call starts a fresh sheet; the finished piece is saved.

## Tools

| Tool | What it does |
|---|---|
| `draw` | Pick up one tool and make 1–16 strokes (`points`, `ellipse`, `arc` or `path`, each with optional `pace` and `taper`) with optional `blend` (`normal`, `multiply`, `screen`, `lighter`, `clip`) and `note`. Reports where each stroke started and ended, and near misses |
| `fill` | Bucket fill at (x, y), bounded by the ink outlines, with `opacity`, optional linear/radial `gradient`, `tolerance`, and `gap_close` |
| `look` | The whole sheet at 1:1 with edge rulers; optional `grid`, or only some `layers` |
| `look_closer` | A magnified region, rulers in canvas coordinates |
| `measure` | Exact bounds, shapes (size, center, color) and row/column crossings of the marks in a region |
| `preview` | Strokes as a numbered ghost on a copy of the canvas, without drawing them |
| `sample_color` | Eyedropper |
| `undo` | Take back the last 1–10 marks |
| `clear_layer` | Wipe a layer (e.g. the sketch) |
| `set_paper` | Paper color |
| `finish` | Title (and an optional statement); ends the session. The first call may return review notes instead |

## Options

```
easel serve | mcp
  --port <n>            viewer port (default 4777; the next free one is used if taken)
  --open                open the viewer (mcp: on the first tool call)
  --canvas <preset>     landscape 1024x768 | portrait 768x1024 | square 896x896
  --paper <color>       paper color
  --speed <x>           pen speed multiplier, 0 = instant
  --max-marks <n>       marks per session (default 1500)
  --max-turns <n>       model turns per session, serve only (default 160)
  --model / --effort    runner defaults (claude-opus-5-5 / high); antigravity:<name> (low..max), gemini-cli:<name> (default), gemini:<name> (minimal..xhigh), or ollama:<name> (off|on)
  --ollama-url <url>    where Ollama listens (default $OLLAMA_HOST or http://127.0.0.1:11434)
  --ollama-context <n>  context size Easel asks Ollama for (default 16384)
  --image-format <f>    png | webp | jpeg for what the model sees (serve: webp, mcp: png)
  --no-glimpse          no glimpse image in draw/fill/undo results
  --no-critique         skip the review before a drawing is signed
  --no-live-ink         wait for each draw call to finish streaming before drawing
  --sessions-dir <dir>  where recordings go (default ./sessions)
```

All canvas presets stay within Claude's image limits, so full looks are never resized and coordinates read straight off the image.

## Recordings

Each session is saved in `sessions/<timestamp>-<slug>/`:
- `session.json`: the prompt, model, title and timing;
- `events.jsonl`: every viewer event with its time;
- `files/`: every image the model saw, and layer snapshots;
- `final.png`: the finished picture.

Open **Replays** in the viewer to watch any of them as a timelapse.

## Development

```
npm test            # vitest: motion, fill, tools/studio, live ink, Ollama trimming, paths/measure/preview/review
npm run typecheck
npm run dev         # build the viewer and serve with --open
```

```
src/shared/   runs in Node and the browser
  motion.ts     the hand: waypoints → timed pen samples
  svgpath.ts    SVG path data → waypoints, with corners marked
  raster.ts     dab brush engine with wet-stroke drying and paper grain
  brushes.ts    brush presets
  fill.ts       flood fill with gap closing and line-art tuck
  digits.ts     pixel font for ruler labels
  protocol.ts   viewer WebSocket messages
src/server/
  studio.ts     the official canvas: layers, mark log, undo, pause/stop, nudges
  pen.ts        plays strokes on a real clock
  vision.ts     look / look_closer / glimpse / preview rendering
  measure.ts    the measure tool: shapes, bounds, crossings
  tools.ts      the tools (shared by runner and MCP); validate.ts their input schemas
  runner.ts     agent loop for every backend; live-ink.ts streams strokes early
  providers/    one module per model backend, behind the Provider interface in common.ts
    claude.ts               Claude through the Anthropic API
    gemini.ts, gemini-api.ts  Google Gemini REST (SSE streaming, thought signatures, multimodal tools)
    ollama.ts, ollama-api.ts  Ollama discovery, native chat client, context trimming
    google-cli.ts, google-cli-api.ts  Antigravity CLI (`agy`) and Gemini CLI agents for Google AI Pro plans
    index.ts                the list of providers
  controls.ts   what the viewer's buttons do
  mcp.ts        MCP over stdio, and the local /mcp endpoint the CLI agents draw through
  http.ts       viewer + WebSocket hub
  recorder.ts   session recordings
src/viewer/    the live viewer
```

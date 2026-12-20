# Reference

## Tools

These are the tools the model draws with, in the built-in runner and over MCP alike.

| Tool | What it does |
|---|---|
| `draw` | Pick up one tool and make 1–16 strokes (`points`, `ellipse`, `arc` or `path`, each with optional `pace` and `taper`), with optional `color`, `size`, `opacity`, `layer`, `blend` and `note`. Reports where each stroke started and ended, and near misses |
| `fill` | Bucket fill at (x, y), bounded by the ink outlines, with `opacity`, an optional linear or radial `gradient`, `tolerance` and `gap_close` |
| `look` | The whole sheet at 1:1 with edge rulers; optional `grid`, or only some `layers` |
| `look_closer` | A magnified region, rulers in canvas coordinates |
| `look_reference` | View the reference image attached to this drawing, if one was provided |
| `measure` | Exact bounds, shapes (size, center, color) and row/column crossings of the marks in a region |
| `preview` | Strokes as a numbered ghost on a copy of the canvas, without drawing them |
| `sample_color` | Eyedropper |
| `undo` | Take back the last 1–10 marks |
| `clear_layer` | Wipe a layer (e.g. the sketch) |
| `set_paper` | Paper color |
| `finish` | Sign the piece with a title (and an optional statement). The first call may return review notes instead |

## Command-line options

```
easel serve [options]     the viewer and the built-in runner
easel mcp [options]       an MCP server over stdio (and the viewer)
```

With `npm run serve`, put options after `--`, e.g. `npm run serve -- --canvas portrait --speed 2`.

**The viewer and the sheet**

| Option | Default | |
|---|---|---|
| `--port <n>` | 4777 | the next free port is used if it's taken |
| `--host <addr>` | 127.0.0.1 | interface to bind |
| `--open` | off | open the viewer in your browser (MCP mode: on the first tool call) |
| `--canvas <preset>` | landscape | `landscape` 1024×768, `portrait` 768×1024 or `square` 896×896 |
| `--paper <color>` | #fbf8f1 | paper color |
| `--speed <x>` | 1 | pen speed multiplier; 0 is instant |
| `--sessions-dir <dir>` | sessions/ in the Easel folder | where recordings go |

**The model** (serve only)

| Option | Default | |
|---|---|---|
| `--model <id>` | claude-opus-5-5 | the model the start form picks first; see the formats below |
| `--effort <level>` | high | the effort or thinking level it picks first |
| `--max-turns <n>` | 160 | model turns per drawing |
| `--ollama-url <url>` | `$OLLAMA_HOST` or http://127.0.0.1:11434 | where Ollama listens |
| `--ollama-context <n>` | 16384 | context size Easel asks Ollama for, in tokens |

| Backend | Model id | Effort levels |
|---|---|---|
| Claude | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`, `claude-haiku-5-5` | `low` `medium` `high` `xhigh` `max` |
| Codex CLI | `codex-cli:<name>`, e.g. `codex-cli:auto` | `low` `medium` `high` `xhigh` `max` (by model) |
| Codex / OpenAI API | `codex:<name>`, e.g. `codex:gpt-5.4` | `low` `medium` `high` `xhigh` (or `default` on non-reasoning models) |
| Antigravity CLI | `antigravity:<name>`, e.g. `antigravity:auto` | `low` `medium` `high` `xhigh` `max` |
| Gemini CLI | `gemini-cli:<name>`, e.g. `gemini-cli:auto` | `default` |
| Gemini API | `gemini:<name>`, e.g. `gemini:gemini-4-hydrogen` | `minimal` `low` `medium` `high` `xhigh` |
| Ollama | `ollama:<name>`, e.g. `ollama:qwen3-vl:8b` | `off` `on` (thinking) |

**What the model gets**

| Option | Default | |
|---|---|---|
| `--max-marks <n>` | 1500 | marks allowed per drawing |
| `--image-format <f>` | webp (serve), png (mcp) | `png`, `webp` or `jpeg` for the images the model sees |
| `--no-glimpse` | | no glimpse image in `draw`, `fill` and `undo` results |
| `--no-live-ink` | | wait for each `draw` call to finish streaming before drawing |
| `--no-critique` | | skip the review before a drawing is signed |

## Recordings

Every drawing is saved in `sessions/<timestamp>-<slug>/`:

| File | Contents |
|---|---|
| `session.json` | the prompt, model, title and timing |
| `events.jsonl` | every viewer event, with its time |
| `files/` | every image the model saw, and layer snapshots |
| `final.png` | the finished picture |

Open **Replays** in the viewer to watch any of them as a timelapse.

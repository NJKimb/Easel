# How Easel works

## The hand

The model draws with strokes. Each stroke is one pen-down gesture, given as one of:
- **points:** 1–48 waypoints;
- an **ellipse** or **arc**;
- a **path:** SVG path data for one gesture (one M, then L, H, V, C, S, Q, T, A or Z).

Easel turns that into real pen motion:
- The pen draws a smooth curve through the waypoints. Where the line turns more than about 55°, it stops and changes direction, so a box is 5 points.
- In a path, straight segments stay straight and corners stay sharp.
- Each movement speeds up and slows down like a real arm.
- A little seeded tremor and natural pressure (tapered ends, lighter when fast) make the line look hand-drawn. The flat brush skips both, so its edges stay straight and its width constant.
- The pen hovers from one stroke to the next, and you see it travel.

## The kit

Ten tools, each with its own default layer:

| Tool | Character | Default layer |
|---|---|---|
| pencil | grainy graphite, pressure-sensitive | sketch |
| ink | crisp, swells with pressure, tapered ends | lines |
| marker | translucent and even; overlapping passes darken | paint |
| brush | smooth feathered paint brush, up to 240 px | paint |
| flat | opaque, hard-edged and square-ended; one straight stroke is a clean rectangle | paint |
| charcoal | rich toothy grain, pressure-sensitive darks | paint |
| pastel | broken dry-media bristle stroke | paint |
| rake | parallel multi-bristle strands (hair, fur, grass) | paint |
| smudge | blends and softens existing paint along the stroke | paint |
| eraser | removes marks | all layers |

**Layers** stack from the bottom up: paint, lines, highlights, then sketch, which is shown faded.

Strokes can also take:
- a **blend:** `normal`, `multiply` (shadows), `screen` or `lighter` (glow), or `clip` (paint only inside what is already on the layer);
- a **taper:** `both`, `start`, `end` or `none`.

**Fill** floods an area bounded by the ink on the lines layer, in a flat color or a linear or radial gradient, at any opacity. It bridges small gaps in the outline and tucks the color under the lines, so there is no halo.

## The eyes

- **`look`** shows the whole sheet at exactly canvas size, so an image pixel is a canvas pixel. Rulers on the edges are numbered every 128 px.
- **`look_closer`** magnifies a region up to 8×, with the rulers still in canvas coordinates.
- Every `draw`, `fill` and `undo` result comes with a small **glimpse** of the area it touched.

The canvas sizes all fit within Claude's image limits, so full looks are never shrunk and positions read straight off the image.

## Accuracy aids

Judging exact positions from an image is the hardest part of drawing by eye, so the model doesn't have to guess:
- **`measure`** gives exact numbers: where the marks are, the separate shapes with their bounds, center, size and color, and where a row or column crosses marks.
- **`preview`** shows planned strokes as a numbered magenta ghost on a copy of the canvas. Nothing is drawn.
- **Stroke ends.** Every `draw` result says where each stroke started and ended. It also flags **near misses**: ends that stopped a few pixels short of other ink. Those are the gaps that make fills leak.

## Review before signing

The first time the artist calls `finish`, it gets review notes instead of finishing:
- **Claude, Gemini API and Ollama:** the same model looks at the canvas with fresh eyes, without the drawing's history, and lists up to six concrete problems with coordinates.
- **MCP clients:** Easel asks the client's own model, if the client allows it (MCP sampling).
- **Everyone else, including the Google AI Pro CLIs:** the artist is shown the canvas and asked to review its own work.

The artist fixes what it agrees with and calls `finish` again. Turn this off with `--no-critique`.

## Live ink

Strokes start drawing before the model's turn is over:
- **With Claude,** each stroke goes onto the pen as soon as it is complete in the stream. You see the first line while the model is still writing the last.
- **With the Gemini API and Ollama,** a `draw` call starts as soon as it arrives.

If the finished call turns out different from what streamed in, or the turn fails, those strokes are taken back. Turn this off with `--no-live-ink`.

## Keeping it hand-made

- **Only Easel's tools.**
  - Claude, Gemini API and Ollama models get no tools but Easel's: no code, no shell.
  - The Google AI Pro CLIs are agents with tools of their own. Gemini CLI runs with its shell, file and web tools turned off. Antigravity's own tools stay on; its rules tell it to use only Easel's.
  - Codex CLI runs in a read-only sandbox with shell, file, app, browser, and image-generation features disabled. Because current Codex models call MCP tools through a JS `exec` runner (`code_mode_only`), Easel adds a rule instructing it to make one hand-crafted Easel call per `exec` without loops or generated coordinates (prompt-enforced only).
- **Gesture limits.** At most 16 strokes per `draw`, 48 waypoints per stroke, coordinates on the paper, and a mark budget per session.
- **Real time.** The pen runs on a real clock, and `draw` returns only after the strokes have played, so flooding the canvas gains nothing.
- **A read-only viewer.** The browser can only send viewer controls, never marks. The viewer binds to 127.0.0.1 and refuses other origins.

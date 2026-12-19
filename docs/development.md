# Development

```
npm test            # run the tests (vitest)
npm run typecheck
npm run dev         # build the viewer and serve with --open
npm run build       # build the viewer (esbuild) and the server (tsc) into dist/
```

## Where things are

```
src/shared/       runs in Node and in the browser
  motion.ts         the hand: waypoints → timed pen samples
  svgpath.ts        SVG path data → waypoints, with corners marked
  raster.ts         brush engine: dabs, wet strokes drying, paper grain
  brushes.ts        brush presets
  fill.ts           flood fill with gap closing and line-art tuck
  digits.ts         pixel font for ruler labels
  types.ts          marks, layers, blend modes and geometry helpers
  protocol.ts       messages between the server and the viewer

src/server/
  index.ts          command line and wiring
  studio.ts         the official canvas: layers, mark log, undo, pause/stop, nudges
  pen.ts            plays strokes on a real clock
  tools.ts          the tools, shared by the runner and MCP; validate.ts checks their input
  vision.ts         look, look_closer, glimpse and preview images
  measure.ts        the measure tool
  prompts.ts        the artist's briefing and the reviewer's
  runner.ts         the drawing loop for every backend; live-ink.ts streams strokes early
  providers/        one module per model backend
  controls.ts       what the viewer's buttons do
  mcp.ts            MCP over stdio, and the local /mcp endpoint the CLI agents draw through
  http.ts           serves the viewer and its WebSocket
  recorder.ts       session recordings

src/viewer/       the live viewer in the browser
```

## Adding a model backend

Each backend is a `Provider` in its own file in `src/server/providers/`, listed in `providers/index.ts`. The runner, the command line and the viewer's start form all work from that list, so nothing else needs to change.

A provider:
- says which model ids it owns (usually by a prefix such as `ollama:`);
- lists its effort levels and the models to offer;
- gives a setup hint when it isn't ready (no key, not installed);
- opens a session for each drawing.

A session is one of two kinds (see `providers/common.ts`):
- **turns**, like Claude, Gemini API and Ollama. The provider only speaks its API: it streams one reply back. The runner runs the tool calls, retries broken streams and feeds live ink.
- **agent**, like the Google AI Pro CLIs. The backend runs its own loop and calls Easel's tools through the local `/mcp` endpoint. The runner starts it with the request and wakes it again with each of your messages.

## Adding a brush

1. Add its name to `BRUSHES` in `src/shared/types.ts`.
2. Add a preset to `BRUSH_PRESETS` in `src/shared/brushes.ts`: the lines the model reads (`brief` for the briefing, `blurb` for the `draw` tool) and its defaults.

The tool schema, the briefing and the viewer pick it up from there. A brush with a new kind of tip also needs a dab function in the `tips` table in `src/shared/raster.ts`. The flat brush is the exception: it is laid down as continuous pieces (`addFlat`), not dabs, so it can stop exactly at its end points.

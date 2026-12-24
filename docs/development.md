# Development

```
npm test            # run the tests (vitest)
npm run typecheck
npm run build       # build the viewer (esbuild) and the server (tsc) into dist/
npm run site        # build the viewer and run the site; see hosting.md for what it needs
```

The site calls the models for real. The tests never do: they use scripted stand-ins (`test/runner.test.ts` has some to borrow).

## Where things are

```
src/shared/       runs in Node and in the browser
  motion.ts         the hand: waypoints → timed pen samples
  svgpath.ts        SVG path data → waypoints, with corners marked
  raster.ts         brush engine: dabs, wet strokes drying, paper grain
  pigment.ts        how soft and dry media, washes and smudges build up pigment and turn it into color
  stencil.ts        cuts the mask for `inside` along the ink, and packs it small
  brushes.ts        brush presets
  generations.ts    which brushes a recording was drawn with; first-brushes.ts keeps the first ones for old recordings
  fill.ts           flood fill with gap closing and line-art tuck
  digits.ts         pixel font for ruler labels
  types.ts          marks, layers, blend modes and geometry helpers
  protocol.ts       messages between the server and the viewer

src/server/
  index.ts          the front door: runs the command it is given
  options.ts        the command line: options, checks and the help text
  root.ts           the Easel folder and version
  studio.ts         the official canvas: layers, mark log, undo, pause/stop, nudges
  pen.ts            plays strokes on a real clock
  tools.ts          the tools, shared by the runner and MCP; validate.ts checks their input
  vision.ts         look, look_closer, glimpse and preview images, and the rulers
  seeing.ts         ways of looking (squint, values) and measuring tones and colors
  reference-sheet.ts  where the reference lies on the sheet
  compare.ts        the reference next to or over the canvas, and the differences in words
  contours.ts       main contours, and finding shapes that are out of place
  measure.ts        the measure tool
  prompts.ts        the artist's briefing and the reviewer's
  runner.ts         the drawing loop for the models the site runs; live-ink.ts streams strokes early
  providers/        one module per model backend
  controls.ts       what the viewer's buttons do
  mcp.ts            the tools over MCP, for the users' own tools
  http.ts           serves one studio's viewer, files and WebSocket
  recorder.ts       writes the recording of the drawing in progress
  archive.ts        finds, lists and erases recordings
  playback.ts       rebuilds a recorded drawing as it was at any moment
  timelapse.ts      a recording as a GIF; timelapses.ts makes them one at a time for the viewer
  gif.ts            GIF writer that stores only what changed in each frame
  ora.ts            layered OpenRaster files; zip.ts packs them

  site/             the website around it (docs/hosting.md)
    command.ts        easel site and easel reset-password
    site.ts           the front door: checks every request, signing in, the account
    rooms.ts          a studio, recorder and runner for each user
    guests.ts         the user's own Claude Code, Codex or agy, drawing over MCP
    accounts.ts       users, sign-ins and linked keys, in SQLite; vault.ts encrypts the keys
    links.ts          the services a user can link; limits.ts slows down guessing

src/viewer/       the viewer in the browser
  main.ts           the connection, the status line and the buttons; wires the rest together
  stage.ts          the sheet: layers, wet ink and the pen; pen-cursor.ts draws the tool you see
  view.ts           zooming, panning and following the pen
  viewbar.ts        the small bar under the sheet: layers, sound, zoom
  pen-sound.ts      what each tool sounds like, as plain functions; sound.ts plays it
  feed.ts           the studio log; composer.ts is the message box under it
  start-form.ts     the start form; suggestions.ts has its ideas and papers, last-settings.ts what it remembers
  shortcuts.ts      the keyboard, and the help made from the same table
  tab.ts            the tab's title and icon, the bell and notifications
  theme.ts          light and dark
  gallery.ts        the Drawings dialog; library.ts names, searches and sorts them, recordings.ts asks the server for them
  save.ts           the save dialog; video.ts films a timelapse in the browser
  replay.ts         a recording on the big stage, with the player under it
  compare.ts        two to four recordings side by side
  timeline.ts       a recording's events as something to look up by time; also the shortened pauses
  keyframes.ts      which layer copies to keep, and where to start from to reach a moment
  painter.ts        rebuilds the layers as they were at a moment
  playback.ts       shows a moment on a stage, and the clock that runs a replay
  scrubber.ts       the scrub bar, with one track per drawing
  login.ts          the website's sign-in page (login.html); account.ts is its account dialog
  css/              one file per part of the page
```

## Colors in the viewer

Every color in the viewer's stylesheets is a named variable in `src/viewer/css/base.css`, written once for day and once for night: `light-dark(day, night)`. Other files only use the names. `test/viewer-palette.test.ts` fails if a color turns up anywhere else, or if text and its background come too close to read comfortably (WCAG AA).

## Adding a model backend

Each backend is a `Provider` in its own file in `src/server/providers/`, listed in `providers/index.ts`. The runner and the viewer's start form work from that list. A service with keys of its own also needs an entry in `LINKABLE` there, in `ProviderId` in `src/shared/protocol.ts`, and in `src/server/site/links.ts`, which says how to check a key.

A provider:
- says which model ids it owns (usually by a prefix such as `gemini:`);
- lists its effort levels and the models to offer;
- gives a setup hint when there is no key;
- opens a session for each drawing.

A session (`TurnSession` in `providers/common.ts`) only speaks its API: it streams one reply back. The runner runs the tool calls, retries broken streams and feeds live ink. Keys come from a `KeySource`, which looks up the user's linked key each time. A provider never takes one from the server's environment.

Finding out which models there are can take seconds, so nobody waits for it. A viewer gets its `hello` at once, and a `choices` message later if the list changed. A provider that has to look uses a `Lookout` (see `common.ts`), and until it has looked, it offers the models it expects.

## Adding a brush

1. Add its name to `BRUSHES` in `src/shared/types.ts`.
2. Add a preset to `BRUSH_PRESETS` in `src/shared/brushes.ts`: the lines the model reads (`brief` for the briefing, `blurb` for the `draw` tool) and its defaults.

The tool schema, the briefing and the viewer pick it up from there. In the viewer it gets a plain brush for a cursor and a sound that suits its tip; give it its own in `pen-cursor.ts` and `pen-sound.ts` if it deserves one. A brush with a new kind of tip also needs a dab function in the `tips` table in `src/shared/raster.ts`. A brush with a `medium` presses pigment into a film instead of stamping the canvas; `src/shared/pigment.ts` turns that into paint, dry grain, a wash or a smear. Whatever it does must follow from the stroke's seed and samples alone, so that the server, the browser and replays all draw the same marks. The flat brush is the exception: it is laid down as continuous pieces (`addFlat`), not dabs, so it can stop exactly at its end points.

Changing how a brush that is in use draws changes every recording made with it. If the difference shows, keep the old version for them, as `src/shared/first-brushes.ts` does, and raise `BRUSH_GENERATION` in `src/shared/generations.ts`.

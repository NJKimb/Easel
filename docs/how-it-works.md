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
- With `ruler`, a stroke is drawn as along a ruler or template: straight segments between its points, true circles and curves, and even weight. The pen still moves in real time.
- The pen hovers from one stroke to the next, and you see it travel.

## The kit

Twelve tools, each with its own default layer:

| Tool | Character | Default layer |
|---|---|---|
| pencil | grainy graphite, pressure-sensitive | sketch |
| ink | crisp, swells with pressure, tapered ends | lines |
| marker | translucent and even; overlapping passes darken | paint |
| brush | smooth feathered paint brush, up to 240 px; the wider it is, the softer its edge | paint |
| watercolor | transparent wash with a darker rim and fine granulation; one stroke is one even wash, and a second one over it deepens the color | paint |
| flat | opaque, hard-edged and square-ended; one straight stroke is a clean rectangle | paint |
| charcoal | rich toothy grain, pressure-sensitive darks | paint |
| pastel | soft dry chalk that catches the paper's grain | paint |
| rake | parallel multi-bristle strands (hair, fur, grass) | paint |
| spatter | droplets flicked off a loaded brush, at most 120 a stroke (stars, snow, spray) | paint |
| smudge | blends and softens existing paint along the stroke | paint |
| eraser | removes marks, or lifts some color at low opacity | all layers |

**Layers** stack from the bottom up: paint, lines, highlights, then sketch, which is shown faded.

Strokes can also take:
- a **blend:** `normal`, `multiply` (shadows), `screen` or `lighter` (glow), or `clip` (paint only inside what is already on the layer);
- a **taper:** `both`, `start`, `end` or `none`. Left to itself, a stroke tapers at both ends, but not where it runs over the edge of the sheet.

**Masks.** A `draw` call can stay `inside` an inked shape: the artist gives a point in it, and paint lands only within the outline around that point, as if the rest of the sheet were covered with masking film. That way one broad, soft stroke can turn a form without spilling over its edge.
- The mask is cut once per call, from the ink on the lines layer. It ignores paint and closes small gaps in the outline.
- The result says how big the area is, where a gap was closed, and warns if the mask covers most of the sheet. If the point is on ink, or nothing closes off an area around it, nothing is drawn and the artist is told why.
- Strokes keep the mask they were drawn with. Undo and replays show them as they were, even if the outline has changed since.

**Fill** floods an area bounded by the ink on the lines layer, in a flat color or a linear or radial gradient through up to six colors, at any opacity. It normally stops where the color changes; with `tolerance` 128 only ink stops it, which suits a shape drawn over paint. It bridges small gaps in the outline and tucks the color under the lines, so there is no halo.

## The eyes

- **`look`** shows the whole sheet at exactly canvas size, so an image pixel is a canvas pixel. Rulers on the edges are numbered every 128 px.
- **`look_closer`** magnifies a region up to 8×, with the rulers still in canvas coordinates.
- Both can **look another way**, as artists do to see their own work afresh:
  - `mirror` flips the picture left-right, which shows up lopsided faces and leaning verticals. The ruler numbers run backwards with it, so they are still true canvas coordinates.
  - `squint` blurs it until only the big shapes are left.
  - `values` shows it in six grays, and says how much is light, middle and dark and where the lightest and darkest masses are.
- Every `draw`, `fill` and `undo` result comes with a small **glimpse** of the area it touched.

The canvas sizes all fit within Claude's image limits, so full looks are never shrunk and positions read straight off the image.

## Accuracy aids

Judging exact positions from an image is the hardest part of drawing by eye, so the model doesn't have to guess:
- **`measure`** gives exact numbers: where the marks are, the separate shapes with their bounds, center, size and color, and where a row or column crosses marks.
- **`preview`** shows planned strokes as a numbered magenta ghost on a copy of the canvas. Nothing is drawn.
- **Stroke ends.** Every `draw` result says where each stroke started and ended. It also flags **near misses**: ends that stopped a few pixels short of other ink. Those are the gaps that make fills leak.

## Working from a reference

When you attach a reference image, the artist can do more than glance at it:
- **`look_reference`** shows it fitted onto the sheet, with the same rulers as the canvas. A feature at (420, 180) in that view belongs at (420, 180) on the paper. It can lean in on a region, add a grid, and look in the mirror, squinting or at the values. `plain` shows the image as you gave it.
- **`compare`** puts the reference and the canvas side by side at the same scale. It also lists the biggest differences in words: areas that are too light, too dark or off in color (with the reference's color there), shapes that sit in the wrong place and by how much, and what isn't painted yet.
- **`compare` with `overlay`** shows the canvas with the reference's main contours over it as thin magenta lines.
- **`sample_color`** can read the reference's color at a spot on the sheet.

**How the reference is fitted.** By default all of it is on the sheet, as large as it goes, centered and never stretched. Spare paper around it is hatched in these views. The artist can choose `fill` instead: the reference covers the sheet and the overhang is cropped. All the tools above use the same fit.

**How misplaced shapes are found.** Easel slides the drawing's edges over the reference's, one area at a time, and reports a shift when neighbouring areas agree on it. That works from the pencil sketch on, for shapes up to about 90 px off. It is an estimate, good to a few pixels, and it says nothing when it isn't sure.

All of this is for the eye only. The contours and comparisons are drawn on copies, and nothing here can put a mark on the paper.

## Review before signing

The first time the artist calls `finish`, it gets review notes instead of finishing:
- **Claude, Gemini API and Ollama:** the same model looks at the canvas with fresh eyes, without the drawing's history, and lists up to six concrete problems with coordinates.
- **MCP clients:** Easel asks the client's own model, if the client allows it (MCP sampling).
- **Everyone else, including Claude Code and the other CLIs:** the artist is shown the canvas and asked to review its own work.

The review comes with measurements: how the tones are spread and, if there is a reference, the fitted reference and the list of differences from `compare`.

The artist fixes what it agrees with and calls `finish` again. Turn this off with `--no-critique`.

## Live ink

Strokes start drawing before the model's turn is over:
- **With Claude,** each stroke goes onto the pen as soon as it is complete in the stream. You see the first line while the model is still writing the last.
- **With the Gemini API and Ollama,** a `draw` call starts as soon as it arrives.

If the finished call turns out different from what streamed in, or the turn fails, those strokes are taken back. Turn this off with `--no-live-ink`.

## Watching

The viewer shows the pen as it moves. Everything you can change about that is for your eyes and ears only. The artist, the recording and the saved picture never notice.

- **A closer look.** Zoom in up to 6× with the wheel, a pinch or `+`, and drag to move around. **Follow the pen** keeps the pen in sight while you are close. A double-click brings back the whole sheet.
- **Layers.** Hide any layer to see what is under it, such as the sketch over the paint. The button says so while something is hidden.
- **Sound.** Off until you turn it on. There are no sound files: the browser makes the sound from the same pen data that draws the line. A faster pen sounds brighter, a harder press louder, and each tool has its own voice, from the scratch of a pencil to the hush of a wide brush. It is quiet while the pen rests, at instant speed, and while the tab is in the background. Replays sound the same way.
- **Light and dark.** The viewer follows your system until you choose. The sheet keeps its true color in both.
- **Being called back.** The tab's title and icon show how the drawing is going. If you like, a small bell rings or a notification appears when it is finished or the artist has a question, but only while you are in another tab.

## Recordings

Everything the viewer is shown is also written down: each stroke with its timing, each fill, each look, each thought. From that, Easel can rebuild a drawing as it was at any moment, with the same brushes that drew it. This is what replays, timelapses and layered files are made from.

- **Replay.** Playing and jumping both rebuild the layers from the recorded strokes, so any moment looks the same however you get there. The viewer keeps a limited number of layer copies along the way, so a jump only redraws the strokes since the nearest one. Each recording notes which generation of brushes drew it. Older brushes are kept for that, so an old drawing replays, exports and carries on as it was drawn, while new strokes use today's.
- **Timelapse.** The strokes set the pace. Each one plays as the hand drew it, only faster, and the long pauses while the model was thinking shrink to a beat. The last few seconds hold the finished picture.
- **Layered file.** An `.ora` file keeps the paper, paint, lines, highlights and sketch apart, with the sketch as faint as it is on screen.

## Carrying on with a drawing

A recorded drawing can go back on the easel, finished or not, with a new request such as "now make it night". It doesn't have to be the same model.
- The sheet comes back with its layers, so the artist can still paint under the lines or clear the sketch.
- The artist is told what the sheet was drawn for and starts by looking at it. It doesn't get the earlier conversation.
- If the drawing had a reference image, it is there again unless you attach another.
- The old marks are part of the paper now: `undo` only takes back new ones.
- The result is a new recording. The old one stays as it was.

## Keeping it hand-made

- **Only Easel's tools.**
  - Claude, Gemini API and Ollama models get no tools but Easel's: no code, no shell.
  - Claude Code runs with all of its own tools switched off. Easel checks the list it starts with and stops it if anything else is on it.
  - The Google AI Pro CLIs are agents with tools of their own. Gemini CLI runs with its shell, file and web tools turned off. Antigravity's own tools stay on; its rules tell it to use only Easel's.
  - Codex CLI runs in a read-only sandbox with shell, file, app, browser, and image-generation features disabled. Because current Codex models call MCP tools through a JS `exec` runner (`code_mode_only`), Easel adds a rule instructing it to make one hand-crafted Easel call per `exec` without loops or generated coordinates (prompt-enforced only).
- **Gesture limits.** At most 16 strokes per `draw`, 48 waypoints per stroke, coordinates on the paper, and a mark budget per session.
- **Real time.** The pen runs on a real clock, and `draw` returns only after the strokes have played, so flooding the canvas gains nothing.
- **A read-only viewer.** The browser can only send viewer controls, never marks. The viewer binds to 127.0.0.1 and refuses other origins.

# Reference

## Tools

These are the tools the model draws with, in the built-in runner and over MCP alike.

| Tool | What it does |
|---|---|
| `draw` | Pick up one tool and make 1–16 strokes (`points`, `ellipse`, `arc` or `path`, each with optional `pace`, `taper` and `ruler`), with optional `color`, `size`, `opacity`, `layer`, `blend`, `inside` (a mask: a point in the inked area to stay within) and `note`. Reports where each stroke started and ended, and near misses |
| `fill` | Bucket fill at (x, y), bounded by the ink outlines, with `opacity`, an optional linear or radial `gradient` (with up to four `via` colors), `tolerance` (128 = only ink stops it) and `gap_close` |
| `look` | The whole sheet at 1:1 with edge rulers; optional `grid`, only some `layers`, or `through` a `mirror`, a `squint` or as `values` |
| `look_closer` | A magnified region, rulers in canvas coordinates; optional `grid` and `through` |
| `look_reference` | The reference image fitted onto the sheet, with canvas rulers; optional `region`, `grid`, `through`, `fit` (`whole` or `fill`), or `plain` for the image as it was given |
| `compare` | The reference and the canvas side by side, or the reference's contours over the canvas (`overlay`), with a list of the biggest differences; optional `region`, `grid`, `through` and `fit` |
| `measure` | Exact bounds, shapes (size, center, color) and row/column crossings of the marks in a region |
| `preview` | Strokes as a numbered ghost on a copy of the canvas, without drawing them; with `inside`, what the mask covers is grayed out |
| `sample_color` | Eyedropper, for the canvas or (`from: "reference"`) the reference |
| `undo` | Take back the last 1–10 marks |
| `clear_layer` | Wipe a layer (e.g. the sketch) |
| `set_paper` | Paper color |
| `finish` | Sign the piece with a title (and an optional statement). The first call may return review notes instead |

## Command-line options

```
easel serve [options]                   the viewer and the built-in runner
easel mcp [options]                     an MCP server over stdio (and the viewer)
easel draw "<prompt>" [options]         draw without the viewer, with one model or several
easel sessions [options]                list the recordings
easel timelapse <id|latest> [options]   save a recording as an animated GIF
easel site [options]                    a website with accounts; see hosting.md
easel reset-password <email>            give a user of the website a new password
```

From the Easel folder, run them with npm and put the options after `--`, e.g. `npm run serve -- --canvas portrait --speed 2` or `npm run draw -- "a lighthouse at dusk"`. A mistake in the options is answered with one line, before anything starts.

**The viewer and the sheet**

| Option | Default | |
|---|---|---|
| `--port <n>` | 4777 | the next free port is used if it's taken |
| `--host <addr>` | 127.0.0.1 | interface to bind; see below before you change it |
| `--open` | off | open the viewer in your browser (MCP mode: on the first tool call) |
| `--canvas <preset>` | landscape | `landscape` 1024×768, `portrait` 768×1024 or `square` 896×896 |
| `--paper <color>` | #fbf8f1 | paper color |
| `--speed <x>` | 1 (draw: 0) | pen speed multiplier; 0 is instant |
| `--sessions-dir <dir>` | sessions/ in the Easel folder | where recordings go |

With `--host 0.0.0.0`, other devices on your network can open the viewer too. They need the link Easel prints when it starts, which has a key in it; put your computer's address in place of `127.0.0.1`. The key is new at each start unless you set one of 16 characters or more in `EASEL_ACCESS_KEY`. Whoever has the link can start drawings on your accounts, and it isn't encrypted on the way, so use this only on a network you trust. For anything more, there is [the website](hosting.md).

**The model** (serve and draw)

| Option | Default | |
|---|---|---|
| `--model <id>` | claude-opus-5-6 | the model the start form picks first, or the one `draw` uses; see the formats below |
| `--effort <level>` | high | the effort or thinking level it picks first |
| `--max-turns <n>` | 160 | model turns per drawing; for the CLIs, tool calls |
| `--ollama-url <url>` | `$OLLAMA_HOST` or http://127.0.0.1:11434 | where Ollama listens |
| `--ollama-context <n>` | 16384 | context size Easel asks Ollama for, in tokens |

| Backend | Model id | Effort levels |
|---|---|---|
| Claude (API) | `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-fable-5-2`, `claude-haiku-5-5`, `claude-opus-5-5`, `claude-sonnet-5-5` | `low` `medium` `high` `xhigh` `max` |
| Claude Code | `claude-code:<name>`: `auto`, `opus`, `sonnet`, `haiku`, `fable` or a full model name | `low` `medium` `high` `xhigh` `max` |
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

### Drawing from the command line

`easel draw` gives a prompt to one model, or the same prompt to several in turn, and prints how each did. It takes the options above, and:

| Option | |
|---|---|
| `--model <id>` | repeat it to compare models; each makes its own drawing, one after another |
| `--reference <image>` | a picture to draw from: a file, or an http(s) link |
| `--out <dir>` | also save each picture there as `<model>.png` |
| `--json` | print the results as JSON instead of a table |
| `--watch` | open the live viewer while it draws |

```
npm run draw -- "a fox in the snow" --model claude-opus-5-6 --model ollama:qwen3-vl:8b --out pictures
```

- Progress goes to stderr and the results to stdout. For JSON alone from npm, use `npm run --silent draw -- … --json`.
- Every drawing is recorded like any other.
- Ctrl+C stops and keeps what has been drawn.
- `--watch` needs the viewer built once: `npm run build:viewer`.

| Exit code | |
|---|---|
| 0 | every drawing was signed |
| 1 | at least one wasn't: it failed, or the model stopped before signing |
| 2 | a mistake on the command line |
| 130 | stopped with Ctrl+C |

### Recordings from the command line

`easel sessions` lists the recordings, newest first; `--json` prints everything known about them.

`easel timelapse <id>` saves one as a GIF and prints where. `latest` stands for the newest recording.

| Option | Default | |
|---|---|---|
| `--out <file.gif>` | `<id>.gif` in the current folder | where to save it |
| `--seconds <n>` | 12 | how long it runs, 3 to 60 |
| `--width <px>` | 640 | how wide it is, 160 to 1024; never wider than the sheet |

Both take `--sessions-dir`.

## The viewer

| Key | |
|---|---|
| `Space` or `P` | pause, and go on |
| `S` twice | stop the drawing |
| `[` and `]` | slower and faster pen |
| `T` or `/` | talk to the artist |
| `N` | new drawing |
| `R` | past drawings |
| `+`, `-` and `0` | closer, further away, the whole sheet |
| arrow keys | move around while zoomed in |
| `F` | follow the pen |
| `L` | layers |
| `M` | sound on or off |
| `D` | light or dark |
| `?` | this list |
| `Ctrl` `Enter` | start the drawing, from the start form |

Shortcuts rest while you are typing. A recording has a few keys of its own, listed under [Recordings](#recordings).

The browser remembers, on this device only:
- light or dark, if you chose one;
- the sound and its volume, the bell and notifications;
- the model, effort, paper and paper size of the last drawing you started. If Easel is started with another `--model`, `--canvas` or `--paper`, that is offered instead.

## Recordings

Every drawing is saved in `sessions/<timestamp>-<slug>/`:

| File | Contents |
|---|---|
| `session.json` | the prompt, model and title, the marks, turns, tokens and time it took, and what it carried on from |
| `events.jsonl` | every viewer event, with its time |
| `files/` | every image the model saw, the reference image, and layer snapshots |
| `final.png` | the picture, saved now and then while it is being drawn and once more at the end |
| `in-progress` | only while it is being drawn: which Easel is at it, so another one doesn't delete it |

Open **Drawings** in the viewer to watch any of them again, save it, compare it, or carry on with it. Search looks in titles, prompts and models. Recordings with nothing drawn are hidden until you ask for them.

**Replaying.** The scrub bar shows how busy the pen was. The marks under it are looks (amber), your messages (blue) and the signature (green); point at any moment to read the artist's note. Long pauses are cut short, so the replay's time is less than the drawing took; the log shows the real times.

| Key | While replaying |
|---|---|
| Space | play or pause |
| Left, Right | back or on by one mark; with Shift, by 5 seconds |
| Page Up, Page Down | on or back by 20 seconds, when the scrub bar has the focus |
| Home, End | the start, the finished picture |

**Saving.** **Save…** offers a timelapse of 10, 20 or 30 seconds as a video or a GIF, the finished picture (PNG) and its layers (ORA). The browser films the video as it plays, so it takes as long as it lasts and waits while its tab is hidden. It is an MP4 where the browser can make one, otherwise a WebM.

**Comparing.** Tick two to four drawings, or use **Compare with others of the same prompt**. **In step** lets them all start and finish together; **Same clock** runs each at the hand's own speed, so a quicker one is done sooner.

Recordings made with an earlier Easel lack some of the numbers in `session.json`; they replay and export all the same. Deleting a recording in the viewer moves it to `sessions/.trash/`. Move it back to undo that, or empty the folder yourself.

### Links

While Easel runs, these work in a browser or a script:

| Link | |
|---|---|
| `/api/canvas.png` | the canvas as it is now |
| `/api/canvas.ora` | the same, with its layers |
| `/api/sessions` | the recordings, as JSON |
| `/api/sessions/<id>/final.png` | a recording's picture; its other files work the same way |
| `/api/sessions/<id>/layers.ora` | the picture with its layers |
| `/api/sessions/<id>/timelapse.gif` | the timelapse; optional `?seconds=` (3 to 60) and `&width=` (160 to 1024) |

`DELETE /api/sessions/<id>` moves a recording to the trash. The drawing on the easel can't be deleted.

`.ora` files (OpenRaster) are made for paint programs that keep layers, such as Krita and GIMP.

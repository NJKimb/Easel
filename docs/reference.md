# Reference

## Tools

These are the tools the model draws with, whether the site runs it or a user's own tool does.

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

A tool that a user has connected also gets `start_drawing`, which puts up a fresh sheet and explains how to draw.

## Models

| Service | Effort levels |
|---|---|
| Claude | `low` `medium` `high` `xhigh` `max` |
| OpenAI | `low` `medium` `high` `xhigh`, depending on the model |
| Gemini | `minimal` `low` `medium` `high` `xhigh` |

The Claude models are a fixed list. For OpenAI and Gemini, the list shows the models that the user's key can use.

A drawing the site runs may take 160 model turns, and one by a user's own tool 500 calls. Both may make 1,500 marks.

## The command line

```
easel site [options]                              host the website
easel reset-password <email> [--data-dir <dir>]   give a user a new password
```

From the Easel folder, run them with npm and put the options after `--`, e.g. `npm run site -- --port 5000`. A mistake in the options is answered with one line, before anything starts.

| Option for `site` | Default | |
|---|---|---|
| `--public-url <url>` | `$EASEL_PUBLIC_URL`, or http://localhost:&lt;port&gt; | the address people type |
| `--port <n>` | `$PORT` or 4777 | port to listen on |
| `--host <addr>` | 127.0.0.1 | interface to bind; 0.0.0.0 in a container |
| `--data-dir <dir>` | `$EASEL_DATA_DIR`, or data/ in the Easel folder | where accounts and drawings go |
| `--open-signup` | on if `$EASEL_OPEN_SIGNUP` is 1, otherwise off | let anybody sign up, without an invite code |
| `--proxy-hops <n>` | `$EASEL_PROXY_HOPS`, or 0 | proxies in front that add an address to `X-Forwarded-For` |
| `--max-drawing <n>` | 8 | drawings in the making at once, over all users |
| `--max-recordings <n>` | 200 | drawings a user can keep |
| `--max-storage <MB>` | 2048 | disk space for the drawings of one user |

`EASEL_SECRET_KEY` and `EASEL_SIGNUP_CODE` are read from the environment only. [Hosting Easel](hosting.md) explains them.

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
- the model, effort, paper and paper size of the last drawing you started.

## Recordings

Every drawing is saved on the server, in its user's part of the data folder, as `<timestamp>-<slug>/`:

| File | Contents |
|---|---|
| `session.json` | the prompt, model and title, the marks, turns, tokens and time it took, and what it carried on from |
| `events.jsonl` | every viewer event, with its time |
| `files/` | every image the model saw, the reference image, and layer snapshots |
| `final.png` | the picture, saved now and then while it is being drawn and once more at the end |
| `in-progress` | an empty file, there only while it is being drawn |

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

Recordings made with an earlier Easel lack some of the numbers in `session.json`; they replay and export all the same. Deleting a recording erases it for good.

### Links

These work in a browser that is signed in, and show only the user's own drawings:

| Link | |
|---|---|
| `/api/canvas.png` | the canvas as it is now |
| `/api/canvas.ora` | the same, with its layers |
| `/api/sessions` | the recordings, as JSON |
| `/api/sessions/<id>/final.png` | a recording's picture; its other files work the same way |
| `/api/sessions/<id>/layers.ora` | the picture with its layers |
| `/api/sessions/<id>/timelapse.gif` | the timelapse; optional `?seconds=` (3 to 60) and `&width=` (160 to 1024) |

`DELETE /api/sessions/<id>` erases a recording. The drawing on the easel can't be deleted.

`.ora` files (OpenRaster) are made for paint programs that keep layers, such as Krita and GIMP.

# Easel

## Human Written Introduction
This is a harness meant to let LLMs draw in a similar way to how humans can. I made this mainly as a test to see the full capabilities of new LLMs, writing no code myself and using agents for all of the coding and design decisions. I have not reviewed any of the code so it is likely disorganized and difficult to read.

## Everything below this line including the docs is written by LLMs

**Watch an AI draw by hand, one stroke at a time.**

Easel gives a language model a pencil, pens, brushes and a sheet of paper, and lets you watch it draw live in your browser. The model never writes code that draws for it. It makes every stroke itself, steps back to look at the work, fixes mistakes, and listens when you speak up.

## Quick start

You need [Node.js](https://nodejs.org) 20 or later.

```
npm install
npm run build
npm run serve -- --open
```

The viewer opens at http://127.0.0.1:4777. Pick a model, say what to draw (optionally upload, paste, drop, or link a reference image), and press **Start drawing**.

## Choose a model

Each kind of model needs a little setup first:

| Model | What you need |
|---|---|
| **Claude Pro or Max** | [Claude Code](https://code.claude.com), signed in with `claude auth login`. No API key needed |
| **Claude API** | `ant auth login`, or an `ANTHROPIC_API_KEY` |
| **Codex (CLI)** | [Codex CLI](https://developers.openai.com/codex/cli) (`codex login`) — works with a ChatGPT plan |
| **Codex / OpenAI API** | an `OPENAI_API_KEY` |
| **Google AI Pro** | the Antigravity CLI (`agy login`) or the Gemini CLI, signed in. No API key needed |
| **Gemini API** | a `GEMINI_API_KEY` |
| **Local models** | [Ollama](https://ollama.com) and a model with vision and tool calling, e.g. `qwen3-vl:8b` |
| **Claude Code, Claude Desktop or any MCP client** | nothing extra: Easel is also an MCP server, and the client's own model draws |

Step-by-step setup for each is in **[Setting up a model](docs/models.md)**.

## While it draws

- **Talk to it.** The artist reads your message before its next move.
- **Pause**, **resume** or **stop** it, and set the pen's speed, all the way to instant.
- **Look around.** Zoom in, follow the pen up close, or show one layer at a time.
- **Listen.** Turn on the sound to hear pencil, ink and brush on the paper.
- **Save** the picture, or its layers for Krita or GIMP.

The log beside the canvas shows what the artist is doing and thinking as it works. The page follows your system's light or dark theme. Press `?` for the keyboard shortcuts.

## Afterwards

Every drawing is recorded, stroke by stroke. Open **Drawings** to:

- **Replay** one, and jump to any moment of it.
- **Compare** two to four side by side, for example the same prompt drawn by different models.
- **Carry on** with one: put it back on the easel and ask for more, even from another model.
- **Save** a timelapse as a video or a GIF, the picture, or its layers.

## From the command line

Give several models the same prompt, and get their pictures and a table of marks, turns, tokens and time:

```
npm run draw -- "a fox in the snow" --model claude-opus-5-6 --model ollama:qwen3-vl:8b --out pictures
```

`npm run sessions` lists the recordings, and `npm run timelapse -- latest` saves the newest one as a GIF. All the options are in the **[Reference](docs/reference.md#command-line-options)**.

## As a website

Easel can also run on a server, where people sign in, link their own Anthropic, OpenAI or Google API keys, and draw without installing anything. They can also connect the Claude Code, Codex or Antigravity CLI on their computer and draw on the plan they have. Each user has an easel and drawings of their own. See **[Hosting Easel](docs/hosting.md)**.

## How it draws

- **By hand.** Each stroke is a few waypoints. Easel turns them into real pen motion, with a slight tremor and natural pressure, and plays it out in real time.
- **With a real kit.** Twelve tools, from pencil, ink and marker to watercolor, charcoal, pastel and spatter, on four layers: paint, lines, highlights and a faded sketch layer. It can lay a ruler, and mask an outlined shape to paint boldly inside it.
- **By looking.** The model can step back to see the whole sheet, lean in on a detail, and measure exactly where its marks are. It also checks its work the way painters do: in a mirror, squinting, and in black and white.
- **From a reference.** Give it a picture and it sees it laid out on its own sheet, holds the two side by side, and hears where it is too light, off in color or out of place.
- **With a second opinion.** Before it signs, a fresh pair of eyes reviews the piece and the artist gets a chance to fix things.

Easel never draws for the model. The looking and measuring only help it see; every mark is a stroke it made.

More in **[How Easel works](docs/how-it-works.md)**.

## Learn more

- [Setting up a model](docs/models.md): Claude, Claude Code, Codex, Google AI Pro, Gemini API, Ollama and MCP clients
- [How Easel works](docs/how-it-works.md): the hand, the kit, the eyes, the review, and what keeps it hand-made
- [Hosting Easel](docs/hosting.md): running it as a website with accounts
- [Reference](docs/reference.md): the tools, command-line options and recordings
- [Development](docs/development.md): building, testing, the code layout, and adding a model or a brush

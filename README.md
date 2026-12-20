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
| **Claude** | `ant auth login`, or an `ANTHROPIC_API_KEY` |
| **Codex (CLI)** | [Codex CLI](https://developers.openai.com/codex/cli) (`codex login`) — works with a ChatGPT plan |
| **Codex / OpenAI API** | an `OPENAI_API_KEY` |
| **Google AI Pro** | the Antigravity CLI (`agy login`) or the Gemini CLI, signed in. No API key needed |
| **Gemini API** | a `GEMINI_API_KEY` |
| **Local models** | [Ollama](https://ollama.com) and a model with vision and tool calling, e.g. `qwen3-vl:8b` |
| **Claude Code, Claude Desktop or any MCP client** | nothing extra: Easel is also an MCP server, and the client's own model draws |

Step-by-step setup for each is in **[Setting up a model](docs/models.md)**.

## While it draws

- **Nudge** the artist with a message; it reads it before its next move.
- **Pause**, **resume** or **stop** it.
- **Speed up** the pen, all the way to instant.
- **Download** the picture.
- **Replay** any past drawing as a timelapse. Every session is recorded.

The log beside the canvas shows what the artist is doing and thinking as it works.

## How it draws

- **By hand.** Each stroke is a few waypoints. Easel turns them into real pen motion, with a slight tremor and natural pressure, and plays it out in real time.
- **With a real kit.** Ten tools, from pencil, ink and marker to brush, flat brush, charcoal, pastel, rake and smudge, on four layers: paint, lines, highlights and a faded sketch layer.
- **By looking.** The model can step back to see the whole sheet, lean in on a detail, and measure exactly where its marks are.
- **With a second opinion.** Before it signs, a fresh pair of eyes reviews the piece and the artist gets a chance to fix things.

More in **[How Easel works](docs/how-it-works.md)**.

## Learn more

- [Setting up a model](docs/models.md): Claude, Codex, Google AI Pro, Gemini API, Ollama and MCP clients
- [How Easel works](docs/how-it-works.md): the hand, the kit, the eyes, the review, and what keeps it hand-made
- [Reference](docs/reference.md): the tools, command-line options and recordings
- [Development](docs/development.md): building, testing, the code layout, and adding a model or a brush

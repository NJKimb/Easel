# Easel

## Human Written Introduction
This is a harness meant to let LLMs draw in a similar way to how humans can. I made this mainly as a test to see the full capabilities of new LLMs, writing no code myself and using agents for all of the coding and design decisions. I have not reviewed any of the code so it is likely disorganized and difficult to read.

## Everything below this line including the docs is written by LLMs

**Watch an AI draw by hand, one stroke at a time.**

Easel gives a language model a pencil, pens, brushes and a sheet of paper, and lets you watch it draw live in your browser. The model never writes code that draws for it. It makes every stroke itself, steps back to look at the work, fixes mistakes, and listens when you speak up.

## Quick start

Easel is a website you host. To try it on your own computer, you need [Node.js](https://nodejs.org) 22.13 or later.

```
npm install
npm run build
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

The last line prints a secret that encrypts the API keys people link. Keep it: the same data needs the same secret each time. Then set it, choose an invite code, and start the site:

```
# Windows (PowerShell)
$env:EASEL_SECRET_KEY = "<the secret>"
$env:EASEL_SIGNUP_CODE = "<an invite code>"
npm run site

# macOS and Linux
export EASEL_SECRET_KEY=<the secret>
export EASEL_SIGNUP_CODE=<an invite code>
npm run site
```

Open http://localhost:4777 (`localhost`, not `127.0.0.1`), sign up with the invite code, and link an API key or connect a tool of your own. Say what to draw (optionally upload, paste, drop, or link a reference image), and press **Start drawing**.

To put it on a server for other people, see **[Hosting Easel](docs/hosting.md)**.

## Who draws

Each user has an account, with an easel and drawings of their own. They choose what draws:

| | What the user needs |
|---|---|
| **Claude** | an Anthropic API key |
| **GPT and Codex models** | an OpenAI API key |
| **Gemini** | a Gemini API key |
| **Their own Claude Code, Codex, Antigravity CLI or another MCP client** | nothing extra: the tool runs on the user's computer, on the plan they use it with, and draws on the site |

Keys and tools are set up on the site, under **Account**.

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

## How it draws

- **By hand.** Each stroke is a few waypoints. Easel turns them into real pen motion, with a slight tremor and natural pressure, and plays it out in real time.
- **With a real kit.** Twelve tools, from pencil, ink and marker to watercolor, charcoal, pastel and spatter, on four layers: paint, lines, highlights and a faded sketch layer. It can lay a ruler, and mask an outlined shape to paint boldly inside it.
- **By looking.** The model can step back to see the whole sheet, lean in on a detail, and measure exactly where its marks are. It also checks its work the way painters do: in a mirror, squinting, and in black and white.
- **From a reference.** Give it a picture and it sees it laid out on its own sheet, holds the two side by side, and hears where it is too light, off in color or out of place.
- **With a second opinion.** Before it signs, a fresh pair of eyes reviews the piece and the artist gets a chance to fix things.

Easel never draws for the model. The looking and measuring only help it see; every mark is a stroke it made.

More in **[How Easel works](docs/how-it-works.md)**.

## Learn more

- [How Easel works](docs/how-it-works.md): the hand, the kit, the eyes, the review, and what keeps it hand-made
- [Hosting Easel](docs/hosting.md): running the site, what users can link, and keeping it safe
- [Reference](docs/reference.md): the tools, the models, the command line and the keyboard
- [Development](docs/development.md): building, testing, the code layout, and adding a model or a brush

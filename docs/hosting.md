# Hosting Easel

Easel is a website. People sign up, link API keys of their own or connect their own tools, and draw in the browser. No model runs on the server, and no user sees another's drawings.

## What users can link

| Service | What they paste |
|---|---|
| Anthropic | an API key from the Claude Console (`sk-ant-api…`) |
| OpenAI | an API key from the OpenAI Platform (`sk-…`) |
| Google | a Gemini API key from Google AI Studio |

Each service bills its API to the user who owns the key, separately from any Claude, ChatGPT or Google AI plan. Plans can't be linked:

- **Claude plans.** Anthropic [doesn't permit](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) other apps to offer Claude.ai login or to collect those credentials. Easel turns such a token away.
- **ChatGPT plans.** OpenAI's [plan usage](https://developers.openai.com/siwc/token-sharing-open-source) covers open-source and locally hosted apps. For remotely hosted ones it points to an interest form.

Check each provider's current terms before you open the site to the public.

## Drawing with one's own Claude Code, Codex or agy

Users can also draw on the plan they already have. Their tool runs on their own computer, signed in as usual, and connects to the site over MCP. Under **Account**, **Your own tools**, the site makes a connection token and shows what to type for each tool:

| Tool | Set up with |
|---|---|
| Claude Code | `claude mcp add --transport http --scope user easel "https://easel.example.com/mcp" --header "Authorization: Bearer <token>"` |
| Codex | in `~/.codex/config.toml`, a `[mcp_servers.easel]` table with `url`, `http_headers` and `tool_timeout_sec` |
| Antigravity CLI | `agy mcp add --type http -H "Authorization: Bearer <token>" easel https://easel.example.com/mcp` |

Then they ask the tool for a drawing, such as "draw a fox in the snow with Easel", and watch it on the site. Any other MCP client that speaks Streamable HTTP and can send a header works the same way.

- Drawings start from the tool, not from the site's **Start drawing** button. The site never starts anything on a user's computer, and never sees how the tool is signed in.
- `agy` asks before it uses a site's tools for the first time. When it runs without a person to ask (`agy -p`), allow them beforehand with the rule `mcp(easel/*)` in its settings.
- One drawing is on a user's easel at a time. **Stop**, **Pause** and messages on the site reach the tool at its next step.
- A user has one token. A new one replaces it, and changing the password removes it. The token only lets a tool draw on that user's easel: it can't sign in, or read keys or earlier drawings.
- Tools give up on a call that takes long, so after 35 seconds the pen finishes its strokes at once, also when the drawing was paused in the middle of them. The pause then holds from the next step.
- A drawing by a tool may take 500 calls.

## Try it on your own computer

You need Node.js 22.13 or later.

```
npm install
npm run build
export EASEL_SECRET_KEY=$(openssl rand -hex 32)
export EASEL_SIGNUP_CODE=$(openssl rand -hex 8)
npm run site
```

In PowerShell, set them with `$env:EASEL_SECRET_KEY = "…"` and `$env:EASEL_SIGNUP_CODE = "…"`. Without `openssl`, `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"` makes a secret.

Open http://localhost:4777 (`localhost`, not `127.0.0.1`), and sign up with the code. Keep the secret if you want to use the same data again.

## Put it on a server

It needs one server that keeps running, a disk that stays, and https in front. Hosts that only run short functions won't do: a drawing takes minutes, and viewers hold a WebSocket open. Run **one** copy only, because drawings in progress live in its memory.

The `Dockerfile` has everything in it. Set:

| Variable | |
|---|---|
| `EASEL_SECRET_KEY` | 32 random bytes, from `openssl rand -hex 32`. It encrypts the linked keys. Keep a copy somewhere safe, away from the data: Easel won't start on that data with another one |
| `EASEL_PUBLIC_URL` | the address people type, such as `https://easel.example.com` |
| `EASEL_SIGNUP_CODE` | the invite code new users must enter, long enough that nobody guesses it. To let anybody in, leave it out and set `EASEL_OPEN_SIGNUP` to `1` |
| `EASEL_PROXY_HOPS` | how many proxies in front add an address to `X-Forwarded-For`, usually 1. Easel counts wrong passwords by the visitor's address, and without this everybody shares the proxy's |

Mount the disk at `/data`, writable for user id 1000. `/healthz` answers `ok` for health checks. The server listens on `$PORT`, or 4777.

The proxy in front must pass on the `Host` header as it came, forward WebSockets on `/ws`, and send visitors who come over http to https. Caddy does all of that by itself; nginx has to be told. Don't let the port of Easel itself be reached from outside.

### On a server of your own

This suits any Linux server with [Docker](https://docs.docker.com/engine/install/) and a domain name. Start with 2 GB of memory. `compose.yaml` runs Easel together with [Caddy](https://caddyserver.com), which gets the https certificate by itself.

1. Point the domain at the server's address, and open ports 80 and 443.
2. Get the code onto the server, and in its folder make a file called `.env`:

   ```
   EASEL_DOMAIN=easel.example.com
   EASEL_SECRET_KEY=<what openssl rand -hex 32 prints>
   EASEL_SIGNUP_CODE=<an invite code, such as openssl rand -hex 8 prints>
   ```

   Then run `chmod 600 .env`, so that nobody else on the server can read the secret.

3. Run `docker compose up -d --build`, and open the domain in a browser.

To update, get the new code and run the same command again. A drawing in the making is stopped, and can be carried on from **Drawings**. For a forgotten password, run `docker compose exec easel node dist/server/index.js reset-password <email>`. The accounts and drawings are in the `easel` volume, which `docker compose down` keeps and `docker compose down -v` erases.

### Settings

All the options are in `easel --help`. By default at most 8 drawings are in the making at once, and a user can keep 200, which may take up 2048 MB together (`--max-storage`). An ordinary drawing takes a few MB. Easel doesn't watch the disk as a whole, so choose a limit that leaves room for all your users.

## Looking after it

- **A forgotten password.** Easel sends no email. Run `easel reset-password <email>` on the server (`node dist/server/index.js reset-password <email>` in the container) and pass on the password it prints.
- **Backups.** Everything is in the data folder: `easel.db` with the accounts, and `users/` with the drawings. Stop Easel while you copy it, and copy the whole folder: the newest changes to the accounts can be in `easel.db-wal`. Store the secret separately.
- **A lost secret.** The linked keys can't be opened again, but the accounts and drawings are fine. Stop Easel, run `sqlite3 easel.db "DELETE FROM links; DELETE FROM settings WHERE name = 'vault'"` in the data folder, and start it with a new secret. Everybody then links their keys again.
- **Deleting.** A drawing or an account that its user deletes is erased at once, not moved to a trash folder. Your backups still have it.

## How it keeps things safe

- Linked keys are encrypted with AES-256-GCM, each tied to its user and service. They are opened only to call that service, never sent back to a browser, and never written to a recording.
- A user's drawings use that user's keys only, never one from the server's environment.
- Passwords are stored as scrypt hashes, and sign-ins and connection tokens as hashes. A sign-in lasts 30 days, or until the user signs out or changes the password.
- Reference images have to be PNG, JPEG, WebP or GIF, and are opened one at a time, so nobody can take up all the memory with them.
- In a browser, changes are only accepted from the site's own pages. A user's own tools need the connection token, and repeated wrong passwords are held off.

Whoever runs the server can still read its memory and its secret, so users have to trust you with their keys. Suggest that they make a key just for Easel, with a spending limit.

#!/usr/bin/env node
// Easel: a harness where LLMs draw by hand while you watch.
//
//   easel serve       start the viewer and the built-in runner
//   easel mcp         run as an MCP server over stdio (and start the viewer)
//   easel draw        draw from a script, with one model or several
//   easel sessions    list the recordings
//   easel timelapse   save a recording as an animated GIF
//   easel site        host Easel as a website, where people sign in and link their own API keys
//
// This is only the front door: options.ts reads the command line and app.ts wires the
// pieces together.

import { checkViewerBuilt, explainAccess, log, openBrowser, serveStdio, startApp } from "./app.js";
import { checkModels, parseCommand, USAGE, UsageError, type ServeCommand } from "./options.js";
import { Providers } from "./providers/index.js";

/** A folder that isn't one or can't be written to, or an address this computer doesn't have: worth a line, not a stack trace. */
const SETUP_ERRORS = ["ENOTDIR", "ENOENT", "EACCES", "EPERM", "EROFS", "ENOSPC", "EADDRNOTAVAIL", "EADDRINUSE", "ENOTFOUND"];

try {
  process.exitCode = await main();
} catch (err) {
  const { code, message } = err as NodeJS.ErrnoException;
  if (!(err instanceof UsageError) && !(code && SETUP_ERRORS.includes(code))) throw err;
  process.stderr.write(`easel: ${message}\n`);
  process.exitCode = 2;
}

async function main(): Promise<number> {
  const cmd = parseCommand(process.argv.slice(2));
  switch (cmd.command) {
    case "help":
      process.stdout.write(USAGE);
      return 0;
    case "draw":
      return (await import("./draw-command.js")).runDrawCommand(cmd);
    case "sessions":
      return (await import("./recordings-command.js")).runSessionsCommand(cmd);
    case "timelapse":
      return (await import("./recordings-command.js")).runTimelapseCommand(cmd);
    case "site":
      return (await import("./site/command.js")).runSiteCommand(cmd);
    case "reset-password":
      return (await import("./site/command.js")).runResetPasswordCommand(cmd);
    default:
      return serve(cmd);
  }
}

/** `serve` and `mcp`: keep going until told to stop. */
async function serve({ command, app: opts, open }: ServeCommand): Promise<number> {
  const providers = command === "serve" ? new Providers(opts.backends) : undefined;
  if (providers) checkModels(providers, [opts.model], opts.effort);
  checkViewerBuilt();
  const app = await startApp({ ...opts, providers });
  log(`viewer: ${app.openUrl}`);
  explainAccess(opts, app);

  let stop!: () => void;
  const stopped = new Promise<void>((r) => (stop = r));
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) process.on(signal, stop);

  if (command === "mcp") {
    await serveStdio(app, opts.sheet, open ? () => openBrowser(app.openUrl) : undefined);
    log("MCP server ready on stdio");
    process.stdin.on("end", stop);
    process.stdin.on("close", stop);
  } else {
    if (open) openBrowser(app.openUrl);
    log(`open ${app.openUrl} and give the artist something to draw`);
  }

  await stopped;
  await app.close();
  process.exit(0);
}

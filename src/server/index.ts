#!/usr/bin/env node
// Easel: a website where LLMs draw by hand while you watch.
//
//   easel site             host it: people sign in and link their own API keys
//   easel reset-password   give a user a new password
//
// This is only the front door: options.ts reads the command line and site/ does the rest.

import { parseCommand, USAGE, UsageError } from "./options.js";
import { runResetPasswordCommand, runSiteCommand } from "./site/command.js";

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
    case "site":
      return runSiteCommand(cmd);
    case "reset-password":
      return runResetPasswordCommand(cmd);
  }
}

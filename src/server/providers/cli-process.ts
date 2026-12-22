// Running somebody else's command-line agent: the parts Claude Code, Codex and the Google CLIs
// share. Starting it in a folder of its own, reading its output line by line, keeping what it
// said when it failed, and making sure that it, and everything it started, is gone when the
// person presses stop or Easel closes.

import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** How much of what a CLI prints to stderr is kept. The end of it: that is where the reason is. */
const STDERR_KEPT = 4096;
/** No honest line is longer than this; one that is gets dropped instead of filling the memory. */
const LONGEST_LINE = 32 * 1024 * 1024;
/** How long a CLI gets to leave politely before it is killed outright (macOS and Linux). */
const POLITE_MS = 1500;
/** How long to wait for its output to end once it has exited or been killed. */
const LAST_WORDS_MS = 3000;

const windows = process.platform === "win32";

// ---- what is still around, to be cleared away when Easel closes ----------------------------

const running = new Set<ChildProcess>();
const workspaces = new Set<string>();

process.once("exit", () => {
  for (const child of running) killTree(child, true);
  for (const dir of workspaces) removeFolder(dir);
});

/** A new, empty, private folder for a CLI to work in. It goes away when Easel closes. */
export function makeWorkspace(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `easel-${name}-`));
  workspaces.add(dir);
  return dir;
}

/** Clear a workspace away before that. */
export function removeWorkspace(dir: string): void {
  workspaces.delete(dir);
  removeFolder(dir);
}

function removeFolder(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows won't remove a folder something still has open
  }
}

// ---- starting one ----------------------------------------------------------------------------

/** What an argument may hold when it goes through a shell: nothing a shell would act on. */
const SHELL_SAFE = /^[\w@+=:,./\\~[\]-]+$/;

/**
 * npm installs its commands on Windows as .cmd files, which only a shell can start. The shell
 * gets one line with plain words in it; anything that would need quoting is refused.
 */
function commandLine(command: string, args: string[], shell: boolean): { file: string; args: string[] } {
  if (!shell) return { file: command, args };
  const odd = args.find((a) => !SHELL_SAFE.test(a));
  if (odd !== undefined) throw new Error(`"${odd}" can't be passed to ${command} safely.`);
  return { file: [command, ...args].join(" "), args: [] };
}

// ---- a full run ------------------------------------------------------------------------------

export interface CliRun {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** run it through the shell, which npm's .cmd shims need on Windows; the arguments must be shell-safe */
  shell?: boolean;
  /** what to write to its stdin */
  input?: string;
  /** aborting kills it, and makes the run throw an AbortError */
  signal: AbortSignal;
  onLine(line: string): void;
}

/** Run a CLI until it exits. Throws if it can't be started, or if it is stopped. */
export function runCli(run: CliRun): Promise<{ exitCode: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (run.signal.aborted) return reject(aborted());
    const shell = run.shell ?? false;
    const { file, args } = commandLine(run.command, run.args, shell);
    const child = spawn(file, args, {
      cwd: run.cwd,
      env: run.env,
      shell,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      // its own process group, so the whole group can be told to stop
      detached: !windows,
    });
    running.add(child);

    let stderr = "";
    let failure: Error | null = null;
    let ended = false;
    let timer: NodeJS.Timeout | undefined;
    const end = (exitCode: number | null) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      running.delete(child);
      run.signal.removeEventListener("abort", stop);
      lines.end();
      if (run.signal.aborted) reject(aborted());
      else if (failure) reject(failure);
      else resolve({ exitCode, stderr: stderr.trim() });
    };
    // something it started may hold on to its output after it is gone; don't wait for that forever
    const endSoon = () => {
      timer ??= setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        end(child.exitCode);
      }, LAST_WORDS_MS);
    };
    const stop = () => {
      killTree(child);
      endSoon();
    };
    const lines = lineSplitter((line) => {
      try {
        run.onLine(line);
      } catch (err) {
        failure ??= err as Error;
        stop();
      }
    });

    run.signal.addEventListener("abort", stop, { once: true });
    child.stdout.setEncoding("utf8").on("data", lines.push);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_KEPT);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      failure ??= err.code === "ENOENT" ? new Error(`"${run.command}" isn't installed, or isn't on the PATH.`) : err;
      if (child.pid === undefined) end(null);
    });
    child.on("exit", endSoon);
    child.on("close", end);
    child.stdin.on("error", () => {}); // it may leave without reading everything
    child.stdin.end(run.input ?? "");
  });
}

function aborted(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/** Cuts streamed text into lines. Call end() for what is left when the stream is over. */
export function lineSplitter(onLine: (line: string) => void): { push(chunk: string): void; end(): void } {
  let rest = "";
  let dropping = false;
  return {
    push(chunk) {
      let from = 0;
      let i: number;
      while ((i = chunk.indexOf("\n", from)) >= 0) {
        const line = rest + chunk.slice(from, i);
        rest = "";
        from = i + 1;
        if (!dropping && line.trim()) onLine(line);
        dropping = false;
      }
      if (dropping) return;
      rest += chunk.slice(from);
      if (rest.length > LONGEST_LINE) {
        rest = "";
        dropping = true;
      }
    },
    end() {
      if (rest.trim()) onLine(rest);
      rest = "";
    },
  };
}

/** Stop a CLI and everything it started. `now` is for when Easel is closing and can't wait. */
function killTree(child: ChildProcess, now = false): void {
  const { pid } = child;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (windows) {
    const args = ["/pid", String(pid), "/T", "/F"];
    if (now) spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
    else spawn("taskkill", args, { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
    return;
  }
  const tell = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal); // the group it leads
    } catch {
      child.kill(signal);
    }
  };
  tell(now ? "SIGKILL" : "SIGTERM");
  if (!now) setTimeout(() => running.has(child) && tell("SIGKILL"), POLITE_MS).unref();
}

// ---- a quick question ------------------------------------------------------------------------

export interface CliAnswer {
  ok: boolean;
  stdout: string;
  /** there is no such command */
  missing: boolean;
  /** it was still busy when the time was up, so it exists, but nothing else is known */
  timedOut: boolean;
}

/** Ask a CLI something quick, such as its version. Never throws. */
export function askCli(command: string, args: string[], opts: { timeout: number; shell?: boolean; env?: NodeJS.ProcessEnv }): Promise<CliAnswer> {
  return new Promise((resolve) => {
    const shell = opts.shell ?? false;
    const line = commandLine(command, args, shell);
    const child = execFile(line.file, line.args, { shell, env: opts.env, windowsHide: true }, (err, stdout) => {
      clearTimeout(timer);
      resolve({ ok: !err, stdout: String(stdout ?? ""), missing: (err as NodeJS.ErrnoException | null)?.code === "ENOENT", timedOut: false });
    });
    const timer = setTimeout(() => {
      if (windows) killTree(child);
      else child.kill("SIGKILL");
      resolve({ ok: false, stdout: "", missing: false, timedOut: true });
    }, opts.timeout);
    child.stdin?.end();
  });
}

// `easel draw`: give a prompt to one model, or to several one after another, from a script.
//
// Every drawing is an ordinary one, with its own recording to replay later. What is going on
// goes to stderr; the results go to stdout, as a table or as JSON. The hub runs too, because
// the agent backends (Codex CLI, the Google CLIs) reach the tools through it, and so the
// drawing can be watched.

import { copyFile, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { FeedKind, TokenUsage } from "../shared/protocol.js";
import { checkViewerBuilt, openBrowser, startApp, type App } from "./app.js";
import { beginDrawing } from "./controls.js";
import { checkModels, UsageError, type DrawCommand } from "./options.js";
import { Providers } from "./providers/index.js";
import { fetchReferenceUrl, MAX_REF_BYTES, normalizeReferenceImage } from "./reference.js";
import { count, duration, plain, table } from "./terminal.js";
import type { VisionImage } from "./vision.js";

export interface DrawResult {
  /** the recording */
  id: string;
  model: string;
  effort: string;
  /** finished: signed by the artist. unfinished: it stopped before signing. stopped: by a person. */
  status: "finished" | "unfinished" | "stopped" | "failed";
  /** why it wasn't finished, if anything said so */
  problem: string | null;
  title: string | null;
  marks: number;
  turns: number;
  tokens: TokenUsage;
  seconds: number;
  /** the picture, or null if nothing was drawn */
  file: string | null;
}

const REFUSAL = "This Easel was started by `easel draw`: its drawings come from the command line, not from here.";
/** Say something at least this often, so a slow model doesn't look like a hung one. */
const HEARTBEAT_MS = 30_000;

export async function runDrawCommand(cmd: DrawCommand): Promise<number> {
  const providers = cmd.app.providers ?? new Providers(cmd.app.backends);
  checkModels(providers, cmd.models, cmd.effort);
  const reference = cmd.reference === undefined ? null : await loadReference(cmd.reference);
  if (cmd.out !== undefined) {
    await mkdir(cmd.out, { recursive: true }).catch((err: Error) => {
      throw new UsageError(`--out "${cmd.out}" can't be used: ${plain(err.message)}`);
    });
  }

  const app = await startApp({ ...cmd.app, providers, startRefusal: REFUSAL });
  const interrupt = catchInterrupts(app);
  const results: DrawResult[] = [];
  try {
    await app.runner!.refreshModels().catch(() => undefined); // each backend explains itself when it is asked to draw
    say(`Watch at ${app.openUrl}`);
    if (cmd.watch) {
      checkViewerBuilt();
      openBrowser(app.openUrl);
    }
    const names = new Set<string>();
    for (const [i, model] of cmd.models.entries()) {
      if (interrupt.pressed) break;
      results.push(await drawOne(app, cmd, model, reference, `[${i + 1}/${cmd.models.length}]`, names, interrupt));
    }
  } finally {
    await app.close();
    interrupt.release();
  }

  process.stdout.write(cmd.json ? JSON.stringify(results, null, 2) + "\n" : resultTable(results));
  if (interrupt.pressed) return 130;
  return results.every((r) => r.status === "finished") ? 0 : 1;
}

async function drawOne(
  app: App,
  cmd: DrawCommand,
  asked: string | undefined,
  reference: VisionImage | null,
  place: string,
  names: Set<string>,
  interrupt: Interrupt,
): Promise<DrawResult> {
  const { studio, recorder } = app;
  const runner = app.runner!;
  const { model, effort } = runner.resolve(asked, cmd.effort);
  say(`${place} ${plain(model)} (${plain(effort)}): ${plain(cmd.prompt)}`);
  const progress = reportProgress(app);
  let crash: string | null = null;
  const began = performance.now();
  try {
    beginDrawing({ studio, recorder, runner }, { prompt: cmd.prompt, model, effort, reference, sheet: cmd.app.sheet });
    await runner.settled();
  } catch (err) {
    crash = (err as Error).message;
  } finally {
    progress.stop();
  }
  const seconds = Math.round((performance.now() - began) / 100) / 10;

  const id = recorder.current?.id ?? studio.status.sessionId ?? "";
  recorder.end(); // saves the picture as it stands
  const { state, title, turn, tokens } = studio.status;
  const marks = studio.marks.length;
  const status = crash !== null ? "failed" : state === "done" ? "finished" : interrupt.pressed || studio.stopped ? "stopped" : state === "error" || !marks ? "failed" : "unfinished";
  const problem = status === "finished" || status === "stopped" ? null : (crash ?? whyItStopped(app));

  let file = marks ? recorder.sessionFile(id, "final.png") : null;
  if (file && cmd.out !== undefined) {
    const copy = join(cmd.out, `${fileName(model, names)}.png`);
    await copyFile(file, copy).then(
      () => (file = copy),
      (err: Error) => say(`  Could not save ${copy}: ${plain(err.message)}. The picture is still in ${file}`),
    );
  }
  const what = { finished: `Signed "${plain(title ?? "")}"`, unfinished: "Stopped before signing", stopped: "Stopped", failed: "Failed" }[status];
  say(`  ${what}: ${marks} marks, ${turn} turns, ${duration(seconds * 1000)}${problem ? `. ${plain(problem, 400)}` : ""}`);
  return { id, model, effort, status, problem, title, marks, turns: turn, tokens, seconds, file };
}

/** Why a drawing ended unsigned: the last problem in the log, or whatever the model said instead of drawing on. */
function whyItStopped({ studio }: App): string {
  const last = studio.feed.findLast((f) => f.kind === "error" || f.kind === "system");
  if (last?.kind === "error") return forScripts(last.text);
  const words = studio.feed.findLast((f) => f.kind === "say");
  return `It stopped without calling finish${words ? `. Its last words: "${plain(words.text, 200)}"` : ""}`;
}

/** The log speaks to somebody at the viewer, who could send the artist a message. Nobody is there now. */
const forScripts = (text: string) => text.replace(/ Send a message to .*$/s, "");

function resultTable(results: readonly DrawResult[]): string {
  if (!results.length) return "";
  const rows = results.map((r) => [
    r.model,
    r.status,
    plain(r.title ?? "", 40),
    String(r.marks),
    String(r.turns),
    count(r.tokens.input + r.tokens.cacheRead + r.tokens.cacheWrite),
    count(r.tokens.output),
    duration(r.seconds * 1000),
    r.file ?? "",
  ]);
  return table(["model", "result", "title", "marks", "turns", "tokens in", "out", "time", "file"], rows, ["marks", "turns", "tokens in", "out", "time"]);
}

/** A file name for a model's picture: ollama:qwen3-vl:8b → ollama-qwen3-vl-8b. A model asked twice gets -2. */
export function fileName(model: string, taken: Set<string>): string {
  const base = model.replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "drawing";
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base}-${n}`;
  taken.add(name.toLowerCase());
  return name;
}

async function loadReference(where: string): Promise<VisionImage> {
  try {
    if (/^https?:\/\//i.test(where)) return (await fetchReferenceUrl(where)).image;
    const { size } = await stat(where);
    if (size > MAX_REF_BYTES) throw new Error(`it is larger than ${MAX_REF_BYTES / (1024 * 1024)} MB`);
    return (await normalizeReferenceImage(await readFile(where), where)).image;
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    throw new UsageError(`--reference "${plain(where)}" can't be used: ${code === "ENOENT" ? "there is no such file" : plain(message, 200)}`);
  }
}

// ---------------------------------------------------------------------- on stderr

const say = (line: string) => void process.stderr.write(`${line}\n`);

/** Which entries of the studio log are worth a line. What the model thinks and says streams in pieces, so it isn't. */
const TOLD: readonly FeedKind[] = ["note", "look", "nudge", "review", "system", "error"];

function reportProgress({ studio }: App): { stop(): void } {
  let spoke = performance.now();
  const began = spoke;
  const tell = (text: string) => {
    spoke = performance.now();
    say(`  turn ${String(studio.status.turn).padEnd(3)} ${String(studio.marks.length).padStart(4)} marks  ${text}`);
  };
  const off = studio.on((e) => {
    if (e.type === "feed" && TOLD.includes(e.item.kind)) tell(`${e.item.kind === "error" ? "problem: " : e.item.kind === "review" ? "review: " : ""}${plain(forScripts(e.item.text), 140)}`);
  });
  const timer = setInterval(() => {
    if (performance.now() - spoke >= HEARTBEAT_MS) tell(`still ${studio.status.state} (${duration(performance.now() - began)})`);
  }, 1000);
  return {
    stop: () => {
      off();
      clearInterval(timer);
    },
  };
}

// ---------------------------------------------------------------------- Ctrl+C

interface Interrupt {
  readonly pressed: boolean;
  release(): void;
}

/** The first Ctrl+C stops the drawing and keeps what is there. A second one leaves at once. */
function catchInterrupts({ studio, runner }: App): Interrupt {
  let pressed = false;
  const signals = ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const;
  const onSignal = () => {
    if (pressed) process.exit(130);
    pressed = true;
    say("Stopping. What has been drawn is kept.");
    studio.stop();
    runner?.halt();
  };
  for (const s of signals) process.on(s, onSignal);
  return {
    get pressed() {
      return pressed;
    },
    release: () => {
      for (const s of signals) process.off(s, onSignal);
    },
  };
}

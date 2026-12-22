// `easel sessions` and `easel timelapse`: looking through the recordings without the viewer.
// Results go to stdout, everything else to stderr, so both are easy to use from a script.

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Archive } from "./archive.js";
import { UsageError, type SessionsCommand, type TimelapseCommand } from "./options.js";
import { readRecording } from "./playback.js";
import { count, duration, plain, table } from "./terminal.js";
import { NothingDrawnError, renderTimelapse, TIMELAPSE_LIMITS, timelapseProblem } from "./timelapse.js";

export async function runSessionsCommand(cmd: SessionsCommand): Promise<number> {
  const sessions = new Archive(cmd.sessionsDir).list();
  if (cmd.json) {
    process.stdout.write(JSON.stringify(sessions, null, 2) + "\n");
    return 0;
  }
  if (!sessions.length) {
    process.stderr.write(`No recordings in ${cmd.sessionsDir}\n`);
    return 0;
  }
  const rows = sessions.map((m) => [
    m.id,
    plain(m.model ?? "", 40),
    String(m.marks ?? 0),
    m.elapsedMs === undefined ? "" : duration(m.elapsedMs),
    m.finishedAt ? "signed" : "",
    plain(m.title ?? m.prompt ?? "", 60),
  ]);
  process.stdout.write(table(["id", "model", "marks", "time", "", "title"], rows, ["marks", "time"]));
  return 0;
}

export async function runTimelapseCommand(cmd: TimelapseCommand): Promise<number> {
  const { seconds = TIMELAPSE_LIMITS.seconds.default, width = TIMELAPSE_LIMITS.width.default } = cmd;
  const problem = timelapseProblem({ seconds, width });
  if (problem) throw new UsageError(`--${problem}`);

  const archive = new Archive(cmd.sessionsDir);
  const id = cmd.id === "latest" ? archive.list()[0]?.id : cmd.id;
  const recording = id ? await readRecording(archive, id) : null;
  if (!id || !recording) {
    throw new UsageError(cmd.id === "latest" ? `there are no recordings in ${cmd.sessionsDir}` : `there is no recording "${plain(cmd.id)}"; \`easel sessions\` lists them`);
  }
  const { title, prompt } = recording.meta;
  process.stderr.write(`Making a ${seconds} second timelapse of ${plain(title ?? prompt ?? id)}…\n`);
  if (recording.skipped) process.stderr.write(`Skipped ${count(recording.skipped)} lines of the recording that could not be read.\n`);

  const file = cmd.out ?? resolve(`${id}.gif`);
  try {
    const gif = await renderTimelapse(recording, { seconds, width });
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, gif);
  } catch (err) {
    if (!(err instanceof NothingDrawnError) && !(err as NodeJS.ErrnoException).code) throw err;
    process.stderr.write(`easel: ${(err as Error).message}\n`);
    return 1;
  }
  process.stdout.write(`${file}\n`);
  return 0;
}

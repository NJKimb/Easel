// Talking to the server about recordings.

import type { SessionMeta } from "../shared/protocol.js";
import { parseEvents, Timeline } from "./timeline.js";

const url = (m: SessionMeta, rest: string) => `/api/sessions/${encodeURIComponent(m.id)}/${rest}`;

export const pictureUrl = (m: SessionMeta) => url(m, "final.png");
export const layersUrl = (m: SessionMeta) => url(m, "layers.ora");
export const gifUrl = (m: SessionMeta, seconds: number, width: number) => url(m, `timelapse.gif?seconds=${seconds}&width=${width}`);

export async function listRecordings(): Promise<SessionMeta[]> {
  const res = await fetch("/api/sessions");
  if (!res.ok) throw new Error(`The server answered ${res.status}.`);
  return (await res.json()) as SessionMeta[];
}

/** Everything that happened in a recording. Empty if its events are gone. */
export async function loadTimeline(m: SessionMeta): Promise<Timeline> {
  const res = await fetch(url(m, "events.jsonl"));
  if (!res.ok && res.status !== 404) throw new Error(`The server answered ${res.status}.`);
  return new Timeline(m, res.ok ? parseEvents(await res.text()) : []);
}

/** Move a recording to the trash folder. Throws with the server's reason if it won't. */
export async function discard(m: SessionMeta): Promise<void> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(m.id)}`, { method: "DELETE" });
  if (!res.ok) throw new Error(await problem(res));
}

/** Why a request was refused: the server's own words if it gave any. */
export async function problem(res: Response): Promise<string> {
  const text = await res.text().catch(() => "");
  try {
    const { error } = JSON.parse(text) as { error?: unknown };
    if (typeof error === "string" && error) return error;
  } catch {
    /* not JSON */
  }
  return res.status === 404 ? "This server can't do that yet, or the recording is gone." : `The server answered ${res.status}.`;
}

/** Hand a file to the person. */
export function download(href: string, name: string): void {
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  a.click();
}

export function downloadBlob(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob);
  download(href, name);
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

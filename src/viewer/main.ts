// The live viewer: the connection to the server, the status line and the controls. The
// sheet itself is drawn by stage.ts, the log by feed.ts, the start form by start-form.ts
// and recordings by replay.ts.

import type { ClientMsg, ServerMsg, Status } from "../shared/protocol.js";
import { SPEEDS } from "../shared/protocol.js";
import { LAYERS } from "../shared/types.js";
import { $, el } from "./dom.js";
import { Feed } from "./feed.js";
import { initReplays, isReplaying } from "./replay.js";
import { Stage } from "./stage.js";
import { initStartForm, setupStartForm, startReplied, startSettled } from "./start-form.js";


const STATE_TEXT: Record<Status["state"], string> = {
  idle: "Ready",
  thinking: "Thinking",
  drawing: "Drawing",
  looking: "Looking",
  waiting: "Waiting for you",
  paused: "Paused",
  done: "Finished",
  stopped: "Stopped",
  error: "Error",
};

const stage = new Stage({ area: $("stage-area"), frame: $("stage-frame"), sheet: $("stage") });
const feed = new Feed($("feed"));
let ws: WebSocket | null = null;
let mode: "runner" | "mcp" = "runner";
let status: Status | null = null;
let speed = 1;
let sawHello = false;
let socketReady = false;

function send(msg: ClientMsg): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect(): void {
  socketReady = false;
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.onmessage = (ev) => {
    if (isReplaying()) return;
    handle(JSON.parse(ev.data) as ServerMsg);
  };
  ws.onclose = () => {
    socketReady = false;
    startSettled();
    if (!isReplaying()) setStatusText("Disconnected — retrying…", "error");
    setTimeout(connect, 1200);
  };
}

/** Show an event, live or recorded. */
function handle(msg: ServerMsg): void {
  stage.apply(msg);
  switch (msg.type) {
    case "hello":
      sawHello = true;
      socketReady = true;
      mode = msg.mode;
      $("mode").textContent = msg.mode === "mcp" ? "MCP" : "Built-in runner";
      stage.setup(msg.canvas);
      for (const l of LAYERS) stage.setLayerImage(l, msg.layers[l] ?? null);
      stage.pen = { ...msg.pen };
      feed.clear();
      for (const f of msg.feed) feed.add(f);
      if (msg.active) {
        stage.begin(msg.active.id, msg.active.style);
        stage.addSamples(msg.active.id, msg.active.samples);
      }
      setSpeed(msg.speed, false);
      setupStartForm(msg);
      setStatus(msg.status);
      $("titlecard").classList.add("hidden");
      break;
    case "stroke_begin":
      feed.tintNote(msg.style.brush === "eraser" ? "#f3b7c3" : msg.style.color);
      break;
    case "fill_tap":
      feed.tintNote(msg.color);
      break;
    case "feed":
      feed.add(msg.item);
      break;
    case "start_reply":
      startReplied(msg);
      break;
    case "feed_append":
      feed.append(msg.id, msg.text);
      break;
    case "status":
      setStatus(msg.status);
      break;
    case "speed":
      setSpeed(msg.speed, false);
      break;
    case "finished":
      showTitle(msg.title, msg.statement);
      break;
  }
}

function setStatus(s: Status): void {
  status = s;
  setStatusText(STATE_TEXT[s.state], s.state);
  const k = (n: number) => (n >= 10000 ? `${Math.round(n / 1000)}k` : String(n));
  const counters: HTMLElement[] = [];
  /** e.g. counter("turn ", 3, "/160"): the numbers stand out */
  const counter = (...parts: (string | number | [string])[]) => {
    const span = el("span");
    span.append(...parts.map((p) => (typeof p === "string" ? p : el("b", "", String(p)))));
    counters.push(span);
  };
  if (mode === "runner" && s.turn) counter("turn ", s.turn, `/${s.maxTurns}`);
  if (mode === "mcp" && s.turn) counter(s.turn, " tool calls");
  counter(s.marks, " marks");
  if (s.tokens.input || s.tokens.output) {
    counter([k(s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite)], " in · ", [k(s.tokens.output)], " out");
    if (s.tokens.cacheRead) counter([k(s.tokens.cacheRead)], " cached");
  }
  if (s.model) counter(s.model);
  $("counters").replaceChildren(...counters);

  const busy = ["thinking", "drawing", "looking"].includes(s.state);
  const pauseBtn = $<HTMLButtonElement>("pause");
  const canResume = s.state === "paused" || s.state === "stopped";
  pauseBtn.textContent = canResume ? "Resume" : "Pause";
  pauseBtn.disabled = !(busy || canResume || s.state === "waiting");
  $<HTMLButtonElement>("stop").disabled = !(busy || s.state === "paused" || s.state === "waiting");
  if (mode === "runner") {
    const idle = ["idle", "done", "stopped", "error", "waiting"].includes(s.state);
    const form = $("start");
    if (s.state === "idle" && !s.sessionId) form.classList.remove("hidden");
    $("new-btn").classList.toggle("hidden", !form.classList.contains("hidden") || !idle);
  }
}

function setStatusText(text: string, state: string): void {
  $("status").dataset.state = state;
  $("status-text").textContent = text;
}

function showTitle(title: string, statement: string | null): void {
  const card = $("titlecard");
  card.replaceChildren(el("div", "t", title), ...(statement ? [el("div", "s", statement)] : []));
  card.classList.remove("hidden");
}

$("titlecard").addEventListener("click", () => $("titlecard").classList.add("hidden"));

// ---- controls

function setSpeed(s: number, tell: boolean): void {
  speed = s;
  for (const b of $("speed").querySelectorAll("button")) b.classList.toggle("on", Number(b.dataset.speed) === s);
  if (tell && !isReplaying()) send({ type: "speed", speed: s });
}

function buildSpeedControl(): void {
  const seg = $("speed");
  for (const s of SPEEDS) {
    const b = document.createElement("button");
    b.type = "button";
    b.dataset.speed = String(s);
    b.textContent = s === 0 ? "Instant" : s === 0.25 ? "¼×" : s === 0.5 ? "½×" : `${s}×`;
    b.title = s === 0 ? "Draw instantly" : `Pen speed ${s}×`;
    b.addEventListener("click", () => setSpeed(s, true));
    seg.append(b);
  }
}

$("nudge").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>("nudge-text");
  const text = input.value.trim();
  if (!text || isReplaying()) return;
  send({ type: "nudge", text });
  input.value = "";
});

$("pause").addEventListener("click", () => {
  const canResume = status?.state === "paused" || status?.state === "stopped";
  send({ type: "control", action: canResume ? "resume" : "pause" });
});

$("stop").addEventListener("click", () => send({ type: "control", action: "stop" }));

$("download").addEventListener("click", (e) => {
  if (!isReplaying()) return;
  e.preventDefault();
  const a = document.createElement("a");
  a.href = stage.snapshot().toDataURL("image/png");
  a.download = "easel-replay.png";
  a.click();
});

$("lightbox").addEventListener("click", () => ($("lightbox") as HTMLDialogElement).close());

// ---- go

initStartForm({
  send,
  blocked: () => {
    if (isReplaying()) return "Exit replay mode before starting a new drawing.";
    if (ws?.readyState !== WebSocket.OPEN || !socketReady) return "Connecting to the Easel server… wait a moment and try again.";
    return null;
  },
});
initReplays({
  stage,
  feed,
  handle,
  speed: () => speed,
  setStatusText,
  // a fresh connection brings a full snapshot of the live canvas
  backToLive: () => ws?.close(),
});
buildSpeedControl();
stage.setup(stage.spec);
connect();
setTimeout(() => {
  if (!sawHello) setStatusText("Waiting for the Easel server…", "waiting");
}, 1500);

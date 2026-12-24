// The live viewer: the connection to the server, the status line and the controls. The
// sheet itself is drawn by stage.ts, the log by feed.ts, the start form by start-form.ts
// and recordings by replay.ts. What only changes the person's own view (zoom, layers, sound,
// day and night, the keyboard) lives in view.ts, viewbar.ts, sound.ts, theme.ts and shortcuts.ts.

import type { ClientMsg, FeedItem, ServerMsg, Status } from "../shared/protocol.js";
import { SPEEDS } from "../shared/protocol.js";
import { LAYERS } from "../shared/types.js";
import { checkSignedIn, initAccount, showAccount } from "./account.js";
import { Composer } from "./composer.js";
import { $, clock, el } from "./dom.js";
import { Feed } from "./feed.js";
import { initGallery } from "./gallery.js";
import { popover } from "./popover.js";
import { initReplays, isReplaying } from "./replay.js";
import { Guard, initShortcuts } from "./shortcuts.js";
import { Sound } from "./sound.js";
import { Stage } from "./stage.js";
import * as startForm from "./start-form.js";
import { showTab, TabNews, type TabState } from "./tab.js";
import { initTheme, toggleTheme } from "./theme.js";
import { Viewport } from "./view.js";
import { initLayers, initSound, initZoom } from "./viewbar.js";

const STATE_TEXT: Record<Status["state"], string> = {
  idle: "Ready",
  thinking: "Thinking",
  drawing: "Drawing",
  looking: "Looking",
  waiting: "Waiting for you",
  paused: "Paused",
  done: "Finished",
  stopped: "Stopped",
  error: "Something went wrong",
};

const BUSY: readonly Status["state"][] = ["thinking", "drawing", "looking"];

const stage = new Stage({ area: $("stage-area"), frame: $("stage-frame"), sheet: $("stage") });
const feed = new Feed($("feed"));
let ws: WebSocket | null = null;
let mode: "runner" | "mcp" = "runner";
/** a hosted Easel starts drawings itself, also after one by the person's own tool */
let hosted = false;
let status: Status | null = null;
let speed = 1;
/** a hello has arrived on the connection that is open now */
let connected = false;

function send(msg: ClientMsg): boolean {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

let retry = 0;

function connect(): void {
  clearTimeout(retry); // there is one connection, or one on its way
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data) as ServerMsg;
    if (isReplaying()) overhear(msg);
    else handle(msg);
  };
  ws.onclose = () => {
    // the first attempts may simply be early: the server is still starting
    const lost = connected;
    connected = false;
    void checkSignedIn();
    startForm.connectionLost();
    if (!isReplaying()) {
      if (lost) announce("The connection to Easel was lost.");
      if (lost || status) setStatusText("Connection lost, trying again…", "offline");
      else setStatusText("Waiting for the Easel server…", "connecting");
      showControls();
    }
    retry = window.setTimeout(connect, 1200);
  };
}

/** Start over with a fresh connection: its hello is a full picture of the live drawing. */
function reconnect(): void {
  if (ws) ws.onclose = ws.onmessage = null;
  ws?.close();
  connected = false;
  startForm.connectionLost(true);
  setStatusText("Connecting…", "connecting");
  connect();
}

/** the last the live drawing was heard to be doing during a replay */
let overheard: Status | null = null;

/** A live event that comes in during a replay: there is nothing to show, but the person may be waiting for it. */
function overhear(msg: ServerMsg): void {
  if (msg.type === "start_reply") startForm.startReplied(msg);
  else if (msg.type === "hello") {
    mode = msg.mode; // who draws now, which decides what is news
    hosted = msg.hosted === true;
    showAccount(hosted);
    overheard = msg.status;
  } else if (msg.type === "finished") tellFinished(msg);
  else if (msg.type === "status") {
    const before = overheard ?? status;
    overheard = msg.status;
    tellState(before, msg.status);
  }
}

const tellFinished = (msg: Extract<ServerMsg, { type: "finished" }>) => news.tell(`“${msg.title}” is finished`, msg.statement ?? "Come and have a look.");

/** Call the person back when the artist needs them. */
function tellState(before: Status | null, s: Status): void {
  if (!before || before.state === s.state) return;
  if (s.state === "error") news.tell("The drawing ran into a problem", "The log says what happened.");
  if (s.state === "waiting" && mode === "runner") news.tell("The artist is waiting for you", "It has a question, or wants to know how to go on.");
}

/** Show a live event. */
function handle(msg: ServerMsg): void {
  stage.apply(msg);
  switch (msg.type) {
    case "hello":
      hello(msg);
      break;
    case "choices":
      startForm.updateChoices(msg.runner);
      break;
    case "feed":
      feed.add(msg.item);
      narrate(msg.item);
      break;
    case "start_reply":
      startForm.startReplied(msg);
      break;
    case "feed_append":
      feed.append(msg.id, msg.text);
      if (saying?.id === msg.id) saying.text += msg.text;
      break;
    case "status":
      setStatus(msg.status);
      break;
    case "speed":
      setSpeed(msg.speed, false);
      break;
    case "finished":
      showTitle(msg.title, msg.statement);
      tellFinished(msg);
      break;
  }
}

/** Everything about the drawing as it is right now: on connecting, and when a new one begins. */
function hello(msg: Extract<ServerMsg, { type: "hello" }>): void {
  const another = status?.sessionId !== msg.status.sessionId;
  connected = true;
  mode = msg.mode;
  hosted = msg.hosted === true;
  showAccount(hosted);
  $("mode").textContent = hosted ? "" : msg.mode === "mcp" ? "MCP" : "Built-in runner";
  $("mode").title = msg.mode === "mcp" ? "Your MCP client is the artist" : "Easel runs the model you pick";
  if (another) viewport.fit();
  stage.setup(msg.canvas);
  for (const l of LAYERS) stage.setLayerImage(l, msg.layers[l] ?? null);
  stage.pen = { ...msg.pen };
  stage.penOut = msg.status.marks > 0 && msg.status.state !== "done";
  feed.clear();
  saying = null;
  for (const f of msg.feed) feed.add(f);
  if (!BUSY.includes(msg.status.state)) feed.settle();
  // the stroke under way may be masked: its mask was sent before we came in
  if (msg.stencil) stage.apply({ type: "stencil", ...msg.stencil });
  if (msg.active) {
    stage.begin(msg.active.id, msg.active.style);
    stage.addSamples(msg.active.id, msg.active.samples);
  }
  setSpeed(msg.speed, false);
  // a drawing that has ended took as long as its last line in the log says
  const ended = ["idle", "done", "stopped", "error"].includes(msg.status.state);
  began = msg.status.sessionId || msg.feed.length ? performance.now() - (ended ? (msg.feed.at(-1)?.at ?? 0) : (msg.elapsed ?? 0)) : null;
  frozen = null;
  // the log has the title on the first line, and what the artist says about it below
  const signed = msg.feed.findLast((f) => f.kind === "finish")?.text.split("\n");
  showTitle(msg.status.state === "done" ? msg.status.title : null, signed?.slice(1).join("\n") || null, false);
  startForm.setupStartForm(msg);
  setStatus(msg.status);
}

// ---------------------------------------------------------------- the state of things

/** Compact numbers for the header. */
const k = (n: number) => (n >= 10000 ? `${Math.round(n / 1000)}k` : String(n));

/** The numbers in the header, of the live drawing or of a replay (`by`: how it was made). */
function showCounters(s: Status, by: string): void {
  const counters: HTMLElement[] = [];
  /** e.g. counter("turns", "turn ", 3, "/160"): the numbers stand out, and small screens drop kinds one by one */
  const counter = (kind: string, ...parts: (string | number | [string])[]) => {
    const span = el("span", kind);
    span.append(...parts.map((p) => (typeof p === "string" ? p : el("b", "", String(p)))));
    counters.push(span);
    return span;
  };
  if (by === "runner" && s.turn) counter("turns", "turn ", s.turn, `/${s.maxTurns}`);
  if (by === "mcp" && s.turn) counter("turns", s.turn, s.turn === 1 ? " tool call" : " tool calls");
  if (s.marks || s.sessionId) counter("marks", s.marks, s.marks === 1 ? " mark" : " marks");
  if (s.tokens.input || s.tokens.output) {
    const read = s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite;
    const tokens = counter("tokens", [k(read)], " in · ", [k(s.tokens.output)], " out");
    tokens.title = `Tokens: ${read.toLocaleString("en-US")} in, of which ${s.tokens.cacheRead.toLocaleString("en-US")} from the cache, and ${s.tokens.output.toLocaleString("en-US")} out`;
  }
  if (s.model && (s.turn || s.marks || s.sessionId)) counter("model", s.model).title = s.model;
  $("counters").replaceChildren(...counters);
  marks = s.marks;
  showElapsed();
}

/** when this drawing began, on this page's clock; null before there is one */
let began: number | null = null;
/** the elapsed time to show while the clock stands still, in ms */
let frozen: number | null = null;
let marks = 0;

/** The clock runs while the artist is at it, and stands still while it is paused or has finished. */
function showElapsed(): void {
  const ms = began === null || isReplaying() ? null : (frozen ?? performance.now() - began);
  const text = ms === null ? "" : clock(ms);
  if ($("elapsed").textContent !== text) $("elapsed").textContent = text;
  const mini = [text, marks ? `${marks} ${marks === 1 ? "mark" : "marks"}` : ""].filter(Boolean).join(" · ");
  if ($("mini").textContent !== mini) $("mini").textContent = mini;
}
setInterval(showElapsed, 500);

function setStatus(s: Status): void {
  const before = overheard ?? status;
  overheard = null;
  status = s;
  const running = BUSY.includes(s.state) || s.state === "waiting";
  // an MCP client's first drawing begins on the sheet that is there already, without a new hello
  if (began === null && s.sessionId) began = performance.now();
  if (running) frozen = null;
  else if (frozen === null && began !== null) frozen = performance.now() - began;
  // between two calls of an MCP client nobody waits for the person: the artist is thinking
  setStatusText(mode === "mcp" && s.state === "waiting" ? "Waiting for the artist" : STATE_TEXT[s.state], s.state);
  showCounters(s, mode);
  startForm.followStatus(s);
  showControls();
  if (before && before.state !== s.state && (s.state === "paused" || s.state === "stopped")) announce(STATE_TEXT[s.state]);
  tellState(before, s);
}

/** Buttons that make sense right now, and a message box when there is someone to read it. */
function showControls(): void {
  const state = status?.state ?? "idle";
  const started = Boolean(status && (status.sessionId || status.marks || status.turn));
  const canResume = state === "paused" || state === "stopped";
  const alive = BUSY.includes(state) || (state === "waiting" && started);
  const pause = $<HTMLButtonElement>("pause");
  pause.textContent = canResume ? "Resume" : "Pause";
  pause.title = canResume ? "Let the artist go on (P)" : "Hold the pen where it is (P)";
  pause.disabled = !connected || !(alive || canResume);
  const stop = $<HTMLButtonElement>("stop");
  stop.disabled = !connected || !(alive || state === "paused");
  if (stop.disabled) stopGuard.reset();
  stop.title = "Stop the drawing (S twice)";
  $<HTMLButtonElement>("download").disabled = !connected || !status?.marks;
  for (const b of $("speed").querySelectorAll("button")) b.disabled = !connected && !isReplaying();
  $<HTMLSelectElement>("speed-select").disabled = !connected && !isReplaying();
  composer.update(state, mode, started, connected);
  $("feed").dataset.empty =
    mode === "mcp"
      ? "Nothing yet. Ask your MCP client to draw something, and its notes and every glance at the canvas appear here."
      : "Nothing yet. When the artist starts, its thoughts, notes and every glance at the canvas appear here.";
}

function setStatusText(text: string, state: string): void {
  $("status").dataset.state = state;
  $("status-text").textContent = text;
  const title = isReplaying() ? $("player-title").textContent : (status?.title ?? null);
  showTab(isReplaying() ? "replay" : (state as TabState), title, mode);
}

/** Read something out to people who use a screen reader. Never the thinking: it comes word by word. */
function announce(text: string): void {
  $("announce").textContent = text;
}

/** what the artist is saying, until it has said it all */
let saying: { id: number; text: string } | null = null;

function narrate(item: FeedItem): void {
  if (saying) announce(saying.text);
  saying = item.kind === "say" ? { id: item.id, text: item.text } : null;
  if (item.kind === "note" || item.kind === "error" || item.kind === "finish") announce(item.text);
}

// ---------------------------------------------------------------- the title

let tuck = 0;

/**
 * The picture's title, or null to put it away. It comes up as a card, and after a while steps
 * aside to a caption under the picture, which brings the card back.
 */
function showTitle(title: string | null, statement: string | null = null, asCard = true): void {
  clearTimeout(tuck);
  const card = $("titlecard");
  const caption = $("caption");
  $("titlecard-title").textContent = title ?? "";
  $("titlecard-statement").textContent = statement ?? "";
  caption.textContent = title ?? "";
  card.classList.toggle("hidden", title === null || !asCard);
  caption.classList.toggle("hidden", title === null || asCard);
  if (title !== null && asCard) tuckLater();
}

function tuckLater(): void {
  clearTimeout(tuck);
  tuck = window.setTimeout(() => {
    if ($("titlecard").matches(":hover, :focus-within")) tuckLater();
    else tuckTitle();
  }, 9000);
}

function tuckTitle(): void {
  clearTimeout(tuck);
  const had = $("titlecard").contains(document.activeElement);
  $("titlecard").classList.add("hidden");
  $("caption").classList.toggle("hidden", !$("caption").textContent);
  if (had) $("caption").focus({ preventScroll: true });
}

$("titlecard-close").addEventListener("click", tuckTitle);
$("caption").addEventListener("click", () => {
  $("titlecard").classList.remove("hidden");
  $("caption").classList.add("hidden");
  $("titlecard-close").focus({ preventScroll: true });
  tuckLater();
});

// ---------------------------------------------------------------- controls

const speedName = (s: number) => (s === 0 ? "Instant" : s === 0.25 ? "¼×" : s === 0.5 ? "½×" : `${s}×`);

function setSpeed(s: number, tell: boolean): void {
  speed = s;
  for (const b of $("speed").querySelectorAll("button")) {
    const on = Number(b.dataset.speed) === s;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", String(on));
  }
  $<HTMLSelectElement>("speed-select").value = String(s);
  if (tell && !isReplaying()) send({ type: "speed", speed: s });
}

/** The pen speeds as a row of buttons, and as a list where there is no room for them. */
function buildSpeedControl(): void {
  $("speed").append(
    ...SPEEDS.map((s) => {
      const b = el("button", "", speedName(s));
      b.type = "button";
      b.dataset.speed = String(s);
      b.title = s === 0 ? "Draw without showing the pen move" : `Pen speed ${speedName(s)}`;
      b.addEventListener("click", () => setSpeed(s, true));
      return b;
    }),
  );
  const list = $<HTMLSelectElement>("speed-select");
  list.append(...SPEEDS.map((s) => new Option(speedName(s), String(s))));
  list.addEventListener("change", () => setSpeed(Number(list.value), true));
}

/** One step along the row of speeds; "instant" is the fastest. */
function stepSpeed(by: number): boolean {
  if (!connected && !isReplaying()) return false;
  const next = SPEEDS[SPEEDS.indexOf(speed as (typeof SPEEDS)[number]) + by];
  if (next === undefined) return false;
  setSpeed(next, true);
  return true;
}

const composer = new Composer({ send: (text) => !isReplaying() && send({ type: "nudge", text }) });

$("pause").addEventListener("click", () => {
  const canResume = status?.state === "paused" || status?.state === "stopped";
  send({ type: "control", action: canResume ? "resume" : "pause" });
});

const stop = () => send({ type: "control", action: "stop" });
$("stop").addEventListener("click", stop);
/** A click on Stop is meant. A key may not be, so it asks once more. */
const stopGuard = new Guard(2500, (armed) => {
  $("stop").classList.toggle("armed", armed);
  $("stop").textContent = armed ? "S again to stop" : "Stop";
  if (armed) announce("Press S again to stop the drawing.");
});

const download = popover($("download"), $("download-panel"));
$("download-panel").addEventListener("click", (e) => (e.target as Element).closest("a") && download.toggle(false));

$("lightbox").addEventListener("click", () => $<HTMLDialogElement>("lightbox").close());

// ---------------------------------------------------------------- the person's own view

const viewport = new Viewport(stage, () => showZoom());
const showZoom = initZoom(stage, viewport);
const layers = initLayers(stage);
const sound = new Sound(() => showSound());
sound.attach(stage, () => (status?.state === "paused" && !isReplaying() ? 0 : speed));
const news = new TabNews(() => void sound.ring());
const showSound = initSound(sound, news);
initTheme($<HTMLButtonElement>("theme"));

/** Room for the strip with the caption and the view bar under the sheet. */
const small = matchMedia("(max-width: 900px)");
const setMargin = () => {
  stage.margin = small.matches ? { top: 12, right: 12, bottom: 48, left: 12 } : { top: 20, right: 22, bottom: 52, left: 22 };
  stage.fit();
};
small.addEventListener("change", setMargin);
setMargin();

/** Slide the view with the arrow keys, if there is anything out of sight. */
const slide = (dx: number, dy: number) => () => viewport.slide(dx, dy);
const press = (id: string) => () => {
  const b = $<HTMLButtonElement>(id);
  if (b.disabled) return false;
  b.click();
};

initShortcuts(
  {
    pause: press("pause"),
    stop: () => {
      if ($<HTMLButtonElement>("stop").disabled) return false;
      if (stopGuard.press()) stop();
    },
    slower: () => stepSpeed(-1),
    faster: () => stepSpeed(1),
    message: () => composer.focus(),
    new: startForm.openStartForm,
    drawings: press("sessions-btn"),
    zoomIn: () => viewport.zoomBy(1.4),
    zoomOut: () => viewport.zoomBy(1 / 1.4),
    fit: () => viewport.fit(),
    follow: () => viewport.follow(!viewport.following),
    left: slide(90, 0),
    right: slide(-90, 0),
    up: slide(0, 90),
    down: slide(0, -90),
    layers: () => layers.toggle(),
    sound: () => sound.set(!sound.on),
    theme: toggleTheme,
  },
  isReplaying,
);

// ---------------------------------------------------------------- go

startForm.initStartForm({
  send,
  blocked: () => {
    if (isReplaying()) return "Go back to live before starting a new drawing.";
    if (!connected) return "Not connected to Easel right now. Your prompt is safe; try again in a moment.";
    return null;
  },
  changed: (open) => document.body.classList.toggle("starting", open),
});
initReplays({
  stage,
  feed,
  speed: () => speed,
  setStatusText,
  showCounters,
  showTitle,
  backToLive: reconnect,
  canStart: () => mode === "runner" || hosted,
  carryOn: startForm.continueFrom,
});
initGallery();
initAccount();
buildSpeedControl();
stage.setup(stage.spec);
setSpeed(speed, false);
showControls();
showTab("connecting", null, mode);
connect();

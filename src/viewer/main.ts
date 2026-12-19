// The live viewer. It renders strokes with the same brush engine the server uses, from
// the same pen samples, as they stream in; shows the pen moving; and keeps the studio log.

import { BRUSH_PRESETS } from "../shared/brushes.js";
import type { ClientMsg, FeedItem, ModelChoice, PenState, RunnerChoices, ServerMsg, Status } from "../shared/protocol.js";
import { SPEEDS } from "../shared/protocol.js";
import { ctxOf, Raster, StrokeRenderer, strokeTargets, type Ctx2D, type Surface } from "../shared/raster.js";
import { LAYERS, SKETCH_OPACITY, unpackSample, type CanvasSpec, type LayerName, type PackedSample, type Rect, type Sample, type StrokeStyle } from "../shared/types.js";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const makeCanvas = (w: number, h: number): HTMLCanvasElement => {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
};
const raster = new Raster((w, h) => makeCanvas(w, h) as unknown as Surface);
const ctx = (c: HTMLCanvasElement) => ctxOf(c as unknown as Surface) as Ctx2D;

// ------------------------------------------------------------------- the stage

const Z: Record<LayerName, number> = { paint: 1, lines: 3, highlights: 5, sketch: 7 };

class Stage {
  spec: CanvasSpec = { width: 1024, height: 768, paper: "#fbf8f1" };
  layers = {} as Record<LayerName, HTMLCanvasElement>;
  wetRaw = makeCanvas(1, 1);
  wetShow = makeCanvas(1, 1);
  overlay = makeCanvas(1, 1);
  dryScratch = makeCanvas(1, 1);
  smudgeSource = makeCanvas(1, 1);
  private queue: Promise<unknown> = Promise.resolve();
  private el = $("stage");
  private frame = $("stage-frame");
  private area = $("stage-area");
  scale = 1;

  active: { id: number; style: StrokeStyle; samples: Sample[]; pen: StrokeRenderer; smudgeSource?: Surface } | null = null;
  pen: PenState = { x: 0, y: 0, down: false, brush: "pencil", color: "#1b1b1f", size: 3 };
  private ripples: { x: number; y: number; color: string; t0: number; r: number }[] = [];

  constructor() {
    new ResizeObserver(() => this.fit()).observe(this.area);
    requestAnimationFrame(() => this.drawOverlay());
  }

  setup(spec: CanvasSpec): void {
    this.spec = spec;
    this.el.replaceChildren();
    this.el.style.width = `${spec.width}px`;
    this.el.style.height = `${spec.height}px`;
    this.el.style.background = spec.paper;
    for (const l of LAYERS) {
      const c = makeCanvas(spec.width, spec.height);
      c.style.zIndex = String(Z[l]);
      if (l === "sketch") c.style.opacity = String(SKETCH_OPACITY);
      this.layers[l] = c;
      this.el.append(c);
    }
    this.wetRaw = makeCanvas(spec.width, spec.height);
    this.dryScratch = makeCanvas(spec.width, spec.height);
    this.smudgeSource = makeCanvas(spec.width, spec.height);
    this.wetShow = makeCanvas(spec.width, spec.height);
    this.overlay = makeCanvas(spec.width, spec.height);
    this.overlay.style.zIndex = "10";
    this.el.append(this.wetShow, this.overlay);
    this.active = null;
    this.queue = Promise.resolve();
    this.fit();
  }

  setPaper(color: string): void {
    this.spec = { ...this.spec, paper: color };
    this.el.style.background = color;
  }

  fit(): void {
    const pad = 44;
    const w = Math.max(100, this.area.clientWidth - pad);
    const h = Math.max(100, this.area.clientHeight - pad);
    this.scale = Math.min(w / this.spec.width, h / this.spec.height, 1.6);
    this.el.style.transform = `scale(${this.scale})`;
    this.frame.style.width = `${Math.round(this.spec.width * this.scale)}px`;
    this.frame.style.height = `${Math.round(this.spec.height * this.scale)}px`;
  }

  /** Layer changes happen strictly in arrival order, even when an image must decode first. */
  private enqueue(job: () => Promise<void> | void): void {
    this.queue = this.queue.then(job).catch((err) => console.error(err));
  }

  setLayerImage(layer: LayerName, url: string | null): void {
    this.enqueue(async () => {
      const c = ctx(this.layers[layer]);
      if (!url) {
        c.clearRect(0, 0, this.spec.width, this.spec.height);
        return;
      }
      const img = new Image();
      img.src = url;
      await img.decode();
      c.clearRect(0, 0, this.spec.width, this.spec.height);
      c.drawImage(img, 0, 0);
    });
  }

  begin(id: number, style: StrokeStyle): void {
    const wc = ctx(this.wetRaw);
    wc.clearRect(0, 0, this.spec.width, this.spec.height);
    ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    const eraser = style.brush === "eraser";
    const s = this.wetShow.style;
    const z = style.layer === "all" ? 9 : Z[style.layer] + 1;
    s.zIndex = String(z);
    s.opacity = String(eraser ? 0.92 : style.opacity * (style.layer === "sketch" ? SKETCH_OPACITY : 1));
    const blend = style.blend ?? BRUSH_PRESETS[style.brush].composite;
    s.mixBlendMode = blend === "multiply" ? "multiply" : blend === "screen" ? "screen" : blend === "lighter" ? "plus-lighter" : "normal";
    let smudgeSource: Surface | undefined;
    if (style.brush === "smudge") {
      const targetLayer = style.layer === "all" ? "paint" : style.layer;
      const sc = ctx(this.smudgeSource);
      sc.clearRect(0, 0, this.spec.width, this.spec.height);
      sc.drawImage(this.layers[targetLayer], 0, 0);
      smudgeSource = this.smudgeSource as unknown as Surface;
    }
    this.active = {
      id,
      style,
      samples: [],
      pen: new StrokeRenderer(raster, wc, style, eraser ? this.spec.paper : undefined, smudgeSource),
      smudgeSource,
    };
    this.pen = { ...this.pen, brush: style.brush, color: style.color, size: style.size, down: true };
  }

  addSamples(id: number, packed: PackedSample[]): void {
    const a = this.active;
    if (!a || a.id !== id) return;
    const samples = packed.map(unpackSample);
    a.samples.push(...samples);
    const rect = a.pen.add(samples);
    if (rect) this.refreshWet(rect, a.style);
  }

  /** Copy the wet stroke into the visible wet canvas for `rect`, biting grain out of it. */
  private refreshWet(r: Rect, style: StrokeStyle): void {
    const x = Math.max(0, Math.floor(r.x));
    const y = Math.max(0, Math.floor(r.y));
    const w = Math.min(this.spec.width, Math.ceil(r.x + r.w)) - x;
    const h = Math.min(this.spec.height, Math.ceil(r.y + r.h)) - y;
    if (w <= 0 || h <= 0) return;
    const show = ctx(this.wetShow);
    show.clearRect(x, y, w, h);
    show.drawImage(this.wetRaw, x, y, w, h, x, y, w, h);
    if (style.brush !== "eraser" && style.brush !== "smudge") raster.applyGrain(show, { x, y, w, h }, BRUSH_PRESETS[style.brush].grain);
  }

  end(id: number): void {
    const a = this.active;
    if (!a || a.id !== id) return;
    this.active = null;
    const { style, samples, smudgeSource } = a;
    this.enqueue(() => {
      const targets = strokeTargets(style.layer).map((l) => ctx(this.layers[l]));
      raster.renderStroke(targets, this.dryScratch as unknown as Surface, style, samples, smudgeSource);
    });
    // the dry job runs in a microtask, before the next frame paints
    this.enqueue(() => {
      if (this.active) return;
      ctx(this.wetRaw).clearRect(0, 0, this.spec.width, this.spec.height);
      ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    });
    this.pen = { ...this.pen, down: false };
  }

  cancel(id: number): void {
    if (this.active?.id !== id) return;
    this.active = null;
    ctx(this.wetRaw).clearRect(0, 0, this.spec.width, this.spec.height);
    ctx(this.wetShow).clearRect(0, 0, this.spec.width, this.spec.height);
    this.pen = { ...this.pen, down: false };
  }

  ripple(x: number, y: number, color: string, rect: Rect | null): void {
    const r = rect ? Math.hypot(rect.w, rect.h) / 2 : 60;
    this.ripples.push({ x, y, color, t0: performance.now(), r: Math.min(220, Math.max(30, r)) });
  }

  /** The pen cursor and fill ripples, redrawn every frame. */
  private drawOverlay(): void {
    requestAnimationFrame(() => this.drawOverlay());
    const c = ctx(this.overlay);
    c.clearRect(0, 0, this.spec.width, this.spec.height);
    const now = performance.now();
    this.ripples = this.ripples.filter((rp) => now - rp.t0 < 700);
    for (const rp of this.ripples) {
      const u = (now - rp.t0) / 700;
      c.save();
      c.globalAlpha = 0.6 * (1 - u);
      c.strokeStyle = rp.color;
      c.lineWidth = 3;
      c.beginPath();
      c.arc(rp.x, rp.y, 6 + rp.r * u, 0, Math.PI * 2);
      c.stroke();
      c.restore();
    }
    drawPen(c, this.pen, 1 / this.scale);
  }

  /** A composite of what is on screen, for download in replays. */
  snapshot(): HTMLCanvasElement {
    const out = makeCanvas(this.spec.width, this.spec.height);
    const c = ctx(out);
    c.fillStyle = this.spec.paper;
    c.fillRect(0, 0, this.spec.width, this.spec.height);
    for (const l of LAYERS) {
      c.globalAlpha = l === "sketch" ? SKETCH_OPACITY : 1;
      c.drawImage(this.layers[l], 0, 0);
    }
    return out;
  }
}

/** A stylus: the tip sits at the pen position, the barrel leans up and to the right. */
function drawPen(c: Ctx2D, pen: PenState, px: number): void {
  const lift = pen.down ? 0 : 7 * px;
  const tipX = pen.x;
  const tipY = pen.y;
  const r = Math.max(2.2 * px, (pen.size / 2) * 0.9);
  c.save();
  if (!pen.down) {
    // shadow on the paper while hovering
    c.globalAlpha = 0.18;
    c.fillStyle = "#000";
    c.beginPath();
    c.arc(tipX + 2 * px, tipY + 2 * px, 3.5 * px, 0, Math.PI * 2);
    c.fill();
    c.globalAlpha = 1;
  }
  const bx = tipX + lift;
  const by = tipY - lift;
  // barrel
  const len = 46 * px;
  const ang = -Math.PI / 4;
  const ex = bx + Math.cos(ang) * len;
  const ey = by + Math.sin(ang) * len;
  c.lineCap = "round";
  c.strokeStyle = "rgba(255,255,255,0.9)";
  c.lineWidth = 9 * px;
  c.beginPath();
  c.moveTo(bx + Math.cos(ang) * 8 * px, by + Math.sin(ang) * 8 * px);
  c.lineTo(ex, ey);
  c.stroke();
  c.strokeStyle = "#2a2f3a";
  c.lineWidth = 6 * px;
  c.beginPath();
  c.moveTo(bx + Math.cos(ang) * 8 * px, by + Math.sin(ang) * 8 * px);
  c.lineTo(ex, ey);
  c.stroke();
  // nib
  c.fillStyle = pen.brush === "eraser" ? "#f3b7c3" : pen.color;
  c.strokeStyle = "#fff";
  c.lineWidth = 1.5 * px;
  c.beginPath();
  c.arc(bx, by, Math.max(r, 3 * px), 0, Math.PI * 2);
  c.fill();
  c.stroke();
  c.strokeStyle = "rgba(20,24,32,0.75)";
  c.lineWidth = 1 * px;
  c.beginPath();
  c.arc(bx, by, Math.max(r, 3 * px) + 1.5 * px, 0, Math.PI * 2);
  c.stroke();
  c.restore();
}

// ------------------------------------------------------------------- the log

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

class Feed {
  private el = $("feed");
  private items = new Map<number, HTMLElement>();
  private lastNote: HTMLElement | null = null;

  clear(): void {
    this.el.replaceChildren();
    this.items.clear();
    this.lastNote = null;
  }

  add(item: FeedItem): void {
    const stick = this.atBottom();
    const el = document.createElement("div");
    el.className = `item ${item.kind}`;
    const time = document.createElement("span");
    time.className = "time";
    time.textContent = clock(item.at);
    el.append(time);
    const label = { prompt: "Prompt", thinking: "Thinking", review: "Reviewer's notes" }[item.kind as string];
    if (label) {
      const l = document.createElement("div");
      l.className = "label";
      l.textContent = label;
      el.append(l);
    }
    const text = document.createElement("div");
    text.className = "text";
    text.textContent = item.text;
    el.append(text);
    if (item.kind === "thinking") el.addEventListener("click", () => el.classList.toggle("open"));
    if (item.kind === "note") this.lastNote = el;
    if (item.image) {
      const img = document.createElement("img");
      img.src = item.image;
      img.alt = item.text;
      img.loading = "lazy";
      img.addEventListener("click", () => openLightbox(item.image!, item.text));
      el.append(img);
    }
    this.el.append(el);
    this.items.set(item.id, el);
    if (stick) this.scrollDown();
  }

  append(id: number, more: string): void {
    const el = this.items.get(id);
    const text = el?.querySelector(".text");
    if (!text) return;
    const stick = this.atBottom();
    text.textContent += more;
    if (stick) this.scrollDown();
  }

  /** Color the latest note with the ink its strokes use. */
  tintNote(color: string): void {
    if (this.lastNote && !this.lastNote.style.getPropertyValue("--note-color")) this.lastNote.style.setProperty("--note-color", color);
  }

  private atBottom(): boolean {
    return this.el.scrollHeight - this.el.scrollTop - this.el.clientHeight < 60;
  }

  private scrollDown(): void {
    requestAnimationFrame(() => (this.el.scrollTop = this.el.scrollHeight));
  }
}

function clock(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function openLightbox(src: string, caption: string): void {
  ($("lightbox-img") as HTMLImageElement).src = src;
  $("lightbox-caption").textContent = caption;
  ($("lightbox") as HTMLDialogElement).showModal();
}

// ------------------------------------------------------------------- app state

const stage = new Stage();
const feed = new Feed();
let ws: WebSocket | null = null;
let mode: "runner" | "mcp" = "runner";
let status: Status | null = null;
let speed = 1;
let replaying: Replay | null = null;
let sawHello = false;

function send(msg: ClientMsg): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function connect(): void {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.onmessage = (ev) => {
    if (replaying) return;
    handle(JSON.parse(ev.data) as ServerMsg);
  };
  ws.onclose = () => {
    if (!replaying) setStatusText("Disconnected — retrying…", "error");
    setTimeout(connect, 1200);
  };
}

function handle(msg: ServerMsg): void {
  switch (msg.type) {
    case "hello":
      sawHello = true;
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
      setupRunnerForm(msg);
      setStatus(msg.status);
      $("titlecard").classList.add("hidden");
      break;
    case "stroke_begin":
      stage.begin(msg.id, msg.style);
      feed.tintNote(msg.style.brush === "eraser" ? "#f3b7c3" : msg.style.color);
      break;
    case "pen":
      stage.pen = { ...stage.pen, x: msg.x, y: msg.y, down: msg.down };
      if (msg.id !== undefined && msg.samples) stage.addSamples(msg.id, msg.samples);
      break;
    case "stroke_end":
      stage.end(msg.id);
      break;
    case "stroke_cancel":
      stage.cancel(msg.id);
      break;
    case "layer_snapshot":
      stage.setLayerImage(msg.layer, msg.png);
      break;
    case "fill_tap":
      stage.ripple(msg.x, msg.y, msg.color, msg.rect);
      feed.tintNote(msg.color);
      break;
    case "paper":
      stage.setPaper(msg.color);
      break;
    case "feed":
      feed.add(msg.item);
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
  const parts: string[] = [];
  if (mode === "runner" && s.turn) parts.push(`turn <b>${s.turn}</b>/${s.maxTurns}`);
  if (mode === "mcp" && s.turn) parts.push(`<b>${s.turn}</b> tool calls`);
  parts.push(`<b>${s.marks}</b> marks`);
  if (s.tokens.input || s.tokens.output) {
    parts.push(`<b>${k(s.tokens.input + s.tokens.cacheRead + s.tokens.cacheWrite)}</b> in · <b>${k(s.tokens.output)}</b> out`);
    if (s.tokens.cacheRead) parts.push(`<b>${k(s.tokens.cacheRead)}</b> cached`);
  }
  if (s.model) parts.push(s.model);
  $("counters").innerHTML = parts.map((p) => `<span>${p}</span>`).join("");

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
  card.innerHTML = "";
  const t = document.createElement("div");
  t.className = "t";
  t.textContent = title;
  card.append(t);
  if (statement) {
    const s = document.createElement("div");
    s.className = "s";
    s.textContent = statement;
    card.append(s);
  }
  card.classList.remove("hidden");
}

$("titlecard").addEventListener("click", () => $("titlecard").classList.add("hidden"));

// ------------------------------------------------------------------- controls

function setSpeed(s: number, tell: boolean): void {
  speed = s;
  for (const b of $("speed").querySelectorAll("button")) b.classList.toggle("on", Number(b.dataset.speed) === s);
  if (tell && !replaying) send({ type: "speed", speed: s });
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

let choices: RunnerChoices | null = null;

/** Fill the model list, grouped by provider, keeping the person's pick across reconnects. */
function fillModels(r: RunnerChoices): void {
  choices = r;
  const sel = $<HTMLSelectElement>("model");
  const keep = sel.value || r.defaultModel;
  sel.replaceChildren();
  const groups: [ModelChoice["provider"], string][] = [
    ["claude", "Claude"],
    ["antigravity", "Google AI Pro (Antigravity CLI)"],
    ["gemini-cli", "Google AI Pro (Gemini CLI)"],
    ["gemini", "Gemini API (API key)"],
    ["ollama", "Ollama (local)"],
  ];
  for (const [provider, label] of groups) {
    const models = r.models.filter((m) => m.provider === provider);
    if (!models.length) continue;
    const group = document.createElement("optgroup");
    group.label = label;
    for (const m of models) {
      const o = new Option(m.note ? `${m.label} (${m.note})` : m.label, m.id);
      o.disabled = m.usable === false;
      group.append(o);
    }
    sel.append(group);
  }
  const usable = r.models.filter((m) => m.usable !== false);
  sel.value = usable.some((m) => m.id === keep) ? keep : (usable[0]?.id ?? "");
  modelChanged();
}

/** Effort means effort for Claude; thinking level for Antigravity/Gemini; default for Gemini CLI; thinking off/on for Ollama. */
function modelChanged(): void {
  const r = choices;
  if (!r) return;
  const m = r.models.find((x) => x.id === $<HTMLSelectElement>("model").value);
  const provider = m?.provider ?? "claude";
  const local = provider === "ollama";
  const gemini = provider === "gemini";
  const antigravity = provider === "antigravity";
  const geminiCli = provider === "gemini-cli";
  const sel = $<HTMLSelectElement>("effort");
  const values = local
    ? r.efforts.ollama
    : gemini
      ? r.efforts.gemini
      : antigravity
        ? r.efforts.antigravity
        : geminiCli
          ? r.efforts.geminiCli
          : r.efforts.claude;
  const fallback = local ? "off" : geminiCli ? "default" : "high";
  const keep = values.includes(sel.value) ? sel.value : values.includes(r.defaultEffort) ? r.defaultEffort : fallback;
  sel.replaceChildren(...values.map((v) => new Option(v, v)));
  sel.value = keep;
  sel.disabled = geminiCli || (local && !m?.thinking);
  if (local && sel.disabled) sel.value = "off";
  $("effort-label").textContent = local || gemini || antigravity ? "Thinking" : "Effort";
  $("cred-hint").classList.toggle("hidden", provider !== "claude" || r.credentials);
  $("gemini-cred-hint").classList.toggle("hidden", provider !== "gemini" || r.geminiCredentials);
  const proHint = $("google-pro-hint");
  if (antigravity && !r.antigravity.installed) {
    proHint.innerHTML = `Antigravity CLI (<code>agy</code>) isn't installed on this machine.`;
  } else if (antigravity && !r.antigravity.signedIn) {
    proHint.innerHTML = `Run <code>agy login</code> in a terminal to sign in with your Google AI Pro account, then reload.`;
  } else if (geminiCli && !r.geminiCli.installed) {
    proHint.innerHTML = `Install with <code>npm install -g @google/gemini-cli</code>, run <code>gemini</code> once to sign in with Google AI Pro, then reload.`;
  } else {
    proHint.innerHTML = "";
  }
  proHint.classList.toggle("hidden", !proHint.innerHTML);
}

$("model").addEventListener("change", modelChanged);

function setupRunnerForm(msg: Extract<ServerMsg, { type: "hello" }>): void {
  const form = $("start");
  const r = msg.runner;
  if (msg.mode !== "runner" || !r) {
    form.classList.add("hidden");
    $("new-btn").classList.add("hidden");
    $<HTMLInputElement>("nudge-text").placeholder = "Say something to the artist (sent with its next tool result)…";
    return;
  }
  fillModels(r);
  const hint = $("ollama-hint");
  const local = r.models.filter((m) => m.provider === "ollama");
  hint.innerHTML = !r.ollama.reachable
    ? `Local models: Ollama isn't running at <code>${r.ollama.url}</code>. Start it and reload to see them here.`
    : !local.length
      ? `Ollama is running but has no models yet. Try <code>ollama pull qwen3-vl:8b</code>, then reload.`
      : "";
  hint.classList.toggle("hidden", !hint.innerHTML);
  const fresh = !msg.status.sessionId && msg.status.state === "idle";
  form.classList.toggle("hidden", !fresh);
  if (fresh) $<HTMLTextAreaElement>("prompt").focus();
}

$("start").addEventListener("submit", (e) => {
  e.preventDefault();
  const prompt = $<HTMLTextAreaElement>("prompt").value.trim();
  if (!prompt) return;
  send({
    type: "start",
    prompt,
    model: $<HTMLSelectElement>("model").value,
    effort: $<HTMLSelectElement>("effort").value,
    canvas: $<HTMLSelectElement>("canvas").value,
    paper: $<HTMLInputElement>("paper").value,
  });
  $("start").classList.add("hidden");
});

$("new-btn").addEventListener("click", () => {
  $("start").classList.remove("hidden");
  $("new-btn").classList.add("hidden");
  $<HTMLTextAreaElement>("prompt").focus();
});

$("nudge").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>("nudge-text");
  const text = input.value.trim();
  if (!text || replaying) return;
  send({ type: "nudge", text });
  input.value = "";
});

$("pause").addEventListener("click", () => {
  const canResume = status?.state === "paused" || status?.state === "stopped";
  send({ type: "control", action: canResume ? "resume" : "pause" });
});

$("stop").addEventListener("click", () => send({ type: "control", action: "stop" }));

$("download").addEventListener("click", (e) => {
  if (!replaying) return;
  e.preventDefault();
  const a = document.createElement("a");
  a.href = stage.snapshot().toDataURL("image/png");
  a.download = "easel-replay.png";
  a.click();
});

$("lightbox").addEventListener("click", () => ($("lightbox") as HTMLDialogElement).close());

// ------------------------------------------------------------------- replays

interface SessionMeta {
  id: string;
  prompt: string | null;
  title: string | null;
  model: string | null;
  canvas: CanvasSpec;
  startedAt: string;
  marks: number;
}

$("sessions-btn").addEventListener("click", async () => {
  const dlg = $("sessions") as HTMLDialogElement;
  const list = $("sessions-list");
  list.innerHTML = `<div class="empty">Loading…</div>`;
  dlg.showModal();
  const sessions = (await (await fetch("/api/sessions")).json()) as SessionMeta[];
  list.replaceChildren();
  if (!sessions.length) {
    list.innerHTML = `<div class="empty">No recordings yet. Every drawing session is recorded so you can replay it here.</div>`;
    return;
  }
  for (const s of sessions) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "session";
    const img = document.createElement("img");
    img.src = `/api/sessions/${encodeURIComponent(s.id)}/final.png`;
    img.alt = "";
    img.onerror = () => (img.style.visibility = "hidden");
    const meta = document.createElement("div");
    meta.className = "meta";
    const title = document.createElement("b");
    title.textContent = s.title ?? s.prompt ?? "Untitled";
    const sub = document.createElement("span");
    sub.textContent = `${new Date(s.startedAt).toLocaleString()} · ${s.marks} marks${s.model ? ` · ${s.model}` : ""}`;
    meta.append(title, sub);
    b.append(img, meta);
    b.addEventListener("click", () => {
      dlg.close();
      void startReplay(s);
    });
    list.append(b);
  }
});

$("sessions-close").addEventListener("click", () => ($("sessions") as HTMLDialogElement).close());

type Recorded = ServerMsg & { t: number };

class Replay {
  private i = 0;
  private clock = 0;
  private last = performance.now();
  private stopped = false;
  private times: number[];

  constructor(
    private events: Recorded[],
    private meta: SessionMeta,
  ) {
    // squeeze long waits (the model thinking) so the timelapse keeps moving
    this.times = [];
    let prevRaw = 0;
    let acc = 0;
    for (const e of events) {
      acc += Math.min(1500, Math.max(0, e.t - prevRaw));
      prevRaw = e.t;
      this.times.push(acc);
    }
  }

  start(): void {
    stage.setup(this.meta.canvas);
    feed.clear();
    $("titlecard").classList.add("hidden");
    $("replay-banner").classList.remove("hidden");
    $("replay-label").textContent = `Replay: ${this.meta.title ?? this.meta.prompt ?? this.meta.id}`;
    setStatusText("Replay", "drawing");
    if (this.meta.prompt) feed.add({ id: -1, kind: "prompt", text: this.meta.prompt, at: 0 });
    this.tick();
  }

  stop(): void {
    this.stopped = true;
  }

  private tick(): void {
    if (this.stopped) return;
    const now = performance.now();
    const dt = now - this.last;
    this.last = now;
    const s = speed === 0 ? Infinity : speed;
    this.clock += dt * s;
    while (this.i < this.events.length && this.times[this.i] <= this.clock) {
      const e = this.events[this.i++];
      if (e.type === "status") continue;
      handle(e);
    }
    const total = this.times[this.times.length - 1] || 1;
    $("replay-progress").style.width = `${Math.min(100, (Math.min(this.clock, total) / total) * 100)}%`;
    if (this.i >= this.events.length) {
      setStatusText("Replay finished", "done");
      return;
    }
    requestAnimationFrame(() => this.tick());
  }
}

async function startReplay(meta: SessionMeta): Promise<void> {
  replaying?.stop();
  const res = await fetch(`/api/sessions/${encodeURIComponent(meta.id)}/events.jsonl`);
  const text = await res.text();
  const events = text
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Recorded);
  replaying = new Replay(events, meta);
  replaying.start();
}

$("exit-replay").addEventListener("click", () => {
  replaying?.stop();
  replaying = null;
  $("replay-banner").classList.add("hidden");
  // a fresh connection brings a full snapshot of the live canvas
  ws?.close();
});

// ------------------------------------------------------------------- go

buildSpeedControl();
stage.setup(stage.spec);
connect();
setTimeout(() => {
  if (!sawHello) setStatusText("Waiting for the Easel server…", "waiting");
}, 1500);

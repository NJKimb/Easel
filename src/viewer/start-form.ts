// The start form: what to draw, or how to carry on with an earlier drawing, an optional
// reference image, the model and its settings, and the paper. It remembers the last settings
// on this device, and never touches what the person has typed or picked.

import { chooseEffort } from "../shared/effort.js";
import type { ClientMsg, ProviderInfo, RunnerChoices, ServerMsg, SessionMeta, Status } from "../shared/protocol.js";
import { $, el, openLightbox } from "./dom.js";
import { chooseModel, chooseSheet, lastTime, rememberSettings, sheetKey, type Remembered } from "./last-settings.js";
import { CARRY_ON, IDEAS, PAPERS, paperName, pick } from "./suggestions.js";

/** What the form needs from the rest of the viewer. */
export interface StartFormHost {
  send(msg: ClientMsg): void;
  /** why a drawing can't be started right now, or null if it can */
  blocked(): string | null;
  /** the form has opened or closed */
  changed(open: boolean): void;
}

let host: StartFormHost;
let choices: RunnerChoices | null = null;
let pendingStartId: string | null = null;
let startSeq = 0;
let starting = false;
/** the drawing to carry on with, if any */
let carrying: SessionMeta | null = null;
/** what was in the box before that */
let setAside = "";
/** the drawing that was up when the connection went away in the middle of starting another; null if that didn't happen */
let lostDuring: string | null = null;
/** the person asked for the form, so it stays until they close it or a drawing starts */
let asked = false;
let status: Status | null = null;

const prompt = $<HTMLTextAreaElement>("prompt");
const modelBox = $<HTMLSelectElement>("model");
const effortBox = $<HTMLSelectElement>("effort");
const sizeBox = $<HTMLSelectElement>("canvas");

/** what the person picked by hand in this visit */
let pickedModel: string | null = null;
let pickedEffort: string | null = null;
let pickedPaper = false;
let pickedSize = false;

// ------------------------------------------------------------------- the model and its effort

/** Show this list of models, grouped by provider. */
function fillModels(r: RunnerChoices): void {
  const same = JSON.stringify(r) === JSON.stringify(choices);
  choices = r;
  if (same) return;
  const shown = modelBox.value || null;
  modelBox.replaceChildren();
  for (const provider of r.providers) {
    const models = r.models.filter((m) => m.provider === provider.id);
    if (!models.length) continue;
    const group = document.createElement("optgroup");
    group.label = provider.label;
    for (const m of models) {
      const o = new Option(m.note ? `${m.label} (${m.note})` : m.label, m.id);
      o.disabled = m.usable === false;
      group.append(o);
    }
    modelBox.append(group);
  }
  modelBox.value = chooseModel(r, pickedModel, lastTime(), shown);
  modelChanged();
  layPaper(r);
}

let waitingChoices: RunnerChoices | null = null;

/** A fresh list of models, after the hello. While the person has the list open it waits, so nothing moves under their hand. */
export function updateChoices(r: RunnerChoices): void {
  if (document.activeElement === modelBox || document.activeElement === effortBox) waitingChoices = r;
  else fillModels(r);
}

for (const box of [modelBox, effortBox])
  box.addEventListener("blur", () => {
    if (waitingChoices) fillModels(waitingChoices);
    waitingChoices = null;
  });

/** The effort control follows the selected model's provider (an effort level, a thinking level, thinking off/on). */
function modelChanged(): void {
  const r = choices;
  if (!r) return;
  const m = r.models.find((x) => x.id === modelBox.value);
  const provider = r.providers.find((p) => p.id === m?.provider) ?? r.providers[0];
  if (!provider) return;
  const values = m?.efforts ?? provider.efforts;
  const last = lastTime();
  const wanted = pickedEffort ?? (last.model === modelBox.value ? last.effort : undefined);
  const effort = chooseEffort(values, provider.defaultEffort, wanted, r.defaultEffort);
  effortBox.replaceChildren(...values.map((v) => new Option(v, v)));
  effortBox.value = effort;
  effortBox.disabled = values.length <= 1;
  $("effort-label").textContent = provider.effortLabel;
  showSetupHints(r, provider.id);
}

/** Setup hints: for the selected model's provider, and for any provider that lists no models at all. */
function showSetupHints(r: RunnerChoices, selected: ProviderInfo["id"]): void {
  const hints = r.providers.filter((p) => p.setupHint && (p.id === selected || !r.models.some((m) => m.provider === p.id)));
  $("setup-hints").replaceChildren(
    ...hints.map((p) => {
      const line = el("p", p.id === selected ? "hint" : "hint muted");
      line.innerHTML = p.setupHint!; // written by the server's own provider modules
      return line;
    }),
  );
}

modelBox.addEventListener("change", () => {
  pickedModel = modelBox.value;
  modelChanged();
});
effortBox.addEventListener("change", () => (pickedEffort = effortBox.value));

// ------------------------------------------------------------------- the paper

let paper = PAPERS[0].color;

function choosePaper(color: string): void {
  paper = color.toLowerCase();
  $("paper-name").textContent = paperName(paper);
  const known = PAPERS.some((p) => p.color === paper);
  for (const input of $("papers").querySelectorAll<HTMLInputElement>("input[type=radio]")) input.checked = known && input.value === paper;
  const own = $("papers").querySelector<HTMLInputElement>("input[type=color]")!;
  own.value = paper;
  own.parentElement!.classList.toggle("on", !known);
  own.parentElement!.style.setProperty("--paper", known ? "" : paper);
}

/** Put out the paper of last time, or the one Easel was started with. */
function layPaper(r: RunnerChoices): void {
  const sheet = chooseSheet(r.sheet, lastTime());
  if (!pickedPaper && /^#[0-9a-f]{6}$/i.test(sheet.paper ?? "")) choosePaper(sheet.paper!);
  if (!pickedSize && [...sizeBox.options].some((o) => o.value === sheet.canvas)) sizeBox.value = sheet.canvas!;
}

sizeBox.addEventListener("change", () => (pickedSize = true));
$("papers").addEventListener("input", () => (pickedPaper = true));

function buildPapers(): void {
  const swatches = PAPERS.map(({ name, color }) => {
    const input = el("input");
    input.type = "radio";
    input.name = "paper";
    input.value = color;
    input.setAttribute("aria-label", name);
    input.addEventListener("change", () => choosePaper(color));
    const swatch = el("label", "swatch");
    swatch.title = name;
    swatch.style.setProperty("--paper", color);
    swatch.append(input);
    return swatch;
  });
  const own = el("input");
  own.type = "color";
  own.setAttribute("aria-label", "A color of your own");
  own.addEventListener("input", () => choosePaper(own.value));
  const swatch = el("label", "swatch own");
  swatch.title = "A color of your own";
  swatch.append(own);
  $("papers").replaceChildren(...swatches, swatch);
}

// ------------------------------------------------------------------- ideas

let offered: readonly { label: string; prompt: string }[] = [];

/** A few things to draw, one tap away. Picking one puts it in the box, where it can still be changed. */
function offerIdeas(): void {
  const row = $("ideas");
  offered = carrying ? CARRY_ON : pick(IDEAS, 3, offered);
  const chips = offered.map((idea) => {
    const b = el("button", "chip", idea.label);
    b.type = "button";
    b.title = idea.prompt;
    b.addEventListener("click", () => write(idea.prompt));
    return b;
  });
  if (!carrying) {
    const dice = el("button", "chip dice");
    dice.type = "button";
    dice.title = "Put any idea in the box; press it again for another";
    dice.innerHTML = '<svg aria-hidden="true"><use href="#i-dice" /></svg>';
    dice.append("Surprise me");
    dice.addEventListener("click", () => write(pick(IDEAS, 1, IDEAS.filter((i) => i.prompt === prompt.value))[0].prompt));
    chips.push(dice);
  }
  row.replaceChildren(...chips);
}

function write(text: string): void {
  prompt.focus();
  prompt.select();
  // typed rather than set where the browser allows it, so Ctrl+Z brings back what was there
  if (!document.execCommand("insertText", false, text)) prompt.value = text;
  setStartError(null);
}

// ------------------------------------------------------------------- opening and closing

/** Whether the form is on screen. */
export const isStartFormOpen = () => !$("start").classList.contains("hidden");

const RESTING: readonly Status["state"][] = ["idle", "done", "stopped", "error"];
/** the drawing is by the person's own tool, which rests after every call */
let byTool = false;
const resting = (s: Status) => RESTING.includes(s.state) || (s.state === "waiting" && !byTool);

/** Show the form if it was asked for, or if nothing has been drawn yet; offer it when the artist rests. */
function place(): void {
  const can = choices !== null;
  const fresh = !status || (status.state === "idle" && !status.sessionId);
  const open = can && (asked || fresh || starting);
  const was = isStartFormOpen();
  $("start").classList.toggle("hidden", !open);
  $("start-close").classList.toggle("hidden", fresh && !carrying);
  $("new-btn").classList.toggle("hidden", open || !can || !status || !resting(status));
  if (open !== was) {
    if (open) offerIdeas();
    host.changed(open);
  }
}

/** The person wants a new drawing. False if this isn't the time. */
export function openStartForm(): boolean {
  if (!choices || isStartFormOpen() || (status && !resting(status))) return false;
  asked = true;
  place();
  prompt.focus();
  prompt.select();
  return true;
}

function closeStartForm(): void {
  asked = false;
  const carried = carrying !== null;
  carryOnWith(null);
  if (setAside) prompt.value = setAside;
  setAside = "";
  setStartError(null);
  place();
  if (carried) offerIdeas(); // on a blank sheet the form stays, for a new drawing
}

$("new-btn").addEventListener("click", openStartForm);
$("start-close").addEventListener("click", closeStartForm);

/** A fresh connection: offer the server's models, or hide the form when an MCP client does the drawing. */
export function setupStartForm(msg: Extract<ServerMsg, { type: "hello" }>): void {
  status = msg.status;
  byTool = msg.mode === "mcp";
  if ((msg.mode !== "runner" && !msg.hosted) || !msg.runner) {
    choices = null;
    place();
    return;
  }
  const first = choices === null;
  if (lostDuring !== null && msg.status.sessionId && msg.status.sessionId !== lostDuring) {
    // the drawing we never heard back about did begin
    lostDuring = null;
    closeStartForm();
  }
  fillModels(msg.runner);
  place();
  if (first && isStartFormOpen() && matchMedia("(pointer: fine)").matches) prompt.focus({ preventScroll: true });
}

/** The drawing has moved on: the form makes room for it, or is offered again. */
export function followStatus(s: Status): void {
  status = s;
  place();
}

// ------------------------------------------------------------------- carrying on

function carryOnWith(meta: SessionMeta | null): void {
  carrying = meta;
  $("carry").classList.toggle("hidden", !meta);
  $("paper-row").classList.toggle("hidden", !!meta);
  $("prompt-label").textContent = meta ? "How should it go on?" : "What should the artist draw?";
  prompt.placeholder = meta ? "Add a flock of birds over the water" : "A lighthouse on a cliff at sunset";
  if (meta) {
    $("carry-title").textContent = meta.title?.trim() || meta.prompt?.trim() || "an earlier drawing";
    const thumb = $<HTMLImageElement>("carry-thumb");
    thumb.src = `/api/sessions/${encodeURIComponent(meta.id)}/final.png`;
    thumb.classList.remove("gone");
  }
  syncSubmitButton();
}

$("carry-thumb").addEventListener("error", () => $("carry-thumb").classList.add("gone"));

$("carry-drop").addEventListener("click", () => {
  carryOnWith(null);
  if (!prompt.value.trim()) prompt.value = setAside;
  setAside = "";
  offerIdeas();
  place();
  prompt.focus();
});

/** Open the form for carrying on with a recorded drawing, on its own paper and with everything that is on it. */
export function continueFrom(meta: SessionMeta): void {
  if (!choices) return; // an MCP client does the drawing here
  asked = true;
  // what was typed for another drawing says nothing about this one: it comes back afterwards
  if (!carrying) setAside = prompt.value;
  carryOnWith(meta);
  prompt.value = "";
  setStartError(null);
  place();
  offerIdeas();
  prompt.focus();
}

// ------------------------------------------------------------------- reference image

interface PendingReference {
  id: string;
  previewUrl: string;
  label: string;
  width: number;
  height: number;
  url?: string;
}

let pendingRef: PendingReference | null = null;
let refBusy = false;

function setRefError(msg: string | null): void {
  const el = $("ref-error");
  el.textContent = msg ?? "";
  el.classList.toggle("hidden", !msg);
}

function setRefBusy(busy: boolean): void {
  refBusy = busy;
  $<HTMLButtonElement>("ref-load").disabled = busy;
  $<HTMLButtonElement>("ref-upload-btn").disabled = busy;
  syncSubmitButton();
}

function clearReference(): void {
  pendingRef = null;
  $<HTMLInputElement>("ref-url").value = "";
  $<HTMLInputElement>("ref-file").value = "";
  $<HTMLImageElement>("ref-thumb").removeAttribute("src");
  $("ref-info").textContent = "";
  $("ref-preview").classList.add("hidden");
  $("ref-clear").classList.add("hidden");
  setRefError(null);
}

function applyLoadedReference(data: PendingReference): void {
  pendingRef = data;
  $<HTMLImageElement>("ref-thumb").src = data.previewUrl;
  $("ref-info").textContent = `${data.label} (${data.width}×${data.height})`;
  $("ref-preview").classList.remove("hidden");
  $("ref-clear").classList.remove("hidden");
  setRefError(null);
}

async function uploadReferenceFile(file: File): Promise<boolean> {
  if (!file.type.startsWith("image/") && !/\.(png|jpe?g|webp|gif)$/i.test(file.name)) {
    setRefError("Please pick an image file (.png, .jpg, .webp, or .gif).");
    return false;
  }
  setRefBusy(true);
  setRefError(null);
  try {
    const res = await fetch("/api/reference", {
      method: "POST",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-Reference-Name": encodeURIComponent(file.name || "pasted image"),
      },
      body: file,
    });
    const body = (await res.json().catch(() => ({}))) as Partial<PendingReference> & { error?: string };
    if (!res.ok || !body.id || !body.previewUrl) {
      setRefError(body.error ?? "Could not load that image file.");
      return false;
    }
    $<HTMLInputElement>("ref-url").value = "";
    applyLoadedReference({
      id: body.id,
      previewUrl: body.previewUrl,
      label: body.label ?? (file.name || "pasted image"),
      width: body.width ?? 0,
      height: body.height ?? 0,
    });
    return true;
  } catch (err) {
    setRefError(`Could not upload image: ${(err as Error).message}`);
    return false;
  } finally {
    setRefBusy(false);
  }
}

async function loadReferenceUrl(rawUrl: string): Promise<boolean> {
  const url = rawUrl.trim();
  if (!url) return false;
  setRefBusy(true);
  setRefError(null);
  try {
    const res = await fetch("/api/reference", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url }),
    });
    const body = (await res.json().catch(() => ({}))) as Partial<PendingReference> & { error?: string };
    if (!res.ok || !body.id || !body.previewUrl) {
      setRefError(body.error ?? "Could not load that image URL.");
      return false;
    }
    applyLoadedReference({
      id: body.id,
      previewUrl: body.previewUrl,
      label: body.label ?? "reference image",
      width: body.width ?? 0,
      height: body.height ?? 0,
      url,
    });
    return true;
  } catch (err) {
    setRefError(`Could not load URL: ${(err as Error).message}`);
    return false;
  } finally {
    setRefBusy(false);
  }
}

$("ref-upload-btn").addEventListener("click", () => $<HTMLInputElement>("ref-file").click());

$("ref-file").addEventListener("change", () => {
  const input = $<HTMLInputElement>("ref-file");
  const file = input.files?.[0];
  input.value = "";
  if (file && !refBusy) void uploadReferenceFile(file);
});

$("ref-load").addEventListener("click", () => {
  void loadReferenceUrl($<HTMLInputElement>("ref-url").value);
});

$("ref-url").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void loadReferenceUrl($<HTMLInputElement>("ref-url").value);
  }
});

$("ref-url").addEventListener("input", () => {
  const current = $<HTMLInputElement>("ref-url").value.trim();
  if (pendingRef?.url && pendingRef.url !== current) {
    pendingRef = null;
    $("ref-preview").classList.add("hidden");
    $("ref-clear").classList.add("hidden");
  }
  setRefError(null);
});

$("ref-clear").addEventListener("click", clearReference);

$("ref-thumb").addEventListener("click", () => {
  if (pendingRef) openLightbox(pendingRef.previewUrl, pendingRef.label);
});

const refField = $("ref-field");
refField.addEventListener("dragover", (e) => {
  e.preventDefault();
  refField.classList.add("dragover");
});
refField.addEventListener("dragleave", () => refField.classList.remove("dragover"));
refField.addEventListener("drop", (e) => {
  e.preventDefault();
  refField.classList.remove("dragover");
  if (refBusy) return;
  const file = e.dataTransfer?.files?.[0];
  if (file) {
    void uploadReferenceFile(file);
    return;
  }
  const rawLink = (e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain") || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith("#"));
  if (rawLink && /^https?:\/\//i.test(rawLink)) {
    $<HTMLInputElement>("ref-url").value = rawLink;
    void loadReferenceUrl(rawLink);
  } else {
    setRefError("Drop an image file or image link.");
  }
});

$("start").addEventListener("paste", (e) => {
  if (refBusy) return;
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        void uploadReferenceFile(file);
        return;
      }
    }
  }
});

// ------------------------------------------------------------------- starting

function syncSubmitButton(): void {
  $<HTMLButtonElement>("start-btn").disabled = refBusy || starting;
  $("start-label").textContent = refBusy ? "Loading the reference…" : starting ? "Starting…" : carrying ? "Carry on drawing" : "Start drawing";
  $("start-keys").classList.toggle("hidden", refBusy || starting);
}

function setStartError(text: string | null): void {
  const line = $("start-error");
  line.textContent = text ?? "";
  line.classList.toggle("hidden", !text);
}

prompt.addEventListener("input", () => setStartError(null));

$("start").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  $<HTMLFormElement>("start").requestSubmit();
});

$("start").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (refBusy || starting) return;
  const reason = host.blocked();
  if (reason) {
    setStartError(reason);
    return;
  }
  const rawUrl = $<HTMLInputElement>("ref-url").value.trim();
  if (rawUrl && pendingRef?.url !== rawUrl) {
    const ok = await loadReferenceUrl(rawUrl);
    if (!ok) return;
  }
  const text = prompt.value.trim();
  if (!text && (carrying || !pendingRef?.id)) {
    setStartError(carrying ? "Say how it should go on, or take one of the ideas." : "Say what to draw, or take one of the ideas.");
    prompt.focus();
    return;
  }
  // the connection may have dropped while the reference image loaded
  const late = host.blocked();
  if (late) {
    setStartError(late);
    return;
  }
  const requestId = `s${++startSeq}`;
  pendingStartId = requestId;
  starting = true;
  lostDuring = null;
  syncSubmitButton();
  setStartError(null);
  host.send({
    type: "start",
    requestId,
    prompt: text,
    model: modelBox.value,
    effort: effortBox.value,
    ...(carrying ? { continueFrom: carrying.id } : { canvas: sizeBox.value, paper }),
    ...(pendingRef ? { referenceId: pendingRef.id } : {}),
  });
});

/** The server's answer to a start request. What was typed stays in the box: it is still there if starting failed, and for the next variation if not. */
export function startReplied(msg: Extract<ServerMsg, { type: "start_reply" }>): void {
  if (!pendingStartId || (msg.requestId && msg.requestId !== pendingStartId)) return;
  startSettled();
  if (msg.ok) {
    const last: Remembered = {
      model: modelBox.value,
      effort: effortBox.value,
      canvas: sizeBox.value,
      paper,
      serverModel: choices?.defaultModel ?? "",
      serverSheet: sheetKey(choices?.sheet),
    };
    rememberSettings(last);
    clearReference();
    closeStartForm();
    return;
  }
  setStartError(msg.error ?? "The drawing could not be started.");
  if (/reference/i.test(msg.error ?? "")) {
    pendingRef = null;
    $("ref-preview").classList.add("hidden");
    $("ref-clear").classList.add("hidden");
  }
}

/** No answer is coming any more (or it has come): the button works again. */
function startSettled(): void {
  pendingStartId = null;
  starting = false;
  syncSubmitButton();
}

/**
 * The connection went away. A drawing that was being started may or may not have begun; a hello
 * will tell. `onPurpose`: the page hung up itself, so nothing is wrong.
 */
export function connectionLost(onPurpose = false): void {
  if (starting) {
    if (!onPurpose) setStartError("The connection was lost while starting. Your prompt is still here: try again in a moment.");
    lostDuring = status?.sessionId ?? "";
  }
  startSettled();
}

export function initStartForm(h: StartFormHost): void {
  host = h;
  buildPapers();
  choosePaper(PAPERS[0].color);
  $("start-keys").textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ Enter" : "Ctrl Enter";
  carryOnWith(null);
  offerIdeas();
}

// The start form: the prompt, an optional reference image, the model and its settings.

import { chooseEffort } from "../shared/effort.js";
import type { ClientMsg, ProviderInfo, RunnerChoices, ServerMsg } from "../shared/protocol.js";
import { $, openLightbox } from "./dom.js";

/** What the form needs from the rest of the viewer. */
export interface StartFormHost {
  send(msg: ClientMsg): void;
  /** why a drawing can't be started right now, or null if it can */
  blocked(): string | null;
}

let host: StartFormHost;
let choices: RunnerChoices | null = null;
let pendingStartId: string | null = null;
let startSeq = 0;

/** Fill the model list, grouped by provider, keeping the person's pick across reconnects. */
export function fillModels(r: RunnerChoices): void {
  choices = r;
  const sel = $<HTMLSelectElement>("model");
  const keep = sel.value || r.defaultModel;
  sel.replaceChildren();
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
    sel.append(group);
  }
  const usable = r.models.filter((m) => m.usable !== false);
  sel.value = usable.some((m) => m.id === keep) ? keep : (usable[0]?.id ?? "");
  modelChanged();
}

/** The effort control follows the selected model's provider (an effort level, a thinking level, thinking off/on). */
function modelChanged(): void {
  const r = choices;
  if (!r) return;
  const m = r.models.find((x) => x.id === $<HTMLSelectElement>("model").value);
  const provider = r.providers.find((p) => p.id === m?.provider) ?? r.providers[0];
  if (!provider) return;
  const sel = $<HTMLSelectElement>("effort");
  const values = m?.efforts ?? provider.efforts;
  const keep = chooseEffort(values, provider.defaultEffort, sel.value || undefined, r.defaultEffort);
  sel.replaceChildren(...values.map((v) => new Option(v, v)));
  sel.value = keep;
  sel.disabled = values.length <= 1;
  $("effort-label").textContent = provider.effortLabel;
  showSetupHints(r, provider.id);
}

/** Setup hints: for the selected model's provider, and for any provider that lists no models at all. */
function showSetupHints(r: RunnerChoices, selected: ProviderInfo["id"]): void {
  const hints = r.providers.filter((p) => p.setupHint && (p.id === selected || !r.models.some((m) => m.provider === p.id)));
  const box = $("setup-hints");
  box.replaceChildren(
    ...hints.map((p) => {
      const el = document.createElement("p");
      el.className = p.id === selected ? "hint" : "hint muted";
      el.innerHTML = p.setupHint!;
      return el;
    }),
  );
}

$("model").addEventListener("change", modelChanged);

/** A fresh connection: offer the server's models, or hide the form when an MCP client does the drawing. */
export function setupStartForm(msg: Extract<ServerMsg, { type: "hello" }>): void {
  const form = $("start");
  const r = msg.runner;
  if (msg.mode !== "runner" || !r) {
    form.classList.add("hidden");
    $("new-btn").classList.add("hidden");
    $<HTMLInputElement>("nudge-text").placeholder = "Say something to the artist (sent with its next tool result)…";
    return;
  }
  fillModels(r);
  const fresh = !msg.status.sessionId && msg.status.state === "idle";
  form.classList.toggle("hidden", !fresh);
  if (fresh) $<HTMLTextAreaElement>("prompt").focus();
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
let starting = false;

function syncSubmitButton(): void {
  const btn = $("start").querySelector('button[type="submit"]') as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = refBusy || starting;
  btn.textContent = refBusy ? "Loading reference…" : starting ? "Starting…" : "Start drawing";
}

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

$("start").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (refBusy || starting) return;
  const reason = host.blocked();
  if (reason) {
    setRefError(reason);
    return;
  }
  const rawUrl = $<HTMLInputElement>("ref-url").value.trim();
  if (rawUrl && pendingRef?.url !== rawUrl) {
    const ok = await loadReferenceUrl(rawUrl);
    if (!ok) return;
  }
  const prompt = $<HTMLTextAreaElement>("prompt").value.trim();
  if (!prompt && !pendingRef?.id) {
    $<HTMLTextAreaElement>("prompt").focus();
    return;
  }
  // the connection may have dropped while the reference image loaded
  const late = host.blocked();
  if (late) {
    setRefError(late);
    return;
  }
  const requestId = `s${++startSeq}`;
  pendingStartId = requestId;
  starting = true;
  syncSubmitButton();
  setRefError(null);
  host.send({
    type: "start",
    requestId,
    prompt,
    model: $<HTMLSelectElement>("model").value,
    effort: $<HTMLSelectElement>("effort").value,
    canvas: $<HTMLSelectElement>("canvas").value,
    paper: $<HTMLInputElement>("paper").value,
    ...(pendingRef ? { referenceId: pendingRef.id } : {}),
  });
});

$("new-btn").addEventListener("click", () => {
  $("start").classList.remove("hidden");
  $("new-btn").classList.add("hidden");
  $<HTMLTextAreaElement>("prompt").focus();
});

/** The server's answer to a start request. */
export function startReplied(msg: Extract<ServerMsg, { type: "start_reply" }>): void {
  if (!pendingStartId || (msg.requestId && msg.requestId !== pendingStartId)) return;
  startSettled();
  if (msg.ok) {
    clearReference();
    $("start").classList.add("hidden");
    return;
  }
  setRefError(msg.error ?? "Could not start drawing.");
  if (/reference/i.test(msg.error ?? "")) {
    pendingRef = null;
    $("ref-preview").classList.add("hidden");
    $("ref-clear").classList.add("hidden");
  }
}

/** No answer is coming any more (or it has come): the button works again. */
export function startSettled(): void {
  pendingStartId = null;
  starting = false;
  syncSubmitButton();
}

export function initStartForm(h: StartFormHost): void {
  host = h;
}

// The gallery: every recorded drawing, to search, replay, compare, save, carry on with or
// put in the trash.

import type { SessionMeta } from "../shared/protocol.js";
import { MAX_COMPARED, openCompare } from "./compare.js";
import { $, el } from "./dom.js";
import { count, facts, modelName, models, search, siblings, titleOf, when, type Sort } from "./library.js";
import { discard, listRecordings, pictureUrl } from "./recordings.js";
import { canCarryOn, carryOn, focusPlayer, openReplay, recordingGone } from "./replay.js";
import { openSave } from "./save.js";

const dialog = $<HTMLDialogElement>("sessions");
const list = $("sessions-list");
const query = $<HTMLInputElement>("gallery-search");
const model = $<HTMLSelectElement>("gallery-model");
const sort = $<HTMLSelectElement>("gallery-sort");
const empty = $<HTMLInputElement>("gallery-empty");
const tray = $("gallery-tray");

let all: SessionMeta[] = [];
/** the tiles made so far, by recording, so searching only moves them around */
const tiles = new Map<string, { made: string; el: HTMLElement }>();
/** recordings ticked for comparing, in the order they were ticked */
const picked = new Map<string, SessionMeta>();

function say(text: string): void {
  list.replaceChildren(el("p", "empty", text));
}

export async function openGallery(): Promise<void> {
  if (!dialog.open) dialog.showModal();
  if (!all.length) say("Loading…");
  try {
    all = await listRecordings();
  } catch (err) {
    say(`The list of drawings could not be loaded. ${(err as Error).message}`);
    return;
  }
  for (const id of picked.keys()) if (!all.some((m) => m.id === id)) picked.delete(id);
  offerFilters();
  show();
}

/** What there is to filter by in the list as it is now. */
function offerFilters(): void {
  const keep = model.value;
  const found = models(all.filter((m) => m.marks || empty.checked));
  model.replaceChildren(new Option("All models", ""), ...found.map((m) => new Option(`${modelName({ model: m.id, mode: "" }).name} (${m.count})`, m.id)));
  model.value = found.some((m) => m.id === keep) ? keep : "";
  const empties = all.filter((m) => !m.marks).length;
  $("gallery-empties").classList.toggle("hidden", !empties);
  $("gallery-empties").querySelector("span")!.textContent = `Show ${count(empties, "empty one")}`;
}

/** Lay out the tiles that match the search. */
function show(): void {
  const found = search(all, { query: query.value, model: model.value, sort: sort.value as Sort, empty: empty.checked });
  if (!all.length) return say("Nothing here yet. Every drawing is recorded, so you can watch it again here.");
  if (!found.length) return say(query.value.trim() || model.value ? "No drawing matches that." : "Nothing was drawn in any of these recordings.");
  list.replaceChildren(...found.map(tileFor));
  showPicked();
}

function tileFor(m: SessionMeta): HTMLElement {
  const others = siblings(all, m, Infinity).length - 1;
  const made = JSON.stringify([m, others, canCarryOn()]);
  const have = tiles.get(m.id);
  if (have?.made === made) return have.el;
  const tile = makeTile(m, others);
  tiles.set(m.id, { made, el: tile });
  return tile;
}

function button(text: string, act: () => void, className = "link"): HTMLButtonElement {
  const b = el("button", className, text);
  b.type = "button";
  b.addEventListener("click", act);
  return b;
}

function makeTile(m: SessionMeta, others: number): HTMLElement {
  const title = titleOf(m);
  const tile = el("article", "tile");
  tile.dataset.id = m.id;

  const open = button("", () => void replay(m, tile), "tile-open");
  open.setAttribute("aria-label", `Replay ${title}`);
  const img = el("img");
  img.loading = "lazy";
  img.decoding = "async";
  img.alt = "";
  img.width = m.canvas.width;
  img.height = m.canvas.height;
  img.addEventListener("error", () => open.replaceChildren(el("span", "tile-blank", m.marks ? "No picture was saved" : "Nothing drawn")));
  img.src = pictureUrl(m);
  open.append(img);

  const pick = el("label", "tile-pick");
  const box = el("input");
  box.type = "checkbox";
  box.addEventListener("change", () => {
    if (box.checked) picked.set(m.id, m);
    else picked.delete(m.id);
    showPicked();
  });
  pick.append(box, "Compare");

  const { name, via } = modelName(m);
  const text = el("div", "tile-text");
  const heading = el("h3", m.title ? "signed" : "", title);
  heading.title = title;
  text.append(heading);
  if (m.title && m.prompt) text.append(el("p", "tile-prompt", m.prompt));
  const by = el("p", "tile-model");
  by.append(el("b", "", name), ...[via && `via ${via}`, m.effort && m.effort !== "default" && m.effort].filter(Boolean).map((s) => ` · ${s as string}`));
  text.append(by, el("p", "tile-facts", [...facts(m), when(m)].join(" · ")));
  if (m.continuedFrom) text.append(el("p", "tile-facts", carriedOnFrom(m)));
  if (others > 0) text.append(button(`Compare with ${count(others, "other")} of the same prompt`, () => void openCompare(siblings(all, m, MAX_COMPARED))));

  const actions = el("div", "tile-actions");
  actions.append(button("Replay", () => void replay(m, tile)));
  if (canCarryOn() && m.marks) {
    actions.append(
      button("Carry on drawing", () => {
        dialog.close();
        carryOn(m);
      }),
    );
  }
  actions.append(
    button("Save…", () => openSave(m)),
    button("Delete…", () => askDiscard(m)),
  );

  if (m.marks) tile.append(open, pick, text, actions);
  else tile.append(open, text, actions);
  return tile;
}

function carriedOnFrom(m: SessionMeta): string {
  const from = all.find((o) => o.id === m.continuedFrom);
  return `Carried on from ${from ? titleOf(from) : "an earlier drawing"}`;
}

async function replay(m: SessionMeta, tile: HTMLElement): Promise<void> {
  tile.classList.add("busy");
  try {
    await openReplay(m);
    dialog.close();
    focusPlayer(); // closing gives the keyboard back to the button that opened the gallery
  } catch (err) {
    tile.querySelector(".tile-text")?.append(el("p", "wrong", `Could not open it. ${(err as Error).message}`));
  } finally {
    tile.classList.remove("busy");
  }
}

// ---- picking drawings to compare

function showPicked(): void {
  for (const [id, { el: tile }] of tiles) {
    const box = tile.querySelector<HTMLInputElement>(".tile-pick input");
    if (!box) continue;
    box.checked = picked.has(id);
    box.disabled = !box.checked && picked.size >= MAX_COMPARED;
    tile.classList.toggle("picked", box.checked);
  }
  tray.classList.toggle("hidden", !picked.size);
  $("gallery-picked").textContent = picked.size === 1 ? `1 picked. Pick up to ${MAX_COMPARED - 1} more to watch them side by side.` : `${picked.size} picked`;
  $<HTMLButtonElement>("gallery-compare").disabled = picked.size < 2;
}

// ---- the trash

let doomed: SessionMeta | null = null;
const ask = $<HTMLDialogElement>("discard");

function askDiscard(m: SessionMeta): void {
  doomed = m;
  $("discard-name").textContent = titleOf(m);
  $("discard-error").classList.add("hidden");
  ask.showModal();
}

async function discardIt(): Promise<void> {
  const m = doomed;
  if (!m) return;
  const yes = $<HTMLButtonElement>("discard-yes");
  yes.disabled = true;
  try {
    await discard(m);
    recordingGone(m.id);
    all = all.filter((o) => o.id !== m.id);
    picked.delete(m.id);
    tiles.delete(m.id);
    ask.close();
    offerFilters();
    show();
  } catch (err) {
    $("discard-error").textContent = (err as Error).message;
    $("discard-error").classList.remove("hidden");
  } finally {
    yes.disabled = false;
  }
}

export function initGallery(): void {
  $("sessions-btn").addEventListener("click", () => void openGallery());
  $("sessions-close").addEventListener("click", () => dialog.close());
  query.addEventListener("input", show);
  for (const control of [model, sort]) control.addEventListener("change", show);
  empty.addEventListener("change", () => {
    offerFilters();
    show();
  });
  $("gallery-clear").addEventListener("click", () => {
    picked.clear();
    showPicked();
  });
  $("gallery-compare").addEventListener("click", () => void openCompare([...picked.values()]));
  $("discard-no").addEventListener("click", () => ask.close());
  $("discard-yes").addEventListener("click", () => void discardIt());
}

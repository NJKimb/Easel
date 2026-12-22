// The little bar on the desk: which layers show, how it sounds, and how close you are. All of
// it changes what you see and hear, never the drawing.

import type { LayerName } from "../shared/types.js";
import { LAYERS, SKETCH_OPACITY } from "../shared/types.js";
import { $, el } from "./dom.js";
import { popover, type Popover } from "./popover.js";
import type { Sound } from "./sound.js";
import type { Stage } from "./stage.js";
import type { TabNews } from "./tab.js";
import type { Viewport } from "./view.js";

const ABOUT: Record<LayerName, { name: string; what: string }> = {
  sketch: { name: "Sketch", what: "faint construction lines" },
  highlights: { name: "Highlights", what: "light on top of the lines" },
  lines: { name: "Lines", what: "ink and outlines" },
  paint: { name: "Paint", what: "color and shading" },
};

/** What the layers button says while something is hidden, e.g. "Sketch hidden". */
export function hiddenNote(hidden: ReadonlySet<LayerName>): string {
  const names = LAYERS.filter((l) => hidden.has(l)).map((l) => ABOUT[l].name);
  if (!names.length) return "";
  return names.length === 1 ? `${names[0]} hidden` : `${names.length} layers hidden`;
}

const THUMB = 52;

/** The layers panel: a switch per layer, top to bottom as they lie on the paper, each with a look at what is on it. */
export function initLayers(stage: Stage): Popover {
  const button = $("layers-btn");
  const panel = $("layers-panel");
  const all = el("button", "link", "Show all");
  all.type = "button";
  const rows = [...LAYERS].reverse().map((layer) => {
    const thumb = el("canvas", "thumb");
    const box = el("input");
    box.type = "checkbox";
    box.setAttribute("role", "switch");
    const words = el("span", "words");
    words.append(el("b", "", ABOUT[layer].name), el("small", "", ABOUT[layer].what));
    const row = el("label", "layer");
    row.append(thumb, words, box);
    box.addEventListener("change", () => {
      stage.showLayer(layer, box.checked);
      sync();
    });
    return { layer, thumb, box, row };
  });
  const foot = el("div", "pop-foot");
  foot.append(el("small", "", "Only for your eyes: the artist and the saved picture keep every layer."), all);
  panel.replaceChildren(...rows.map((r) => r.row), foot);
  all.addEventListener("click", () => {
    for (const l of LAYERS) stage.showLayer(l, true);
    sync();
  });

  const sync = () => {
    for (const r of rows) r.box.checked = !stage.hidden.has(r.layer);
    const note = hiddenNote(stage.hidden);
    $("layers-note").textContent = note;
    button.classList.toggle("warn", note !== "");
    button.setAttribute("aria-label", note ? `Layers: ${note}` : "Layers");
    all.classList.toggle("hidden", note === "");
  };

  /** What is on each layer right now, on the sheet's own paper. */
  const paint = () => {
    const { width, height, paper } = stage.spec;
    const k = THUMB / Math.max(width, height);
    const dpr = Math.min(2, devicePixelRatio || 1);
    for (const { layer, thumb } of rows) {
      thumb.width = Math.round(width * k * dpr);
      thumb.height = Math.round(height * k * dpr);
      thumb.style.width = `${width * k}px`;
      const c = thumb.getContext("2d")!;
      c.fillStyle = paper;
      c.fillRect(0, 0, thumb.width, thumb.height);
      c.globalAlpha = layer === "sketch" ? SKETCH_OPACITY : 1;
      c.imageSmoothingQuality = "high";
      c.drawImage(stage.layers[layer], 0, 0, thumb.width, thumb.height);
    }
  };
  let timer = 0;
  sync();
  return popover(button, panel, {
    open: () => {
      sync();
      paint();
      timer = window.setInterval(paint, 700);
    },
    close: () => clearInterval(timer),
  });
}

/** The zoom buttons and "follow the pen". Returns what to call when the view has changed. */
export function initZoom(stage: Stage, viewport: Viewport): () => void {
  const level = $("zoom-fit");
  $("zoom-in").addEventListener("click", () => viewport.zoomBy(1.4));
  $("zoom-out").addEventListener("click", () => viewport.zoomBy(1 / 1.4));
  level.addEventListener("click", () => viewport.fit());
  $("follow").addEventListener("click", () => viewport.follow(!viewport.following));
  return () => {
    const percent = `${Math.round(stage.view.scale * 100)}%`;
    if (level.textContent !== percent) level.textContent = percent;
    level.setAttribute("aria-label", `${percent}. Show the whole sheet`);
    $<HTMLButtonElement>("zoom-out").disabled = stage.fitted;
    $("follow").setAttribute("aria-pressed", String(viewport.following));
  };
}

/** The sound panel. Returns what to call when the sound has changed. */
export function initSound(sound: Sound, news: TabNews): () => void {
  const button = $("sound-btn");
  const on = $<HTMLInputElement>("sound-on");
  const volume = $<HTMLInputElement>("sound-volume");
  const bell = $<HTMLInputElement>("sound-bell");
  const notify = $<HTMLInputElement>("sound-notify");
  const hint = $("sound-hint");
  const say = (text: string) => {
    hint.textContent = text;
    hint.classList.toggle("hidden", !text);
  };
  const sync = () => {
    on.checked = sound.on;
    volume.value = String(Math.round(sound.volume * 100));
    volume.disabled = !sound.on && !news.bell;
    bell.checked = news.bell;
    notify.checked = news.notify;
    button.classList.toggle("on", sound.on);
    button.setAttribute("aria-label", sound.on ? "Sound: on" : "Sound: off");
    button.querySelector("use")!.setAttribute("href", sound.on ? "#i-sound" : "#i-mute");
  };
  on.addEventListener("change", () => sound.set(on.checked));
  volume.addEventListener("input", () => sound.setVolume(Number(volume.value) / 100));
  bell.addEventListener("change", () => {
    news.setBell(bell.checked);
    if (bell.checked) void sound.ring(); // so you know what to listen for
    sync();
  });
  notify.addEventListener("change", async () => {
    say(await news.setNotify(notify.checked));
    sync();
  });
  popover(button, $("sound-panel"), { open: () => say("") });
  sync();
  return sync;
}

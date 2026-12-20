// Clean display labels and effort-variant grouping for Gemini and Antigravity model IDs.
//
// Some discovery endpoints (notably `agy models`) list separate IDs for each effort
// level, e.g. `gemini-4-neon-low`, `gemini-4-neon-high`, `gemini-4-neon-xhigh`. Grouping
// them under a single base model lets the viewer show clean names like "Gemini Neon"
// while the Effort/Thinking selector chooses the underlying variant.

import { isOrderedEffort, nearestEffort } from "../../shared/effort.js";

export { isOrderedEffort, nearestEffort };

export const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const EFFORT_SET = new Set<string>(EFFORT_ORDER);
const EFFORT_SUFFIX_RE = /^(.+)-(none|minimal|low|medium|high|xhigh|max)$/i;
const CLAUDE_RE = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?(?:-(.+))?$/i;
const ORCHESTRATOR_RE = /^(?:gemini-(?:[0-9.]+-)?)?(?:pro-)?orchestrator(?:-(.+))?$/i;
const ELEMENT_RE =
  /^gemini-(?:(?:\d+(?:\.\d+)*)-)?(?:(?:pro|flash|ultra)-)?(hydrogen|helium|lithium|beryllium|boron|carbon|nitrogen|oxygen|fluorine|neon|sodium|magnesium|aluminum|silicon|phosphorus|sulfur|chlorine|argon|potassium|calcium|krypton|xenon|radon)(?:-(.+))?$/i;
const VERSIONED_RE = /^gemini-(\d+(?:\.\d+)*)-(.+)$/i;

const TIER_WORDS = new Set(["pro", "flash", "lite", "ultra", "nano", "mini"]);

const titleWord = (w: string) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w);

function formatQualifier(parts: string[]): string {
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    if (/^\d{2}$/.test(cur) && i + 1 < parts.length && /^\d{2}$/.test(parts[i + 1])) {
      out.push(`${cur}-${parts[i + 1]}`);
      i++;
    } else if (/^\d+$/.test(cur)) {
      out.push(cur);
    } else {
      out.push(titleWord(cur));
    }
  }
  return out.join(" ");
}

/** Split a trailing effort suffix (e.g. `-high`, `-xhigh`) from a model ID, when present. */
export function splitEffortVariant(modelId: string): { base: string; effort: string | null } {
  if (modelId === "auto") return { base: "auto", effort: null };
  const match = EFFORT_SUFFIX_RE.exec(modelId);
  if (!match) return { base: modelId, effort: null };
  const base = match[1];
  if (!base || base.toLowerCase() === "gemini") return { base: modelId, effort: null };
  return { base, effort: match[2].toLowerCase() };
}

/** Format a Gemini/Antigravity model ID as a short, human-readable label. */
export function formatGeminiLabel(modelId: string): string {
  if (modelId === "auto") return "Auto (Google AI Pro default)";

  const orch = ORCHESTRATOR_RE.exec(modelId);
  if (orch) {
    const tail = orch[1]?.trim();
    if (!tail) return "Orchestrator";
    const words = tail.split(/[-_]+/).filter(Boolean).map(titleWord).join(" ");
    return `Orchestrator (${words})`;
  }

  const elem = ELEMENT_RE.exec(modelId);
  if (elem) {
    const name = `Gemini ${titleWord(elem[1])}`;
    const rest = elem[2];
    if (!rest) return name;
    const parts = rest.split("-").filter(Boolean);
    const tier: string[] = [];
    const qual: string[] = [];
    for (const p of parts) {
      if (!qual.length && TIER_WORDS.has(p.toLowerCase())) tier.push(titleWord(p));
      else qual.push(p);
    }
    const base = tier.length ? `${name} ${tier.join(" ")}` : name;
    return qual.length ? `${base} (${formatQualifier(qual)})` : base;
  }

  const ver = VERSIONED_RE.exec(modelId);
  if (ver) {
    const version = ver[1];
    const parts = ver[2].split("-").filter(Boolean);
    const tier: string[] = [];
    const qual: string[] = [];
    for (const p of parts) {
      if (!qual.length && TIER_WORDS.has(p.toLowerCase())) tier.push(titleWord(p));
      else qual.push(p);
    }
    const head = tier.length ? `Gemini ${version} ${tier.join(" ")}` : `Gemini ${version}`;
    return qual.length ? `${head} (${formatQualifier(qual)})` : head;
  }

  const claude = CLAUDE_RE.exec(modelId);
  if (claude) {
    const version = claude[3] ? `${claude[2]}.${claude[3]}` : claude[2];
    const head = `Claude ${titleWord(claude[1])} ${version}`;
    const rest = claude[4];
    if (!rest) return head;
    return `${head} (${formatQualifier(rest.split("-").filter(Boolean))})`;
  }

  return modelId;
}

export interface GeminiModelGroup {
  /** Base model ID exposed in the viewer dropdown (without an effort suffix). */
  id: string;
  /** Short human-readable label for the viewer dropdown. */
  label: string;
  /** Discovered effort levels sorted by EFFORT_ORDER, if effort-suffixed variants exist. */
  efforts?: string[];
  /** Map of effort level -> exact raw model ID discovered from the backend. */
  variants: Record<string, string>;
  /** Whether the unsuffixed base model ID itself was present in the raw list. */
  hasBase: boolean;
}

function effortRank(effort: string): number {
  const idx = EFFORT_ORDER.indexOf(effort as (typeof EFFORT_ORDER)[number]);
  return idx >= 0 ? idx : EFFORT_ORDER.length;
}

/** Group raw model IDs by base model and attach sorted effort variants when present. */
export function groupGeminiModels(rawIds: readonly string[]): GeminiModelGroup[] {
  const byBase = new Map<string, GeminiModelGroup>();
  const order: GeminiModelGroup[] = [];

  for (const raw of rawIds) {
    const { base, effort } = splitEffortVariant(raw);
    let group = byBase.get(base);
    if (!group) {
      group = { id: base, label: formatGeminiLabel(base), variants: {}, hasBase: false };
      byBase.set(base, group);
      order.push(group);
    }
    if (effort && EFFORT_SET.has(effort)) {
      group.variants[effort] = raw;
    } else {
      group.hasBase = true;
    }
  }

  for (const group of order) {
    const efforts = Object.keys(group.variants).sort((a, b) => effortRank(a) - effortRank(b) || a.localeCompare(b));
    if (efforts.length) group.efforts = efforts;
  }

  // Disambiguate colliding display labels (e.g. `gemini-4-neon` and `gemini-pro-neon`).
  const counts = new Map<string, number>();
  for (const group of order) counts.set(group.label, (counts.get(group.label) ?? 0) + 1);
  for (const group of order) {
    if ((counts.get(group.label) ?? 0) > 1) {
      group.label = `${group.label} (${group.id})`;
    }
  }

  // Keep "auto" first if present.
  const autoIdx = order.findIndex((g) => g.id === "auto");
  if (autoIdx > 0) {
    const [auto] = order.splice(autoIdx, 1);
    order.unshift(auto);
  }

  return order;
}

/** Resolve a requested base model + effort back to a concrete backend model ID and effort. */
export function resolveGeminiVariant(
  groups: readonly GeminiModelGroup[],
  requestedModel: string,
  effort: string,
): { model: string; effort: string } {
  const group = groups.find((g) => g.id === requestedModel);
  if (!group) return { model: requestedModel, effort };
  if (group.variants[effort]) return { model: group.variants[effort], effort };
  if (group.hasBase) return { model: group.id, effort };
  if (group.efforts?.length) {
    const picked = nearestEffort(group.efforts, effort);
    return { model: group.variants[picked], effort: picked };
  }
  return { model: requestedModel, effort };
}

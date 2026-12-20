// Shared reasoning-effort ordering and fallback logic used by both the server and viewer.

export const ORDERED_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] as const;

/** True when `effort` sits on the ordered reasoning-effort scale. */
export function isOrderedEffort(effort: string): boolean {
  return ORDERED_EFFORTS.includes(effort as (typeof ORDERED_EFFORTS)[number]);
}

/** Pick exact match, else nearest lower effort on the scale, else nearest higher, else first available. */
export function nearestEffort(available: readonly string[], wanted: string): string {
  if (available.includes(wanted)) return wanted;
  const wIdx = ORDERED_EFFORTS.indexOf(wanted as (typeof ORDERED_EFFORTS)[number]);
  if (wIdx < 0) return available[0] ?? wanted;
  let bestLower = -1;
  let bestLowerEffort: string | null = null;
  let bestHigher = Infinity;
  let bestHigherEffort: string | null = null;
  for (const e of available) {
    const idx = ORDERED_EFFORTS.indexOf(e as (typeof ORDERED_EFFORTS)[number]);
    if (idx < 0) continue;
    if (idx < wIdx && idx > bestLower) {
      bestLower = idx;
      bestLowerEffort = e;
    } else if (idx > wIdx && idx < bestHigher) {
      bestHigher = idx;
      bestHigherEffort = e;
    }
  }
  return bestLowerEffort ?? bestHigherEffort ?? available[0] ?? wanted;
}

/**
 * Pick `wanted` (or nearest lower ordered effort when compatible), else `fallback`
 * (or nearest lower ordered effort), else `defaultEffort` if available, else the first option.
 */
export function chooseEffort(
  available: readonly string[],
  defaultEffort: string,
  wanted?: string,
  fallback?: string,
): string {
  const hasOrdered = available.some(isOrderedEffort);
  if (wanted && available.includes(wanted)) return wanted;
  if (wanted && hasOrdered && isOrderedEffort(wanted)) return nearestEffort(available, wanted);
  if (fallback && available.includes(fallback)) return fallback;
  if (fallback && hasOrdered && isOrderedEffort(fallback)) return nearestEffort(available, fallback);
  return available.includes(defaultEffort) ? defaultEffort : (available[0] ?? defaultEffort);
}

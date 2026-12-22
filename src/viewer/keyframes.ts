// Where to keep copies of the layers, so any moment of a recording is a short way from one,
// and which copy (or stored picture) is the quickest place to start from. The layers don't
// depend on each other, so each is planned, and rebuilt, on its own.

import { LAYERS, type LayerName } from "../shared/types.js";
import type { Op } from "./timeline.js";

/** Copying a kept layer back, on the scale of Op.cost. */
const COPY_COST = 0.3;

export type Start =
  /** carry on from what is on the layer now */
  | { kind: "here"; from: number }
  /** put back the copy kept after `from` ops */
  | { kind: "copy"; from: number }
  /** an op that replaces the whole layer, or, at 0, the empty sheet */
  | { kind: "fresh"; from: number };

/** The ops that touch one layer, with a running total of their cost. */
class LayerRun {
  /** indexes into the recording's ops */
  readonly ops: number[] = [];
  /** ops that replace the whole layer */
  private readonly pictures: number[] = [];
  private readonly total: number[] = [0];

  add(i: number, op: Op): void {
    this.ops.push(i);
    if (op.kind === "picture") this.pictures.push(i);
    this.total.push(this.total[this.total.length - 1]! + op.cost);
  }

  /** What ops [from, to) cost on this layer. */
  cost(from: number, to: number): number {
    return this.total[below(this.ops, to)]! - this.total[below(this.ops, from)]!;
  }

  /** The last op before `n` that replaces the whole layer, or -1. */
  picture(n: number): number {
    return this.pictures[below(this.pictures, n) - 1] ?? -1;
  }

  /** That op's picture can't be loaded: it changes nothing after all. */
  lose(i: number): void {
    const at = this.pictures.indexOf(i);
    if (at >= 0) this.pictures.splice(at, 1);
  }
}

/** How many of a sorted list's numbers are below `n`. */
function below(list: readonly number[], n: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]! < n) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Keyframes {
  private readonly runs: Record<LayerName, LayerRun>;
  private readonly wanted: Record<LayerName, Set<number>>;

  /**
   * Plan at most `max` copies in all, each about `gap` of rendering from the next; if that
   * would take more than `max`, they are spread further apart.
   */
  constructor(
    private readonly ops: readonly Op[],
    gap: number,
    readonly max: number,
  ) {
    this.runs = Object.fromEntries(LAYERS.map((l) => [l, new LayerRun()])) as Record<LayerName, LayerRun>;
    ops.forEach((op, i) => {
      for (const l of op.layers) this.runs[l].add(i, op);
    });
    let plan = this.plan(gap);
    while (plan.count > max) plan = this.plan((gap *= 1.3));
    this.wanted = plan.wanted;
  }

  private plan(gap: number): { wanted: Record<LayerName, Set<number>>; count: number } {
    const wanted = {} as Record<LayerName, Set<number>>;
    let count = 0;
    for (const l of LAYERS) {
      const cuts = new Set<number>();
      let since = 0;
      for (const i of this.runs[l].ops) {
        const op = this.ops[i]!;
        // a stored picture is a place to start from already
        since = op.kind === "picture" ? op.cost : since + op.cost;
        if (since < gap || op.kind === "picture") continue;
        cuts.add(i + 1);
        since = 0;
      }
      wanted[l] = cuts;
      count += cuts.size;
    }
    return { wanted, count };
  }

  /** Whether to keep a copy of `layer` once the first `n` ops are on it. */
  wants(layer: LayerName, n: number): boolean {
    return this.wanted[layer].has(n);
  }

  /** How many copies the plan holds. */
  get count(): number {
    return LAYERS.reduce((sum, l) => sum + this.wanted[l].size, 0);
  }

  /** The stored picture of op `i` is gone from the recording. */
  lose(i: number): void {
    for (const l of this.ops[i]!.layers) this.runs[l].lose(i);
  }

  /** What it costs to bring `layer` from `from` ops to `to`. */
  cost(layer: LayerName, from: number, to: number): number {
    return this.runs[layer].cost(from, to);
  }

  /**
   * The quickest way to get the first `n` ops onto `layer`, which has `here` ops on it now;
   * `kept` are the copies made so far.
   */
  start(layer: LayerName, n: number, here: number, kept: Iterable<number>): Start {
    const run = this.runs[layer];
    const picture = run.picture(n);
    // what lies before the last whole picture no longer shows
    let best: Start = { kind: "fresh", from: Math.max(0, picture) };
    let cost = run.cost(best.from, n);
    for (const k of kept) {
      if (k > n || k <= picture) continue;
      const c = COPY_COST + run.cost(k, n);
      if (c < cost) [best, cost] = [{ kind: "copy", from: k }, c];
    }
    if (here <= n && here > picture && run.cost(here, n) <= cost) best = { kind: "here", from: here };
    return best;
  }
}

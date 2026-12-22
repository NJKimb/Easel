// Live ink: while the model is still writing a `draw` call, every stroke whose JSON is
// complete goes straight onto the pen. The person watching sees the first stroke while
// the model is still composing the last one.
//
// A stroke in the streamed `strokes` array is complete once the next one has begun, or
// the block has ended. When the tool call is finally run, the draw tool claims what live
// ink queued and only draws what is left. If the turn fails (refusal, error, abort), the
// strokes are taken back.

import type { PenDriver, QueuedStroke } from "./pen.js";
import type { Studio } from "./studio.js";
import type { LiveInkClaim } from "./tools.js";
import { drawNote, planGesture, resolveStyle, strokeSchema, strokeSeed, type DrawInput } from "./validate.js";

interface Pending extends LiveInkClaim {
  noted: boolean;
}

export class LiveInk {
  private claims = new Map<string, Pending>();
  private current: { id: string; live: boolean } | null = null;
  private sawOtherTool = false;
  /** the sheet these strokes belong to; mark ids start over on the next one */
  private readonly epoch: number;

  /** One per drawing: create it once the studio has its fresh sheet. */
  constructor(
    private readonly studio: Studio,
    private readonly pen: PenDriver,
  ) {
    this.epoch = studio.epoch;
  }

  /** A new assistant message is starting. */
  beginMessage(): void {
    this.current = null;
    this.sawOtherTool = false;
  }

  /** A content block started. Only draw calls that come before any other tool call go live. */
  blockStart(block: { type: string; id?: string; name?: string }): void {
    if (block.type !== "tool_use") return;
    if (block.name === "draw" && !this.sawOtherTool && block.id) {
      this.current = { id: block.id, live: true };
    } else {
      this.current = null;
      this.sawOtherTool = true;
    }
  }

  /** The partial input of the current block grew. */
  inputSnapshot(snapshot: unknown): void {
    const cur = this.current;
    if (!cur?.live) return;
    const s = snapshot as Partial<DrawInput> | undefined;
    if (!s || !Array.isArray(s.strokes) || s.strokes.length < 2) return;
    this.queueUpTo(cur, s, s.strokes.length - 1);
  }

  /** The current block is complete; its input is final. */
  blockDone(block: { type: string; id?: string; input?: unknown }): void {
    const cur = this.current;
    if (!cur || block.type !== "tool_use" || block.id !== cur.id) return;
    const s = block.input as Partial<DrawInput> | undefined;
    if (cur.live && s && Array.isArray(s.strokes)) this.queueUpTo(cur, s, s.strokes.length);
    this.current = null;
  }

  /** Hand over what was queued for a tool call (the draw tool calls this). */
  claim(callId: string): LiveInkClaim | null {
    const c = this.claims.get(callId);
    if (!c) return null;
    this.claims.delete(callId);
    return c;
  }

  /** Take back every stroke nobody claimed (the turn failed). Returns how many. */
  async rollback(): Promise<number> {
    const all = [...this.claims.values()];
    this.claims.clear();
    this.current = null;
    if (!all.length) return 0;
    const queued = all.flatMap((c) => c.queued);
    await Promise.allSettled(queued.map((q) => q.done));
    if (this.studio.epoch !== this.epoch) return 0;
    if (!this.studio.stopped) this.studio.removeMarks(new Set(queued.map((q) => q.id)));
    return queued.length;
  }

  private queueUpTo(cur: { id: string; live: boolean }, input: Partial<DrawInput>, upTo: number): void {
    if (this.studio.epoch !== this.epoch) return;
    if (!input.tool) {
      // the brush fields come after the strokes: wait for the finished call instead
      cur.live = false;
      return;
    }
    let claim = this.claims.get(cur.id);
    if (!claim) {
      const r = resolveStyle({ ...input, tool: input.tool });
      if (!r.ok) {
        cur.live = false;
        return;
      }
      if (this.studio.marks.length + (input.strokes?.length ?? 0) > this.studio.limits.maxMarks) {
        cur.live = false;
        return;
      }
      claim = { style: r.style, inputs: [], queued: [], noted: false };
      this.claims.set(cur.id, claim);
    }
    const st = this.studio;
    for (let i = claim.inputs.length; i < upTo; i++) {
      const parsed = strokeSchema.safeParse(input.strokes![i]);
      if (!parsed.success) {
        cur.live = false;
        return;
      }
      const raw = parsed.data;
      const id = st.allocId();
      const seed = strokeSeed(id);
      const p = planGesture(raw, i, st.width, st.height, seed, claim.style.brush);
      if (!p.ok) {
        cur.live = false; // the draw tool will report the problem
        return;
      }
      if (!claim.noted) {
        claim.noted = true;
        st.setStatus({ state: "drawing" });
        st.addFeed("note", drawNote(typeof input.note === "string" ? input.note : undefined, claim.style, "live"));
      }
      const q: QueuedStroke = this.pen.stroke({ ...claim.style, seed }, p.samples, id);
      q.done.catch(() => undefined);
      claim.inputs.push(JSON.stringify(raw));
      claim.queued.push(q);
    }
  }
}

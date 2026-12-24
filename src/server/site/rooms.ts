// Every user of a hosted Easel has a room: a studio of their own with its pen, recorder,
// reference images and artist. A room opens when its user comes in and is cleared once nobody
// has been in it for a while. What is in it can't be reached from another.

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { CANVAS_PRESETS, DEFAULT_PAPER, type CanvasSpec } from "../../shared/types.js";
import type { ActivityState, ClientMsg } from "../../shared/protocol.js";
import { viewerControls, type StartResult } from "../controls.js";
import { createDesk, type Desk } from "../http.js";
import { PenDriver } from "../pen.js";
import { DEFAULT_EFFORT, DEFAULT_MODEL, linkedProviders, type Providers } from "../providers/index.js";
import { Recorder } from "../recorder.js";
import { ReferenceStore } from "../reference.js";
import { Runner } from "../runner.js";
import { Studio } from "../studio.js";
import type { ToolEnv } from "../tools.js";
import type { Accounts, User } from "./accounts.js";
import { Guests } from "./guests.js";
import { keySource } from "./links.js";

const SHEET: CanvasSpec = { ...CANVAS_PRESETS.landscape, paper: DEFAULT_PAPER };
const MAX_MARKS = 1500;
const MAX_TURNS = 160;
const AT_WORK: readonly ActivityState[] = ["thinking", "drawing", "looking"];
/** How long an empty room is kept, so a user who comes back finds the easel as they left it. */
const KEEP_MS = 30 * 60_000;
/** How long to give a halted model to let go. */
const GOODBYE_MS = 3000;

export interface RoomOptions {
  viewerDir: string;
  /** holds a folder for each user */
  usersDir: string;
  publicUrl: string;
  /** drawings in the making at once, over all users */
  maxDrawing: number;
  /** recordings a user may keep */
  maxRecordings: number;
  /** the model backends for a user (stand-ins, in tests) */
  providers?: (user: User) => Providers;
}

export interface Room {
  readonly desk: Desk;
  readonly runner: Runner;
  /** the user's own tools, which draw here too */
  readonly guests: Guests;
  readonly atWork: () => boolean;
  close(): Promise<void>;
}

export class Rooms {
  private readonly open = new Map<string, { room: Room; lastSeen: number }>();

  constructor(
    private readonly accounts: Accounts,
    private readonly opts: RoomOptions,
  ) {}

  /** The user's room, opened if it has to be. */
  for(user: User): Room {
    let known = this.open.get(user.id);
    if (!known) this.open.set(user.id, (known = { room: this.furnish(user), lastSeen: 0 }));
    known.lastSeen = Date.now();
    return known.room;
  }

  /** The user's room, if it is open. */
  peek(userId: string): Room | undefined {
    return this.open.get(userId)?.room;
  }

  /** Clear the rooms nobody has been in for a while. */
  tidy(now = Date.now()): void {
    for (const [id, known] of this.open) {
      if (known.room.desk.viewers() || known.room.atWork()) known.lastSeen = now;
      else if (now - known.lastSeen > KEEP_MS) void this.clear(id);
    }
  }

  async clear(userId: string): Promise<void> {
    const known = this.open.get(userId);
    if (!known) return;
    this.open.delete(userId);
    await known.room.close();
  }

  /** Erase all of a user's drawings, for good. */
  async erase(userId: string): Promise<void> {
    await this.clear(userId);
    await rm(this.folder(userId), { recursive: true, force: true });
  }

  async close(): Promise<void> {
    await Promise.all([...this.open.keys()].map((id) => this.clear(id)));
  }

  private folder(userId: string): string {
    if (!/^[0-9a-f]+$/.test(userId)) throw new Error("not a user id"); // it becomes a path
    return join(this.opts.usersDir, userId);
  }

  private furnish(user: User): Room {
    const { accounts, opts } = this;
    const source = (provider: "claude" | "codex" | "gemini") => keySource(accounts, user.id, provider);
    const providers = opts.providers?.(user) ?? linkedProviders({ claude: source("claude"), codex: source("codex"), gemini: source("gemini") });
    const sessionsDir = join(this.folder(user.id), "sessions");
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

    const studio = new Studio(SHEET, "runner", { maxMarks: MAX_MARKS, maxTurns: MAX_TURNS });
    studio.viewerUrl = opts.publicUrl;
    const pen = new PenDriver(studio);
    const recorder = new Recorder(studio, sessionsDir, { keepTrash: false });
    const references = new ReferenceStore();
    const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "webp", glimpses: true, critique: true };
    const runner = new Runner(studio, pen, env, providers, { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, maxTurns: MAX_TURNS, liveInk: true });
    const runnerAtWork = () => !guests.onEasel() && AT_WORK.includes(studio.activity);
    const atWork = () => runnerAtWork() || guests.atWork();
    /** Why the user can't have another drawing now, whoever is to draw it. */
    const noMore = (): string | null =>
      recorder.list().length >= opts.maxRecordings
        ? `You have ${opts.maxRecordings} drawings, which is as many as this site keeps. Delete some under Drawings first.`
        : this.full(user.id);
    const guests: Guests = new Guests({
      studio,
      pen,
      recorder,
      sheet: SHEET,
      publicUrl: opts.publicUrl,
      refusal: () => (runnerAtWork() ? "The site is drawing for this person right now. Let it finish, or ask them to press Stop there." : noMore()),
      makeRoom: async () => {
        runner.halt();
        await runner.settled();
      },
    });

    const controls = viewerControls({ studio, recorder, references, runner, sheet: SHEET });
    /** for a drawing by a connected tool: the runner has no part in it, and must not wake up over it */
    const guestControls = viewerControls({ studio, recorder, runner: null, sheet: SHEET });
    const refusal = (msg: Extract<ClientMsg, { type: "start" }>): string | null => {
      const { model } = runner.resolve(msg.model, msg.effort);
      const info = providers.for(model)!.info();
      if (info.setupHint) return `There is no API key linked for ${info.label}. Open Account to link one, or pick another model.`;
      return noMore();
    };
    const desk = createDesk(studio, {
      viewerDir: opts.viewerDir,
      recorder,
      references,
      hosted: true,
      runnerChoices: () => {
        const choices = runner.choices();
        // suggest a model the user can draw with: one of the first service they have linked
        const ready = choices.providers.find((p) => !p.setupHint);
        const defaultModel = choices.models.find((m) => m.provider === ready?.id)?.id ?? choices.defaultModel;
        return { ...choices, defaultModel, sheet: SHEET };
      },
      refreshChoices: (heard) => runner.refreshModels(heard),
      onClientMessage: (msg): StartResult | Promise<StartResult> | void => {
        const error = msg.type === "start" ? refusal(msg) : null;
        if (error) return { ok: false, error };
        return msg.type !== "start" && guests.onEasel() ? guestControls(msg) : controls(msg);
      },
    });

    return {
      desk,
      runner,
      guests,
      atWork,
      close: async () => {
        desk.close();
        await guests.close();
        runner.halt();
        await Promise.race([runner.settled(), new Promise((r) => setTimeout(r, GOODBYE_MS).unref())]);
        recorder.end();
      },
    };
  }

  /** Why another drawing can't be started now, if it can't. A user's own drawing makes room for their next. */
  private full(userId: string): string | null {
    let busy = 0;
    for (const [id, { room }] of this.open) if (id !== userId && room.atWork()) busy++;
    return busy >= this.opts.maxDrawing ? "All the easels are in use right now. Try again in a few minutes." : null;
  }
}

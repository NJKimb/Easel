// Every user of the site has a room: a studio of their own with its pen, recorder,
// reference images and artist. A room opens when its user comes in and is cleared once nobody
// has been in it for a while. What is in it can't be reached from another.

import { mkdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { CANVAS_PRESETS, DEFAULT_PAPER, type CanvasSpec } from "../../shared/types.js";
import type { ActivityState, ClientMsg } from "../../shared/protocol.js";
import { viewerControls, type StartResult } from "../controls.js";
import { createDesk, type Desk } from "../http.js";
import { Limiter } from "./limits.js";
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
/** With this many rooms open, empty ones are cleared sooner: each holds some 20 MB of paper. */
const PLENTY_OF_ROOMS = 40;
const KEEP_LESS_MS = 5 * 60_000;
/** What a viewer may send in a minute. Every message is written to the recording. */
const PER_MINUTE = { nudge: 20, other: 120 };
/** Messages that may wait for an artist who has stopped. */
const NUDGES_WAITING = 20;
/** Starts at once in one room. Carrying on with an earlier drawing rebuilds it first, and only the last start counts. */
const MAX_STARTING = 3;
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
  /** what a user's recordings may take on the disk together, in MB */
  maxStorageMb: number;
  /** the model backends for a user (stand-ins, in tests) */
  providers?: (user: User) => Providers;
}

export interface Room {
  readonly desk: Desk;
  readonly runner: Runner;
  /** the user's own tools, which draw here too */
  readonly guests: Guests;
  /** whether it takes one of the site's places for drawings: a paused drawing gives it up */
  readonly atWork: () => boolean;
  close(): Promise<void>;
}

export class Rooms {
  private readonly open = new Map<string, { room: Room; lastSeen: number }>();
  /** the rooms that are being cleared */
  private readonly closing = new Map<string, Promise<void>>();

  constructor(
    private readonly accounts: Accounts,
    private readonly opts: RoomOptions,
  ) {}

  /** The user's room, opened if it has to be. */
  for(user: User): Room {
    let known = this.open.get(user.id);
    if (!known) {
      if (this.open.size >= PLENTY_OF_ROOMS) this.tidy(Date.now(), KEEP_LESS_MS);
      this.open.set(user.id, (known = { room: this.furnish(user), lastSeen: 0 }));
    }
    known.lastSeen = Date.now();
    return known.room;
  }

  /** The user's room, if it is open. */
  peek(userId: string): Room | undefined {
    return this.open.get(userId)?.room;
  }

  /** Clear the rooms nobody has been in for a while. */
  tidy(now = Date.now(), keepMs = KEEP_MS): void {
    for (const [id, known] of this.open) {
      if (known.room.desk.viewers() || known.room.atWork()) known.lastSeen = now;
      else if (now - known.lastSeen > keepMs) void this.clear(id);
    }
  }

  /** Send away the tools whose token has been replaced or taken back without this server hearing of it. */
  checkGuests(): void {
    for (const [id, { room }] of this.open) if (room.guests.outdated(this.accounts.toolTokenSince(id))) void room.guests.disconnect();
  }

  async clear(userId: string): Promise<void> {
    const known = this.open.get(userId);
    if (!known) return this.closing.get(userId);
    this.open.delete(userId);
    // one that was still closing when its user came back and left again goes first
    const closed = Promise.all([this.closing.get(userId), known.room.close()]).then(() => undefined);
    this.closing.set(userId, closed);
    await closed.finally(() => {
      if (this.closing.get(userId) === closed) this.closing.delete(userId);
    });
  }

  /** Erase all of a user's drawings, for good. */
  async erase(userId: string): Promise<void> {
    await this.clear(userId);
    await rm(this.folder(userId), { recursive: true, force: true });
  }

  async close(): Promise<void> {
    await Promise.all([...this.open.keys(), ...this.closing.keys()].map((id) => this.clear(id)));
  }

  private folder(userId: string): string {
    if (!/^[0-9a-f]+$/.test(userId)) throw new Error("not a user id"); // it becomes a path
    return join(this.opts.usersDir, userId);
  }

  private furnish(user: User): Room {
    const { accounts, opts } = this;
    const providers = opts.providers?.(user) ?? linkedProviders((service) => keySource(accounts, user.id, service));
    const sessionsDir = join(this.folder(user.id), "sessions");
    mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });

    const studio = new Studio(SHEET, "runner", { maxMarks: MAX_MARKS, maxTurns: MAX_TURNS });
    const pen = new PenDriver(studio);
    const recorder: Recorder = new Recorder(studio, sessionsDir, { maxBytes: opts.maxStorageMb * 1024 * 1024 }, {
      full: () => {
        // a connected tool hears of it at its next call, and may still sign what it has
        if (guests.onEasel()) return void studio.addFeed("system", noSpace);
        studio.stop(noSpace);
        runner.halt();
        recorder.saveFinal();
      },
      takeDown: async () => {
        const { epoch } = studio;
        const over = () => studio.epoch === epoch && !starting && !guests.isStarting() && ["stopped", "done", "error"].includes(studio.activity);
        if (!over()) return false;
        // it may only just have been stopped
        await runner.letGo();
        await studio.exclusive(async () => undefined).catch(() => undefined);
        // from here on nothing waits, so nobody can begin in between
        if (!over() || !runner.dismiss()) return false;
        recorder.end();
        studio.mode = "runner";
        studio.reset(SHEET);
        return true;
      },
    });
    const noSpace = `Your drawings take up ${opts.maxStorageMb} MB, which is as much as this site keeps for one person. Delete some under Drawings first.`;
    const references = new ReferenceStore();
    const env: ToolEnv = { studio, pen, mode: "runner", imageFormat: "webp", glimpses: true, critique: true };
    const runner = new Runner(studio, pen, env, providers, { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, maxTurns: MAX_TURNS, liveInk: true });
    const runnerAtWork = () => !guests.onEasel() && AT_WORK.includes(studio.activity);
    /** a drawing that is being carried on with is rebuilt first, and has its place already */
    let starting = 0;
    const atWork = () => starting > 0 || (!studio.paused && (runnerAtWork() || guests.busy()));
    const limiter = new Limiter(60_000);
    /** Why the user can't have another drawing now, whoever is to draw it. */
    const noMore = (): string | null =>
      recorder.list().length >= opts.maxRecordings
        ? `You have ${opts.maxRecordings} drawings, which is as many as this site keeps. Delete some under Drawings first.`
        : recorder.isFull()
          ? noSpace
          : this.full(user.id);
    const guests: Guests = new Guests({
      studio,
      pen,
      recorder,
      sheet: SHEET,
      publicUrl: opts.publicUrl,
      full: () => this.full(user.id),
      noSpace: () => (recorder.isFull() ? noSpace : null),
      refusal: () => (runnerAtWork() || starting ? "The site is drawing for this person right now. Let it finish, or ask them to press Stop there." : noMore()),
      makeRoom: async () => {
        runner.halt();
        await runner.settled();
      },
    });

    const controls = viewerControls({ studio, recorder, references, runner, sheet: SHEET, refusal: () => (recorder.isFull() ? noSpace : null) });
    /** for a drawing by a connected tool: the runner has no part in it, and must not wake up over it */
    const guestControls = viewerControls({ studio, recorder, runner: null, sheet: SHEET });
    const refusal = (msg: Extract<ClientMsg, { type: "start" }>): string | null => {
      const { model } = runner.resolve(msg.model, msg.effort);
      const info = providers.for(model)!.info();
      if (starting >= MAX_STARTING) return "A drawing is being started already. Give it a moment.";
      if (guests.isStarting()) return "One of your own tools is starting a drawing right now.";
      if (info.setupHint) return `There is no API key linked for ${info.label}. Open Account to link one, or pick another model.`;
      return noMore();
    };
    const desk = createDesk(studio, {
      viewerDir: opts.viewerDir,
      recorder,
      references,
      runnerChoices: () => {
        const choices = runner.choices();
        // suggest a model the user can draw with: one of the first service they have linked
        const ready = choices.providers.find((p) => !p.setupHint);
        const defaultModel = choices.models.find((m) => m.provider === ready?.id)?.id ?? choices.defaultModel;
        return { ...choices, defaultModel, sheet: SHEET };
      },
      refreshChoices: (heard) => runner.refreshModels(heard),
      onClientMessage: (msg): StartResult | Promise<StartResult> | void => {
        if (msg.type === "control" && msg.action === "stop" && studio.stopped) return;
        const kind = msg.type === "nudge" ? "nudge" : "other";
        const tooMany = limiter.allow(kind, PER_MINUTE[kind]) ? null : "That was a lot in a short time. Wait a minute.";
        if (msg.type === "start") {
          const error = tooMany ?? refusal(msg);
          if (error) return { ok: false, error };
          starting++;
          return (async () => controls(msg) as StartResult | Promise<StartResult>)().finally(() => void starting--);
        }
        if (tooMany) return;
        // these can set the artist to work again, and that takes a place too
        const wakes = msg.type === "nudge" ? !guests.onEasel() && !studio.stopped && !studio.paused : msg.type === "control" && msg.action === "resume";
        if (wakes && guests.isStarting()) return; // the easel is being cleared for it
        if (msg.type === "nudge" && studio.nudges.length >= NUDGES_WAITING) return;
        const full = !wakes ? null : !guests.onEasel() && recorder.isFull() ? noSpace : !atWork() ? this.full(user.id) : null;
        if (full) return void studio.addFeed("system", full);
        return guests.onEasel() ? guestControls(msg) : controls(msg);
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
        studio.letGo();
        runner.halt();
        await Promise.race([runner.settled(), new Promise((r) => setTimeout(r, GOODBYE_MS).unref())]);
        recorder.close();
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

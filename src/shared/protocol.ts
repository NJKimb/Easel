// Messages between the server and the browser viewer (JSON over WebSocket).

import type { CanvasSpec, LayerName, PackedSample, Rect, StrokeStyle } from "./types.js";

export type Mode = "runner" | "mcp";

export type FeedKind = "prompt" | "thinking" | "say" | "note" | "look" | "nudge" | "review" | "system" | "error" | "finish";

export interface FeedItem {
  id: number;
  kind: FeedKind;
  text: string;
  /** an image the model saw: a data URL, or a server URL in replays */
  image?: string;
  /** ms since the session started */
  at: number;
  /** the color a note's strokes are drawn in; recordings from an earlier Easel lack it */
  tint?: string;
}

export type ActivityState =
  | "idle"
  | "thinking"
  | "drawing"
  | "looking"
  | "waiting"
  | "paused"
  | "done"
  | "stopped"
  | "error";

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Status {
  state: ActivityState;
  turn: number;
  maxTurns: number;
  marks: number;
  maxMarks: number;
  tokens: TokenUsage;
  model: string | null;
  sessionId: string | null;
  title: string | null;
}

export interface PenState {
  x: number;
  y: number;
  down: boolean;
  brush: StrokeStyle["brush"];
  color: string;
  size: number;
}

export type ProviderId = "claude" | "claude-code" | "codex-cli" | "codex" | "antigravity" | "gemini-cli" | "gemini" | "ollama";

export interface ModelChoice {
  id: string;
  label: string;
  provider: ProviderId;
  /** Shown next to the name, e.g. "no vision: draws blind". */
  note?: string;
  /** False when the model can't call tools, so it can't draw. */
  usable?: boolean;
  /** Overrides the provider's effort levels for this model, e.g. ["off"] for a model that can't think. */
  efforts?: string[];
}

/** How the start form presents one provider's models. */
export interface ProviderInfo {
  id: ProviderId;
  /** heading of its group in the model list */
  label: string;
  /** what the effort control is called for its models, e.g. "Effort" or "Thinking" */
  effortLabel: string;
  efforts: string[];
  /** the effort picked when the server's default doesn't apply to this provider */
  defaultEffort: string;
  /**
   * HTML shown under the form when the provider needs setting up (no credentials, not
   * running): while one of its models is selected, or always if it lists no models.
   */
  setupHint?: string;
}

export interface RunnerChoices {
  models: ModelChoice[];
  /** in the order the model list groups them */
  providers: ProviderInfo[];
  defaultModel: string;
  defaultEffort: string;
  /** the paper Easel was started with */
  sheet?: CanvasSpec;
}

/** A recorded session, as listed for replay. */
export interface SessionMeta {
  id: string;
  mode: string;
  prompt: string | null;
  model: string | null;
  effort: string | null;
  canvas: CanvasSpec;
  startedAt: string;
  finishedAt: string | null;
  title: string | null;
  statement: string | null;
  marks: number;
  // recordings made before Easel kept these lack them
  /** model turns so far (MCP: tool calls) */
  turns?: number;
  tokens?: TokenUsage;
  /** ms from the start to the last thing that happened */
  elapsedMs?: number;
  /** URL of the reference image it was drawn from, if any */
  reference?: string | null;
  /** the recording it carried on from, if any */
  continuedFrom?: string | null;
  /** the generation of brushes that drew it (see generations.ts); recordings of the first don't say */
  brushes?: number;
  /** what the recording takes on the disk, in bytes, as of the last save */
  bytes?: number;
}

export type ServerMsg =
  | {
      type: "hello";
      mode: Mode;
      canvas: CanvasSpec;
      layers: Record<LayerName, string | null>;
      pen: PenState;
      status: Status;
      feed: FeedItem[];
      active: { id: number; style: StrokeStyle; samples: PackedSample[] } | null;
      /** the mask that is on the paper right now, if any (see "stencil" below) */
      stencil?: { id: number; png: string } | null;
      speed: number;
      /** ms since the drawing began, on the same clock as the feed's times */
      elapsed?: number;
      runner: RunnerChoices | null;
      viewerUrl: string;
      /** this is a hosted Easel, and the viewer belongs to somebody who signed in */
      hosted?: boolean;
    }
  /**
   * A full-canvas mask: its alpha says where paint may land. It always comes before the strokes
   * whose style names it, and again if another mask was on the paper in between, so the last one
   * sent is the one in use. `png` is a data URL live, and a file URL in recordings.
   */
  | { type: "stencil"; id: number; png: string }
  | { type: "stroke_begin"; id: number; style: StrokeStyle }
  | { type: "pen"; x: number; y: number; down: boolean; id?: number; samples?: PackedSample[] }
  | { type: "stroke_end"; id: number }
  | { type: "stroke_cancel"; id: number }
  | { type: "layer_snapshot"; layer: LayerName; png: string }
  | { type: "fill_tap"; x: number; y: number; color: string; rect: Rect | null }
  | { type: "paper"; color: string }
  | { type: "feed"; item: FeedItem }
  | { type: "feed_append"; id: number; text: string }
  | { type: "status"; status: Status }
  | { type: "speed"; speed: number }
  | { type: "finished"; title: string; statement: string | null }
  /** the models on offer changed: looking for them goes on after the hello */
  | { type: "choices"; runner: RunnerChoices }
  | { type: "start_reply"; requestId?: string; ok: boolean; error?: string };

export type ClientMsg =
  | { type: "start"; requestId?: string; prompt: string; model?: string; effort?: string; canvas?: string; paper?: string; referenceId?: string; /** id of a recording to carry on with, on its own sheet */ continueFrom?: string }
  | { type: "nudge"; text: string }
  | { type: "control"; action: "pause" | "resume" | "stop" }
  | { type: "speed"; speed: number };

/** Pen speed multipliers the viewer offers. Infinity-like "instant" is sent as 0. */
export const SPEEDS = [0.25, 0.5, 1, 2, 4, 8, 0] as const;

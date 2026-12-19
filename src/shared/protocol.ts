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

export interface ModelChoice {
  id: string;
  label: string;
  provider: "claude" | "antigravity" | "gemini-cli" | "gemini" | "ollama";
  /** Shown next to the name, e.g. "no vision: draws blind". */
  note?: string;
  /** False when the model can't call tools, so it can't draw. */
  usable?: boolean;
  thinking?: boolean;
}

export interface RunnerChoices {
  models: ModelChoice[];
  /** Claude takes an effort level; Antigravity/Gemini take a thinking level; Gemini CLI uses default; Ollama switches thinking off/on. */
  efforts: { claude: string[]; antigravity: string[]; geminiCli: string[]; gemini: string[]; ollama: string[] };
  defaultModel: string;
  defaultEffort: string;
  credentials: boolean;
  geminiCredentials: boolean;
  antigravity: { installed: boolean; signedIn: boolean };
  geminiCli: { installed: boolean };
  ollama: { url: string; reachable: boolean };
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
      speed: number;
      runner: RunnerChoices | null;
      viewerUrl: string;
    }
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
  | { type: "finished"; title: string; statement: string | null };

export type ClientMsg =
  | { type: "start"; prompt: string; model?: string; effort?: string; canvas?: string; paper?: string }
  | { type: "nudge"; text: string }
  | { type: "control"; action: "pause" | "resume" | "stop" }
  | { type: "speed"; speed: number };

/** Pen speed multipliers the viewer offers. Infinity-like "instant" is sent as 0. */
export const SPEEDS = [0.25, 0.5, 1, 2, 4, 8, 0] as const;

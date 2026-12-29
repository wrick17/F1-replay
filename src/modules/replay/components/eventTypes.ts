import type { TimelineEventType } from "../types/replay.types";

export const EVENT_TYPES: Record<TimelineEventType, { label: string; color: string }> = {
  radio: { label: "Team radio", color: "#3b82f6" },
  overtake: { label: "Overtake", color: "#22c55e" },
  flag: { label: "Flag", color: "#eab308" },
  "safety-car": { label: "Safety car", color: "#ef4444" },
  pit: { label: "Pit stop", color: "#6b7280" },
  "race-control": { label: "Race control", color: "#a855f7" },
};

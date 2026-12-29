import { X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { TeamChip } from "../../shared";
import type { DriverRenderState, TelemetryRow, TimelineEvent } from "../types/replay.types";
import { formatTime, getCompoundBadge, getCompoundLabel } from "../utils/format.util";

export type ReplayGameHUDProps = {
  rows: TelemetryRow[];
  driverStates: Record<number, DriverRenderState>;
  events: TimelineEvent[];
  currentTimeMs: number;
  startTimeMs: number;
  onSeek: (time: number) => void;
  telemetryPanel: ReactNode;
  eventsPanel: ReactNode;
  followDriver: number | null;
  onFollowDriver: (id: number | null) => void;
};

/** The panels over the 3D scene. */
export const ReplayGameHUD = ({
  rows,
  driverStates,
  events,
  currentTimeMs,
  startTimeMs,
  onSeek,
  telemetryPanel,
  eventsPanel,
  followDriver,
  onFollowDriver,
}: ReplayGameHUDProps) => {
  const [inspector, setInspector] = useState<"telemetry" | "events">("telemetry");
  const currentLap = (rows.find((row) => row.position === 1) ?? rows[0])?.lap;
  const latestEvent = events.reduce<TimelineEvent | null>(
    (latest, event) =>
      event.timestampMs <= currentTimeMs && (!latest || event.timestampMs > latest.timestampMs)
        ? event
        : latest,
    null,
  );

  return (
    <>
      <section className="replay-tower" aria-label="Race classification">
        <div className="replay-tower-head">
          Lap {currentLap || "–"}
          {followDriver === null ? (
            <span>Click to follow</span>
          ) : (
            <button type="button" onClick={() => onFollowDriver(null)}>
              <X size={13} aria-hidden="true" /> Stop following
            </button>
          )}
        </div>
        <div className="replay-scroll">
          {rows.map((row) => {
            const following = followDriver === row.driverNumber;
            const compound = getCompoundBadge(row.compound);
            return (
              <button
                type="button"
                className="replay-tower-row"
                key={row.driverNumber}
                aria-label={`${following ? "Stop following" : "Follow"} ${row.driverName}, position ${row.position ?? "unknown"}, ${getCompoundLabel(row.compound)} tyres, lap ${row.lap ?? "unknown"}`}
                aria-pressed={following}
                title={`${following ? "Stop following" : "Follow"} ${row.driverName}`}
                onClick={() => onFollowDriver(following ? null : row.driverNumber)}
              >
                <span>{row.position ?? "–"}</span>
                <TeamChip colour={driverStates[row.driverNumber]?.color ?? "#7d868f"} />
                <strong>{row.driverAcronym || row.driverNumber}</strong>
                <span className="replay-tyre" data-compound={compound}>
                  {compound}
                </span>
                <span>{row.lap ?? "–"}</span>
              </button>
            );
          })}
          {rows.length === 0 && <p className="site-muted px-3.5 pb-3">Waiting for timing data</p>}
        </div>
      </section>

      <aside className="replay-inspector" aria-label="Race data">
        <nav className="site-tabs" aria-label="Race data panels">
          {(["telemetry", "events"] as const).map((name) => (
            <button
              key={name}
              type="button"
              aria-current={inspector === name || undefined}
              onClick={() => setInspector(name)}
            >
              {name === "telemetry" ? "Telemetry" : "Events"}
            </button>
          ))}
        </nav>
        <div className="replay-inspector-pane" hidden={inspector !== "telemetry"}>
          {telemetryPanel}
        </div>
        <div className="replay-inspector-pane" hidden={inspector !== "events"}>
          {eventsPanel}
        </div>
        {latestEvent && inspector === "telemetry" && (
          <button
            className="replay-latest"
            type="button"
            title="Go to this moment"
            onClick={() => onSeek(latestEvent.timestampMs)}
          >
            <span>
              Latest event
              <time>{formatTime(latestEvent.timestampMs - startTimeMs)}</time>
            </span>
            {latestEvent.label}
          </button>
        )}
      </aside>
    </>
  );
};

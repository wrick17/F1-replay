import { LogOut, Video } from "lucide-react";
import { type ReactNode, type Ref, useImperativeHandle, useState } from "react";
import { formatLap } from "../../home/pages/sessionView";
import type { GameStats } from "../game/game.types";
import type { TrackViewProps } from "../types/replay.types";
import { SCALE } from "../utils/geometry.util";
import { replayMetersToWorld3D } from "../utils/track3d.util";
import { TrackMap } from "./TrackMap";

type DriveProps = Pick<
  TrackViewProps,
  "trackPath" | "surroundings" | "driverNames" | "driverStates"
> & {
  driver: number;
  ref: Ref<(stats: GameStats, reset: boolean) => void>;
};

const lapTime = (ms?: number | null) => (ms == null ? "–" : formatLap(ms / 1000));

// Only this readout receives the scene's reports. CSS moves the markers between them.
export function DriveHUD({
  ref,
  driver,
  trackPath,
  surroundings,
  driverNames,
  driverStates,
}: DriveProps) {
  const [report, setReport] = useState<{ stats: GameStats; reset: boolean }>();
  useImperativeHandle(ref, () => (stats, reset) => setReport({ stats, reset }), []);
  const stats = report?.stats;
  const cars = stats?.cars ?? [];
  const index = cars.findIndex((car) => car.driver === driver);
  const gap = (i: number, seconds?: number | null) => {
    if (seconds == null) return "–";
    const rival = cars[i]?.driver;
    return `${rival == null ? "" : (driverNames[rival] ?? `#${rival}`)}  ${seconds.toFixed(2)} s`;
  };
  const scale = replayMetersToWorld3D(surroundings) * SCALE;
  return (
    <>
      <section className="drive-panel drive-times" aria-label="Position and lap times">
        <div>
          <strong>
            <span className="sr-only">Position </span>P{stats?.position ?? "–"}{" "}
            {driverNames[driver] ?? `#${driver}`}
          </strong>
          <strong>Lap {stats?.lap ?? "–"}</strong>
        </div>
        <dl>
          <dt>Ahead</dt>
          <dd>{gap(index - 1, stats?.gapAheadS)}</dd>
          <dt>Behind</dt>
          <dd>{gap(index + 1, stats?.gapBehindS)}</dd>
          <dt>Current</dt>
          <dd>{lapTime(stats?.lapMs)}</dd>
          <dt>Last</dt>
          <dd>{lapTime(stats?.lastLapMs)}</dd>
          <dt>Best</dt>
          <dd>{lapTime(stats?.bestLapMs)}</dd>
        </dl>
      </section>
      <TrackMap
        className="drive-panel drive-map"
        label="Circuit map. The white arrow marks your car."
        trackPath={trackPath}
        driverStates={driverStates}
        cars={cars.map(({ driver, x, z, yaw }) => ({ driver, x: x * scale, y: z * scale, yaw }))}
        chosen={driver}
        jump={report?.reset}
      />
      <section className="drive-panel drive-speed" aria-label="Car instruments">
        <div>
          <strong>{stats ? Math.round(stats.speedKph) : "–"}</strong> km/h <span>Gear</span>
          <strong>{stats?.gear === -1 ? "R" : (stats?.gear ?? "–")}</strong>
        </div>
        <div>
          <div className="drive-revs">
            <i style={{ transform: `scaleX(${Math.min(1, (stats?.rpm ?? 0) / 12000)})` }} />
          </div>
          {stats ? Math.round(stats.rpm) : "–"} rpm
        </div>
      </section>
      <output className="drive-notice">
        {stats?.phase === "countdown"
          ? `Start in ${Math.ceil(stats.countdownS)}`
          : stats?.offTrack
            ? "Off track"
            : ""}
      </output>
    </>
  );
}

export function DriveControls({
  fullscreen,
  sound,
  assists,
  onAssists,
  onboard,
  onOnboard,
  onLeave,
}: {
  fullscreen: ReactNode;
  sound: ReactNode;
  assists: boolean;
  onAssists: () => void;
  onboard: boolean;
  onOnboard: () => void;
  onLeave: () => void;
}) {
  return (
    <section className="drive-panel drive-controls" aria-label="Driving controls" tabIndex={-1}>
      <div>
        <button
          type="button"
          className="replay-button"
          aria-pressed={assists}
          aria-label="Driving assists"
          aria-keyshortcuts="G"
          title="Toggle assists (G)"
          onClick={onAssists}
        >
          Assists {assists ? "on" : "off"}
        </button>
        <button
          type="button"
          className="replay-button"
          aria-keyshortcuts="Escape L"
          title="Leave (Esc or L)"
          onClick={onLeave}
        >
          <LogOut size={16} /> Leave
        </button>
      </div>
      <div>
        <button
          type="button"
          className="replay-button"
          aria-pressed={onboard}
          aria-keyshortcuts="C"
          title="Onboard camera on or off (C)"
          onClick={onOnboard}
        >
          <Video size={16} /> Onboard {onboard ? "on" : "off"}
        </button>
      </div>
      <div>
        {sound}
        {fullscreen}
      </div>
      <details open>
        <summary aria-keyshortcuts="H" title="Toggle controls (H)">
          Controls (H)
        </summary>
        <table>
          <thead>
            <tr>
              <th scope="col">Action</th>
              <th scope="col">Keys</th>
              <th scope="col">Pad</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Steer</th>
              <td>A D / ← →</td>
              <td>Left stick</td>
            </tr>
            <tr>
              <th scope="row">Accelerate</th>
              <td>W / ↑</td>
              <td>RT</td>
            </tr>
            <tr>
              <th scope="row">Brake</th>
              <td>S / ↓</td>
              <td>LT</td>
            </tr>
            <tr>
              <th scope="row">Shift − / +</th>
              <td>Q / E</td>
              <td>LB / RB</td>
            </tr>
            <tr>
              <th scope="row">Reset</th>
              <td>R</td>
              <td>A</td>
            </tr>
            <tr>
              <th scope="row">Leave</th>
              <td>Esc / L</td>
              <td>Menu</td>
            </tr>
            <tr>
              <th scope="row">Assists</th>
              <td>G</td>
              <td />
            </tr>
            <tr>
              <th scope="row">Onboard</th>
              <td>C</td>
              <td />
            </tr>
            {sound && (
              <tr>
                <th scope="row">Sound</th>
                <td>N</td>
                <td />
              </tr>
            )}
            {fullscreen && (
              <tr>
                <th scope="row">Fullscreen</th>
                <td>F</td>
                <td />
              </tr>
            )}
          </tbody>
        </table>
        <p>{assists ? "Turn off assists to shift manually." : "Manual gears enabled."}</p>
      </details>
    </section>
  );
}

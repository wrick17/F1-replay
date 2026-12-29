import { Gamepad2, Minus, Plus, RotateCcw, RotateCw, Route, Video } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { AudioFrame, AudioPlace } from "../audio/audio.types";
import type { GameStats } from "../game/game.types";
import { useDriveInput } from "../hooks/useDriveInput";
import type { CarTelemetryPayload } from "../types/carTelemetry.types";
import type { ReplaySessionData } from "../types/openf1.types";
import type { TrackCorner, TrackViewProps } from "../types/replay.types";
import type { ReplayEnvironment } from "../utils/replayEnvironment.util";
import type { ReplayMapView3D, ReplaySavedView3D } from "../utils/replayScene3d.util";
import { openReplayScene3D, type ReplaySceneHost3D } from "../utils/replaySceneHost3d.util";
import { toTrackPoints3D } from "../utils/track3d.util";
import { DriveControls, DriveHUD } from "./DriveHUD";
import { Tooltip } from "./Tooltip";

/** The view to return to, for the circuit it belongs to. */
export type ReplaySavedScene3D = { track: TrackViewProps["trackPath"]; view: ReplaySavedView3D };

const CAMERA_BUTTONS = [
  {
    shortcut: "[",
    label: "Orbit left",
    Icon: RotateCcw,
    move: (scene: ReplaySceneHost3D) => scene.orbit(-Math.PI / 12),
  },
  {
    shortcut: "]",
    label: "Orbit right",
    Icon: RotateCw,
    move: (scene: ReplaySceneHost3D) => scene.orbit(Math.PI / 12),
  },
  {
    shortcut: "= Shift+=",
    label: "Zoom in",
    Icon: Plus,
    move: (scene: ReplaySceneHost3D) => scene.zoom(0.78),
  },
  {
    shortcut: "-",
    label: "Zoom out",
    Icon: Minus,
    move: (scene: ReplaySceneHost3D) => scene.zoom(1.28),
  },
];

/** Why the followed car cannot be driven, by the place the scene reports for it. */
const NO_DRIVING: Record<string, string> = {
  pit: "This car is in the pit lane. You can drive it once it is back on the track",
  none: "This car is not racing right now",
};

type TrackView3DProps = TrackViewProps & {
  sound: ReactNode;
  fullscreen: ReactNode;
  soundActive: boolean;
  seekId: number;
  audio: { onAudioFrame: (frame: AudioFrame) => void; onAudioPlace: (place: AudioPlace) => void };
  active: boolean;
  circuitKey?: number;
  corners: TrackCorner[];
  /** Degrees that recorded coordinates were turned counter-clockwise, so true north is known. */
  trackRotation: number;
  environment: ReplayEnvironment;
  telemetry?: CarTelemetryPayload | null;
  data?: ReplaySessionData | null;
  /** Matches the glass panels that now lie over the scene; null while there are none. */
  glassSelector: string | null;
  followDriver: number | null;
  onFollowDriver: (driverNumber: number | null) => void;
  /** The camera flies along the lap by itself. */
  tour: boolean;
  onTour: (tour: boolean) => void;
  /** The driver being played as in the driving game. */
  driving: number | null;
  assists: boolean;
  onAssists: () => void;
  /** The camera rides on the followed or driven car. */
  onboard: boolean;
  onOnboard: () => void;
  /** Starts the game as the followed driver, or ends it. */
  onDrive: (drive: boolean) => void;
  /** Kept by the page because this component is unmounted in 2D. */
  savedViewRef: RefObject<ReplaySavedScene3D | null>;
  /** Set while a scene can be moved between the 2D map (0) and the user's own view (1). */
  approachRef: RefObject<((progress: number, map: ReplayMapView3D | null) => void) | null>;
  /** False while a circuit is being built, so the page can keep the 2D map on screen. */
  onReady: (ready: boolean) => void;
  onProgress: (progress: number) => void;
  onTakeover: () => void;
  onError: (message: string) => void;
};

export default function TrackView3D(props: TrackView3DProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const latestPropsRef = useRef(props);
  const sceneRef = useRef<ReplaySceneHost3D | null>(null);
  const [canInitialize, setCanInitialize] = useState(false);
  const { followDriver, driving } = props;
  const report = useRef<((stats: GameStats, reset: boolean) => void) | null>(null);
  const reset = useDriveInput(sceneRef, driving, props.assists, props.onDrive);
  const driveButton = useRef<HTMLButtonElement>(null);
  const wasDriving = useRef(false);
  const [followPlace, setFollowPlace] = useState("track");
  /** The one place that decides whether the game can start; null when it can. */
  const cannotDrive =
    followDriver === null
      ? "Select a driver to drive as them"
      : driving === null
        ? (NO_DRIVING[followPlace] ?? null)
        : null;
  const riding = props.onboard && followDriver !== null && !props.tour;
  latestPropsRef.current = props;
  const hasTrack = useMemo(() => toTrackPoints3D(props.trackPath).length >= 3, [props.trackPath]);
  const frame = {
    driverStates: props.driverStates,
    driverNames: props.driverNames,
    selectedDrivers: props.selectedDrivers,
    environment: props.environment,
    telemetry: props.telemetry ?? null,
    data: props.data ?? null,
    follow: followDriver,
    tour: props.tour,
    onboard: props.onboard,
    soundActive: props.soundActive,
    seekId: props.seekId,
  };
  const frameRef = useRef(frame);
  const sentRef = useRef<typeof frame | null>(null);
  frameRef.current = frame;
  const drivers = Object.entries(props.driverStates)
    .filter(
      ([number, state]) =>
        Number(number) === followDriver ||
        (state.position && Number.isFinite(state.position.x) && Number.isFinite(state.position.y)),
    )
    .map(([number]) => Number(number))
    .sort(
      (a, b) =>
        (props.driverStates[a].racePosition ?? 99) - (props.driverStates[b].racePosition ?? 99),
    );

  useEffect(() => {
    const frame = requestAnimationFrame(() => setCanInitialize(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  const { trackPath, pitLanePath, surroundings, circuitKey } = props;
  useEffect(() => {
    const container = containerRef.current;
    if (!canInitialize || !container || !hasTrack) return;
    const { trackRotation, driverTeams, corners, savedViewRef, approachRef, onReady } =
      latestPropsRef.current;
    const saved = savedViewRef.current;
    const scene = openReplayScene3D(
      container,
      {
        trackPath,
        pitLanePath,
        surroundings,
        circuitKey,
        corners,
        trackRotation,
        driverTeams,
        frame: frameRef.current,
        savedView: saved?.track === trackPath ? saved.view : null,
        reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      },
      {
        ...latestPropsRef.current.audio,
        onProgress: (progress) => latestPropsRef.current.onProgress(progress),
        onReady: () => {
          scene.setActive(latestPropsRef.current.active);
          approachRef.current = scene.approach;
          latestPropsRef.current.onReady(true);
        },
        onStats: ({ followPlace = "track" }, view) => {
          setFollowPlace(followPlace);
          savedViewRef.current = { track: trackPath, view };
        },
        onFollow: (driverNumber) => latestPropsRef.current.onFollowDriver(driverNumber),
        onTakeover: () => latestPropsRef.current.onTakeover(),
        onTourEnd: () => latestPropsRef.current.onTour(false),
        onGame: (stats) => {
          if (stats) {
            report.current?.(stats, reset.current);
            if (stats.phase === "racing") reset.current = false;
          } else latestPropsRef.current.onDrive(false);
        },
        onError: (message) => latestPropsRef.current.onError(message),
      },
    );
    sceneRef.current = scene;
    sentRef.current = frameRef.current;
    return () => {
      sceneRef.current = null;
      latestPropsRef.current.onDrive(false);
      approachRef.current = null;
      onReady(false);
      scene.dispose();
    };
  }, [canInitialize, hasTrack, trackPath, pitLanePath, surroundings, circuitKey, reset]);

  useEffect(() => {
    sceneRef.current?.setActive(props.active);
  }, [props.active]);

  useEffect(() => {
    if (driving !== null)
      containerRef.current
        ?.querySelector<HTMLElement>(".drive-controls")
        ?.focus({ preventScroll: true });
    else if (wasDriving.current) driveButton.current?.focus({ preventScroll: true });
    wasDriving.current = driving !== null;
  }, [driving]);

  const { glassSelector } = props;
  useEffect(() => {
    const container = containerRef.current;
    if (!glassSelector || !container) return;
    const panels = [...document.querySelectorAll(glassSelector)];
    const measure = () => {
      const { left, top, width, height } = container.getBoundingClientRect();
      sceneRef.current?.glass(
        panels.map((panel) => {
          const box = panel.getBoundingClientRect();
          return [
            (box.left - left) / width,
            (box.top - top) / height,
            (box.right - left) / width,
            (box.bottom - top) / height,
          ];
        }),
      );
    };
    const observer = new ResizeObserver(measure);
    for (const element of [container, ...panels]) observer.observe(element);
    return () => observer.disconnect();
  }, [glassSelector]);

  // Only what changed is sent; a paused, untouched scene uses no animation loop.
  useEffect(() => {
    const sent = sentRef.current;
    if (!sceneRef.current || !sent) return;
    const changes = Object.fromEntries(
      Object.entries(frame).filter(([key, value]) => sent[key as keyof typeof frame] !== value),
    );
    sentRef.current = frame;
    if (Object.keys(changes).length) sceneRef.current.update(changes);
  });

  const selectDriver = (driverNumber: number | null) => {
    props.onFollowDriver(driverNumber);
    if (driverNumber === null) sceneRef.current?.reset();
  };
  return (
    <section
      ref={containerRef}
      className={`relative h-full w-full overflow-hidden bg-[#0b1217] ${props.className ?? ""}`}
      aria-label="Interactive 3D F1 circuit and driver positions"
    >
      {driving !== null && (
        <>
          <DriveControls
            sound={props.sound}
            fullscreen={props.fullscreen}
            assists={props.assists}
            onAssists={props.onAssists}
            onboard={props.onboard}
            onOnboard={props.onOnboard}
            onLeave={() => props.onDrive(false)}
          />
          <DriveHUD
            ref={report}
            driver={driving}
            trackPath={trackPath}
            surroundings={surroundings}
            driverNames={props.driverNames}
            driverStates={props.driverStates}
          />
        </>
      )}
      {hasTrack && driving === null && (
        <div className="replay-camera">
          <label htmlFor="track-3d-driver">Follow driver</label>
          <select
            id="track-3d-driver"
            className="site-select"
            value={followDriver ?? ""}
            onChange={(event) =>
              selectDriver(event.target.value ? Number(event.target.value) : null)
            }
            onKeyDown={(event) => {
              if (event.key.startsWith("Arrow")) event.stopPropagation();
            }}
          >
            <option value="">None</option>
            {drivers.map((driverNumber) => (
              <option key={driverNumber} value={driverNumber}>
                {props.driverStates[driverNumber].racePosition ?? "–"}{" "}
                {props.driverNames[driverNumber] ?? `#${driverNumber}`}
                {props.driverStates[driverNumber].locationStatus === "stale"
                  ? " (last known place)"
                  : ""}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="replay-button"
            aria-keyshortcuts="R"
            title="Reset view (R)"
            onClick={() => selectDriver(null)}
          >
            Reset
          </button>
          <button
            type="button"
            className="replay-button"
            aria-pressed={props.tour}
            aria-keyshortcuts="O"
            title={props.tour ? "Stop the tour (O)" : "Fly along the track and see its corners (O)"}
            onClick={() => props.onTour(!props.tour)}
          >
            <Route size={16} /> Tour
          </button>
          <Tooltip
            content={
              followDriver === null
                ? "Select a driver to ride with them (C)"
                : props.onboard
                  ? "Leave the onboard camera (C)"
                  : "See the race from this car (C)"
            }
          >
            <button
              type="button"
              className="replay-button"
              aria-keyshortcuts="C"
              aria-pressed={riding}
              aria-disabled={followDriver === null}
              onClick={() => {
                if (followDriver !== null) props.onOnboard();
              }}
            >
              <Video size={16} /> Onboard
            </button>
          </Tooltip>
          <Tooltip content={`${cannotDrive ?? "Drive this car yourself"} (D)`}>
            <button
              type="button"
              className="replay-button"
              aria-keyshortcuts="D"
              ref={driveButton}
              // Not `disabled`: the reason must stay within reach of the keyboard.
              aria-disabled={cannotDrive !== null}
              aria-describedby={cannotDrive ? "track-3d-no-driving" : undefined}
              onClick={() => {
                if (!cannotDrive) props.onDrive(true);
              }}
            >
              <Gamepad2 size={16} /> Drive
            </button>
          </Tooltip>
          <span id="track-3d-no-driving" className="sr-only">
            {cannotDrive}
          </span>
          {CAMERA_BUTTONS.map(({ label, Icon, move, shortcut }) => (
            <button
              key={label}
              type="button"
              className="replay-button"
              aria-label={label}
              aria-keyshortcuts={shortcut}
              aria-disabled={riding}
              title={`${label} (${shortcut.startsWith("=") ? "+ or =" : shortcut})`}
              onClick={() => !riding && sceneRef.current && move(sceneRef.current)}
            >
              <Icon size={16} />
            </button>
          ))}
          {!riding && <p>Drag to orbit, right-drag to pan, scroll to zoom</p>}
        </div>
      )}
    </section>
  );
}

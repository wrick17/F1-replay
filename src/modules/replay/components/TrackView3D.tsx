import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { CarTelemetryPayload } from "../types/carTelemetry.types";
import type { ReplaySessionData } from "../types/openf1.types";
import type { TrackViewProps } from "../types/replay.types";
import type { ReplayEnvironment } from "../utils/replayEnvironment.util";
import type { ReplayMapView3D, ReplaySavedView3D } from "../utils/replayScene3d.util";
import { openReplayScene3D, type ReplaySceneHost3D } from "../utils/replaySceneHost3d.util";
import { toTrackPoints3D } from "../utils/track3d.util";

/** The view to return to, for the circuit it belongs to. */
export type ReplaySavedScene3D = { track: TrackViewProps["trackPath"]; view: ReplaySavedView3D };

type TrackView3DProps = TrackViewProps & {
  active: boolean;
  circuitKey?: number;
  /** Degrees that recorded coordinates were turned counter-clockwise, so true north is known. */
  trackRotation: number;
  environment: ReplayEnvironment;
  telemetry?: CarTelemetryPayload | null;
  data?: ReplaySessionData | null;
  followDriver: number | null;
  onFollowDriver: (driverNumber: number | null) => void;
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
  const { followDriver } = props;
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
  };
  const frameRef = useRef(frame);
  const sentRef = useRef<typeof frame | null>(null);
  frameRef.current = frame;
  const drivers = Object.entries(props.driverStates)
    .filter(
      ([, state]) =>
        state.position && Number.isFinite(state.position.x) && Number.isFinite(state.position.y),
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
    const { trackRotation, driverTeams, savedViewRef, approachRef, onReady } =
      latestPropsRef.current;
    const saved = savedViewRef.current;
    const scene = openReplayScene3D(
      container,
      {
        trackPath,
        pitLanePath,
        surroundings,
        circuitKey,
        trackRotation,
        driverTeams,
        frame: frameRef.current,
        savedView: saved?.track === trackPath ? saved.view : null,
        reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      },
      {
        onProgress: (progress) => latestPropsRef.current.onProgress(progress),
        onReady: () => {
          scene.setActive(latestPropsRef.current.active);
          approachRef.current = scene.approach;
          latestPropsRef.current.onReady(true);
        },
        onStats: (_stats, view) => {
          savedViewRef.current = { track: trackPath, view };
        },
        onFollow: (driverNumber) => latestPropsRef.current.onFollowDriver(driverNumber),
        onTakeover: () => latestPropsRef.current.onTakeover(),
        onError: (message) => latestPropsRef.current.onError(message),
      },
    );
    sceneRef.current = scene;
    sentRef.current = frameRef.current;
    return () => {
      sceneRef.current = null;
      approachRef.current = null;
      onReady(false);
      scene.dispose();
    };
  }, [canInitialize, hasTrack, trackPath, pitLanePath, surroundings, circuitKey]);

  useEffect(() => {
    sceneRef.current?.setActive(props.active);
  }, [props.active]);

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
  const followedState = followDriver === null ? null : props.driverStates[followDriver];
  const followedName =
    followDriver === null
      ? "Overview"
      : (props.driverFullNames?.[followDriver] ??
          props.driverNames[followDriver] ??
          `Driver ${followDriver}`) +
        (followedState?.locationStatus === "stale" ? " · Last known location" : "");

  return (
    <section
      ref={containerRef}
      className={`relative h-full w-full overflow-hidden bg-[#9ab8c7] ${props.className ?? ""}`}
      aria-label="Interactive 3D F1 circuit and driver positions"
    >
      {hasTrack && (
        <div className="pointer-events-none absolute left-1/2 top-24 z-10 -translate-x-1/2 rounded-full border border-white/10 bg-black/45 px-3 py-1.5 text-xs text-slate-200 backdrop-blur-md md:top-24">
          Following: {followedName}
        </div>
      )}

      {hasTrack && (
        <p className="pointer-events-none absolute bottom-[12rem] left-1/2 z-10 w-max max-w-[calc(100%-2rem)] -translate-x-1/2 text-center text-[11px] text-slate-400">
          <span className="md:hidden">Drag to orbit · Pinch to zoom</span>
          <span className="hidden md:inline">
            Drag to orbit · Right-drag to pan · Scroll to zoom
          </span>
        </p>
      )}

      {hasTrack && (
        <div className="absolute bottom-[9rem] left-1/2 z-20 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-1.5 rounded-xl border border-white/15 bg-[#0a1019]/90 p-2 shadow-2xl backdrop-blur-xl">
          <label className="sr-only" htmlFor="track-3d-driver">
            Follow driver
          </label>
          <select
            id="track-3d-driver"
            value={followDriver ?? ""}
            onChange={(event) =>
              selectDriver(event.target.value ? Number(event.target.value) : null)
            }
            onKeyDown={(event) => {
              if (event.key.startsWith("Arrow")) event.stopPropagation();
            }}
            className="min-w-0 max-w-32 rounded-lg border border-white/15 bg-[#111925] px-2 py-1.5 text-xs text-white outline-none focus-visible:ring-2 focus-visible:ring-sky-400 md:max-w-48"
          >
            <option value="">Overview</option>
            {drivers.map((driverNumber) => (
              <option key={driverNumber} value={driverNumber}>
                P{props.driverStates[driverNumber].racePosition ?? "–"}{" "}
                {props.driverNames[driverNumber] ?? `#${driverNumber}`}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => selectDriver(null)}
            className="shrink-0 rounded-lg border border-white/15 px-2.5 py-1.5 text-xs text-slate-100 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            Reset
          </button>
          <button
            type="button"
            aria-label="Orbit left"
            title="Orbit left"
            onClick={() => sceneRef.current?.orbit(-Math.PI / 12)}
            className="grid size-7 shrink-0 place-items-center rounded-lg border border-white/15 text-base text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            ↶
          </button>
          <button
            type="button"
            aria-label="Orbit right"
            title="Orbit right"
            onClick={() => sceneRef.current?.orbit(Math.PI / 12)}
            className="grid size-7 shrink-0 place-items-center rounded-lg border border-white/15 text-base text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            ↷
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            title="Zoom in"
            onClick={() => sceneRef.current?.zoom(0.78)}
            className="grid size-7 shrink-0 place-items-center rounded-lg border border-white/15 text-base text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            +
          </button>
          <button
            type="button"
            aria-label="Zoom out"
            title="Zoom out"
            onClick={() => sceneRef.current?.zoom(1.28)}
            className="grid size-7 shrink-0 place-items-center rounded-lg border border-white/15 text-base text-white hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400"
          >
            −
          </button>
        </div>
      )}
    </section>
  );
}

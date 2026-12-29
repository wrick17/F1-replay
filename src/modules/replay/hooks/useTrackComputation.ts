import { useEffect, useMemo, useState } from "react";
import {
  buildDriverNames,
  buildDriverTeams,
  computeDriverStates,
} from "../services/driverState.service";
import { buildTrack, toReplayPlane } from "../services/trackBuilder.service";
import type { CarTelemetryPayload } from "../types/carTelemetry.types";
import type { ReplaySessionData } from "../types/openf1.types";
import type { DriverRenderState, TrackCorner } from "../types/replay.types";

const buildReplayTrack = (data: ReplaySessionData) => {
  const track = buildTrack(data);
  return {
    ...track,
    trackPath: track.trackPath.map((point) => toReplayPlane(point)),
    pitLanePath: track.pitLanePath.map((point) => toReplayPlane(point)),
    // The same flip as `toReplayPlane`.
    corners: track.corners.map((corner) => ({ ...corner, y: -corner.y })),
  };
};

const NO_CORNERS: TrackCorner[] = [];

export const useTrackComputation = ({
  data,
  dataRevision,
  currentTimeMs,
  carTelemetry,
}: {
  data: ReplaySessionData | null;
  dataRevision: number;
  currentTimeMs: number;
  carTelemetry: CarTelemetryPayload | null;
}) => {
  const sessionKey = data?.session.session_key;
  const [fallback, setFallback] = useState<{
    sessionKey: number;
    track: ReturnType<typeof buildReplayTrack>;
  } | null>(null);
  // Archived geometry is shared by all location windows for this session.
  // biome-ignore lint/correctness/useExhaustiveDependencies: track generation reads only supplied geometry when present
  const canonical = useMemo(
    () => (data?.trackGeometry ? buildReplayTrack(data) : null),
    [data?.trackGeometry, sessionKey],
  );
  // Legacy archives can acquire a complete lap later. Keep the first valid circuit once found.
  // biome-ignore lint/correctness/useExhaustiveDependencies: revisions support existing mutated telemetry consumers
  useEffect(() => {
    if (!data || data.trackGeometry || fallback?.sessionKey === sessionKey) return;
    const computed = buildReplayTrack(data);
    if (computed.trackPath.length)
      setFallback({ sessionKey: data.session.session_key, track: computed });
  }, [data, dataRevision, fallback, sessionKey]);
  const track =
    canonical ?? (fallback && fallback.sessionKey === sessionKey ? fallback.track : null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: revisions support existing mutated telemetry consumers
  const driverStates = useMemo((): Record<number, DriverRenderState> => {
    if (!data || !track?.trackPath.length) return {};
    const states = computeDriverStates(data, currentTimeMs, track.normalization, carTelemetry);
    for (const state of Object.values(states)) {
      if (state.position) state.position = toReplayPlane(state.position, track.rotation);
      if (state.direction) state.direction = toReplayPlane(state.direction, track.rotation);
    }
    return states;
  }, [data, dataRevision, currentTimeMs, track, carTelemetry]);
  const driverNames = useMemo(() => buildDriverNames(data?.drivers ?? []), [data]);
  const driverFullNames = useMemo(
    () =>
      Object.fromEntries(
        (data?.drivers ?? []).map((driver) => [driver.driver_number, driver.full_name]),
      ),
    [data],
  );
  const driverTeams = useMemo(() => buildDriverTeams(data?.drivers ?? []), [data]);
  return {
    trackPath: track?.trackPath ?? [],
    pitLanePath: track?.pitLanePath ?? [],
    corners: track?.corners ?? NO_CORNERS,
    trackRotation: track?.rotation ?? 0,
    driverStates,
    driverNames,
    driverFullNames,
    driverTeams,
  };
};

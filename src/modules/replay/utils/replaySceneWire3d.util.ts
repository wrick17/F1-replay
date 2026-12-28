import type { CarTelemetryPayload, CarTelemetrySample } from "../types/carTelemetry.types";
import type { ReplaySessionData, ReplayTelemetry } from "../types/openf1.types";
import type { ReplaySceneFrame3D } from "./replayScene3d.util";

/**
 * Recorded samples cross to the worker as plain number columns: copying tens of thousands of small
 * objects would hold up the page for longer than a frame.
 */
const LOCATION_COLUMNS = 4;
const TELEMETRY_KEYS = [
  "timestampMs",
  "speed",
  "gear",
  "rpm",
  "throttle",
  "brake",
  "drs",
] as const satisfies readonly (keyof CarTelemetrySample)[];

type PackedData = {
  /** The session without its locations; only sent again when it is another session. */
  session?: ReplaySessionData;
  /** Only the drivers whose samples changed. */
  locations: Record<string, Float64Array<ArrayBuffer>>;
};
type PackedTelemetry = Omit<CarTelemetryPayload, "byDriver"> & {
  byDriver: Record<string, Float64Array<ArrayBuffer>>;
};
export type PackedSceneFrame3D = Partial<Omit<ReplaySceneFrame3D, "data" | "telemetry">> & {
  data?: PackedData | null;
  telemetry?: PackedTelemetry | null;
};

/** Packs changed fields for the worker, leaving out what it already has. */
export const createReplayFramePacker = () => {
  let previous: ReplaySessionData | null = null;
  return (changes: Partial<ReplaySceneFrame3D>) => {
    const { data, telemetry, ...rest } = changes;
    const packed: PackedSceneFrame3D = rest;
    const transfer: ArrayBuffer[] = [];
    if (data === null) {
      packed.data = null;
      previous = null;
    } else if (data) {
      const same = previous?.raceControl === data.raceControl;
      packed.data = { locations: {} };
      if (!same)
        packed.data.session = {
          ...data,
          // The 3D view does not use these.
          teamRadios: [],
          overtakes: [],
          weather: [],
          telemetryByDriver: Object.fromEntries(
            Object.entries(data.telemetryByDriver).map(([driver, telemetry]) => [
              driver,
              { ...telemetry, locations: [] },
            ]),
          ),
        };
      for (const [driver, { locations }] of Object.entries(data.telemetryByDriver)) {
        if (same && previous?.telemetryByDriver[Number(driver)]?.locations === locations) continue;
        const columns = new Float64Array(locations.length * LOCATION_COLUMNS);
        let offset = 0;
        for (const { timestampMs, x, y, z } of locations) {
          columns[offset++] = timestampMs;
          columns[offset++] = x;
          columns[offset++] = y;
          columns[offset++] = z;
        }
        packed.data.locations[driver] = columns;
        transfer.push(columns.buffer);
      }
      previous = data;
    }
    if (telemetry === null) packed.telemetry = null;
    else if (telemetry) {
      const byDriver: PackedTelemetry["byDriver"] = {};
      for (const [driver, samples] of Object.entries(telemetry.byDriver)) {
        const columns = new Float64Array(samples.length * TELEMETRY_KEYS.length);
        let offset = 0;
        for (const sample of samples)
          for (const key of TELEMETRY_KEYS) columns[offset++] = sample[key];
        byDriver[driver] = columns;
        transfer.push(columns.buffer);
      }
      packed.telemetry = { ...telemetry, byDriver };
    }
    return { packed, transfer };
  };
};

/** Rebuilds the fields that `createReplayFramePacker` packed. */
export const createReplayFrameUnpacker = () => {
  let current: ReplaySessionData | null = null;
  return ({ data, telemetry, ...rest }: PackedSceneFrame3D): Partial<ReplaySceneFrame3D> => {
    const changes: Partial<ReplaySceneFrame3D> = rest;
    if (data === null) changes.data = current = null;
    else if (data) {
      const session = data.session ?? current;
      if (session) {
        const telemetryByDriver = { ...session.telemetryByDriver };
        for (const [driver, columns] of Object.entries(data.locations)) {
          const locations = Array.from(
            { length: columns.length / LOCATION_COLUMNS },
            (_, index) => {
              const at = index * LOCATION_COLUMNS;
              return {
                timestampMs: columns[at],
                x: columns[at + 1],
                y: columns[at + 2],
                z: columns[at + 3],
              };
            },
          );
          telemetryByDriver[Number(driver)] = {
            ...telemetryByDriver[Number(driver)],
            locations: locations as ReplayTelemetry["locations"],
          };
        }
        changes.data = current = { ...session, telemetryByDriver };
      }
    }
    if (telemetry === null) changes.telemetry = null;
    else if (telemetry) {
      const width = TELEMETRY_KEYS.length;
      changes.telemetry = {
        ...telemetry,
        byDriver: Object.fromEntries(
          Object.entries(telemetry.byDriver).map(([driver, columns]) => [
            driver,
            Array.from(
              { length: columns.length / width },
              (_, index) =>
                Object.fromEntries(
                  TELEMETRY_KEYS.map((key, column) => [key, columns[index * width + column]]),
                ) as CarTelemetrySample,
            ),
          ]),
        ),
      };
    }
    return changes;
  };
};

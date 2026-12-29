import { describe, expect, it } from "bun:test";
import {
  createDownsampleState,
  finalizeCarTelemetryPayload,
  ingestCarDataChunk,
  isDrsOn,
  normalizeBrakePercent,
  computeSessionStats,
} from "../../../../src/modules/replay/services/carTelemetry.service";

describe("carTelemetry.service", () => {
  it("downsamples to 500ms buckets and keeps last sample in bucket", () => {
    const state = createDownsampleState(123, 500);
    ingestCarDataChunk(state, [
      {
        date: "2024-01-01T00:00:00.100Z",
        driver_number: 1,
        speed: 100,
        n_gear: 3,
        rpm: 9000,
        throttle: 10,
        brake: 0,
        drs: 0,
        session_key: 123,
        meeting_key: 1,
      },
      {
        date: "2024-01-01T00:00:00.400Z",
        driver_number: 1,
        speed: 120,
        n_gear: 4,
        rpm: 9500,
        throttle: 20,
        brake: 0,
        drs: 0,
        session_key: 123,
        meeting_key: 1,
      },
    ]);
    const payload = finalizeCarTelemetryPayload(state);
    expect(payload.byDriver[1]?.length).toBe(1);
    expect(payload.byDriver[1]?.[0]?.speed).toBe(120);
    expect(payload.byDriver[1]?.[0]?.gear).toBe(4);
  });

  it("maps brake > 0 to 100% else 0%", () => {
    expect(normalizeBrakePercent(0)).toBe(0);
    expect(normalizeBrakePercent(1)).toBe(100);
    expect(normalizeBrakePercent(50)).toBe(100);
  });

  it("computes rpmMaxSession capped at 15000 and speedMaxSession clamped to [250, 380]", () => {
    const state = createDownsampleState(123, 500);
    ingestCarDataChunk(state, [
      {
        date: "2024-01-01T00:00:00.100Z",
        driver_number: 1,
        speed: 120,
        n_gear: 3,
        rpm: 18000,
        throttle: 10,
        brake: 0,
        drs: 0,
        session_key: 123,
        meeting_key: 1,
      },
    ]);
    const payload = finalizeCarTelemetryPayload(state);
    const stats = computeSessionStats(payload);
    expect(stats.rpmMaxSession).toBe(15000);
    expect(stats.speedMaxSession).toBe(250);
  });

  it("builds usable payload snapshots before the full session is ingested", () => {
    const state = createDownsampleState(123, 500);

    ingestCarDataChunk(state, [
      {
        date: "2024-01-01T00:00:00.100Z",
        driver_number: 4,
        speed: 180,
        n_gear: 5,
        rpm: 10500,
        throttle: 82,
        brake: 0,
        drs: 0,
        session_key: 123,
        meeting_key: 1,
      },
    ]);

    const partialPayload = finalizeCarTelemetryPayload(state);
    expect(partialPayload.byDriver[4]?.length).toBe(1);
    expect(partialPayload.byDriver[4]?.[0]?.speed).toBe(180);

    ingestCarDataChunk(state, [
      {
        date: "2024-01-01T00:00:01.100Z",
        driver_number: 4,
        speed: 210,
        n_gear: 6,
        rpm: 11200,
        throttle: 100,
        brake: 0,
        drs: 8,
        session_key: 123,
        meeting_key: 1,
      },
    ]);

    const finalPayload = finalizeCarTelemetryPayload(state);
    expect(finalPayload.byDriver[4]?.length).toBe(2);
    expect(finalPayload.byDriver[4]?.[1]?.speed).toBe(210);
  });
});

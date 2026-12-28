import { describe, expect, it, spyOn } from "bun:test";
import { EventDetailsPage } from "modules/home/pages/EventDetailsPage";

import { formatLap, getException, getGap, parseStints } from "modules/home/pages/sessionView";
import type { ReplayEventResultRow } from "modules/home/types/home.types";

describe("session presentation", () => {
  it("counts overlapping stint laps only once", () => {
    expect(parseStints(["SOFT: L1-L12", "MEDIUM: L12-L30", "invalid"])).toEqual([
      { compound: "SOFT", from: 1, to: 12 },
      { compound: "MEDIUM", from: 13, to: 30 },
    ]);
  });

  it("shows lap deficits and exceptional statuses", () => {
    const row = { laps: 57, time: "1:30:00", status: "Finished" } as ReplayEventResultRow;
    expect(getGap(row, 58)).toBe("+1 lap");
    expect(getException(row)).toBeNull();
    for (const status of ["Retired", "Disqualified", "Did not start"]) {
      expect(getException({ ...row, status })).toBe(status);
    }
  });

  it("formats laps across minute boundaries", () => {
    expect(formatLap(89.1234)).toBe("1:29.123");
    expect(formatLap(59.9996)).toBe("1:00.000");
    expect(formatLap(null)).toBe("");
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import * as details from "modules/home/hooks/useReplayEventDetails";
import * as visibility from "modules/home/hooks/useHideResults";
import type { ReplayEventDetails } from "modules/home/types/home.types";

it("EventDetailsPage hides results, tyre stints and lap times but keeps the watch link", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { pathname: "/2026/17/race" } },
  });
  const driver = {
    driver: "Max Verstappen",
    driverNumber: 3,
    colour: "#112233",
    team: "Red Bull",
    driverImageUrl: "/driver.png",
  };
  const data = {
    year: 2026,
    round: 17,
    meetingName: "Singapore Grand Prix",
    sessionType: "Race",
    circuitName: "Marina Bay",
    startTime: "2026-10-11T12:00:00Z",
    replayHref: "/2026/17/race/replay",
    weekendSessions: [],
    sessionResults: [
      { sessionType: "Race", rows: [{ ...driver, position: 1, laps: 62, time: "1:45:12.345" }] },
    ],
    stints: [{ ...driver, stintLabels: ["SOFT: L1-L12"] }],
    lapMetrics: [
      {
        ...driver,
        bestLapSeconds: 89.123,
        averageLapSeconds: 91,
        peakSpeedKph: 315,
        averageSpeedKph: 190,
      },
    ],
  } as ReplayEventDetails;
  const event = spyOn(details, "useReplayEventDetails").mockReturnValue({
    data,
    loading: false,
    error: null,
    resultsLoading: false,
    resultsError: null,
    telemetryLoading: false,
  });
  const hide = spyOn(visibility, "useHideResults").mockReturnValue([false, () => {}]);
  try {
    const shown = renderToStaticMarkup(<EventDetailsPage />);
    hide.mockReturnValue([true, () => {}]);
    const hidden = renderToStaticMarkup(<EventDetailsPage />);
    for (const value of ["Verstappen", "1:45:12.345", "laps 1 to 12", "1:29.123", "<table"]) {
      expect(shown).toContain(value);
      expect(hidden).not.toContain(value);
    }
    expect(hidden).toContain('href="/2026/17/race/replay"');
  } finally {
    hide.mockRestore();
    event.mockRestore();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  }
});

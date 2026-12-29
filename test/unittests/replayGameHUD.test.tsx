import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  ReplayGameHUD,
  type ReplayGameHUDProps,
} from "../../src/modules/replay/components/ReplayGameHUD";

test("game HUD shows the leader lap, past events only and which driver is followed", () => {
  const now = Date.parse("2026-07-05T14:30:00Z");
  const leader = {
    driverNumber: 63,
    driverName: "George Russell",
    driverAcronym: "RUS",
    headshotUrl: null,
    teamName: "Mercedes",
    teamLogoUrl: null,
    teamInitials: "MER",
    lapDurationSeconds: null,
    isPitOutLap: false,
    position: 1,
    lap: 1,
    compound: "MEDIUM",
  };
  const props: ReplayGameHUDProps = {
    rows: [leader, { ...leader, driverNumber: 11, position: 20, lap: 2 }],
    driverStates: { 63: { position: null, color: "#27f4d2" } },
    events: [
      { timestampMs: now - 1000, type: "pit", color: "#fff", label: "PAST EVENT", detail: "", data: null },
      { timestampMs: now + 1000, type: "flag", color: "#fff", label: "FUTURE EVENT", detail: "", data: null },
    ],
    currentTimeMs: now,
    startTimeMs: now - 60_000,
    onSeek: () => {},
    telemetryPanel: <div>TELEMETRY SLOT</div>,
    eventsPanel: <div>EVENTS SLOT</div>,
    followDriver: 63,
    onFollowDriver: () => {},
  };
  const html = renderToStaticMarkup(<ReplayGameHUD {...props} />);
  expect(html).toContain("PAST EVENT");
  expect(html).not.toContain("FUTURE EVENT");
  expect(html).toContain("Medium tyres");
  expect(html).toContain("Stop following George Russell, position 1");
  expect(html).toContain("TELEMETRY SLOT");
  expect(html).toContain("EVENTS SLOT");
  expect(html).toContain(">Lap 1<");
  const overview = renderToStaticMarkup(<ReplayGameHUD {...props} followDriver={null} />);
  expect(overview).not.toContain("Stop following");
  expect(renderToStaticMarkup(<ReplayGameHUD {...props} rows={[]} />)).toContain(">Lap –<");
});

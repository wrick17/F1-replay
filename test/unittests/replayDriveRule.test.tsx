import { expect, mock, test } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

test("Drive requires a followed car on the track", async () => {
  let scenePlace = "track";
  const originalUseState = React.useState;
  mock.module("react", () => ({ ...React, useState: (initial: unknown) => initial === "track" ? [scenePlace, () => {}] : originalUseState(initial) }));
  try {
    const { default: TrackView3D } = await import("../../src/modules/replay/components/TrackView3D?drive-rule");
    const props = { trackPath: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], driverStates: { 1: { racePosition: 1 } }, driverNames: { 1: "VER" }, driverTeams: {}, selectedDrivers: [], followDriver: null, driving: null, assists: true, tour: false, sound: null, savedViewRef: { current: null }, approachRef: { current: null } };
    const render = (driver: number | null, place: string) => { scenePlace = place; return renderToStaticMarkup(<TrackView3D {...props as never} followDriver={driver} />); };
    const noDriver = render(null, "track");
    expect(noDriver).toContain("aria-disabled=\"true\"");
    expect(noDriver).toContain("Select a driver to drive as them");
    expect(render(1, "track")).toContain("aria-disabled=\"false\"");
    const pit = render(1, "pit");
    expect(pit).toContain("aria-disabled=\"true\"");
    expect(pit).toContain("This car is in the pit lane");
    const retired = render(1, "none");
    expect(retired).toContain("aria-disabled=\"true\"");
    expect(retired).toMatch(/This car is not (racing|on the track) right now/);
  } finally { mock.module("react", () => React); }
});

import { describe, expect, it, spyOn } from "bun:test";
import { HomePage } from "modules/home/pages/HomePage";

import { renderToStaticMarkup } from "react-dom/server";
import { SessionList } from "modules/home/components/SessionList";
import type { SeasonRound } from "modules/home/types/home.types";

describe("home session buttons", () => {
  const round = {
    sessions: [
      {
        type: "Qualifying",
        startTime: "2026-01-01T00:00:00Z",
        replayHref: "/qualifying",
        detailsHref: null,
        podium: [{ name: "Max Verstappen", colour: "#fff", time: "1:23.456" }],
      },
      {
        type: "Race",
        startTime: "2026-01-02T00:00:00Z",
        replayHref: "/race",
        detailsHref: null,
        podium: [{ name: "Max Verstappen", colour: "#fff", time: "1:30:00" }],
      },
    ],
  } as SeasonRound;

  it("hides winners and times while preserving watch links", () => {
    const shown = renderToStaticMarkup(
      <SessionList round={round} hideResults={false} loading={false} nowMs={0} />,
    );
    const hidden = renderToStaticMarkup(
      <SessionList round={round} hideResults loading={false} nowMs={0} />,
    );
    expect(shown).toContain("Verstappen");
    expect(shown).toContain("1:23.456");
    expect(hidden).not.toContain("Verstappen");
    expect(hidden).not.toContain("1:23.456");
    expect(hidden).toContain('href="/race"');
    expect(hidden).toContain('href="/qualifying"');
  });

  it("does not claim a past session lacks a replay while loading", () => {
    const pending = {
      ...round,
      sessions: round.sessions.map((session) => ({ ...session, replayHref: null })),
    };
    const html = renderToStaticMarkup(
      <SessionList round={pending} hideResults={false} loading nowMs={Date.parse("2026-02-01")} />,
    );
    expect(html).not.toContain("No replay yet");
  });
});

import * as seasons from "modules/home/hooks/useSeason";
import * as standings from "modules/home/hooks/useStandings";
import * as visibility from "modules/home/hooks/useHideResults";

describe("HomePage", () => {
  const render = (search: string, hidden = false) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: { search } },
    });
    const rounds = ["Singapore", "Abu Dhabi", "Future"].map((name, index) => ({
      year: 2026,
      round: index + 17,
      name,
      meetingName: name + " Grand Prix",
      circuitKey: null,
      circuitName: name,
      country: name,
      locality: name,
      startTime: "2026-10-11T12:00:00Z",
      status: "completed" as const,
      sessions:
        index === 2
          ? []
          : (["Qualifying", "Race"] as const).map((type) => ({
              type,
              startTime: "2026-10-11T12:00:00Z",
              detailsHref: null,
              replayHref: `/2026/${index + 17}/${type.toLowerCase()}/replay`,
              podium: [
                {
                  name: "Max Verstappen",
                  code: "VER",
                  team: "Red Bull",
                  colour: "#112233",
                  time: "1:23.456",
                },
              ],
            })),
    }));
    const season = spyOn(seasons, "useSeason").mockReturnValue({
      year: 2026,
      years: [2026],
      loading: false,
      error: null,
      season: { year: 2026, rounds, latestReplayRound: 18, next: null },
    });
    const table = spyOn(standings, "useStandings").mockReturnValue({
      drivers: [
        {
          id: "lawson",
          shortName: "LAW",
          name: "Liam Lawson",
          position: 1,
          points: 20,
          wins: 1,
          team: "Racing Bulls",
          teamLogoUrl: "",
          colour: "#112233",
        },
      ],
      constructors: [],
      loading: false,
      error: null,
    });
    const hide = spyOn(visibility, "useHideResults").mockReturnValue([hidden, () => {}]);
    try {
      return renderToStaticMarkup(<HomePage />);
    } finally {
      hide.mockRestore();
      table.mockRestore();
      season.mockRestore();
      if (previous) Object.defineProperty(globalThis, "window", previous);
      else Reflect.deleteProperty(globalThis, "window");
    }
  };

  it("selects the URL round or the latest replay, even with a later scheduled round", () => {
    expect(render("?year=2026&round=17")).toMatch(/<h1[^>]*>Singapore Grand Prix<\/h1>/);
    for (const query of ["?year=2026", "?year=2026&round=99"]) {
      expect(render(query)).toMatch(/<h1[^>]*>Abu Dhabi Grand Prix<\/h1>/);
    }
  });

  it("hides the winner, qualifying time and standings while keeping replay links", () => {
    const query = "?year=2026&round=17";
    const shown = render(query);
    const hidden = render(query, true);
    for (const value of [
      "Verstappen",
      "1:23.456",
      "Liam Lawson",
      'id="standings"',
      'href="#standings"',
    ]) {
      expect(shown).toContain(value);
      expect(hidden).not.toContain(value);
    }
    for (const type of ["race", "qualifying"])
      expect(hidden).toContain(`href="/2026/17/${type}/replay"`);
  });
});

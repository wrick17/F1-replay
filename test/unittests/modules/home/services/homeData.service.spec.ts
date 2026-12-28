import { afterAll, afterEach, expect, it, spyOn, setSystemTime } from "bun:test";
import type { ArchiveCatalog } from "modules/archive/types";
import {
  initialSeason,
  loadSeason,
  loadStandings,
  mergeSeason,
  type StandingsState,
} from "modules/home/services/homeData.service";
import { fetchJolpica } from "modules/home/services/jolpica";
import { podium, type Classification, type StoredResults } from "modules/home/services/results";

const catalog: ArchiveCatalog = await Bun.file("public/archive/catalog.json").json();
const stored: StoredResults = await Bun.file("public/results/2026.json").json();
const originalFetch = globalThis.fetch;
// Advance the request clock so stubbed Jolpica calls do not wait in real time.
let now = Date.now();
const clock = spyOn(Date, "now").mockImplementation(() => {
  now += 1100;
  return now;
});
afterAll(() => clock.mockRestore());
afterEach(() => {
  globalThis.fetch = originalFetch;
  setSystemTime();
});

it("matches sparse archives by weekend and preserves the exact archive URLs after a cancellation", () => {
  const entries = catalog.sessions
    .filter((s) => s.year === 2026 && s.round === 17)
    .map((s) => ({ ...s, round: 18 }));
  const season = mergeSeason(2026, entries, stored.rounds, Date.parse("2026-10-01T00:00Z"));
  expect(season.latestReplayRound).toBe(17);
  const sprint = season.rounds[16].sessions.find((s) => s.type === "Sprint");
  expect(sprint?.replayHref).toBe("/2026/18/sprint/replay");
  expect(sprint?.podium).toHaveLength(3);
  expect(season.rounds[17].sessions.every((s) => !s.replayHref)).toBe(true);
  expect(season.rounds[0].sessions.every((s) => !s.replayHref)).toBe(true);
});

it("can show a schedule before any replay and resolves venues by circuit ID even when a race moves", () => {
  const season = mergeSeason(2026, [], stored.rounds, Date.UTC(2026, 0));
  expect(season.latestReplayRound).toBeNull();
  expect(season.next?.type).toBe("Qualifying");
  expect(season.rounds[15]).toMatchObject({ name: "Bahrain", circuitKey: 12, status: "upcoming" });
  expect(season.rounds[6].circuitKey).toBe(15);
  expect(season.rounds[13].circuitKey).toBe(153);
  expect(
    mergeSeason(2026, [], [{ ...stored.rounds[0], circuitId: "unknown" }]).rounds[0].circuitKey,
  ).toBeNull();
});

it("uses lap deficits instead of a lapped driver's time and falls back when Q3 is missing", () => {
  const rows = [1, 2, 3].map((position) => ({
    position: String(position),
    laps: position === 3 ? "61" : "62",
    Time: { time: "+2.171" },
    Q2: "1:23.456",
    Driver: { code: "ABC", givenName: "A", familyName: "B" },
  })) as Classification[];
  expect(podium(2026, "Race", rows)?.[2]).toMatchObject({ time: "+1 lap", colour: "#909090" });
  expect(podium(2026, "Qualifying", rows)?.[0].time).toBe("1:23.456");
});

it("publishes the archive before a slow supplement and keeps it after a static host returns HTML", async () => {
  let release = () => {};
  const pending = new Promise<Response>((resolve) => {
    release = () => resolve(new Response("<html>"));
  });
  globalThis.fetch = (async (url) =>
    String(url).includes("catalog.json") ? Response.json(catalog) : pending) as typeof fetch;
  let seen = false;
  await loadSeason(2025, ({ season, error }) => {
    expect(error).toBeNull();
    if (season?.latestReplayRound) {
      seen = true;
      release();
    }
  });
  expect(seen).toBe(true);
});

it("coalesces requests, caches success and backs off across endpoints on 429", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const cache = new Map();
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => cache.get(key),
      setItem: (key: string, value: string) => cache.set(key, value),
    },
  });
  const request = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ MRData: { RaceTable: { Races: [] } } }))
    .mockResolvedValue(new Response("", { status: 429 }));
  try {
    const path = "2026/99/qualifying";

    await Promise.all([fetchJolpica(path), fetchJolpica(path)]);
    await fetchJolpica(path);
    await expect(fetchJolpica("2026/99/results")).rejects.toThrow("429");
    await expect(fetchJolpica("2026/99/sprint")).rejects.toThrow("429");
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    request.mockRestore();
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

it("keeps driver standings if constructors are unavailable", async () => {
  globalThis.fetch = (async () =>
    Response.json({ ...stored, year: 2023, constructors: undefined })) as typeof fetch;
  const updates: StandingsState[] = [];
  await loadStandings(2023, (state) => updates.push(state));
  expect(updates.at(-1)).toMatchObject({ loading: false, error: null, constructors: [] });
  expect(updates.at(-1)?.drivers.length).toBeGreaterThan(0);
});

it("keeps archive status pending if the schedule arrives first", async () => {
  let release = () => {};
  const pending = new Promise<Response>((resolve) => {
    release = () => resolve(Response.json(catalog));
  });
  globalThis.fetch = (async (url) =>
    String(url).includes("catalog.json") ? pending : Response.json(stored)) as typeof fetch;
  const loading: boolean[] = [];
  await loadSeason(2026, (state) => {
    loading.push(state.loading);
    release();
  });
  expect(loading[0]).toBe(true);
  expect(loading.at(-1)).toBe(false);
});

it("retains archived weekends absent from the schedule and ignores other seasons", () => {
  const entries = catalog.sessions.filter(
    (session) =>
      (session.year === 2025 && session.round === 1) ||
      (session.year === 2024 && session.round === 1),
  );
  const season = mergeSeason(2025, entries, []);
  expect(season.rounds).toHaveLength(1);
  expect(
    season.rounds[0].sessions.some((session) => session.replayHref?.startsWith("/2025/1/")),
  ).toBe(true);
  expect(season.latestReplayRound).toBe(1);
});

it("waits for next year's live catalog before defaulting, and preserves a new year URL", async () => {
  setSystemTime(new Date("2027-07-01T00:00Z"));
  const latest = catalog.sessions
    .filter((s) => s.year === 2026 && s.round === 5)
    .map((s) => ({ ...s, year: 2027, session: { ...s.session, year: 2027 } }));
  globalThis.fetch = (async (url) =>
    String(url).includes("catalog.json")
      ? Response.json({ ...catalog, sessions: [...catalog.sessions, ...latest] })
      : Response.json({ ...stored, year: 2027 })) as typeof fetch;
  for (const request of [null, 2027, 1990]) {
    expect(initialSeason(request).year).toBeNull();
    const years = new Set();
    await loadSeason(request, (state) => years.add(state.year));
    expect([...years]).toEqual([2027]);
  }
  globalThis.fetch = (async (url) =>
    String(url).includes("catalog.json")
      ? new Response("", { status: 404 })
      : Response.json(stored)) as typeof fetch;
  const fallback = new Set();
  await loadSeason(2027, (state) => fallback.add(state.year));
  expect([...fallback]).toEqual([2026]);
});

it("uses the final race team for a transferred driver and aborts before requesting another page", async () => {
  const driver = { driverId: "lawson", givenName: "Liam", familyName: "Lawson", code: "LAW" };
  const rb = { constructorId: "rb", name: "RB F1 Team" };
  const red = { constructorId: "red_bull", name: "Red Bull" };
  const pages: string[] = [];
  const controller = new AbortController();
  let abortOnPage = false;
  globalThis.fetch = (async (url) => {
    const path = String(url);
    if (path.startsWith("/results/")) return Response.json({ ...stored, drivers: undefined });
    if (path.includes("driverstandings"))
      return Response.json({
        MRData: {
          StandingsTable: {
            StandingsLists: [
              {
                DriverStandings: [
                  {
                    Driver: driver,
                    Constructors: [rb, red],
                    points: "1",
                    position: "1",
                    wins: "0",
                  },
                ],
              },
            ],
          },
        },
      });
    pages.push(path);
    if (abortOnPage) controller.abort();
    const offset = Number(new URL(path).searchParams.get("offset"));
    return Response.json({
      MRData: {
        offset,
        total: 2,
        RaceTable: {
          Races: [
            {
              round: String(14 + offset),
              Results: [{ Driver: driver, Constructor: offset ? rb : red }],
            },
          ],
        },
      },
    });
  }) as typeof fetch;
  const updates: StandingsState[] = [];
  await loadStandings(2026, (state) => updates.push(state), controller.signal);
  expect(pages).toHaveLength(2);
  expect(updates.at(-1)?.drivers[0]?.team).toBe("Racing Bulls");
  abortOnPage = true;
  await loadStandings(2026, () => {}, controller.signal);
  expect(pages).toHaveLength(3);
  expect(pages[2]).toContain("offset=0");
}, 10000);

import * as React from "react";
import { useSeason } from "modules/home/hooks/useSeason";
import * as homeData from "modules/home/services/homeData.service";

it("keeps the default season and its rounds when the first click makes its year explicit", () => {
  const season = mergeSeason(2026, catalog.sessions, stored.rounds);
  let state = { requested: null as number | null, ...initialSeason(null) };
  const load = spyOn(homeData, "loadSeason").mockImplementation(async (_, emit) => {
    emit({ year: 2026, years: [2026], season, loading: false, error: null });
  });
  // Keep the hook's state and run its effect only when the year dependency changes.
  const useState = spyOn(React, "useState").mockImplementation(() => [
    state,
    (next: typeof state) => {
      state = next;
    },
  ]);
  let dependency: unknown = undefined;
  const useEffect = spyOn(React, "useEffect").mockImplementation((effect, deps) => {
    if (dependency !== deps?.[0]) {
      dependency = deps?.[0];
      effect();
    }
  });
  try {
    useSeason(null);
    expect(useSeason(2026).season?.rounds).toBe(season.rounds);
    expect(load).toHaveBeenCalledTimes(1);
    useSeason(2025);
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    useEffect.mockRestore();
    useState.mockRestore();
    load.mockRestore();
  }
});

it("keeps a shared race page alive for standings when the season caller aborts", async () => {
  const season = new AbortController();
  const standings = new AbortController();
  const data = { MRData: { RaceTable: { Races: [] } } };
  const request = spyOn(globalThis, "fetch").mockImplementation(async (_, options) => {
    await Promise.resolve();
    options?.signal?.throwIfAborted();
    return Response.json(data);
  });
  try {
    const path = "2026/results.json?limit=100&offset=300";
    const first = fetchJolpica(path, season.signal);
    const second = fetchJolpica(path, standings.signal);
    season.abort();
    await expect(first).rejects.toThrow();
    expect(await second).toEqual(data);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    request.mockRestore();
  }
});

import { afterAll, afterEach, expect, it, spyOn } from "bun:test";
import {
  findResult,
  loadArchiveEventDetails,
  loadEventDetailsSupplement,
  type EventProgress,
} from "modules/home/services/eventDetails.service";
const original = globalThis.fetch;
// Advance the request clock so stubbed Jolpica calls do not wait in real time.
let now = Date.now();
const clock = spyOn(Date, "now").mockImplementation(() => {
  now += 1100;
  return now;
});
afterAll(() => clock.mockRestore());
afterEach(() => {
  globalThis.fetch = original;
});

it("matches accented names, surname-first names and omitted given names", () => {
  const rows = ["Nico Hülkenberg", "Sergio Pérez", "Guanyu Zhou", "Andrea Kimi Antonelli"].map(
    (driver) => ({ driver }),
  );
  expect(
    ["Nico HULKENBERG", "Sergio PEREZ", "ZHOU Guanyu", "Kimi ANTONELLI"].map((name) =>
      findResult(name, rows),
    ),
  ).toEqual(rows);
});

it("shows stored results while telemetry is pending without a Jolpica call", async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  globalThis.fetch = (async (url) => {
    const path = String(url);
    calls.push(path);
    if (path.includes("catalog.json")) return new Response(Bun.file("public/archive/catalog.json"));
    if (path.startsWith("/results/")) return new Response(Bun.file("public" + path));
    return new Promise<Response>((resolve) =>
      controller.signal.addEventListener("abort", () => resolve(new Response("", { status: 404 }))),
    );
  }) as typeof fetch;
  const archive = await loadArchiveEventDetails({ year: 2026, round: 17, sessionType: "Sprint" });
  if (!archive) throw new Error("Expected Singapore");
  expect(archive.data.circuitKey).toBe(61);
  const updates: EventProgress[] = [];
  await loadEventDetailsSupplement(
    archive,
    (state) => {
      updates.push(state);
      if (!state.resultsLoading) controller.abort();
    },
    controller.signal,
  );
  expect(updates.at(-1)).toMatchObject({
    resultsError: null,
    resultsLoading: false,
    telemetryLoading: true,
  });
  expect(updates.at(-1)?.data.sessionResults).toHaveLength(3);
  expect(calls.some((url) => url.includes("jolpi.ca"))).toBe(false);
});

it("distinguishes a selected-session failure from a valid empty result on fallback", async () => {
  globalThis.fetch = (async (url) => {
    const path = String(url);
    if (path.includes("catalog.json")) return new Response(Bun.file("public/archive/catalog.json"));
    if (path.startsWith("/results/")) return new Response("<html>");
    if (path.includes("qualifying/"))
      return Response.json({ MRData: { RaceTable: { Races: [] } } });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const archive = await loadArchiveEventDetails({ year: 2024, round: 1, sessionType: "Race" });
  if (!archive) throw new Error("Expected Bahrain");
  const updates: EventProgress[] = [];
  await loadEventDetailsSupplement(
    archive,
    (state) => updates.push(state),
    new AbortController().signal,
  );
  expect(updates.at(-1)).toMatchObject({
    resultsLoading: false,
    resultsError: "Session results unavailable",
    telemetryLoading: false,
  });
});

it("fetches race results when a missing stored weekend returns HTML with status 200", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (url) => {
    const path = String(url);
    calls.push(path);
    if (path.includes("catalog.json")) return new Response(Bun.file("public/archive/catalog.json"));
    if (path.startsWith("/results/"))
      return new Response("<html>not found</html>", { status: 200 });
    if (path.includes("jolpi.ca") && path.includes("/results/"))
      return Response.json({
        MRData: {
          RaceTable: {
            Races: [
              {
                date: "2023-03-05",
                Results: [
                  {
                    position: "1",
                    Driver: { code: "VER", givenName: "Max", familyName: "Verstappen" },
                  },
                ],
              },
            ],
          },
        },
      });
    if (path.includes("jolpi.ca")) return Response.json({ MRData: { RaceTable: { Races: [] } } });
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const archive = await loadArchiveEventDetails({ year: 2023, round: 1, sessionType: "Race" });
  if (!archive) throw new Error("Expected Bahrain");
  const updates: EventProgress[] = [];
  await loadEventDetailsSupplement(
    archive,
    (state) => updates.push(state),
    new AbortController().signal,
  );
  expect(calls.some((path) => path.includes("jolpi.ca") && path.includes("/results/"))).toBe(true);
  expect(updates.at(-1)?.data.sessionResults[0]?.rows[0]?.driver).toBe("Max Verstappen");
  expect(updates.at(-1)?.resultsError).toBeNull();
});

it("uses the live schedule date to recover a renumbered weekend", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async (url) => {
    const path = String(url);
    if (path.includes("catalog.json")) return new Response(Bun.file("public/archive/catalog.json"));
    if (path.includes("/races/"))
      return Response.json({
        MRData: {
          RaceTable: {
            Races: [
              { round: "7", date: "2026-03-08", raceName: "Australia", Circuit: { Location: {} } },
            ],
          },
        },
      });
    if (path.includes("jolpi.ca")) {
      calls.push(path);
      return Response.json({ MRData: { RaceTable: { Races: [] } } });
    }
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const archive = await loadArchiveEventDetails({ year: 2026, round: 1, sessionType: "Race" });
  if (!archive) throw new Error("Missing archive");
  await loadEventDetailsSupplement(archive, () => {}, new AbortController().signal);
  expect(calls.some((path) => path.includes("/2026/7/results/"))).toBe(true);
  expect(calls.every((path) => path.includes("/2026/7/"))).toBe(true);
});

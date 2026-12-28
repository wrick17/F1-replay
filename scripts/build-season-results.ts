import type { ArchiveCatalog } from "../src/modules/archive/types";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import {
  classifications,
  constructors,
  drivers,
  lastTeams,
  endpoints,
  podium,
  schedule,
  toResult,
  type Classification,
  type Jolpica,
  type StoredResults,
  type Weekend,
} from "../src/modules/home/services/results";

// Set JOLPICA_DIR to reuse raw pages when resuming an interrupted download.
// Use a fresh directory to refresh a running season.
const source = process.env.JOLPICA_DIR;
if (source) await mkdir(source, { recursive: true });
async function load(year: number, key: string, path: string, retries = 3): Promise<Jolpica> {
  const file = `${source}/${year}-${key}.json`;
  if (source && (await Bun.file(file).exists())) return JSON.parse(await readFile(file, "utf8"));
  await Bun.sleep(3100);
  const response = await fetch(`https://api.jolpi.ca/ergast/f1/${year}/${path}`, {
    headers: { "User-Agent": "Motorsport statistics client" },
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 429 && retries > 0) {
    const wait = Number(response.headers.get("retry-after")) || 65;
    console.log("Rate limited, retry in", wait, "seconds");
    await Bun.sleep(wait * 1000);
    return load(year, key, path, retries - 1);
  }
  if (!response.ok) throw new Error(`${year}/${key}: HTTP ${response.status}`);
  const data = (await response.json()) as Jolpica;
  if (!data?.MRData) throw new Error(`Bad response for ${year}/${key}`);
  if (source) await writeFile(file, JSON.stringify(data));
  return data;
}
const catalog: ArchiveCatalog = JSON.parse(await readFile("public/archive/catalog.json", "utf8"));
const years = [...new Set(catalog.sessions.map((entry) => entry.year))].sort((a, b) => b - a);
const circuits: Record<string, number> = {};
for (const year of years) {
  const races=new Map<number,Classification[]>();
  const rounds = schedule(await load(year, "races", "races/?limit=100"));
  const file: StoredResults = { year, rounds };
  for (const r of rounds) {
    const race = r.sessions.find((s) => s.type === "Race");
    if (!race) continue;
    const entry = catalog.sessions.find(
      (e) =>
        e.year === year &&
        e.type === "Race" &&
        Math.abs(Date.parse(e.session.date_start) - Date.parse(race.startTime)) < 86400000,
    );
    if (entry) r.meetingName = entry.meeting.meeting_name;
    if (entry?.meeting.circuit_key) circuits[r.circuitId] = entry.meeting.circuit_key;
  }
  if (!rounds.length) throw new Error(`No races in ${year}`);
  const weekends: Weekend[] = rounds.map((r) => ({
    year,
    round: r.round,
    locality: r.locality,
    country: r.country,
    circuitName: r.circuitName,
    startTime: r.sessions.find((s) => s.type === "Race")?.startTime ?? "",
    results: {},
  }));
  for (const type of ["Race", "Sprint", "Qualifying"] as const) {
    const rows = type==="Race"? races : new Map<number, Classification[]>();
    const endpoint = endpoints[type];
    let offset = 0;
    while (true) {
      const { MRData: data } = await load(
        year,
        `${endpoint}-offset-${offset}`,
        `${endpoint}.json?limit=100&offset=${offset}`,
      );
      if (Number(data.offset) !== offset || !data.RaceTable) throw new Error("Invalid page");
      const before = offset;
      for (const race of data.RaceTable.Races) {
        const round = Number(race.round);
        const page = race[classifications[type]] ?? [];
        rows.set(round, [...(rows.get(round) ?? []), ...page]);
        offset += page.length;
      }
      if (offset >= Number(data.total)) break;
      if (offset === before) throw new Error("Empty page");
    }
    for (const [i, round] of rounds.entries()) {
      const session = round.sessions.find((s) => s.type === type);
      if (!session) continue;
      const entries = rows.get(round.round) ?? [];
      session.podium = podium(year, type, entries);
      if (!session.podium && Date.parse(session.startTime) < Date.now() - 86400000)
        throw new Error(`Incomplete ${year} round ${round.round} ${type}`);
      if (entries.length) weekends[i].results[type] = entries.map((row) => toResult(year, row));
    }
  }
  const last = rounds.at(-1);
  if (last?.sessions.find((s) => s.type === "Race")?.podium) {
    const ds = await load(year, "ds", "driverstandings/?limit=100");
    const cs = await load(year, "cs", "constructorstandings/?limit=100");
    if ([ds, cs].some((data) => Number(data.MRData.StandingsTable?.round) !== last.round))
      throw new Error(`Stale standings for ${year}`);
    file.drivers = drivers(year, ds,lastTeams(races));
    file.constructors = constructors(year, cs);
  }
  await mkdir(`public/results/${year}`, { recursive: true });
  for (const weekend of weekends)
    await writeFile(`public/results/${year}/${weekend.round}.json`, JSON.stringify(weekend));
  const text = JSON.stringify(file);
  await writeFile(`public/results/${year}.json`, text);
  console.log(year, rounds.length, "rounds", Buffer.byteLength(text), "bytes");
}
await writeFile("public/results/catalog.json", JSON.stringify({ years, circuits }));

import catalogIndex from "../../../../public/results/catalog.json";
import { buildEventDetailsHref, buildReplayHref } from "../../../app/routing";
import { type ArchiveCatalogSession, getArchiveCatalogUrl, loadCatalog } from "../../archive";
import { getTeamLogoUrl } from "../../replay/utils/teamBranding.util";
import type {
  ConstructorStandingsEntry,
  HomeRaceStatus,
  ReplaySessionType,
  Season,
  SeasonRound,
  SeasonSession,
  StandingsEntry,
} from "../types/home.types";
import { fetchJolpica } from "./jolpica";
import {
  type Classification,
  classifications,
  constructors,
  drivers,
  endpoints,
  lastTeams,
  podium,
  type Round,
  type StoredResults,
  schedule,
} from "./results";

export type SeasonState = {
  year: number | null;
  years: number[];
  season: Season | null;
  loading: boolean;
  error: string | null;
};
export type StandingsState = {
  drivers: StandingsEntry[];
  constructors: ConstructorStandingsEntry[];
  loading: boolean;
  error: string | null;
};

// Initial years match the bundled catalog. Replace them when the live catalog arrives.
export const SEASON_YEARS = [...catalogIndex.years];
const circuits: Record<string, number> = catalogIndex.circuits;

const pending = new Map<number, Promise<StoredResults | null>>();
export function storedResults(year: number) {
  const existing = pending.get(year);
  if (existing) return existing;
  const result = fetch(`/results/${year}.json`, { signal: AbortSignal.timeout(5000) })
    .then(async (response) => {
      if (!response.ok) return null;
      const data = (await response.json()) as StoredResults;
      if (
        data?.year !== year ||
        !Array.isArray(data.rounds) ||
        !data.rounds.every(
          (r) =>
            Array.isArray(r.sessions) &&
            r.sessions.some((s) => s.type === "Race") &&
            r.sessions.every(
              (s) => Object.hasOwn(endpoints, s.type) && Number.isFinite(Date.parse(s.startTime)),
            ) &&
            typeof r.meetingName === "string" &&
            Number.isInteger(r.round),
        )
      )
        return null;
      return data;
    })
    .catch(() => null)
    .finally(() => pending.delete(year));
  pending.set(year, result);
  return result;
}

export function getRaceStatus(startTime: string, now = Date.now()): HomeRaceStatus {
  const elapsed = now - Date.parse(startTime);
  return !(elapsed >= 0) ? "upcoming" : elapsed <= 90 * 60_000 ? "live" : "completed";
}

export function sameWeekend(a: string, b: string) {
  return Math.abs(Date.parse(a) - Date.parse(b)) < 4 * 86400000;
}

export function mergeSeason(
  year: number,
  entries: ArchiveCatalogSession[],
  schedule: Round[],
  now = Date.now(),
): Season {
  const rounds: SeasonRound[] = schedule.map((r) => {
    const startTime = r.sessions.find((s) => s.type === "Race")?.startTime ?? "";
    return {
      ...r,
      year,
      name: r.meetingName.replace(/ Grand Prix.*$/, ""),
      circuitKey: circuits[r.circuitId] ?? null,
      startTime,
      status: getRaceStatus(startTime, now),
      sessions: r.sessions.map((s) => ({ ...s, detailsHref: null, replayHref: null })),
    };
  });
  // Round numbers can shift after cancellations. Public URLs always use the catalog number.
  const used = new Set(rounds.map((r) => r.round));
  let latestReplayRound: number | null = null;
  let latest = -Infinity;
  for (const entry of entries) {
    if (entry.year !== year) continue;
    const { meeting, type, session } = entry;
    let round = rounds.find((r) => sameWeekend(r.startTime, session.date_start));
    if (!round) {
      let number = entry.round;
      if (used.has(number)) number = Math.max(...used) + 1;
      used.add(number);
      round = {
        round: number,
        year,
        meetingName: meeting.meeting_name,
        name: meeting.meeting_name.replace(/ Grand Prix.*$/, ""),
        country: meeting.country_name,
        circuitName: meeting.circuit_short_name,
        locality: "",
        startTime: session.date_start,
        status: "completed",
        circuitKey: null,
        sessions: [],
      };
      rounds.push(round);
    }
    round.meetingName = meeting.meeting_name;
    round.name = meeting.meeting_name.replace(/ Grand Prix.*$/, "");
    round.circuitKey = meeting.circuit_key ?? round.circuitKey;
    const index = round.sessions.findIndex((s) => s.type === type);
    const archived: SeasonSession = {
      type,
      startTime: session.date_start,
      detailsHref: buildEventDetailsHref(year, entry.round, type),
      replayHref: buildReplayHref(year, entry.round, type),
      podium: round.sessions[index]?.podium ?? null,
    };
    if (index === -1) round.sessions.push(archived);
    else round.sessions[index] = archived;
    if (type === "Race") {
      round.startTime = archived.startTime;
      round.status = "completed";
    }
    if (Date.parse(session.date_end) > latest) {
      latest = Date.parse(session.date_end);
      latestReplayRound = round.round;
    }
  }
  rounds.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
  let next: Season["next"] = null;
  for (const r of rounds) {
    r.sessions.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
    for (const s of r.sessions) {
      if (!s.replayHref && Date.parse(s.startTime) > now && !next)
        next = { round: r.round, type: s.type, startTime: s.startTime };
    }
  }
  return { year, rounds, latestReplayRound, next };
}

async function loadPages(
  year: number,
  type: ReplaySessionType,
  signal?: AbortSignal,
  onPage?: (round: number, date: string, rows: Classification[]) => void,
) {
  const rows = new Map<number, Classification[]>();
  let offset = 0;
  while (true) {
    signal?.throwIfAborted();
    const { MRData: data } = await fetchJolpica(
      `${year}/${endpoints[type]}.json?limit=100&offset=${offset}`,
      signal,
    );
    if (!data.RaceTable || Number(data.offset) !== offset) throw new Error("Invalid result page");
    const previous = offset;
    for (const race of data.RaceTable.Races) {
      const round = Number(race.round);
      const page = race[classifications[type]] ?? [];
      const entries = [...(rows.get(round) ?? []), ...page];
      rows.set(round, entries);
      onPage?.(round, race.date, entries);
      offset += page.length;
    }
    if (offset >= Number(data.total) || offset === previous) return rows;
  }
}

async function refreshPodiums(
  year: number,
  rounds: Round[],
  update: () => void,
  signal?: AbortSignal,
) {
  await Promise.allSettled(
    (["Race", "Qualifying", "Sprint"] as const).map(async (type) => {
      if (
        !rounds.some((r) =>
          r.sessions.some(
            (s) => s.type === type && !s.podium && Date.parse(s.startTime) <= Date.now(),
          ),
        )
      )
        return;
      await loadPages(year, type, signal, (_, date, rows) => {
        const session = rounds
          .find((r) => r.sessions.some((s) => sameWeekend(s.startTime, date)))
          ?.sessions.find((s) => s.type === type);
        if (!session || session.podium) return;
        session.podium = podium(year, type, rows);
        if (session.podium) update();
      });
    }),
  );
}

export function initialSeason(requested: number | null): SeasonState {
  const current = new Date().getUTCFullYear();
  const year =
    requested && SEASON_YEARS.includes(requested)
      ? requested
      : current > SEASON_YEARS[0]
        ? null
        : SEASON_YEARS[0];
  return { year, years: SEASON_YEARS, season: null, loading: true, error: null };
}

export async function loadSeason(
  requested: number | null,
  emit: (value: SeasonState) => void,
  signal?: AbortSignal,
) {
  const current = new Date().getUTCFullYear();
  let { year, years } = initialSeason(requested);
  let entries: ArchiveCatalogSession[] = [];
  let rounds: Round[] = [];
  let catalogPending = true;
  let scheduleLoaded = false;
  const update = (done = false) => {
    if (signal?.aborted || year === null) return;
    const season = mergeSeason(year, entries, rounds);
    const failed = done && !scheduleLoaded && !season.rounds.length;
    emit({
      year,
      years,
      season: failed ? null : season,
      loading: catalogPending || (!done && !season.rounds.length),
      error: failed ? "Season unavailable" : null,
    });
  };
  async function loadRounds(selected: number) {
    const stored = await storedResults(selected);
    if (signal?.aborted || selected !== year) return;
    if (stored) {
      rounds = structuredClone(stored.rounds);
      scheduleLoaded = true;
      update();
    }
    if (stored?.drivers?.length && stored.rounds.every((r) => r.sessions.every((s) => s.podium)))
      return;
    try {
      const fresh = schedule(await fetchJolpica(`${selected}/races`, signal));
      if (signal?.aborted || selected !== year) return;
      scheduleLoaded = true;
      if (fresh.length) {
        for (const r of fresh) {
          const prior = rounds.find((old) =>
            sameWeekend(old.sessions[0].startTime, r.sessions[0].startTime),
          );
          for (const s of r.sessions)
            s.podium = prior?.sessions.find((old) => old.type === s.type)?.podium ?? null;
        }
        rounds = fresh;
      }
      update();
    } finally {
      if (year === selected && !signal?.aborted)
        await refreshPodiums(selected, rounds, update, signal);
    }
  }
  let results = year === null ? null : loadRounds(year).catch(() => {});
  const catalog = await loadCatalog(getArchiveCatalogUrl(), { signal }).catch(() => null);
  if (signal?.aborted) return;
  entries = catalog?.sessions ?? [];
  if (catalog) years = [...new Set(entries.map((e) => e.year))].sort((a, b) => b - a);
  const newest = years[0] ?? SEASON_YEARS[0];
  const discover = async () => {
    if (!catalog || years.includes(current)) return;
    const stored = await storedResults(current);
    const upcoming = stored?.rounds ?? schedule(await fetchJolpica(`${current}/races`, signal));
    if (upcoming.length) years = [current, ...years];
  };
  const discovery = discover().catch(() => {});
  if (requested === current && !years.includes(current)) await discovery;
  const selected = requested && years.includes(requested) ? requested : newest;
  catalogPending = false;
  if (selected !== year) {
    year = selected;
    rounds = [];
    scheduleLoaded = false;
    results = loadRounds(year).catch(() => {});
  }
  update();
  await Promise.all([results, discovery.then(() => update())]);
  update(true);
}

export async function loadStandings(
  year: number,
  emit: (state: StandingsState) => void,
  signal?: AbortSignal,
) {
  const stored = await storedResults(year);
  if (signal?.aborted) return;
  const state: StandingsState = { drivers: [], constructors: [], loading: true, error: null };
  const loadDrivers = async () => {
    let rows = stored?.drivers;
    if (!rows?.length) {
      const payload = await fetchJolpica(`${year}/driverstandings`, signal);
      const multiple = payload.MRData.StandingsTable?.StandingsLists[0]?.DriverStandings?.some(
        (row) => row.Constructors.length > 1,
      );
      const teams = multiple
        ? await loadPages(year, "Race", signal)
            .then(lastTeams)
            .catch(() => new Map())
        : new Map();
      rows = drivers(year, payload, teams);
    }
    state.drivers = rows.map((row) => ({ ...row, teamLogoUrl: getTeamLogoUrl(row.team) ?? "" }));
    emit({ ...state });
  };
  const loadTeams = async () => {
    const rows = stored?.constructors?.length
      ? stored.constructors
      : constructors(year, await fetchJolpica(`${year}/constructorstandings`, signal));
    state.constructors = rows.map((row) => ({ ...row, logoUrl: getTeamLogoUrl(row.name) ?? "" }));
    emit({ ...state });
  };
  const results = await Promise.allSettled([loadDrivers(), loadTeams()]);
  emit({
    ...state,
    loading: false,
    error: results.every((r) => r.status === "rejected") ? "Standings unavailable" : null,
  });
}

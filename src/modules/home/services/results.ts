import type {
  ConstructorStandingsEntry,
  PodiumEntry,
  ReplaySessionType,
  StandingsEntry,
} from "../types/home.types";
import colours from "./teamColours.json";

type Driver = { driverId: string; givenName: string; familyName: string; code: string };
type Team = { constructorId: string; name: string };
type Timed = { date: string; time?: string };
export type Classification = {
  position: string;
  Driver: Driver;
  Constructor: Team;
  Time?: { time: string };
  status?: string;
  grid?: string;
  points?: string;
  laps?: string;
  Q1?: string;
  Q2?: string;
  Q3?: string;
};
type Race = Timed & {
  round: string;
  raceName: string;
  Circuit: {
    circuitId: string;
    circuitName: string;
    Location: { locality: string; country: string };
  };
  Qualifying?: Timed;
  Sprint?: Timed;
  Results?: Classification[];
  SprintResults?: Classification[];
  QualifyingResults?: Classification[];
};
type Rank = { position: string; points: string; wins: string };
export type Jolpica = {
  MRData: {
    total: string;
    offset: string;
    RaceTable?: { Races: Race[] };
    StandingsTable?: {
      round: string;
      StandingsLists: {
        DriverStandings?: (Rank & { Driver: Driver; Constructors: Team[] })[];
        ConstructorStandings?: (Rank & { Constructor: Team })[];
      }[];
    };
  };
};
export type Round = {
  round: number;
  circuitId: string;
  meetingName: string;
  circuitName: string;
  locality: string;
  country: string;
  sessions: { type: ReplaySessionType; startTime: string; podium: PodiumEntry[] | null }[];
};
export type StoredResults = {
  year: number;
  rounds: Round[];
  drivers?: Omit<StandingsEntry, "teamLogoUrl">[];
  constructors?: Omit<ConstructorStandingsEntry, "logoUrl">[];
};
export const endpoints = { Race: "results", Sprint: "sprint", Qualifying: "qualifying" };
export const classifications = {
  Race: "Results",
  Sprint: "SprintResults",
  Qualifying: "QualifyingResults",
} as const;

function team(year: number, entry?: Team) {
  const aliases: Record<string, string> = {
    haas: "Haas",
    alpine: "Alpine",
    sauber: "Kick Sauber",
    rb: year === 2024 ? "RB" : "Racing Bulls",
    cadillac: "Cadillac",
  };
  const name = entry ? (aliases[entry.constructorId] ?? entry.name) : "Unknown";
  return { team: name, colour: teamColour(year, name) };
}
export function teamColour(year: number, name: string) {
  const byYear: Record<number, Record<string, string>> = colours;
  const colour = byYear[year]?.[name] ?? byYear[2026]?.[name] ?? "909090";
  return `#${colour.toUpperCase()}`;
}
const rank = (row: Rank) => ({
  position: Number(row.position),
  points: Number(row.points),
  wins: Number(row.wins),
});
const name = (driver: Driver) => `${driver.givenName} ${driver.familyName}`;
export function lastTeams(races: Map<number, Classification[]>) {
  const teams = new Map<string, Team>();
  for (const [, rows] of [...races].sort(([a], [b]) => a - b)) {
    for (const row of rows) teams.set(row.Driver.driverId, row.Constructor);
  }
  return teams;
}
export function drivers(year: number, payload: Jolpica, teams: Map<string, Team>) {
  const rows = payload.MRData.StandingsTable?.StandingsLists[0]?.DriverStandings;
  if (payload.MRData.StandingsTable?.StandingsLists.length === 0) return [];
  if (!rows) throw new Error("Driver standings unavailable");
  return rows.map((row) => ({
    ...rank(row),
    id: row.Driver.driverId,
    name: name(row.Driver),
    shortName: row.Driver.code,
    ...(row.Constructors.length > 1 && !teams.has(row.Driver.driverId)
      ? {
          team: row.Constructors.map((entry) => team(year, entry).team).join(" / "),
          colour: "#909090",
        }
      : team(year, teams.get(row.Driver.driverId) ?? row.Constructors[0])),
  }));
}
export function constructors(year: number, payload: Jolpica) {
  const rows = payload.MRData.StandingsTable?.StandingsLists[0]?.ConstructorStandings;
  if (payload.MRData.StandingsTable?.StandingsLists.length === 0) return [];
  if (!rows) throw new Error("Constructor standings unavailable");
  return rows.map((row) => {
    const { team: name, colour } = team(year, row.Constructor);
    return { ...rank(row), id: row.Constructor.constructorId, name, colour };
  });
}
export function podium(year: number, type: ReplaySessionType, rows: Classification[]) {
  const top = [1, 2, 3].map((position) => rows.find((row) => Number(row.position) === position));
  if (top.some((row) => !row)) return null;
  return top.flatMap((row) => {
    if (!row) return [];
    const gap = Number(top[0]?.laps) - Number(row.laps);
    return [
      {
        code: row.Driver.code,
        name: name(row.Driver),
        ...team(year, row.Constructor),
        time:
          type === "Qualifying"
            ? row.Q3 || row.Q2 || row.Q1 || ""
            : gap > 0
              ? `+${gap} lap${gap === 1 ? "" : "s"}`
              : (row.Time?.time ?? row.status ?? ""),
      },
    ];
  });
}
export function schedule(payload: Jolpica): Round[] {
  const races = payload.MRData.RaceTable?.Races;
  if (!Array.isArray(races)) throw new Error("Schedule unavailable");
  return races
    .map((race) => {
      const sessions: Round["sessions"] = [];
      for (const type of ["Qualifying", "Sprint", "Race"] as const) {
        const t = type === "Race" ? race : race[type];
        if (!t?.date) continue;
        const time = t.time || "00:00:00Z";
        const startTime = new Date(
          `${t.date}T${time}${time.endsWith("Z") ? "" : "Z"}`,
        ).toISOString();
        sessions.push({ type, startTime, podium: null });
      }
      return {
        round: Number(race.round),
        meetingName: race.raceName,
        circuitId: race.Circuit.circuitId,
        circuitName: race.Circuit.circuitName,
        locality: race.Circuit.Location.locality,
        country: race.Circuit.Location.country,
        sessions,
      };
    })
    .filter((round) => round.sessions.some((session) => session.type === "Race"));
}

export type Weekend = {
  circuitName: string;
  locality: string;
  country: string;
  year: number;
  round: number;
  startTime: string;
  results: Partial<Record<ReplaySessionType, Result[]>>;
};
export type Result = {
  code: string;
  driver: string;
  team: string;
  position: number;
  points?: number;
  grid?: number;
  laps?: number;
  time?: string;
  status?: string;
  q1?: string;
  q2?: string;
  q3?: string;
};
export function toResult(year: number, row: Classification): Result {
  return {
    code: row.Driver.code,
    driver: name(row.Driver),
    team: team(year, row.Constructor).team,
    position: Number(row.position),
    points: row.points == null ? undefined : Number(row.points),
    grid: row.grid == null ? undefined : Number(row.grid),
    laps: row.laps == null ? undefined : Number(row.laps),
    time: row.Time?.time,
    status: row.status,
    q1: row.Q1,
    q2: row.Q2,
    q3: row.Q3,
  };
}

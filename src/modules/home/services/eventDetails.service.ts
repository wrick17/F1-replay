import {
  buildEventDetailsHref,
  buildReplayHref,
  type ReplayRouteParams,
} from "../../../app/routing";
import type { ArchiveCatalogSession } from "../../archive";
import { getArchiveCatalogUrl, loadCatalog, loadManifest, loadReplayCore } from "../../archive";
import type { OpenF1Driver, OpenF1Lap, OpenF1Stint } from "../../replay/types/openf1.types";
import { getTeamDisplayName, getTeamLogoUrl } from "../../replay/utils/teamBranding.util";
import type {
  ReplayEventDetails,
  ReplayEventLapMetric,
  ReplayEventSessionResult,
  ReplayEventStintSummary,
  ReplaySessionType,
} from "../types/home.types";
import { sameWeekend, storedResults } from "./homeData.service";
import { fetchJolpica } from "./jolpica";
import {
  classifications,
  endpoints,
  type Result,
  schedule,
  teamColour,
  toResult,
  type Weekend,
} from "./results";

const driverColour = (driver?: OpenF1Driver) =>
  driver?.team_colour && /^[a-f0-9]{6}$/i.test(driver.team_colour)
    ? `#${driver.team_colour.toUpperCase()}`
    : "#909090";

type OpenF1LapDetail = OpenF1Lap & {
  duration_sector_1?: number | null;
  duration_sector_2?: number | null;
  duration_sector_3?: number | null;
  i1_speed?: number | null;
  i2_speed?: number | null;
  st_speed?: number | null;
};

const svgDataUrl = (svg: string) => `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;

const initials = (value: string) =>
  value
    .split(/\s+/)
    .map((part) => part.trim()[0] ?? "")
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

const createDriverFallbackImage = (name: string) =>
  svgDataUrl(
    `<svg xmlns='http://www.w3.org/2000/svg' width='96' height='96' viewBox='0 0 96 96'>
      <rect width='96' height='96' rx='48' fill='#27272a'/>
      <text x='50%' y='54%' dominant-baseline='middle' text-anchor='middle' fill='#f4f4f5' font-family='Arial, sans-serif' font-size='32' font-weight='700'>${initials(
        name,
      )}</text>
    </svg>`,
  );

const createTeamFallbackLogo = (team: string) =>
  svgDataUrl(
    `<svg xmlns='http://www.w3.org/2000/svg' width='96' height='96' viewBox='0 0 96 96'>
      <rect width='96' height='96' rx='18' fill='#18181b'/>
      <text x='50%' y='54%' dominant-baseline='middle' text-anchor='middle' fill='#f4f4f5' font-family='Arial, sans-serif' font-size='30' font-weight='700'>${initials(
        team,
      )}</text>
    </svg>`,
  );

const average = (values: Array<number | null | undefined>): number | null => {
  const valid = values.filter((value): value is number => Number.isFinite(value ?? NaN));
  if (!valid.length) {
    return null;
  }
  return valid.reduce((sum, value) => sum + value, 0) / valid.length;
};

const buildStintSummaries = (
  stints: OpenF1Stint[],
  drivers: OpenF1Driver[],
): ReplayEventStintSummary[] => {
  const driverByNumber = new Map(drivers.map((driver) => [driver.driver_number, driver]));
  const grouped = new Map<number, OpenF1Stint[]>();

  stints.forEach((stint) => {
    const current = grouped.get(stint.driver_number) ?? [];
    current.push(stint);
    grouped.set(stint.driver_number, current);
  });

  return Array.from(grouped.entries())
    .map(([driverNumber, driverStints]) => {
      const driver = driverByNumber.get(driverNumber);
      const driverName = driver?.full_name ?? `Driver #${driverNumber}`;
      const teamName = getTeamDisplayName(driver?.team_name || "Unknown");
      const labels = driverStints
        .sort((a, b) => a.lap_start - b.lap_start)
        .map((stint) => `${stint.compound}: L${stint.lap_start}-L${stint.lap_end}`);
      const totalLaps = driverStints.reduce(
        (sum, stint) => sum + Math.max(0, stint.lap_end - stint.lap_start + 1),
        0,
      );

      return {
        driverNumber,
        driver: driverName,
        colour: driverColour(driver),
        driverImageUrl: driver?.headshot_url ?? createDriverFallbackImage(driverName),
        acronym: driver?.name_acronym ?? String(driverNumber),
        team: teamName,
        teamLogoUrl: getTeamLogoUrl(teamName) ?? createTeamFallbackLogo(teamName),
        stintCount: driverStints.length,
        totalLaps,
        stintLabels: labels,
      } satisfies ReplayEventStintSummary;
    })
    .sort((a, b) => a.driver.localeCompare(b.driver));
};

const buildLapMetrics = (
  laps: OpenF1LapDetail[],
  drivers: OpenF1Driver[],
): ReplayEventLapMetric[] => {
  const driverByNumber = new Map(drivers.map((driver) => [driver.driver_number, driver]));
  const grouped = new Map<number, OpenF1LapDetail[]>();

  laps.forEach((lap) => {
    const current = grouped.get(lap.driver_number) ?? [];
    current.push(lap);
    grouped.set(lap.driver_number, current);
  });

  return Array.from(grouped.entries())
    .map(([driverNumber, driverLaps]) => {
      const driver = driverByNumber.get(driverNumber);
      const driverName = driver?.full_name ?? `Driver #${driverNumber}`;
      const teamName = getTeamDisplayName(driver?.team_name || "Unknown");
      const validLaps = driverLaps.filter((lap) => Number.isFinite(lap.lap_duration));

      const avgLap = average(validLaps.map((lap) => lap.lap_duration));
      const bestLap = validLaps.reduce<number | null>((best, lap) => {
        const value = lap.lap_duration;
        if (!Number.isFinite(value)) {
          return best;
        }
        if (best === null || value < best) {
          return value;
        }
        return best;
      }, null);

      const speedSamples = validLaps.flatMap((lap) => [lap.i1_speed, lap.i2_speed, lap.st_speed]);
      const validSpeeds = speedSamples.filter((speed): speed is number =>
        Number.isFinite(speed ?? NaN),
      );

      return {
        driverNumber,
        driver: driverName,
        colour: driverColour(driver),
        driverImageUrl: driver?.headshot_url ?? createDriverFallbackImage(driverName),
        acronym: driver?.name_acronym ?? String(driverNumber),
        team: teamName,
        teamLogoUrl: getTeamLogoUrl(teamName) ?? createTeamFallbackLogo(teamName),
        averageLapSeconds: avgLap,
        bestLapSeconds: bestLap,
        averageSector1Seconds: average(validLaps.map((lap) => lap.duration_sector_1 ?? null)),
        averageSector2Seconds: average(validLaps.map((lap) => lap.duration_sector_2 ?? null)),
        averageSector3Seconds: average(validLaps.map((lap) => lap.duration_sector_3 ?? null)),
        averageSpeedKph: average(validSpeeds),
        peakSpeedKph: validSpeeds.length ? Math.max(...validSpeeds) : null,
      } satisfies ReplayEventLapMetric;
    })
    .sort((a, b) => a.driver.localeCompare(b.driver));
};

type ArchiveEventDetails = { data: ReplayEventDetails; target: ArchiveCatalogSession };

export const loadArchiveEventDetails = async (
  route: ReplayRouteParams,
  signal?: AbortSignal,
): Promise<ArchiveEventDetails | null> => {
  const archiveCatalogUrl = getArchiveCatalogUrl();
  const catalog = await loadCatalog(archiveCatalogUrl, { signal });
  const target = catalog.sessions.find(
    (entry) =>
      entry.year === route.year && entry.round === route.round && entry.type === route.sessionType,
  );
  if (!target) return null;

  const weekendSessions = catalog.sessions
    .filter((entry) => entry.meetingKey === target.meetingKey)
    .sort((a, b) => Date.parse(a.session.date_start) - Date.parse(b.session.date_start))
    .map((entry) => {
      const sessionType = entry.type;
      return {
        id: `${entry.sessionKey}-${sessionType}`,
        sessionType,
        sessionName: entry.session.session_name,
        startTime: entry.session.date_start,
        endTime: entry.session.date_end,
        detailsHref: buildEventDetailsHref(entry.year, entry.round, sessionType),
        replayHref: buildReplayHref(entry.year, entry.round, sessionType),
      };
    });
  return {
    target,
    data: {
      year: route.year,
      round: route.round,
      meetingKey: target.meetingKey,
      circuitKey: target.meeting.circuit_key ?? null,
      sessionKey: target.sessionKey,
      meetingName: target.meeting.meeting_name,
      officialMeetingName: target.meeting.meeting_official_name || null,
      circuitName: target.meeting.circuit_short_name,
      locality: "",
      country: target.meeting.country_name,
      startTime: target.session.date_start,
      sessionType: route.sessionType,
      detailsHref: buildEventDetailsHref(route.year, route.round, route.sessionType),
      replayHref: buildReplayHref(route.year, route.round, route.sessionType),
      weekendSessions,
      sessionResults: [],
      stints: [],
      lapMetrics: [],
    },
  };
};

async function loadWeekend(year: number, round: number, start: string, signal: AbortSignal) {
  try {
    const response = await fetch(`/results/${year}/${round}.json`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) return null;
    const file = (await response.json()) as Weekend;
    if (
      file?.year !== year ||
      file.round !== round ||
      !sameWeekend(file.startTime, start) ||
      !file.results
    )
      return null;
    if (
      !Object.values(file.results).every(
        (rows) =>
          Array.isArray(rows) &&
          rows.every(
            (r) =>
              typeof r.driver === "string" &&
              typeof r.team === "string" &&
              Number.isFinite(r.position),
          ),
      )
    )
      return null;
    return file;
  } catch {
    return null;
  }
}

const fold = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[^A-Za-z ]/g, "")
    .trim()
    .toLowerCase();

// OpenF1 capitalizes the surname, including when it comes first ("ZHOU Guanyu").
export function findResult<T extends { driver: string }>(archiveName: string, rows: T[]) {
  const exact = rows.find((row) => fold(row.driver) === fold(archiveName));
  if (exact) return exact;
  const surname = fold(
    archiveName
      .split(" ")
      .filter((word) => word.length > 1 && word === word.toUpperCase())
      .join(" "),
  );
  if (!surname) return undefined;
  const matches = rows.filter((row) => ` ${fold(row.driver)} `.includes(` ${surname} `));
  return matches.length === 1 ? matches[0] : undefined;
}

function sessionResults(
  year: number,
  results: Weekend["results"],
  drivers: OpenF1Driver[],
): ReplayEventSessionResult[] {
  return (["Race", "Sprint", "Qualifying"] as const).flatMap((sessionType) => {
    const rows = results[sessionType];
    if (!rows?.length) return [];
    return [
      {
        sessionType,
        title: sessionType,
        rows: rows
          .map((r) => {
            const driver =
              drivers.find((d) => r.code && d.name_acronym === r.code) ??
              drivers.find((d) => findResult(d.full_name, rows) === r);
            return {
              position: r.position,
              driver: r.driver,
              team: r.team,
              colour: driver ? driverColour(driver) : teamColour(year, r.team),
              driverImageUrl: driver?.headshot_url ?? createDriverFallbackImage(r.driver),
              teamLogoUrl: getTeamLogoUrl(r.team) ?? createTeamFallbackLogo(r.team),
              grid: r.grid ?? null,
              points: r.points ?? null,
              laps: r.laps ?? null,
              status: r.status ?? null,
              time: r.time ?? null,
              q1: r.q1 ?? null,
              q2: r.q2 ?? null,
              q3: r.q3 ?? null,
            };
          })
          .sort((a, b) => a.position - b.position),
      },
    ];
  });
}

export type EventProgress = {
  data: ReplayEventDetails;
  resultsLoading: boolean;
  resultsError: string | null;
  telemetryLoading: boolean;
};
export async function loadEventDetailsSupplement(
  base: ArchiveEventDetails,
  emit: (progress: EventProgress) => void,
  signal: AbortSignal,
) {
  const { target } = base;
  const data = { ...base.data };
  const { year, sessionType, startTime } = data;
  let resultsLoading = true;
  let resultsError: string | null = null;
  let telemetryLoading = true;
  let drivers: OpenF1Driver[] = [];
  const results: Weekend["results"] = {};
  const update = () => {
    if (signal.aborted) return;
    emit({
      data: { ...data, sessionResults: sessionResults(year, results, drivers) },
      resultsLoading,
      resultsError,
      telemetryLoading,
    });
  };
  const telemetry = async () => {
    const url = getArchiveCatalogUrl();
    const manifest = await loadManifest(url, target, { signal });
    const core = await loadReplayCore(url, manifest, { signal });
    drivers = core.drivers;
    const all = Object.values(core.telemetryByDriver);
    data.stints = buildStintSummaries(
      all.flatMap((t) => t.stints),
      drivers,
    );
    data.lapMetrics = buildLapMetrics(
      all.flatMap((t) => t.laps),
      drivers,
    );
  };
  const classificationsForWeekend = async () => {
    let round = data.round;
    let saved = await loadWeekend(year, round, startTime, signal);
    if (signal.aborted) return;
    if (!saved) {
      const stored = await storedResults(year);
      let race = stored?.rounds.find((r) =>
        r.sessions.some((s) => sameWeekend(s.startTime, startTime)),
      );
      if (!race) {
        const live = await fetchJolpica(`${year}/races`, signal)
          .then(schedule)
          .catch(() => []);
        race = live.find((r) => r.sessions.some((s) => sameWeekend(s.startTime, startTime)));
      }
      if (race && race.round !== round) {
        round = race.round;
        saved = await loadWeekend(year, round, startTime, signal);
      }
    }
    if (signal.aborted) return;
    if (saved) {
      data.circuitName = saved.circuitName ?? data.circuitName;
      data.locality = saved.locality ?? data.locality;
      data.country = saved.country ?? data.country;
      Object.assign(results, saved.results);
      if (results[sessionType]) resultsLoading = false;
      update();
    }
    const fetchResult = async (type: ReplaySessionType) => {
      if (results[type]) return;
      try {
        const payload = await fetchJolpica(`${year}/${round}/${endpoints[type]}`, signal);
        const races = payload.MRData.RaceTable?.Races;
        if (!Array.isArray(races)) throw new Error("Invalid results");
        const result = races[0];
        if (result && !sameWeekend(result.date, startTime)) throw new Error("Wrong weekend");
        results[type] = (result?.[classifications[type]] ?? []).map(
          (row): Result => toResult(year, row),
        );
      } catch {
        if (type === sessionType) resultsError = "Session results unavailable";
      } finally {
        if (type === sessionType) resultsLoading = false;
        update();
      }
    };
    await Promise.all(
      [...new Set([sessionType, ...data.weekendSessions.map((s) => s.sessionType)])].map(
        fetchResult,
      ),
    );
  };
  await Promise.allSettled([
    telemetry().finally(() => {
      telemetryLoading = false;
      update();
    }),
    classificationsForWeekend().catch(() => {
      resultsLoading = false;
      resultsError = "Session results unavailable";
      update();
    }),
  ]);
}
